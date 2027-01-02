import {
  Auction,
  AuctionType,
  FixedMath,
  PoolUser,
  Positions,
  PositionsEstimate,
  Request,
  RequestType,
} from '@blnt-protocol/blnt-sdk';
import { Keypair, xdr } from '@stellar/stellar-sdk';
import { calculateAuctionFill, calculateAuctionValue } from '../src/auction.js';
import { valueTierTokenBid, valueTierTokenLot } from '../src/bid_token.js';
import { getFillerAvailableBalances, getFillerProfitPct } from '../src/filler.js';
import { planAtomicBid } from '../src/utils/auction_filler.js';
import { APP_CONFIG, PoolConfig } from '../src/utils/config.js';
import { AuctioneerDatabase } from '../src/utils/db.js';
import { SorobanHelper } from '../src/utils/soroban_helper.js';
import {
  AQUA,
  BACKSTOP,
  EURC,
  inMemoryAuctioneerDb,
  MOCK_LEDGER,
  MOCK_TIMESTAMP,
  mockPool,
  mockPoolOracle,
  TIER_TOKEN,
  USDC,
  XLM,
} from './helpers/mocks.js';
import { expectRelApproxEqual } from './helpers/utils.js';

jest.mock('../src/utils/soroban_helper.js');
jest.mock('../src/filler.js');
jest.mock('../src/bid_token.js', () => ({
  ...jest.requireActual('../src/bid_token.js'),
  valueTierTokenBid: jest.fn(),
  valueTierTokenLot: jest.fn(),
}));
jest.mock('../src/utils/auction_filler.js');
jest.mock('../src/utils/config.js', () => {
  return {
    APP_CONFIG: {
      rpcURL: 'http://localhost:8000/rpc',
      networkPassphrase: 'Public Global Stellar Network ; September 2015',
      poolAddress: 'CBP7NO6F7FRDHSOFQBT2L2UWYIZ2PU76JKVRYAQTG3KZSQLYAOKIF2WB',
      backstopAddress: 'CAHCUKBPTW5DR5RNXOHCTJD5U76A6EEZXYZAQFRQEEQRXQ3CRUZ6Z3MO',
      usdcAddress: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
      usdcAsset: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      slippage: 0.01,
      minInterestValue: 20,
      fillerKeypair: Keypair.random(),
    },
  };
});

