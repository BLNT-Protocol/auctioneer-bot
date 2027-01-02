import { Auction, AuctionType, Pool, PoolOracle } from '@blnt-protocol/blnt-sdk';
import { Networks } from '@stellar/stellar-sdk';
import { FeeLimitError, inclusionBid, liquidationBudget } from '../src/liquidation_fees';
import { AuctioneerDatabase } from '../src/utils/db';
import { inMemoryAuctioneerDb, USDC, XLM } from './helpers/mocks';

describe('liquidation inclusion fee', () => {
  let db: AuctioneerDatabase;
  beforeEach(() => {
    db = inMemoryAuctioneerDb();
  });
  afterEach(() => db.close());
  const policy = {
    profitBps: 8500,
    maxInclusionFee: 3_500_000_000,
    maxTransactionFee: 3_510_000_000,
    maxAuctionFee: 3_600_000_000,
  };
  const auction = new Auction('borrower', AuctionType.Liquidation, {
    bid: new Map([[USDC, 100_0000000n]]),
    lot: new Map([[USDC, 220_0000000n]]),
    block: 800,
  });
  const fill = { block: 1000, percent: 100, lotValue: 220, bidValue: 100 };
  const units = (amount: bigint) => Number(amount) / 1e7;
  const pool = {
    reserves: new Map([[USDC, { toAssetFromBTokenFloat: units, toAssetFromDTokenFloat: units }]]),
  } as unknown as Pool;
  const now = Math.floor(Date.now() / 1000);
  const oracle = new PoolOracle(
    'oracle',
    new Map([
      [USDC, { price: 10000000n, timestamp: now }],
      [XLM, { price: 2500000n, timestamp: now }],
    ]),
    7,
    990
  );
  const quote = (planned = fill, spent = 0) =>
    liquidationBudget(policy, planned, auction, pool, oracle, db, Networks.PUBLIC, spent);

  it('offers the smaller of net profit share, inclusion cap, transaction and auction headroom', () => {
    const full = quote();
    // 480 XLM gross less 1% of the 880 XLM lot and a 0.1 XLM unwind allowance.
    expect(full.profit?.available).toBe(4_711_000_000);
    expect(inclusionBid(full, 120000)).toBe(3_500_000_000);
    expect(inclusionBid(full, 11_000_000)).toBe(3_499_000_000);
    expect(inclusionBid(quote(fill, 200_000_000), 120000)).toBe(3_399_880_000);
    expect(() => quote(fill, policy.maxAuctionFee)).toThrow(FeeLimitError);
  });

  it('deducts prior losses, unwind, slippage and simulated resources before rounding the share down', () => {
    const half = { ...fill, percent: 50, lotValue: 110, bidValue: 50 };
    const budget = liquidationBudget(
      { ...policy, unwindFeeReserve: 2_000_000, slippageBps: 50 },
      half,
      auction,
      pool,
      oracle,
      db,
      Networks.PUBLIC,
      10_000_000
    );
    // (240 - 2.2 - 0.2 - 1) XLM, then 85% of the remainder after resources.
    expect(budget.profit?.available).toBe(2_366_000_000);
    expect(inclusionBid(budget, 120001)).toBe(2_010_997_999);
    expect(() => inclusionBid({ ...budget, minInclusionFee: 3_450_000_001 }, 120001)).toThrow(
      FeeLimitError
    );
  });

  it('limits a partial fill to its scaled token amounts even if the original quote is higher', () => {
    const partial = quote({ ...fill, percent: 50, bidValue: 50 });
    expect(partial.profit?.available).toBe(2_355_000_000);
    expect(inclusionBid(partial, 0)).toBeLessThan(3_450_000_001);
  });

  it.each([0, 99, 100, 101, NaN, Infinity])(
    'rejects an invalid or uneconomic lot quote of %s',
    (lotValue) => {
      expect(() => quote({ ...fill, lotValue })).toThrow(FeeLimitError);
    }
  );

  it('never falls back to a fixed bid on a missing, stale, future or nonpositive price', () => {
    expect(() =>
      liquidationBudget(policy, fill, auction, pool, oracle, db, Networks.TESTNET, 0)
    ).toThrow(FeeLimitError);
    for (const asset_id of [USDC, XLM]) {
      for (const [price, timestamp] of [
        [1, now - 301],
        [1, now + 300],
        [0, now],
        [-1, now],
      ]) {
        db.setPriceEntries([{ asset_id, price, timestamp }]);
        expect(() => quote()).toThrow(FeeLimitError);
      }
      db.setPriceEntries([{ asset_id, price: 1, timestamp: now }]);
    }
  });
});
