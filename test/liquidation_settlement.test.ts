import {
  Auction,
  AuctionType,
  ContractErrorType,
  Positions,
  RequestType,
  ReserveConfigV2,
} from '@blnt-protocol/blnt-sdk';
import { Keypair, Networks, scValToNative, xdr } from '@stellar/stellar-sdk';
import {
  liquidationFeeBalance,
  liquidationOptions,
  RequoteLiquidation,
} from '../src/liquidation_settlement';
import { PoolConfig } from '../src/utils/config';
import { SorobanHelper } from '../src/utils/soroban_helper';
import {
  AQUA,
  AQUA_ID,
  EURC,
  EURC_ID,
  mockPool,
  USDC,
  USDC_ID,
  XLM,
  XLM_ID,
} from './helpers/mocks';

jest.mock('../src/utils/config.js', () => ({
  APP_CONFIG: { fillerKeypair: Keypair.random(), networkPassphrase: Networks.PUBLIC },
}));

function fixture() {
  const config: PoolConfig = {
    poolAddress: mockPool.id,
    primaryAsset: USDC,
    minPrimaryCollateral: 0n,
    minHealthFactor: 1.2,
    defaultProfitPct: 0.1,
    forceFill: false,
    supportedBid: ['*'],
    supportedLot: ['*'],
  };
  const user = Keypair.random().publicKey();
  const auction = new Auction(user, AuctionType.Liquidation, {
    bid: new Map([[USDC, 100n]]),
    lot: new Map([[EURC, 300n]]),
    block: 1000,
  });
  const requests = [
    { request_type: RequestType.FillUserLiquidationAuction, amount: 100n, address: user },
    { request_type: RequestType.Repay, amount: 200n, address: USDC },
  ];
  const pool = Object.create(mockPool) as typeof mockPool;
  pool.metadata = Object.assign(Object.create(mockPool.metadata), { status: 1 });
  pool.reserves = new Map(mockPool.reserves);
  for (const [asset, reserve] of pool.reserves) {
    pool.reserves.set(
      asset,
      Object.assign(Object.create(reserve), {
        config: Object.assign(Object.create(ReserveConfigV2.prototype), reserve.config, {
          supply_cap: (1n << 127n) - 1n,
        }),
        data: { ...reserve.data, bRate: asset === XLM ? 1_100_000_000_000n : 1_000_000_000_000n },
      })
    );
  }
  const borrower = new Positions(
    new Map([[USDC_ID, 250n]]),
    new Map([
      [EURC_ID, 350n],
      [XLM_ID, 10n],
      [AQUA_ID, 10n],
    ]),
    new Map()
  );
  const filler = new Positions(new Map(), new Map(), new Map());
  const balances = new Map([
    [XLM, 50_0000002n],
    [AQUA, 1n],
  ]);
  const helper = {
    loadPool: jest.fn().mockResolvedValue(pool),
    loadUser: jest.fn(async (_pool, who) => ({ positions: who === user ? borrower : filler })),
    loadAuction: jest.fn().mockResolvedValue(auction),
    loadBalances: jest.fn(async () => new Map(balances)),
  };
  const options = liquidationOptions(
    helper as unknown as SorobanHelper,
    config,
    auction,
    requests,
    1201
  );
  const retry = () => options.retrySimulation!(ContractErrorType.InternalReserveNotFound, 1200);
  return { config, pool, helper, auction, requests, borrower, filler, balances, options, retry };
}

