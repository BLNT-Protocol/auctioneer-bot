import type { AuctionData } from '@blnt-protocol/blnt-sdk';
import { liquidationState, ZERO_BID_AGE, STALE_LIQUIDATION_AGE } from './liquidation_settlement.js';
import { auctionKey, AuctionEntry, AuctionType } from './utils/db.js';
import { logger } from './utils/logger.js';
import { NotificationLevel, sendNotification } from './utils/notifier.js';
import type { SorobanHelper } from './utils/soroban_helper.js';

const STALL_LEDGERS = 20;
const WARNING_AGE = ZERO_BID_AGE - 50;
const AGE_THRESHOLDS = [STALE_LIQUIDATION_AGE, ZERO_BID_AGE, WARNING_AGE];

interface Progress {
  due: number;
  lastChange: number;
  lastSample: number;
  data?: AuctionData;
  stalled: boolean;
  warnedAge: number;
  sampling: boolean;
}

/** One tracker per bidder process. Use unscaled maps so price decay never counts as progress. */
export class LiquidationMonitor {
  private readonly active = new Map<string, Progress>();
  private latest = 0;

  observe(entries: AuctionEntry[], ledger: number, helper: SorobanHelper): void {
    if (ledger <= this.latest) return;
    this.latest = ledger;
    const live = new Set<string>();
    for (const entry of entries) {
      if (entry.auction_type !== AuctionType.Liquidation) continue;
      const key = auctionKey(entry);
      live.add(key);
      const due = entry.fill_block > 0 && entry.fill_block <= ledger + 1;
      const age = ledger - entry.start_block;
      let state = this.active.get(key);
      if (!state) {
        if (!due && age < WARNING_AGE) continue;
        state = {
          due: due ? entry.fill_block : 0,
          lastChange: ledger,
          lastSample: -Infinity,
          stalled: false,
          warnedAge: 0,
          sampling: false,
        };
        this.active.set(key, state);
      }
      if (!state.due && due) {
        state.due = entry.fill_block;
        state.lastChange = ledger;
      }
      const threshold = AGE_THRESHOLDS.find((boundary) => age >= boundary) ?? 0;
      if (state.sampling || (ledger - state.lastSample < 5 && threshold <= state.warnedAge))
        continue;
      state.sampling = true;
      state.lastSample = ledger;
      void this.sample(helper, entry, key, state, ledger, threshold)
        .catch((error) => logger.error(`Unable to monitor liquidation ${key}`, error))
        .finally(() => {
          state.sampling = false;
        });
    }
    for (const key of this.active.keys()) if (!live.has(key)) this.active.delete(key);
  }

  private async sample(
    helper: SorobanHelper,
    entry: AuctionEntry,
    key: string,
    state: Progress,
    ledger: number,
    threshold: number
  ) {
    const auction = await helper.loadAuction(entry.pool_id, entry.user_id, entry.auction_type);
    if (this.active.get(key) !== state || auction?.data.block !== entry.start_block) return;
    const data = auction.data;
    if (!state.data || liquidationState(state.data, data) !== 'unchanged') {
      state.lastChange = ledger;
      state.stalled = false;
    }
    state.data = data;
    const elapsed = ledger - Math.max(state.lastChange, state.due);
    const stalled = state.due > 0 && elapsed >= STALL_LEDGERS;
    if (threshold <= state.warnedAge && (!stalled || state.stalled)) return;
    state.warnedAge = threshold;
    state.stalled = stalled;
    const message = [
      stalled ? 'Liquidation stalled' : 'Liquidation still open',
      `Pool: ${entry.pool_id}`,
      `Borrower: ${entry.user_id}`,
      `Start: ${entry.start_block}, ledger: ${ledger}, age: ${ledger - entry.start_block}`,
      `First due quote: ${state.due || 'none'}, ledgers without observed progress: ${elapsed}`,
      `Zero bid: ${entry.start_block + ZERO_BID_AGE}, stale: ${entry.start_block + STALE_LIQUIDATION_AGE}`,
    ].join('\n');
    logger.warn(message);
    await sendNotification(message, NotificationLevel.HIGH);
  }
}
