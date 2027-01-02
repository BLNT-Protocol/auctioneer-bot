import { poolEventV2FromEventResponse } from '@blnt-protocol/blnt-sdk';
import { rpc } from '@stellar/stellar-sdk';
import { ChildProcess } from 'child_process';
import {
  CheckInterestEvent,
  EventType,
  LedgerEvent,
  LiqScanEvent,
  OracleScanEvent,
  PoolEventEvent,
  PriceUpdateEvent,
  UserRefreshEvent,
} from './events.js';
import { PoolEventHandler } from './pool_event_handler.js';
import { AuctioneerDatabase, AuctionType } from './utils/db.js';
import { NotificationLevel, sendNotification } from './utils/notifier.js';
import { stringify } from './utils/json.js';
import { logger } from './utils/logger.js';
import { sendEvent } from './utils/messages.js';
import { Api } from '@stellar/stellar-sdk/rpc';
import { APP_CONFIG, PoolConfig } from './utils/config.js';
import { rpcOptions, type SelectedHead } from './utils/rpc_source.js';

let startup_ledger = 0;
let lastDispatched = 0;
// A provider can fail after some pages have already reached the event handler.
// Keep IDs only until the corresponding checkpoint has been persisted.
const handledEvents = new Map<string, number>();

// On a new database the first range must include the primary's startup
// ledger, even if a backup is ahead or the first fetch fails across a restart.
export function initializeCollector(db: AuctioneerDatabase, head: SelectedHead): void {
  startup_ledger = 0;
  lastDispatched = 0;
  handledEvents.clear();
  if (db.getStatusEntry('collector')) return;
  if (head.primaryLedger === undefined) throw new Error('Missing primary RPC startup ledger');
  db.setStatusEntry({
    name: 'collector',
    latest_ledger: Math.min(head.primaryLedger, head.dispatchLedger) - 1,
  });
}

export async function runCollector(
  worker: ChildProcess,
  bidder: ChildProcess,
  db: AuctioneerDatabase,
  head: SelectedHead,
  poolEventHandler: PoolEventHandler
) {
  const timer = Date.now();
  const { dispatchLedger: latestLedger, primaryLedger } = head;
  const statusEntry = db.getStatusEntry('collector');
  if (!statusEntry) throw new Error('Missing collector checkpoint');
  if (latestLedger > statusEntry.latest_ledger) {
    logger.info(`Processing ledger ${latestLedger}`);

    // Event backfill can repeat after a failed page, but the bidder must
    // only receive the current head once. Historical ledgers cannot be bid on.
    const previous = lastDispatched || statusEntry.latest_ledger;
    if (previous > 0 && latestLedger > previous + 1) {
      const missed = db
        .getAllAuctionEntries()
        .filter(
          (entry) =>
            entry.auction_type === AuctionType.Liquidation &&
            entry.fill_block > previous + 1 &&
            entry.fill_block <= latestLedger
        );
      const message = `Bidder ledger gap ${previous} -> ${latestLedger}, skipped ${latestLedger - previous - 1} ledgers, crossed ${missed.length} liquidation targets`;
      logger.warn(message);
      if (missed.length > 0) void sendNotification(message, NotificationLevel.HIGH);
    }
    const ledger_event: LedgerEvent = {
      type: EventType.LEDGER,
      timestamp: Date.now(),
      ledger: latestLedger,
    };
    if (latestLedger > lastDispatched) {
      sendEvent(bidder, ledger_event);
      lastDispatched = latestLedger;
      if (startup_ledger === 0) startup_ledger = latestLedger;
      scheduleWorkerEvents(worker, latestLedger, latestLedger - startup_ledger);
    }

    // Dispatch and event coverage advance independently. Never let a backup
    // attest that a range is complete, including a partial or empty page.
    if (primaryLedger === undefined) return;
    const through = Math.min(primaryLedger, latestLedger);
    if (through <= statusEntry.latest_ledger) return;
    await collectEvents(poolEventHandler, statusEntry.latest_ledger, through);
    statusEntry.latest_ledger = through;
    db.setStatusEntry(statusEntry);
    // A retry can cover a shorter range if the primary has fallen behind.
    for (const [id, ledger] of handledEvents) {
      if (ledger <= through) handledEvents.delete(id);
    }
    logger.info(`Processed events through ledger ${through} in ${Date.now() - timer}ms`);
  }
}

