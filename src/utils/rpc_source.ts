import type { Network } from '@blnt-protocol/blnt-sdk';
import { rpc, type xdr } from '@stellar/stellar-sdk';
import { APP_CONFIG } from './config.js';
import { logger } from './logger.js';
import { NotificationLevel, sendNotification } from './notifier.js';

// Each process has its own copy. Only the endpoint index crosses the IPC boundary.
// Helpers take a snapshot at construction so a switch never splits a signing attempt.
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
  server: rpc.Server;
}

export class RpcSource {
  private readonly providers = [APP_CONFIG.rpcURL, ...(APP_CONFIG.fallbackRpcURLs ?? [])].map(
    (url, index) => ({
      index,
      probe: new rpc.Server(url, { ...rpcOptions, timeout: 1500 }),
      server: new rpc.Server(url, rpcOptions),
      verified: false,
      retryAfter: 0,
    })
  );
  private highWater = 0;
  private lastIndex = 0;
  private unavailable = false;

  // An endpoint can report a current head but fail to serve the event range.
  temporarilyAvoid(index: number): void {
    if (this.providers.length > 1) this.providers[index].retryAfter = Date.now() + 10000;
  }

  async select(): Promise<Head> {
    const heads = await Promise.all(
      this.providers.map(async (provider): Promise<Head | undefined> => {
        const { index, probe, server } = provider;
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
            !Number.isFinite(age) ||
            Math.abs(age) > 30 ||
            sequence < this.highWater
          ) {
            logger.warn(
              `RPC lag or clock skew at provider ${index}, ledger ${sequence}, age ${age}s`
            );
            return;
          }
          return { index, ledger: sequence, server };
        } catch {
          // Errors may contain a provider URL with an API key.
          logger.warn(`RPC probe failed for provider ${index}`);
          return;
        }
      })
    );
    const live = heads.filter((head): head is Head => head !== undefined);
    const ready = live.filter(({ index }) => this.providers[index].retryAfter <= Date.now());
    const [best] = (ready.length ? ready : live).sort((a, b) => b.ledger - a.ledger);
    if (!best) {
      const reason = 'No current RPC head on the configured Stellar network';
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
    this.highWater = best.ledger;
    return best;
  }
}
