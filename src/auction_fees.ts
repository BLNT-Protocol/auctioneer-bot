import {
  AuctionType,
  FixedMath,
  type Auction,
  type Pool,
  type PoolOracle,
} from '@blnt-protocol/blnt-sdk';
import { Asset } from '@stellar/stellar-sdk';
import type { AuctionFill } from './auction.js';
import type { AuctionFees } from './utils/config.js';
import type { AuctioneerDatabase } from './utils/db.js';
import { isHelperAuction } from './utils/auction_type.js';

export interface FeeBudget {
  inclusion: number;
  remaining: number;
  minInclusionFee?: number;
  profit?: { available: number; bps: number };
}

// Seconds.
export const DEFAULT_MAX_PRICE_AGE = 300;

export class FeeLimitError extends Error {}

// The percentage applies only after all other costs. Keep the multiplication
// exact even when the profit in stroops times 10,000 exceeds MAX_SAFE_INTEGER.
export function inclusionBid(budget: FeeBudget, resource: number): number {
  const { inclusion, remaining, profit, minInclusionFee = 100 } = budget;
  if (!Number.isSafeInteger(resource) || resource < 0)
    throw new FeeLimitError('Invalid resource fee');
  let bid = Math.min(inclusion, remaining - resource);
  if (profit) {
    const net = profit.available - resource;
    if (!Number.isSafeInteger(net) || net <= 0)
      throw new FeeLimitError('No profit after resources');
    bid = Math.min(bid, Number((BigInt(net) * BigInt(profit.bps)) / 10000n));
  }
  if (!Number.isSafeInteger(bid) || bid < minInclusionFee)
    throw new FeeLimitError(`Cannot afford the inclusion minimum of ${minInclusionFee} stroops`);
  return bid;
}

export function auctionBudget(
  policy: AuctionFees,
  fill: Omit<AuctionFill, 'requests'>,
  auction: Auction,
  pool: Pool,
  oracle: PoolOracle,
  db: AuctioneerDatabase,
  passphrase: string,
  spent: number,
  input?: { usdc: string; maxUsdcIn: bigint }
) {
  const atomic = isHelperAuction(auction.type);
  const maxUsdcIn = input?.maxUsdcIn;
  if (
    (!atomic && auction.type !== AuctionType.Liquidation) ||
    atomic !== (maxUsdcIn !== undefined) ||
    (maxUsdcIn !== undefined && (maxUsdcIn < 0n || maxUsdcIn > BigInt(Number.MAX_SAFE_INTEGER))) ||
    !Number.isFinite(fill.lotValue) ||
    !Number.isFinite(fill.bidValue) ||
    fill.bidValue < 0 ||
    !Number.isInteger(fill.percent) ||
    fill.percent < 1 ||
    fill.percent > 100 ||
    !Number.isSafeInteger(fill.block) ||
    fill.block < auction.data.block
  )
    throw new FeeLimitError('Invalid planned auction fill');
  const now = Math.floor(Date.now() / 1000);
  const maxPriceAge = policy.maxPriceAge ?? DEFAULT_MAX_PRICE_AGE;
  // A collector update must not give the same asset two prices within a quote.
  const prices = new Map<string, number>();
  const price = (asset: string) => {
    const known = prices.get(asset);
    if (known !== undefined) return known;
    const cached = db.getPriceEntry(asset);
    const timestamp = cached?.timestamp ?? oracle.prices.get(asset)?.timestamp;
    const value = cached?.price ?? oracle.getPriceFloat(asset);
    if (
      timestamp === undefined ||
      !Number.isSafeInteger(timestamp) ||
      timestamp > now ||
      now - timestamp > maxPriceAge ||
      value === undefined ||
      !Number.isFinite(value) ||
      value <= 0
    )
      throw new FeeLimitError(`Missing, stale or invalid price for ${asset}`);
    prices.set(asset, value);
    return value;
  };

  // Size against the planned percentage and ledger. Scaling the gross quote
  // linearly can overvalue a rounded-down lot or understate rounded-up debt.
  const [scaled] = auction.scale(fill.block, fill.percent);
  const sideValue = (side: 'lot' | 'bid') => {
    let total = 0;
    for (const [asset, amount] of scaled.data[side]) {
      const reserve = pool.reserves.get(asset);
      if (!reserve || amount < 0n) throw new FeeLimitError('Invalid auction reserve');
      // Atomic lots contain the underlying reserve assets, not bTokens.
      const units = atomic
        ? FixedMath.toFloat(amount, reserve.config.decimals)
        : side === 'lot'
          ? reserve.toAssetFromBTokenFloat(amount)
          : reserve.toAssetFromDTokenFloat(amount);
      total += units * price(asset);
    }
    return total;
  };
  const xlm = price(Asset.native().contractId(passphrase));
  const lot = Math.floor((Math.min(fill.lotValue, sideValue('lot')) / xlm) * 1e7);
  // The helper's actual USDC input bound includes swap and mint slippage.
  // Its bid asset may be BLNT or a Comet LP, neither of which needs a reserve.
  const cost = input
    ? Math.max(fill.bidValue, Number(input.maxUsdcIn) / 1e7) * Math.max(1, price(input.usdc))
    : Math.max(fill.bidValue, sideValue('bid'));
  const bid = Math.ceil((cost / xlm) * 1e7);
  if (
    !Number.isSafeInteger(lot) ||
    !Number.isSafeInteger(bid) ||
    lot <= bid ||
    bid < 0 ||
    !Number.isSafeInteger(spent) ||
    spent < 0
  )
    throw new FeeLimitError('Invalid or unprofitable auction quote');

  const slippage = Number((BigInt(lot) * BigInt(policy.slippageBps ?? 100) + 9999n) / 10000n);
  const available = lot - bid - slippage - (policy.unwindFeeReserve ?? 1_000_000) - spent;
  const auctionRemaining = (policy.maxAuctionFee ?? policy.maxTransactionFee) - spent;
  const budget = {
    inclusion: policy.maxInclusionFee,
    remaining: Math.min(policy.maxTransactionFee, auctionRemaining, available),
    minInclusionFee: policy.minInclusionFee,
    profit: { available, bps: policy.profitBps },
  };
  // Skip even the first simulation if the minimum is already unaffordable.
  inclusionBid(budget, 0);
  return budget;
}