function scheduleWorkerEvents(
  worker: ChildProcess,
  latestLedger: number,
  ledgersProcessed: number
) {
  if (ledgersProcessed % 10 === 0) {
    // approx every minute
    const event: PriceUpdateEvent = {
      type: EventType.PRICE_UPDATE,
      timestamp: Date.now(),
    };
    sendEvent(worker, event);
  }

  // send long running work events to worker
  if (ledgersProcessed % 60 === 0) {
    // approx every 5m
    // send an oracle scan event
    const event: OracleScanEvent = {
      type: EventType.ORACLE_SCAN,
      timestamp: Date.now(),
    };
    sendEvent(worker, event);
  }

  // offset allows for staggered events
  if ((ledgersProcessed + 10) % 1200 === 0) {
    // approx every 2hr
    // send a user update event to update any users that have not been updated in ~2 weeks
    const event: UserRefreshEvent = {
      type: EventType.USER_REFRESH,
      timestamp: Date.now(),
      cutoff: Math.max(latestLedger - 14 * 17280, 0),
    };
    sendEvent(worker, event);
  }

  if ((ledgersProcessed + 5) % 1200 === 0) {
    // approx every 2hr
    // send a liq scan event
    const event: LiqScanEvent = {
      type: EventType.LIQ_SCAN,
      timestamp: Date.now(),
    };
    sendEvent(worker, event);
  }

  if (ledgersProcessed % 7250 === 0) {
    // approx every 12hr
    // send a check interest event
    const event: CheckInterestEvent = {
      type: EventType.CHECK_INTEREST,
      timestamp: Date.now(),
    };
    sendEvent(worker, event);
  }
}

async function collectEvents(
  poolEventHandler: PoolEventHandler,
  previous: number,
  latestLedger: number
) {
  // start from the ledger after the last one we processed
  const stellarRpc = new rpc.Server(APP_CONFIG.rpcURL, rpcOptions);
  let start_ledger = previous + 1;
  // Preserve the legacy single-provider catch-up window. With fallbacks,
  // keep retrying the complete range on the trusted primary.
  if (!APP_CONFIG.fallbackRpcURLs?.length)
    start_ledger = Math.max(start_ledger, latestLedger - 17270);
  if (start_ledger < latestLedger) {
    logger.info(`Missing ledgers detected. Processing from ${start_ledger} to ${latestLedger}`);
  }
  let events: rpc.Api.RawGetEventsResponse;
  const filters = createFilter(APP_CONFIG.pools);
  try {
    events = await stellarRpc._getEvents({
      startLedger: start_ledger,
      endLedger: latestLedger + 1,
      filters: filters,
      limit: 100,
    });
  } catch (e: any) {
    // Handles the case where the rpc server is restarted and no longer has events from the start ledger we requested
    if (e.code === -32600 && !APP_CONFIG.fallbackRpcURLs?.length) {
      logger.error(
        `Error fetching events at start ledger: ${start_ledger}, retrying with latest ledger ${latestLedger}`,
        e
      );
      events = await stellarRpc._getEvents({
        startLedger: latestLedger,
        endLedger: latestLedger + 1,
        filters: filters,
        limit: 100,
      });
    } else {
      throw e;
    }
  }
  while (true) {
    if (
      APP_CONFIG.fallbackRpcURLs?.length &&
      (!Number.isSafeInteger(events.oldestLedger) ||
        events.oldestLedger < 1 ||
        !Number.isSafeInteger(events.latestLedger) ||
        events.oldestLedger > start_ledger ||
        events.latestLedger < latestLedger)
    ) {
      throw new Error(`RPC event history does not cover ${start_ledger} to ${latestLedger}`);
    }
    if (!events.events.length) break;
    for (const raw_event of events.events) {
      // A cursor request can also return events from newly closed ledgers.
      if (raw_event.ledger > latestLedger) return;
      if (!raw_event.id) throw new Error('Missing RPC event ID');
      if (handledEvents.has(raw_event.id)) continue;
      let blendPoolEvent = poolEventV2FromEventResponse(raw_event);
      if (blendPoolEvent) {
        // handle pool events immediately
        let poolEvent: PoolEventEvent = {
          type: EventType.POOL_EVENT,
          timestamp: Date.now(),
          event: blendPoolEvent,
        };
        logger.info(`Processing pool event: ${stringify(poolEvent)}`);
        await poolEventHandler.processEventWithRetryAndDeadLetter(poolEvent);
        handledEvents.set(raw_event.id, raw_event.ledger);
      }
    }
    if (events.cursor) {
      const cursor = events.cursor;
      events = await stellarRpc._getEvents({
        cursor,
        filters: filters,
        limit: 100,
      });
      if (events.events.length && events.cursor === cursor)
        throw new Error('RPC event cursor stalled');
    } else {
      throw new Error('Missing RPC event cursor');
    }
  }
}

export function createFilter(pools: PoolConfig[]) {
  let filter: Api.EventFilter[] = [];

  let poolIds = pools.map((p) => p.poolAddress);
  for (let i = 0; i < poolIds.length; i += 5) {
    filter.push({
      type: 'contract',
      contractIds: poolIds.slice(i, i + 5),
    });
  }
  return filter;
}
