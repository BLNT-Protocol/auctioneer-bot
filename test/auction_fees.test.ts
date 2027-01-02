import { Auction, AuctionType, Pool, PoolOracle } from '@blnt-protocol/blnt-sdk';
import { Networks } from '@stellar/stellar-sdk';
import { FeeLimitError, inclusionBid, auctionBudget } from '../src/auction_fees';
import { AuctioneerDatabase } from '../src/utils/db';
import { inMemoryAuctioneerDb, USDC, XLM } from './helpers/mocks';

describe('auction inclusion fee', () => {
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
    auctionBudget(policy, planned, auction, pool, oracle, db, Networks.PUBLIC, spent);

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
    const budget = auctionBudget(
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

  it.each([AuctionType.Interest, AuctionType.ProtocolFee])(
    'prices the raw reserve lot and worst USDC spend for type %i',
    (type) => {
      const atomic = new Auction('backstop', type, {
        block: 800,
        bid: new Map([['non-reserve', 12345n]]),
        lot: new Map([[USDC, 220_000001n]]),
      });
      const reserves = {
        reserves: new Map([[USDC, { config: { decimals: 6 } }]]),
      } as unknown as Pool;
      const planned = { ...fill, percent: 50, bidValue: 50 };
      const budget = (cap?: bigint) =>
        auctionBudget(
          policy,
          planned,
          atomic,
          reserves,
          oracle,
          db,
          Networks.PUBLIC,
          10_000_000,
          cap === undefined ? undefined : { usdc: USDC, maxUsdcIn: cap }
        );
      // 110 USDC after rounding the half lot down, less 60 USDC input,
      // 1.1 USDC slippage, 0.1 XLM for the claim and 1 XLM already charged.
      expect(budget(60_0000000n).profit.available).toBe(1_945_000_000);
      expect(inclusionBid(budget(60_0000000n), 200000)).toBe(1_653_080_000);
      expect(budget(40_0000000n).profit.available).toBe(2_345_000_000);
      for (const invalid of [undefined, -1n, 110_0000000n, 2n ** 54n])
        expect(() => budget(invalid)).toThrow(FeeLimitError);
    }
  );

  it.each([0, 99, 100, 101, NaN, Infinity])(
    'rejects an invalid or uneconomic lot quote of %s',
    (lotValue) => {
      expect(() => quote({ ...fill, lotValue })).toThrow(FeeLimitError);
    }
  );

  it('never falls back to a fixed bid on a missing, stale, future or nonpositive price', () => {
    expect(() =>
      auctionBudget(policy, fill, auction, pool, oracle, db, Networks.TESTNET, 0)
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

  it('applies the configured price age limit to cached and oracle prices', () => {
    jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
    try {
      const aged = (age: number, maxPriceAge?: number, source: 'db' | 'oracle' = 'db') => {
        const timestamp = now - age;
        const prices = new PoolOracle(
          'oracle',
          new Map([
            [USDC, { price: 10000000n, timestamp }],
            [XLM, { price: 2500000n, timestamp }],
          ]),
          7,
          990
        );
        const cache = {
          getPriceEntry: (asset_id: string) =>
            source === 'db' ? { asset_id, price: 1, timestamp } : undefined,
        } as unknown as AuctioneerDatabase;
        return () =>
          auctionBudget(
            { ...policy, maxPriceAge },
            fill,
            auction,
            pool,
            prices,
            cache,
            Networks.PUBLIC,
            0
          );
      };
      for (const source of ['db', 'oracle'] as const) {
        expect(aged(300, undefined, source)).not.toThrow();
        expect(aged(301, undefined, source)).toThrow(FeeLimitError);
        expect(aged(600, 600, source)).not.toThrow();
        expect(aged(601, 600, source)).toThrow(FeeLimitError);
        expect(aged(61, 60, source)).toThrow(FeeLimitError);
        expect(aged(-1, 600, source)).toThrow(FeeLimitError);
      }
    } finally {
      jest.restoreAllMocks();
    }
  });
});
