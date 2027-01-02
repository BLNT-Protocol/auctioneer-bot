import { Auction, AuctionType, PoolOracle } from '@blnt-protocol/blnt-sdk';
import { Networks } from '@stellar/stellar-sdk';
import { liquidationBudget } from '../src/liquidation_fees';
import { inMemoryAuctioneerDb, USDC, XLM } from './helpers/mocks';

describe('liquidation inclusion fee', () => {
  const db = inMemoryAuctioneerDb();
  afterAll(() => db.close());
  const policy = { profitBps: 50, maxInclusionFee: 500000, maxTransactionFee: 600000 };
  const auction = new Auction('borrower', AuctionType.Liquidation, {
    bid: new Map([[USDC, 10n]]),
    lot: new Map([[USDC, 20n]]),
    block: 800,
  });
  const now = Math.floor(Date.now() / 1000);
  const oracle = new PoolOracle(
    'oracle',
    new Map([
      [USDC, { price: 10000000n, timestamp: now }],
      [XLM, { price: 2000000n, timestamp: now }],
    ]),
    7,
    990
  );
  const quote = (profit: number) =>
    liquidationBudget(policy, 5000, profit, auction, oracle, db, Networks.PUBLIC);

  it('converts the quoted profit share into stroops and clamps both small and large fills', () => {
    expect(quote(1)).toEqual({ inclusion: 250000, remaining: 600000, maxInclusionFee: 500000 });
    expect(quote(3).inclusion).toBe(500000);
    expect(quote(0.0001).inclusion).toBe(5000);
    expect(quote(-1).inclusion).toBe(5000);
    expect(quote(NaN).inclusion).toBe(5000);
    expect(
      liquidationBudget(policy, 700000, 0, auction, oracle, db, Networks.PUBLIC).inclusion
    ).toBe(500000);
  });

  it('keeps the configured minimum when XLM is unavailable and raises the bid for a valuable fill', () => {
    const fees = { ...policy, minInclusionFee: 25001 };
    expect(liquidationBudget(fees, 5000, 1, auction, oracle, db, Networks.TESTNET).inclusion).toBe(
      25001
    );
    expect(liquidationBudget(fees, 5000, 1, auction, oracle, db, Networks.PUBLIC).inclusion).toBe(
      250000
    );
  });

  it('disables the profit premium when XLM or a quote input has no reliable price', () => {
    expect(
      liquidationBudget(policy, 5000, 1, auction, oracle, db, Networks.TESTNET).inclusion
    ).toBe(5000);
    db.setPriceEntries([{ asset_id: XLM, price: 0, timestamp: now }]);
    expect(quote(1).inclusion).toBe(5000);
    db.setPriceEntries([{ asset_id: XLM, price: 0.5, timestamp: now }]);
    expect(quote(1).inclusion).toBe(100000);
    db.setPriceEntries([{ asset_id: USDC, price: 1, timestamp: now - 301 }]);
    expect(quote(1).inclusion).toBe(5000);
  });
});
