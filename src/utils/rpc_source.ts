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
  // Only the primary can attest to event coverage. It can be behind the
  // observation head even when it has made progress since the last poll.
  primaryLedger: number | undefined;
}

// Allow ordinary differences in ingestion time without letting one provider
// move the collector arbitrarily far ahead of its peers.
const MAX_HEAD_LEAD = 8;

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
    // Keep a slower peer as a witness while it can still corroborate the
    // previous selection. Otherwise allow one ledger per elapsed second.
    let reference = fresh[1]?.ledger;
    if (this.reference && (reference === undefined || reference + MAX_HEAD_LEAD < this.highWater)) {
      reference = this.reference.ledger + (now - this.reference.at) / 1000;
    } else if (!this.reference && this.providers.length === 1) {
      reference = fresh[0]?.ledger;
    }
    const ceiling = reference === undefined ? 0 : Math.floor(reference) + MAX_HEAD_LEAD;
    const live = fresh.filter(({ index, ledger }) => {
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
    if (!best || reference === undefined) {
      const reason =
        reference === undefined && this.providers.length > 1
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
    // Don't bank unused time after a long outage or replenish the margin
    // just because a solo provider reported a higher sequence.
    this.reference = { ledger: Math.min(best.ledger, reference), at: now };
    this.highWater = best.ledger;
    return { ...best, primaryLedger: heads[0]?.ledger };
  }
}
