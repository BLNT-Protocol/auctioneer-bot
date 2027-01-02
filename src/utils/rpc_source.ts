import type { Network } from '@blnt-protocol/blnt-sdk';
import { rpc, type xdr } from '@stellar/stellar-sdk';
import { APP_CONFIG } from './config.js';
import { logger } from './logger.js';
import { NotificationLevel, sendNotification } from './notifier.js';

// Each process has its own copy. Only the endpoint index crosses the IPC boundary.
// Only observation helpers use this index. Signing stays on the configured primary.
let activeIndex = 0;

export function useRpc(index: number): void {
  if (!Number.isInteger(index) || index < 0 || index > (APP_CONFIG.fallbackRpcURLs?.length ?? 0))
    throw new Error('Unknown RPC index');
  activeIndex = index;
}

export function activeRpcURL(): string {
  return activeIndex === 0 ? APP_CONFIG.rpcURL : APP_CONFIG.fallbackRpcURLs![activeIndex - 1];
}

export const rpcOptions = { allowHttp: true, timeout: 5000 };

// Route subsequent work to another provider. A failed request may have
// reached Stellar, so this path never retries the request itself.
export function reportRpcFailure(url: string): void {
  if (APP_CONFIG.fallbackRpcURLs?.length && url === activeRpcURL() && process.connected) {
    process.send?.({ type: 'rpcFailure', index: activeIndex });
  }
}

export async function trackRpcRequest<T>(url: string, request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    reportRpcFailure(url);
    throw error;
  }
}

// Track the RPC call itself. Empty entries and local decoding errors are
// handled by the auction, pool and user loaders without changing providers.
export function readLedgerEntries(network: Network, ...keys: xdr.LedgerKey[]) {
  const server = new rpc.Server(network.rpc, network.opts);
  return trackRpcRequest(network.rpc, server.getLedgerEntries(...keys));
}

interface Head {
  index: number;
  ledger: number;
}

export interface SelectedHead extends Head {
  // A leading observation can be provisional. Only dispatch a ledger that
  // the trusted primary or at least two providers have reached.
  dispatchLedger: number;
  // Only the primary can attest to event coverage. It can be behind the
  // observation head even when it has made progress since the last poll.
  primaryLedger: number | undefined;
}

// Allow ordinary differences in ingestion time without letting one provider
// move the collector arbitrarily far ahead of its peers.
const MAX_HEAD_LEAD = 8;
const PRIMARY_LEDGER_MS = 3000;

export class RpcSource {
  private readonly providers = [APP_CONFIG.rpcURL, ...(APP_CONFIG.fallbackRpcURLs ?? [])].map(
    (url, index) => ({
      index,
      probe: new rpc.Server(url, { ...rpcOptions, timeout: 1500 }),
      verified: false,
      retryAfter: 0,
    })
  );
  private highWater = 0;
  private reference?: { ledger: number; at: number };
  private lastIndex = 0;
  private unavailable = false;

  // An endpoint can report a current head but fail bidder reads.
  temporarilyAvoid(index: number): void {
    if (this.providers.length > 1) this.providers[index].retryAfter = Date.now() + 10000;
  }

  async select(): Promise<SelectedHead> {
    const heads = await Promise.all(
      this.providers.map(async (provider): Promise<Head | undefined> => {
        const { index, probe } = provider;
        try {
          if (!provider.verified) {
            if ((await probe.getNetwork()).passphrase !== APP_CONFIG.networkPassphrase) {
              logger.error(`RPC ${index} network mismatch`);
              return;
            }
            provider.verified = true;
          }
          const { sequence, closeTime } = await probe.getLatestLedger();
          const age = Date.now() / 1000 - Number(closeTime);
          if (
            !Number.isSafeInteger(sequence) ||
            sequence <= 0 ||
            sequence > 0xffff_ffff ||
            !Number.isFinite(age) ||
            Math.abs(age) > 30
          ) {
            logger.warn(
              `Invalid or stale RPC head at provider ${index}, ledger ${sequence}, age ${age}s`
            );
            return;
          }
          return { index, ledger: sequence };
        } catch {
          // Errors may contain a provider URL with an API key.
          logger.warn(`RPC probe failed for provider ${index}`);
          return;
        }
      })
    );
    // Cross-check before applying cooldowns. The second-highest fresh head
    // bounds a lone outlier without giving one slow provider a veto over two
    // consistent providers.
    const fresh = heads
      .filter((head): head is Head => head !== undefined)
      .sort((a, b) => b.ledger - a.ledger);
    const now = performance.now();
    // Only the trusted primary gets an elapsed-time allowance. A lone backup
    // has a fixed lead over the last confirmed ledger, even after a long outage.
    const witness = fresh[1]?.ledger;
    const startingWithoutPeer =
      !this.reference && this.providers.length > 1 && witness === undefined;
    const expectedPrimary = this.reference
      ? this.reference.ledger + (now - this.reference.at) / PRIMARY_LEDGER_MS
      : this.providers.length === 1
        ? (heads[0]?.ledger ?? 0)
        : 0;
    const primaryLimit = Math.max(witness ?? 0, Math.floor(expectedPrimary)) + MAX_HEAD_LEAD;
    const backupLimit = Math.max(this.highWater, witness ?? 0) + MAX_HEAD_LEAD;
    const live = fresh.filter(({ index, ledger }) => {
      const ceiling = index === 0 ? primaryLimit : backupLimit;
      if (ledger < this.highWater || ledger > ceiling) {
        logger.warn(
          `Ignoring RPC ${index} ledger ${ledger} outside ${this.highWater} to ${ceiling}`
        );
        return false;
      }
      return true;
    });
    const ready = live.filter(({ index }) => this.providers[index].retryAfter <= Date.now());
    const [best] = ready.length ? ready : live;
    if (!best || startingWithoutPeer) {
      const reason = startingWithoutPeer
        ? 'No current RPC head can be verified. Startup with fallbacks requires two fresh providers'
        : 'No current RPC head on the configured Stellar network';
      if (!this.unavailable) void sendNotification(reason, NotificationLevel.HIGH);
      this.unavailable = true;
      throw new Error(reason);
    }
    if (this.unavailable || best.index !== this.lastIndex) {
      logger.warn(
        `Selected RPC ${best.index} at ledger ${best.ledger}, previous RPC ${this.lastIndex}, primary ledger ${heads[0]?.ledger ?? 'unavailable'}`
      );
    }
    this.unavailable = false;
    this.lastIndex = best.index;
    // A provisional lead must never block a returning primary or quorum,
    // or cause the bidder to skip a real ledger it has yet to process.
    const primary = live.find(({ index }) => index === 0);
    const confirmed = Math.max(primary?.ledger ?? 0, witness ?? 0);
    if (confirmed >= this.highWater) {
      this.highWater = Math.min(best.ledger, confirmed);
      this.reference = {
        ledger: Math.min(this.highWater, Math.max(witness ?? 0, expectedPrimary)),
        at: now,
      };
    }
    return { ...best, dispatchLedger: this.highWater, primaryLedger: heads[0]?.ledger };
  }
}