describe('auctions', () => {
  let poolConfig: PoolConfig;
  const mockedSorobanHelper = new SorobanHelper() as jest.Mocked<SorobanHelper>;
  let db: AuctioneerDatabase;
  let positionEstimate: PositionsEstimate;

  const mockedGetFilledAvailableBalances = getFillerAvailableBalances as jest.MockedFunction<
    typeof getFillerAvailableBalances
  >;
  const mockedGetFillerProfitPct = getFillerProfitPct as jest.MockedFunction<
    typeof getFillerProfitPct
  >;
  const mockedValueTierTokenBid = valueTierTokenBid as jest.MockedFunction<
    typeof valueTierTokenBid
  >;
  const mockedValueTierTokenLot = valueTierTokenLot as jest.MockedFunction<
    typeof valueTierTokenLot
  >;

  const mockedPlanAtomicBid = planAtomicBid as jest.MockedFunction<typeof planAtomicBid>;

  beforeEach(() => {
    jest.resetAllMocks();
    db = inMemoryAuctioneerDb();
    poolConfig = {
      defaultProfitPct: 0.1,
      poolAddress: mockPool.id,
      primaryAsset: USDC,
      minPrimaryCollateral: 100n,
      minHealthFactor: 1.2,
      forceFill: true,
      supportedBid: [],
      supportedLot: [],
    };
    positionEstimate = {
      totalBorrowed: 0,
      totalSupplied: 0,
      // only effective numbers used
      totalEffectiveLiabilities: 0,
      totalEffectiveCollateral: 4750,
      borrowCap: 0,
      borrowLimit: 0,
      netApy: 0,
      supplyApy: 0,
      borrowApy: 0,
    };
    mockPool.metadata.status = 1; // active
    mockedSorobanHelper.loadPool.mockResolvedValue(mockPool);
    mockedSorobanHelper.loadPoolOracle.mockResolvedValue(mockPoolOracle);
    mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
      estimate: positionEstimate,
      user: {} as PoolUser,
    });
    mockedValueTierTokenLot.mockImplementation(async (_token: string, amount: bigint) => {
      // 0.50 USDC out per tier token sold
      return FixedMath.toFloat(amount, 7) * 0.5;
    });
    mockedValueTierTokenBid.mockImplementation(async (_token: string, amount: bigint) => {
      // 0.55 USDC in per tier token acquired
      return FixedMath.toFloat(amount, 7) * 0.55;
    });
  });

  describe('calcAuctionFill', () => {
    // *** Interest Auctions ***
    it('calcs fill for interest auction happy path', async () => {
      let nextLedger = MOCK_LEDGER + 1;
      let auction = new Auction(BACKSTOP, AuctionType.Interest, {
        lot: new Map<string, bigint>([
          [XLM, FixedMath.toFixed(120)],
          [USDC, FixedMath.toFixed(210)],
          [EURC, FixedMath.toFixed(34)],
          [AQUA, FixedMath.toFixed(2500)],
        ]),
        bid: new Map<string, bigint>([[TIER_TOKEN, FixedMath.toFixed(728.01456)]]),
        block: MOCK_LEDGER,
      });

      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([[USDC, FixedMath.toFixed(1000)]])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 8,
          address: BACKSTOP,
          amount: 100n,
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 283);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 260.5722, 0.005);
      expectRelApproxEqual(fill.bidValue, 234.2387, 0.005);

      expect(mockedGetFilledAvailableBalances).toHaveBeenCalledWith(
        [USDC, TIER_TOKEN],
        mockedSorobanHelper
      );
    });

    it('delays an interest fill until USDC covers the buffered simulation bid', async () => {
      let nextLedger = MOCK_LEDGER + 1;
      let auction = new Auction(BACKSTOP, AuctionType.Interest, {
        lot: new Map<string, bigint>([
          [XLM, FixedMath.toFixed(120)],
          [USDC, FixedMath.toFixed(210)],
          [EURC, FixedMath.toFixed(34)],
          [AQUA, FixedMath.toFixed(2500)],
        ]),
        bid: new Map<string, bigint>([[TIER_TOKEN, FixedMath.toFixed(728.01456)]]),
        block: MOCK_LEDGER,
      });

      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([[USDC, FixedMath.toFixed(200)]])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 8,
          address: BACKSTOP,
          amount: 100n,
        },
      ];
      // With no tier tokens held, the buffered purchase including slippage costs
      // 200.38 USDC at age 302 and 198.36 USDC at age 303.
      expect(fill.block).toEqual(MOCK_LEDGER + 303);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 260.5722, 0.005);
      expectRelApproxEqual(fill.bidValue, 194.1979, 0.005);
    });

    it('calcs fill for interest auction and delays tell block 400 if no usdc', async () => {
      let nextLedger = MOCK_LEDGER + 1;
      let auction = new Auction(BACKSTOP, AuctionType.Interest, {
        lot: new Map<string, bigint>([
          [XLM, FixedMath.toFixed(120)],
          [USDC, FixedMath.toFixed(210)],
          [EURC, FixedMath.toFixed(34)],
          [AQUA, FixedMath.toFixed(2500)],
        ]),
        bid: new Map<string, bigint>([[TIER_TOKEN, FixedMath.toFixed(728.01456)]]),
        block: MOCK_LEDGER,
      });

      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([[USDC, FixedMath.toFixed(0)]])
      );

      poolConfig.forceFill = true;
      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 8,
          address: BACKSTOP,
          amount: 100n,
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 400);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 260.5722, 0.005);
      expect(fill.bidValue).toEqual(0);

      expect(mockedGetFilledAvailableBalances).toHaveBeenCalledWith(
        [USDC, TIER_TOKEN],
        mockedSorobanHelper
      );
    });

    describe('interest auction with held bid tokens', () => {
      // without a balance limit, the fill is planned 283 ledgers in, where 58.5% of the bid is due
      const FULL_BID = FixedMath.toFixed(728.01456);
      const BID_AT_283 = (FULL_BID * 117n) / 200n;
      // the bid is due one ledger earlier in simulation, plus the 0.1% buffer when preparing the bid
      const BID_WITH_BUFFER = (((FULL_BID * 118n) / 200n) * 1001n) / 1000n + 1n;

      const calcFill = async (
        balances: [string, bigint][],
        bidToken: string = TIER_TOKEN,
        nextAge = 1,
        fullBid = FULL_BID
      ) => {
        const auction = new Auction(BACKSTOP, AuctionType.Interest, {
          lot: new Map<string, bigint>([
            [XLM, FixedMath.toFixed(120)],
            [USDC, FixedMath.toFixed(210)],
            [EURC, FixedMath.toFixed(34)],
            [AQUA, FixedMath.toFixed(2500)],
          ]),
          bid: new Map<string, bigint>([[bidToken, fullBid]]),
          block: MOCK_LEDGER,
        });
        mockedGetFillerProfitPct.mockReturnValue(0.1);
        mockedGetFilledAvailableBalances.mockResolvedValue(new Map(balances));
        const fill = await calculateAuctionFill(
          poolConfig,
          auction,
          MOCK_LEDGER + nextAge,
          mockedSorobanHelper,
          db
        );
        return fill.block - MOCK_LEDGER;
      };

      afterEach(() => {
        delete APP_CONFIG.auctionFillerAddress;
      });

      it('returns the cost quoted for the full bid', async () => {
        mockedValueTierTokenBid.mockResolvedValue(100);
        mockedGetFillerProfitPct.mockReturnValue(0.1);
        mockedGetFilledAvailableBalances.mockResolvedValue(
          new Map([[USDC, FixedMath.toFixed(1000)]])
        );
        const auction = new Auction(BACKSTOP, AuctionType.Interest, {
          lot: new Map<string, bigint>([[USDC, FixedMath.toFixed(210)]]),
          bid: new Map<string, bigint>([[TIER_TOKEN, FULL_BID]]),
          block: MOCK_LEDGER,
        });
        const fill = await calculateAuctionFill(
          poolConfig,
          auction,
          MOCK_LEDGER + 300,
          mockedSorobanHelper,
          db
        );
        // the bid has decayed by half at the fill block, but the quote is for the full bid
        expect(fill.block).toEqual(MOCK_LEDGER + 300);
        expect(fill.bidValue).toBeCloseTo(50);
        expect(fill.fullBidValue).toEqual(100);
      });

      it('keeps a profitable early fill after preparation spends the remaining USDC', async () => {
        mockedValueTierTokenBid.mockResolvedValue(100);
        const target = await calcFill([[USDC, FixedMath.toFixed(1000)]]);
        expect(target).toBeLessThan(200);
        const prepared = FULL_BID + FULL_BID / 1000n + 1n;
        const balances: [string, bigint][] = [
          [USDC, 0n],
          [TIER_TOKEN, prepared],
        ];
        expect(await calcFill(balances)).toBe(target);
        expect(await calcFill(balances, TIER_TOKEN, target)).toBe(target);
        expect(await calcFill([[TIER_TOKEN, prepared - 1n]])).toBeGreaterThan(target);
      });

      it.each([200, 201, 202, 283])(
        'uses the exact buffered simulation bid for a fill at age %i',
        async (age) => {
          mockedValueTierTokenBid.mockResolvedValue(100);
          // An odd base amount exercises the pool's upward rounding on the declining bid.
          const fullBid = FULL_BID + 1n;
          const numerator = BigInt(Math.min(200, 401 - age));
          const simulationBid = (fullBid * numerator + 199n) / 200n;
          const required = simulationBid + simulationBid / 1000n + 1n;
          const plan = (held: bigint) => calcFill([[TIER_TOKEN, held]], TIER_TOKEN, age, fullBid);
          expect(await plan(required)).toBe(age);
          expect(await plan(required - 1n)).toBeGreaterThan(age);
        }
      );

      it('does not delay without USDC if the held tokens cover the bid', async () => {
        expect(
          await calcFill([
            [USDC, 0n],
            [TIER_TOKEN, FULL_BID],
          ])
        ).toEqual(283);
        // the full bid is not needed, only what is due at the fill block
        expect(
          await calcFill([
            [USDC, 0n],
            [TIER_TOKEN, (FULL_BID * 60n) / 100n],
          ])
        ).toEqual(283);
        expect(mockedGetFilledAvailableBalances).toHaveBeenCalledWith(
          [USDC, TIER_TOKEN],
          mockedSorobanHelper
        );
      });

      it('delays if held tokens only cover the bid at the fill ledger and not in simulation', async () => {
        expect(
          await calcFill([
            [USDC, 0n],
            [TIER_TOKEN, BID_AT_283],
          ])
        ).toEqual(285);
        expect(
          await calcFill([
            [USDC, 0n],
            [TIER_TOKEN, BID_WITH_BUFFER - FixedMath.toFixed(1)],
          ])
        ).toEqual(284);
        expect(
          await calcFill([
            [USDC, 0n],
            [TIER_TOKEN, BID_WITH_BUFFER + FixedMath.toFixed(1)],
          ])
        ).toEqual(283);
      });

      it('delays until held tokens cover the bid if there is no USDC', async () => {
        // 30% of the full bid is due 340 ledgers in, plus the margin for simulation
        const delay = await calcFill([
          [USDC, 0n],
          [TIER_TOKEN, (FULL_BID * 30n) / 100n],
        ]);
        expect(delay).toBeGreaterThan(340);
        expect(delay).toBeLessThanOrEqual(343);
      });

      it('only requires USDC for the part of the bid that is not held', async () => {
        const held: [string, bigint] = [TIER_TOKEN, (FULL_BID * 30n) / 100n];
        // ~29.1% of the full bid of ~$400.41 has to be bought, with 1% slippage
        expect(await calcFill([[USDC, FixedMath.toFixed(119)], held])).toEqual(283);
        expect(await calcFill([[USDC, FixedMath.toFixed(110)], held])).toBeGreaterThan(283);
        // the same USDC is not enough on its own
        expect(await calcFill([[USDC, FixedMath.toFixed(119)]])).toBeGreaterThan(320);
      });

      it('does not count a USDC bid balance twice', async () => {
        // $200 covers 49.5% of the ~$400 bid, after slippage
        const delay = await calcFill([[USDC, FixedMath.toFixed(200)]], USDC);
        expect(delay).toEqual(283 + 19);
      });

      it('ignores held tokens when the atomic auction filler is used', async () => {
        APP_CONFIG.auctionFillerAddress = BACKSTOP;
        mockedPlanAtomicBid.mockResolvedValue({ maxUsdcIn: FixedMath.toFixed(400.408) } as any);
        expect(
          await calcFill([
            [USDC, 0n],
            [TIER_TOKEN, FULL_BID],
          ])
        ).toEqual(400);
        expect(mockedGetFilledAvailableBalances).toHaveBeenCalledWith([USDC], mockedSorobanHelper);
      });
    });

    it('calcs fill for interest auction at next ledger if past target block', async () => {
      let nextLedger = MOCK_LEDGER + 290;
      let auction = new Auction(BACKSTOP, AuctionType.Interest, {
        lot: new Map<string, bigint>([
          [XLM, FixedMath.toFixed(120)],
          [USDC, FixedMath.toFixed(210)],
          [EURC, FixedMath.toFixed(34)],
          [AQUA, FixedMath.toFixed(2500)],
        ]),
        bid: new Map<string, bigint>([[TIER_TOKEN, FixedMath.toFixed(728.01456)]]),
        block: MOCK_LEDGER,
      });

      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([[USDC, FixedMath.toFixed(1000)]])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 8,
          address: BACKSTOP,
          amount: 100n,
        },
      ];
      expect(fill.block).toEqual(nextLedger);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 260.5722, 0.005);
      expectRelApproxEqual(fill.bidValue, 220.2244, 0.005);
    });

    it('calcs fill for interest auction uses db prices when possible', async () => {
      let nextLedger = MOCK_LEDGER + 1;
      let auction = new Auction(BACKSTOP, AuctionType.Interest, {
        lot: new Map<string, bigint>([
          [XLM, FixedMath.toFixed(120)],
          [USDC, FixedMath.toFixed(210)],
          [EURC, FixedMath.toFixed(34)],
          [AQUA, FixedMath.toFixed(2500)],
        ]),
        bid: new Map<string, bigint>([[TIER_TOKEN, FixedMath.toFixed(728.01456)]]),
        block: MOCK_LEDGER,
      });

      db.setPriceEntries([
        {
          asset_id: XLM,
          price: 0.3,
          timestamp: MOCK_TIMESTAMP - 100,
        },
      ]);

      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([[USDC, FixedMath.toFixed(1000)]])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 8,
          address: BACKSTOP,
          amount: 100n,
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 273);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 284.6922, 0.005);
      expectRelApproxEqual(fill.bidValue, 254.2590851, 0.005);
    });

    it('calcs fill for interest auction respects force fill setting', async () => {
      let nextLedger = MOCK_LEDGER + 1;
      let auction = new Auction(BACKSTOP, AuctionType.Interest, {
        lot: new Map<string, bigint>([
          [XLM, FixedMath.toFixed(120)],
          [USDC, FixedMath.toFixed(210)],
          [EURC, FixedMath.toFixed(34)],
          [AQUA, FixedMath.toFixed(2500)],
        ]),
        bid: new Map<string, bigint>([[TIER_TOKEN, FixedMath.toFixed(2500)]]),
        block: MOCK_LEDGER,
      });

      mockedGetFillerProfitPct.mockReturnValue(0.2);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([[USDC, FixedMath.toFixed(1000)]])
      );

      poolConfig.forceFill = true;
      let fill_force = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      poolConfig.forceFill = false;
      let fill_no_force = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 8,
          address: BACKSTOP,
          amount: 100n,
        },
      ];
      expect(fill_force.block).toEqual(MOCK_LEDGER + 350);
      expect(fill_force.percent).toEqual(100);
      expect(fill_force.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill_force.lotValue, 260.5722, 0.005);
      expectRelApproxEqual(fill_force.bidValue, 343.75, 0.005);

      expect(fill_no_force.block).toEqual(MOCK_LEDGER + 370);
      expect(fill_no_force.percent).toEqual(100);
      expect(fill_no_force.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill_no_force.lotValue, 260.5722, 0.005);
      expectRelApproxEqual(fill_no_force.bidValue, 206.25, 0.005);
    });

    // *** Liquidation Auctions ***

    it('covers the simulation bid on the declining curve, caps the debit and skips a zero bid', async () => {
      const auction = new Auction(Keypair.random().publicKey(), AuctionType.Liquidation, {
        lot: new Map([[EURC, 100_0000000n]]),
        bid: new Map([[USDC, 100_0000000n]]),
        block: MOCK_LEDGER,
      });
      mockedGetFillerProfitPct.mockReturnValue(0);
      const quote = (age: number, balance: bigint) => {
        mockedGetFilledAvailableBalances.mockResolvedValue(new Map([[USDC, balance]]));
        return calculateAuctionFill(
          poolConfig,
          auction,
          MOCK_LEDGER + age,
          mockedSorobanHelper,
          db
        );
      };
      const fill = await quote(300, 200_0000000n);
      const simulatedDebt = mockPool.reserves.get(USDC)!.toAssetFromDToken(50_5000000n);
      expect(fill.requests[1]).toEqual({
        request_type: RequestType.Repay,
        address: USDC,
        amount: simulatedDebt + 100n,
      });
      expect((await quote(300, 1_0000000n)).requests[1].amount).toBe(1_0000000n);
      const reserve = mockPool.reserves.get(USDC)!;
      const debt = new Map([[reserve.config.index, 1_0000000n]]);
      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        estimate: positionEstimate,
        user: new PoolUser('filler', new Positions(debt, new Map(), new Map()), new Map()),
      });
      expect((await quote(300, 200_0000000n)).requests[1].amount).toBe(
        reserve.toAssetFromDToken(50_0000000n) + 100n
      );
      expect((await quote(400, 200_0000000n)).requests).toEqual([
        {
          request_type: RequestType.FillUserLiquidationAuction,
          address: auction.user,
          amount: 100n,
        },
      ]);
    });

    it('calcs fill for liquidation auction', async () => {
      let user = Keypair.random().publicKey();
      let nextLedger = MOCK_LEDGER + 1;
      let auction = new Auction(user, AuctionType.Liquidation, {
        lot: new Map<string, bigint>([
          [USDC, FixedMath.toFixed(15.93)],
          [EURC, FixedMath.toFixed(16.211)],
        ]),
        bid: new Map<string, bigint>([[XLM, FixedMath.toFixed(300.21)]]),
        block: MOCK_LEDGER,
      });
      positionEstimate.totalEffectiveLiabilities = 0;
      positionEstimate.totalEffectiveCollateral = 1000;

      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        user: {} as PoolUser,
        estimate: positionEstimate,
      });
      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([[USDC, FixedMath.toFixed(100)]])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 6,
          address: user,
          amount: 100n,
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 194);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 32.8213, 0.005);
      expectRelApproxEqual(fill.bidValue, 29.73769976, 0.005);

      expect(mockedGetFilledAvailableBalances).toHaveBeenCalledWith(
        [USDC, EURC, XLM],
        mockedSorobanHelper
      );
    });

    it('calcs fill for liquidation auction and repays incoming liabilities and withdraws 0 CF collateral', async () => {
      let user = Keypair.random().publicKey();
      let nextLedger = MOCK_LEDGER + 1;
      let auction = new Auction(user, AuctionType.Liquidation, {
        lot: new Map<string, bigint>([
          [USDC, FixedMath.toFixed(15.93)],
          [EURC, FixedMath.toFixed(16.211)],
          [AQUA, FixedMath.toFixed(750)],
        ]),
        bid: new Map<string, bigint>([[XLM, FixedMath.toFixed(300.21)]]),
        block: MOCK_LEDGER,
      });
      positionEstimate.totalEffectiveLiabilities = 0;
      positionEstimate.totalEffectiveCollateral = 1000;

      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        user: {} as PoolUser,
        estimate: positionEstimate,
      });
      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([
          [USDC, FixedMath.toFixed(100)],
          [XLM, FixedMath.toFixed(500)],
        ])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 6,
          address: user,
          amount: 100n,
        },
        {
          request_type: 5,
          address: XLM,
          amount: 3003808157n,
        },
        {
          request_type: 3,
          address: AQUA,
          amount: BigInt('9223372036854775807'),
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 191);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 32.7722, 0.005);
      expectRelApproxEqual(fill.bidValue, 29.73769976, 0.005);
    });

    it('calcs fill for liquidation auction no existing positions and repays incoming liabilities and withdraws 0 CF collateral', async () => {
      let user = Keypair.random().publicKey();
      let nextLedger = MOCK_LEDGER + 1;
      let auction = new Auction(user, AuctionType.Liquidation, {
        lot: new Map<string, bigint>([
          [USDC, FixedMath.toFixed(15.93)],
          [EURC, FixedMath.toFixed(16.211)],
          [AQUA, FixedMath.toFixed(750)],
        ]),
        bid: new Map<string, bigint>([[XLM, FixedMath.toFixed(300.21)]]),
        block: MOCK_LEDGER,
      });
      positionEstimate.totalEffectiveLiabilities = 0;
      positionEstimate.totalEffectiveCollateral = 0;

      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        user: {} as PoolUser,
        estimate: positionEstimate,
      });
      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([
          [USDC, FixedMath.toFixed(100)],
          [XLM, FixedMath.toFixed(500)],
        ])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 6,
          address: user,
          amount: 100n,
        },
        {
          request_type: 5,
          address: XLM,
          amount: 3003808157n,
        },
        {
          request_type: 3,
          address: AQUA,
          amount: BigInt('9223372036854775807'),
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 191);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 32.7722, 0.005);
      expectRelApproxEqual(fill.bidValue, 29.73769976, 0.005);
    });

    it('calcs fill for liquidation auction adds primary collateral', async () => {
      let user = Keypair.random().publicKey();
      let nextLedger = MOCK_LEDGER + 186;
      let auction = new Auction(user, AuctionType.Liquidation, {
        lot: new Map<string, bigint>([[XLM, FixedMath.toFixed(100000)]]),
        bid: new Map<string, bigint>([
          [USDC, FixedMath.toFixed(100)],
          [EURC, FixedMath.toFixed(7500)],
        ]),
        block: MOCK_LEDGER,
      });
      positionEstimate.totalEffectiveLiabilities = 0;
      positionEstimate.totalEffectiveCollateral = 1000;

      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        user: {} as PoolUser,
        estimate: positionEstimate,
      });
      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([
          [USDC, FixedMath.toFixed(5000)],
          [XLM, FixedMath.toFixed(500)],
        ])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 6,
          address: user,
          amount: 100n,
        },
        // repays any incoming primary liabilities first
        {
          request_type: 5,
          address: USDC,
          amount: 101_0182653n,
        },
        // adds additional primary collateral to reach min HF
        {
          request_type: 2,
          address: USDC,
          amount: FixedMath.toFixed(4420),
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 187);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 9257.3115, 0.005);
      expectRelApproxEqual(fill.bidValue, 8378.033243, 0.005);
    });

    it('calcs fill for liquidation auction scales and does not add collateral when pool frozen', async () => {
      let user = Keypair.random().publicKey();
      let nextLedger = MOCK_LEDGER + 186;
      let auction = new Auction(user, AuctionType.Liquidation, {
        lot: new Map<string, bigint>([[XLM, FixedMath.toFixed(100000)]]),
        bid: new Map<string, bigint>([
          [USDC, FixedMath.toFixed(100)],
          [EURC, FixedMath.toFixed(7500)],
        ]),
        block: MOCK_LEDGER,
      });
      positionEstimate.totalEffectiveLiabilities = 0;
      positionEstimate.totalEffectiveCollateral = 1000;
      mockPool.metadata.status = 4; // frozen

      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        user: {} as PoolUser,
        estimate: positionEstimate,
      });
      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([
          [USDC, FixedMath.toFixed(5000)],
          [XLM, FixedMath.toFixed(500)],
        ])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 6,
          address: user,
          amount: 19n,
        },
        // repays any incoming primary liabilities first
        {
          request_type: 5,
          address: USDC,
          amount: 19_1934786n,
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 187);
      expect(fill.percent).toEqual(19);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 1758.8892, 0.005);
      expectRelApproxEqual(fill.bidValue, 1591.826316, 0.005);
    });

    it('calcs fill for liquidation auction scales fill percent down', async () => {
      let user = Keypair.random().publicKey();
      let nextLedger = MOCK_LEDGER + 188;
      let auction = new Auction(user, AuctionType.Liquidation, {
        lot: new Map<string, bigint>([[XLM, FixedMath.toFixed(100000)]]),
        bid: new Map<string, bigint>([[XLM, FixedMath.toFixed(85000)]]),
        block: MOCK_LEDGER,
      });
      positionEstimate.totalEffectiveLiabilities = 0;
      positionEstimate.totalEffectiveCollateral = 1000;

      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        user: {} as PoolUser,
        estimate: positionEstimate,
      });
      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(new Map<string, bigint>([]));

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 6,
          address: user,
          amount: 12n,
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 188);
      expect(fill.percent).toEqual(12);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 1116.8179, 0.005);
      expectRelApproxEqual(fill.bidValue, 1010.37453, 0.005);
    });

    it('calcs fill for liquidation auction delays fill block if filler not healthy', async () => {
      let user = Keypair.random().publicKey();
      let nextLedger = MOCK_LEDGER + 123;
      let auction = new Auction(user, AuctionType.Liquidation, {
        lot: new Map<string, bigint>([[XLM, FixedMath.toFixed(100000)]]),
        bid: new Map<string, bigint>([[XLM, FixedMath.toFixed(85000)]]),
        block: MOCK_LEDGER,
      });
      positionEstimate.totalEffectiveLiabilities = 750;
      positionEstimate.totalEffectiveCollateral = 1000;

      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        user: {} as PoolUser,
        estimate: positionEstimate,
      });
      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(new Map<string, bigint>([]));

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 6,
          address: user,
          amount: 100n,
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 300);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 9900.8679, 0.005);
      expectRelApproxEqual(fill.bidValue, 4209.893874, 0.005);
    });

    it('calcs fill for liquidation auction delays fill block if filler not healthy and pool frozen', async () => {
      let user = Keypair.random().publicKey();
      let nextLedger = MOCK_LEDGER + 123;
      let auction = new Auction(user, AuctionType.Liquidation, {
        lot: new Map<string, bigint>([[XLM, FixedMath.toFixed(100000)]]),
        bid: new Map<string, bigint>([[XLM, FixedMath.toFixed(85000)]]),
        block: MOCK_LEDGER,
      });
      positionEstimate.totalEffectiveLiabilities = 750;
      positionEstimate.totalEffectiveCollateral = 1000;
      mockPool.metadata.status = 4; // frozen

      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        user: {} as PoolUser,
        estimate: positionEstimate,
      });
      mockedGetFillerProfitPct.mockReturnValue(0.1);
      // can't be used as pool is frozen
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([[USDC, FixedMath.toFixed(5000)]])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 6,
          address: user,
          amount: 100n,
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 300);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 9900.8679, 0.005);
      expectRelApproxEqual(fill.bidValue, 4209.893874, 0.005);
    });

    it('calcs fill for liquidation auction with repayment, additional collateral, and scaling minor', async () => {
      let user = Keypair.random().publicKey();
      let nextLedger = MOCK_LEDGER + 123;
      let auction = new Auction(user, AuctionType.Liquidation, {
        lot: new Map<string, bigint>([[XLM, FixedMath.toFixed(100000)]]),
        bid: new Map<string, bigint>([[XLM, FixedMath.toFixed(85000)]]),
        block: MOCK_LEDGER,
      });
      positionEstimate.totalEffectiveLiabilities = 0;
      positionEstimate.totalEffectiveCollateral = 1000;
      mockPool.metadata.status = 3; // on-ice, can still supply

      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        user: {} as PoolUser,
        estimate: positionEstimate,
      });
      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([
          [XLM, FixedMath.toFixed(15000)],
          [USDC, FixedMath.toFixed(4000)],
        ])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 6,
          address: user,
          amount: 94n,
        },
        {
          request_type: 5,
          address: XLM,
          amount: FixedMath.toFixed(15000),
        },
        {
          request_type: 2,
          address: USDC,
          amount: FixedMath.toFixed(3954),
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 188);
      expect(fill.percent).toEqual(94);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 8748.4069, 0.005);
      expectRelApproxEqual(fill.bidValue, 7914.600483, 0.005);
    });

    it('calcs fill for liquidation auction with repayment, additional collateral, and scaling large', async () => {
      let user = Keypair.random().publicKey();
      let nextLedger = MOCK_LEDGER + 1;
      let auction = new Auction(user, AuctionType.Liquidation, {
        lot: new Map<string, bigint>([[EURC, FixedMath.toFixed(9100)]]),
        bid: new Map<string, bigint>([
          [USDC, FixedMath.toFixed(500)],
          [XLM, FixedMath.toFixed(85000)],
        ]),
        block: MOCK_LEDGER,
      });
      positionEstimate.totalEffectiveLiabilities = 700;
      positionEstimate.totalEffectiveCollateral = 1000;

      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        user: {} as PoolUser,
        estimate: positionEstimate,
      });
      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([
          [XLM, FixedMath.toFixed(2000)],
          [USDC, FixedMath.toFixed(600)],
        ])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 6,
          address: user,
          amount: 15n,
        },
        {
          request_type: 5,
          address: USDC,
          amount: 757637015n,
        },
        {
          request_type: 5,
          address: XLM,
          amount: FixedMath.toFixed(2000),
        },
        {
          request_type: 2,
          address: USDC,
          amount: FixedMath.toFixed(495),
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 197);
      expect(fill.percent).toEqual(15);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 1476.3058, 0.005);
      expectRelApproxEqual(fill.bidValue, 1338.709125, 0.005);
    });

    // *** Bad Debt Auctions ***

    it('calcs fill for bad debt auction', async () => {
      let user = Keypair.random().publicKey();
      let nextLedger = MOCK_LEDGER + 1;
      let auction = new Auction(user, AuctionType.BadDebt, {
        lot: new Map<string, bigint>([[TIER_TOKEN, FixedMath.toFixed(4200)]]),
        bid: new Map<string, bigint>([
          [XLM, FixedMath.toFixed(10000)],
          [USDC, FixedMath.toFixed(500)],
        ]),
        block: MOCK_LEDGER,
      });
      positionEstimate.totalEffectiveLiabilities = 0;
      positionEstimate.totalEffectiveCollateral = 1000;

      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        user: {} as PoolUser,
        estimate: positionEstimate,
      });
      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([
          [USDC, FixedMath.toFixed(4200)],
          [XLM, FixedMath.toFixed(5000)],
        ])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 7,
          address: user,
          amount: 100n,
        },
        {
          request_type: 5,
          address: XLM,
          amount: FixedMath.toFixed(5000),
        },
        {
          request_type: 5,
          address: USDC,
          amount: 5050912865n,
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 157);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 1648.5, 0.005);
      expectRelApproxEqual(fill.bidValue, 1495.503014, 0.005);

      expect(mockedGetFilledAvailableBalances).toHaveBeenCalledWith(
        [XLM, USDC],
        mockedSorobanHelper
      );
    });

    it('calcs fill for bad debt auction with no collateral', async () => {
      let user = Keypair.random().publicKey();
      let nextLedger = MOCK_LEDGER + 1;
      let auction = new Auction(user, AuctionType.BadDebt, {
        lot: new Map<string, bigint>([[TIER_TOKEN, FixedMath.toFixed(4200)]]),
        bid: new Map<string, bigint>([
          [XLM, FixedMath.toFixed(10000)],
          [USDC, FixedMath.toFixed(500)],
        ]),
        block: MOCK_LEDGER,
      });
      positionEstimate.totalEffectiveLiabilities = 0;
      positionEstimate.totalEffectiveCollateral = 0;

      mockedSorobanHelper.loadUserPositionEstimate.mockResolvedValue({
        user: {} as PoolUser,
        estimate: positionEstimate,
      });
      mockedGetFillerProfitPct.mockReturnValue(0.1);
      mockedGetFilledAvailableBalances.mockResolvedValue(
        new Map<string, bigint>([
          [USDC, FixedMath.toFixed(4200)],
          [XLM, FixedMath.toFixed(20000)],
          [EURC, FixedMath.toFixed(10000)],
        ])
      );

      let fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        mockedSorobanHelper,
        db
      );

      let expectedRequests: Request[] = [
        {
          request_type: 7,
          address: user,
          amount: 100n,
        },
        {
          request_type: 5,
          address: XLM,
          amount: 100056895500n,
        },
        {
          request_type: 5,
          address: USDC,
          amount: 5050912865n,
        },
      ];
      expect(fill.block).toEqual(MOCK_LEDGER + 157);
      expect(fill.percent).toEqual(100);
      expect(fill.requests).toEqual(expectedRequests);
      expectRelApproxEqual(fill.lotValue, 1648.5, 0.005);
      expectRelApproxEqual(fill.bidValue, 1495.503014, 0.005);

      expect(mockedGetFilledAvailableBalances).toHaveBeenCalledWith(
        [XLM, USDC],
        mockedSorobanHelper
      );
    });
  });

  describe('calculateAuctionValue', () => {
    it('values an interest auction bid as the cost to acquire the tier token', async () => {
      mockedValueTierTokenBid.mockResolvedValue(64.5);
      const auction = new Auction(BACKSTOP, AuctionType.Interest, {
        bid: new Map([[TIER_TOKEN, BigInt(1000e7)]]),
        lot: new Map([[USDC, BigInt(70e7)]]),
        block: 100,
      });

      const value = await calculateAuctionValue(
        auction,
        mockPool,
        mockPoolOracle,
        mockedSorobanHelper,
        db
      );

      expect(mockedValueTierTokenBid).toHaveBeenCalledWith(
        TIER_TOKEN,
        BigInt(1000e7),
        mockPoolOracle,
        db,
        mockedSorobanHelper
      );
      expect(value.bidValue).toEqual(64.5);
      // lot is valued at the oracle price
      expect(value.lotValue).toBeCloseTo(70 * mockPoolOracle.getPriceFloat(USDC)!, 5);
    });

    it('values a bad debt auction lot as the sale value of the tier token', async () => {
      mockedValueTierTokenLot.mockResolvedValue(50);
      const auction = new Auction(BACKSTOP, AuctionType.BadDebt, {
        bid: new Map([[XLM, BigInt(100e7)]]),
        lot: new Map([[TIER_TOKEN, BigInt(1000e7)]]),
        block: 100,
      });

      const value = await calculateAuctionValue(
        auction,
        mockPool,
        mockPoolOracle,
        mockedSorobanHelper,
        db
      );

      expect(mockedValueTierTokenLot).toHaveBeenCalledWith(
        TIER_TOKEN,
        BigInt(1000e7),
        mockPoolOracle,
        db,
        mockedSorobanHelper
      );
      expect(value.lotValue).toEqual(50);
    });
  });
});
