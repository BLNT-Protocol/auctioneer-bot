import type { Auction, PoolOracle } from '@blnt-protocol/blnt-sdk';
import { Asset } from '@stellar/stellar-sdk';
import type { LiquidationFees } from './utils/config.js';
import type { AuctioneerDatabase } from './utils/db.js';

export interface FeeBudget {
  inclusion: number;
  remaining: number;
  minInclusionFee?: number;
  maxInclusionFee?: number;
}

export class FeeLimitError extends Error {}

// The quote already reflects the planned fill percentage. Use the same price
// sources as calculateAuctionValue, and only pay a premium on recent data.
export function liquidationBudget(
  policy: LiquidationFees,
  baseFee: number,
  profit: number,
  auction: Auction,
  oracle: PoolOracle,
  db: AuctioneerDatabase,
  passphrase: string
): FeeBudget {
  const now = Math.floor(Date.now() / 1000);
  const price = (asset: string) => {
    const cached = db.getPriceEntry(asset);
    const timestamp = cached?.timestamp ?? oracle.prices.get(asset)?.timestamp;
    const value = cached?.price ?? oracle.getPriceFloat(asset);
    if (
      timestamp === undefined ||
      !Number.isFinite(timestamp) ||
      timestamp > now ||
      now - timestamp > 300 ||
      value === undefined ||
      !Number.isFinite(value) ||
      value <= 0
    )
      return undefined;
    return value;
  };
  const xlm = price(Asset.native().contractId(passphrase));
  const assets = new Set([...auction.data.bid.keys(), ...auction.data.lot.keys()]);
  const fresh = xlm !== undefined && [...assets].every((asset) => price(asset) !== undefined);
  const premium =
    fresh && Number.isFinite(profit) && profit > 0
      ? Math.floor((profit / xlm) * policy.profitBps * 1000)
      : 0;
  return {
    inclusion: Math.min(
      policy.maxInclusionFee,
      Math.max(policy.minInclusionFee ?? 100, baseFee, premium)
    ),
    remaining: policy.maxTransactionFee,
    minInclusionFee: policy.minInclusionFee,
    maxInclusionFee: policy.maxInclusionFee,
  };
}