describe('V3 liquidation settlement', () => {
  it('keeps XLM for the balance floor, temporary supply, repayments and collateral', async () => {
    const { helper, balances, requests } = fixture();
    requests.push({ address: XLM, amount: 500_0000000n, request_type: RequestType.Repay });
    requests.push({
      address: XLM,
      amount: 25_0000000n,
      request_type: RequestType.SupplyCollateral,
    });
    const balance = () => liquidationFeeBalance(helper as unknown as SorobanHelper, requests);
    expect(await balance()).toBe(0);
    balances.set(XLM, 575_0000002n + 3_450_120_001n);
    expect(await balance()).toBe(3_450_120_001);
    balances.delete(XLM);
    expect(await balance()).toBe(0);
  });

  it('wraps the original requests in one bounded supply/withdraw pair per missing asset', async () => {
    const { retry, requests } = fixture();
    const op = xdr.Operation.fromXDR((await retry())!, 'base64');
    const body = xdr.expectUnionVariant(op.body, 'invokeHostFunction');
    const call = xdr.expectUnionVariant(
      body.invokeHostFunctionOp.hostFunction,
      'hostFunctionTypeInvokeContract'
    ).invokeContract;
    expect(call.functionName.toString()).toBe('submit');
    expect(scValToNative(call.args[3])).toEqual([
      { request_type: RequestType.Supply, address: XLM, amount: 2n },
      { request_type: RequestType.Supply, address: AQUA, amount: 1n },
      ...requests,
      { request_type: RequestType.Withdraw, address: XLM, amount: 2n },
      { request_type: RequestType.Withdraw, address: AQUA, amount: 1n },
    ]);
  });

  it('handles a bid reserve that no longer moves debt once the bid is zero', async () => {
    const { helper, borrower, auction, requests, balances, config } = fixture();
    borrower.collateral = new Map([[USDC_ID, 1n]]);
    balances.set(USDC, 1n);
    const options = liquidationOptions(
      helper as unknown as SorobanHelper,
      config,
      auction,
      [requests[0]],
      1401
    );
    expect(
      await options.retrySimulation!(ContractErrorType.InternalReserveNotFound, 1400)
    ).toBeDefined();
    expect(helper.loadBalances).toHaveBeenCalledWith(expect.any(String), [USDC]);
  });

  it('leaves other errors, partial fills and other auction types alone', async () => {
    const { options, retry, requests, auction, helper } = fixture();
    expect(await options.retrySimulation!(ContractErrorType.PoolBadRequest, 1200)).toBeUndefined();
    requests[0].amount = 50n;
    expect(await retry()).toBeUndefined();
    requests[0].amount = 100n;
    auction.type = AuctionType.BadDebt;
    expect(await retry()).toBeUndefined();
    expect(helper.loadPool).not.toHaveBeenCalled();
  });

  it('skips assets already handled by the fill or another request', async () => {
    const { borrower, requests, retry, helper } = fixture();
    borrower.collateral.delete(AQUA_ID);
    borrower.collateral.set(USDC_ID, 1n);
    requests.push({ request_type: RequestType.SupplyCollateral, address: XLM, amount: 10n });
    expect(await retry()).toBeUndefined();
    expect(helper.loadBalances).not.toHaveBeenCalled();
  });

  it('rejects the whole fallback for unavailable funds, prior supply or unsupported assets', async () => {
    const { filler, balances, config, retry } = fixture();
    balances.set(XLM, 50_0000001n);
    expect(await retry()).toBeUndefined();
    balances.set(XLM, 50_0000002n);
    filler.supply.set(AQUA_ID, 1n);
    expect(await retry()).toBeUndefined();
    filler.supply.clear();
    config.supportedBid = [USDC, XLM];
    expect(await retry()).toBeUndefined();
    config.supportedBid = ['*'];
    config.supportedLot = [EURC, AQUA];
    expect(await retry()).toBeUndefined();
  });

  it('checks the pool, rate, precision, reserve status and cap before adding requests', async () => {
    const { pool, retry } = fixture();
    const reserve = pool.reserves.get(XLM)!;
    const config = reserve.config as ReserveConfigV2;
    pool.metadata.status = 4;
    expect(await retry()).toBeUndefined();
    pool.metadata.status = 1;
    reserve.data.bRate = 2_100_000_000_000n;
    expect(await retry()).toBeUndefined();
    reserve.data.bRate = 1_100_000_000_000n;
    config.decimals = 5;
    expect(await retry()).toBeUndefined();
    config.decimals = 7;
    config.enabled = false;
    expect(await retry()).toBeUndefined();
    config.enabled = true;
    config.supply_cap = reserve.totalSupply();
    expect(await retry()).toBeUndefined();
  });

  it('requires a fresh quote after a partial fill, replacement or crossing the zero bid', async () => {
    const { auction, helper, options, retry } = fixture();
    const data = auction.data;
    helper.loadAuction.mockResolvedValueOnce({ data: { ...data, bid: new Map([[USDC, 50n]]) } });
    await expect(retry()).rejects.toBeInstanceOf(RequoteLiquidation);
    helper.loadAuction.mockResolvedValueOnce({ data: { ...data, block: data.block + 1 } });
    await expect(retry()).rejects.toBeInstanceOf(RequoteLiquidation);
    expect(() => options.prepareAuthForLedger!([], 1399)).not.toThrow();
    expect(() => options.prepareAuthForLedger!([], 1400)).toThrow(RequoteLiquidation);
  });
});
