import { Auction, AuctionType } from '@blnt-protocol/blnt-sdk';
import {
  Account,
  Keypair,
  Networks,
  SorobanDataBuilder,
  Transaction,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import { AuctionBid, BidderSubmissionType, BidderSubmitter } from '../src/bidder_submitter';
import { APP_CONFIG } from '../src/utils/config';
import { AuctioneerDatabase } from '../src/utils/db';
import { logger } from '../src/utils/logger';
import { SorobanHelper } from '../src/utils/soroban_helper';
import {
  BACKSTOP,
  inMemoryAuctioneerDb,
  mockPool,
  mockPoolOracle,
  TIER_TOKEN,
  USDC,
  XLM,
} from './helpers/mocks';

jest.mock('../src/utils/config.js', () => ({ APP_CONFIG: {} }));
jest.mock('../src/utils/notifier.js');
jest.mock('../src/utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// Exercise actual pricing, envelope assembly, signing and SQLite recovery.
// Only the network boundary is simulated.
describe('competitive atomic fills', () => {
  const owner = Keypair.random();
  const blnt = 'CCBNWP5L7ZSXA3DBWCMFAVKFVRW3ZHWO7B5J557W42O64DDZNPJP7VDS';
  const blntXlm = 'CA5HX3D47PQZWC2E7VWXCKH4534P2NOJEOIXAWU47MI4QV2FQUYY3FLC';
  const network = Networks.PUBLIC;
  let db: AuctioneerDatabase;
  let bidder: BidderSubmitter;

  beforeEach(() => {
    db = inMemoryAuctioneerDb();
    bidder = new BidderSubmitter(db);
    bidder.addSubmission = jest.fn();
    Object.assign(APP_CONFIG, {
      rpcURL: 'https://primary.example',
      networkPassphrase: network,
      fillerKeypair: owner,
      backstopAddress: BACKSTOP,
      usdcAddress: USDC,
      auctionFillerAddress: mockPool.id,
      auctionFillerBlntAddress: blnt,
      auctionFillerXlmAddress: XLM,
      auctionFillerBlntUsdcAddress: TIER_TOKEN,
      auctionFillerBlntXlmAddress: blntXlm,
      slippage: 0.01,
      pools: [
        {
          poolAddress: mockPool.id,
          defaultProfitPct: 0.05,
          supportedLot: ['*'],
          supportedBid: ['*'],
        },
      ],
      maxTransactionFee: 1_000_000,
      atomicFees: {
        profitBps: 8500,
        minInclusionFee: 25001,
        maxInclusionFee: 50000,
        maxTransactionFee: 100000,
      },
    });
  });

  afterEach(() => {
    db.close();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  function setup(type = AuctionType.Interest) {
    const token = type === AuctionType.ProtocolFee ? blnt : USDC;
    const entry = {
      pool_id: mockPool.id,
      user_id: BACKSTOP,
      auction_type: type,
      filler: owner.publicKey(),
      start_block: 800,
      fill_block: 1050,
      updated: 1049,
    };
    const bid: AuctionBid = { type: BidderSubmissionType.BID, auctionEntry: entry };
    const auction = new Auction(BACKSTOP, type, {
      block: 800,
      bid: new Map([[token, 100_0000000n]]),
      lot: new Map([[USDC, 90_0000000n]]),
    });
    const timestamp = Math.floor(Date.now() / 1000);
    db.setPriceEntries([
      { asset_id: USDC, price: 1, timestamp },
      { asset_id: XLM, price: 0.25, timestamp },
    ]);
    const h = SorobanHelper.prototype;
    const latest = jest
      .spyOn(h, 'loadLatestLedger')
      .mockRejectedValue(new Error('Unexpected ledger read'));
    const snapshot = jest
      .spyOn(h, 'loadAuctionSnapshot')
      .mockResolvedValue({ ledger: 1049, auction });
    const load = jest.spyOn(h, 'loadAuction').mockResolvedValue(auction);
    jest.spyOn(h, 'loadPool').mockResolvedValue(mockPool);
    jest.spyOn(h, 'loadPoolOracle').mockResolvedValue(mockPoolOracle);
    jest
      .spyOn(h, 'simContractCall')
      .mockResolvedValue(nativeToScVal(owner.publicKey(), { type: 'address' }));
    jest
      .spyOn(h, 'loadCometTokens')
      .mockImplementation(async (id) => [blnt, id === TIER_TOKEN ? USDC : XLM]);
    const swap = jest
      .spyOn(h, 'simCometSwapTokenIn')
      .mockImplementation(async (_pool, _from, _to, amount) => amount);
    const balances = jest.spyOn(h, 'loadBalances').mockImplementation(
      async () =>
        new Map([
          [XLM, 100_0000000n],
          [USDC, 120_0000000n],
        ])
    );
    const server = rpc.Server.prototype;
    const stats = jest.spyOn(server, 'getFeeStats').mockResolvedValue({
      sorobanInclusionFee: { p70: '5000', p90: '10000' },
    } as rpc.Api.GetFeeStatsResponse);
    jest
      .spyOn(server, 'getAccount')
      .mockImplementation(async () => new Account(owner.publicKey(), '1'));
    const simulation = {
      _parsed: true as const,
      id: '1',
      latestLedger: 1049,
      events: [],
      minResourceFee: '1000',
      transactionData: new SorobanDataBuilder().setResourceFee(1000),
      result: { auth: [], retval: nativeToScVal(1n) },
    };
    const simulate = jest.spyOn(server, 'simulateTransaction').mockResolvedValue(simulation);
    const send = jest.spyOn(server, 'sendTransaction').mockImplementation(
      async (tx) =>
        ({
          status: 'PENDING',
          hash: Buffer.from(tx.hash()).toString('hex'),
        }) as rpc.Api.SendTransactionResponse
    );
    const lookup = jest.spyOn(server, 'getTransaction').mockImplementation(
      async (hash) =>
        ({
          status: 'SUCCESS',
          txHash: hash,
          ledger: 1050,
          createdAt: timestamp,
          latestLedgerCloseTime: timestamp,
          resultXdr: { feeCharged: 30000n, toXDR: () => '' },
        }) as unknown as rpc.Api.GetSuccessfulTransactionResponse
    );
    return {
      entry,
      bid,
      auction,
      send,
      lookup,
      load,
      latest,
      snapshot,
      balances,
      stats,
      swap,
      simulate,
      simulation,
      timestamp,
    };
  }

  it.each([
    [AuctionType.Interest, 'fill_interest', 75_5000000n],
    [AuctionType.ProtocolFee, 'fill_protocol_fee', 76_2550000n],
  ] as const)(
    'signs type %i against the simulation bid and claims only a confirmed fill',
    async (type, method, maxUsdc) => {
      const { bid, entry, send, stats, load, latest, snapshot } = setup(type);
      await expect(bidder.submit(bid)).resolves.toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
      expect(stats).not.toHaveBeenCalled();
      expect(latest).not.toHaveBeenCalled();
      expect(snapshot).toHaveBeenCalledTimes(1);
      const tx = send.mock.calls[0][0] as Transaction;
      expect(tx.fee).toBe('51000');
      expect(tx.ledgerBounds).toEqual({ minLedger: 1050, maxLedger: 1051 });
      expect(load).toHaveBeenLastCalledWith(mockPool.id, BACKSTOP, type, 1049);
      const op = tx.operations[0];
      if (op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract')
        throw Error('Expected contract call');
      const call = op.func.invokeContract;
      expect(call.functionName.toString()).toBe(method);
      expect(scValToNative(call.args[3])).toBe(maxUsdc);
      expect(db.auctionSpent(entry, network)).toBe(30000);
      expect(db.getPendingFill(entry)).toBeUndefined();
      const hash = Buffer.from(tx.hash()).toString('hex');
      expect(db.getAllPendingClaimEntries()).toEqual([
        expect.objectContaining({
          id: expect.stringContaining(hash),
          assets: [USDC],
          auction_type: type,
        }),
      ]);
      const claim = jest.mocked(bidder.addSubmission).mock.calls[0][0];
      await expect(bidder.submit(claim)).resolves.toBe(true);
      expect(stats).toHaveBeenCalledTimes(1);
      expect(db.getAllPendingClaimEntries()).toEqual([]);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(hash + '. Hash:'));
    }
  );

  it('rejects an atomic swap re-quote above the exact approved amount', async () => {
    APP_CONFIG.slippage = 0;
    const { bid, swap, send, simulate } = setup(AuctionType.ProtocolFee);
    swap.mockResolvedValueOnce(100_0000000n).mockResolvedValueOnce(75_5000001n);
    await expect(bidder.submit(bid)).resolves.toBe(true);
    expect(swap).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
    expect(db.getAllPendingClaimEntries()).toHaveLength(0);
  });

  it('deducts the simulation cap and claim reserve before offering the profit share', async () => {
    // 90 - 75.5 - 0.9 USDC at 0.25 USDC/XLM, then reserve 0.1 XLM.
    // 1 bp of the remaining 542,999,000 stroops after resources rounds down.
    Object.assign(APP_CONFIG.atomicFees!, { profitBps: 1, maxInclusionFee: 90000 });
    const { bid, send } = setup();
    await bidder.submit(bid);
    expect(send.mock.calls[0][0].fee).toBe('55299');
  });

  it('schedules a new quote when a due bid moves out of reach', async () => {
    const { entry, bid, send, auction } = setup();
    db.setAuctionEntry(entry);
    auction.data.lot.set(USDC, 60_0000000n);
    await bidder.submit(bid);
    expect(send).not.toHaveBeenCalled();
    expect(
      db.getAuctionEntry(entry.pool_id, entry.user_id, entry.auction_type)?.fill_block
    ).toBeGreaterThan(1050);
  });

  it('keeps an unsuccessful claim recoverable', async () => {
    const { bid, send } = setup();
    await bidder.submit(bid);
    send.mockRejectedValueOnce(new Error('claim timeout'));
    const claim = jest.mocked(bidder.addSubmission).mock.calls[0][0];
    await expect(bidder.submit(claim)).rejects.toThrow('claim timeout');
    expect(db.getAllPendingClaimEntries()).toHaveLength(1);
    await expect(bidder.submit(claim)).resolves.toBe(true);
    expect(db.getAllPendingClaimEntries()).toHaveLength(0);
  });

  it('recovers the original helper and claim after an ambiguous response and restart', async () => {
    const { bid, entry, lookup, send } = setup(AuctionType.ProtocolFee);
    lookup.mockRejectedValueOnce(new Error('timeout'));
    await bidder.submit(bid);
    expect(db.getPendingFill(entry)?.claim?.filler_address).toBe(mockPool.id);
    expect(db.getAllPendingClaimEntries()).toHaveLength(0);
    expect(db.auctionSpent(entry, network)).toBe(51000);
    APP_CONFIG.atomicFees = undefined;
    APP_CONFIG.auctionFillerAddress = undefined;
    APP_CONFIG.pools = [];
    const restarted = new BidderSubmitter(db);
    restarted.addSubmission = jest.fn();
    restarted.recoverPendingFills();
    await restarted.submit(jest.mocked(restarted.addSubmission).mock.calls[0][0]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(db.auctionSpent(entry, network)).toBe(30000);
    expect(db.getAllPendingClaimEntries()).toHaveLength(1);
    expect(restarted.addSubmission).toHaveBeenLastCalledWith(
      expect.objectContaining({
        auctionFillerAddress: mockPool.id,
        claimAssets: [USDC],
      }),
      2
    );
  });

  it.each(['FAILED', 'NOT_FOUND'] as const)('never claims a %s fill', async (status) => {
    const { bid, entry, lookup } = setup();
    lookup.mockImplementation(
      async (hash) =>
        ({
          status,
          txHash: hash,
          ledger: 1050,
          oldestLedger: 900,
          latestLedger: 1050,
          resultXdr: { feeCharged: 10000n, toXDR: () => '' },
        }) as unknown as rpc.Api.GetTransactionResponse
    );
    await bidder.submit(bid);
    if (status === 'FAILED') await bidder.submit(bid);
    expect(db.auctionSpent(entry, network)).toBe(status === 'FAILED' ? 10000 : 0);
    expect(db.getPendingFill(entry)).toBeUndefined();
    expect(db.getAllPendingClaimEntries()).toHaveLength(0);
    expect(bidder.addSubmission).not.toHaveBeenCalled();
  });

  it.each([
    'USDC',
    'XLM',
    'changed',
    'price',
    'resources',
    'prior spending',
    'stale',
    'zero transition',
  ])('does not broadcast or queue a claim on %s', async (reason) => {
    const { bid, entry, auction, send, balances, load, simulate, simulation, timestamp, snapshot } =
      setup();
    if (reason === 'USDC')
      balances.mockResolvedValueOnce(new Map([[USDC, 120_0000000n]])).mockResolvedValueOnce(
        new Map([
          [USDC, 75_4999999n],
          [XLM, 100_0000000n],
        ])
      );
    if (reason === 'XLM')
      balances.mockImplementation(
        async () =>
          new Map([
            [USDC, 120_0000000n],
            [XLM, 50_1026000n],
          ])
      );
    if (reason === 'changed')
      load.mockResolvedValueOnce(
        new Auction(BACKSTOP, AuctionType.Interest, {
          ...auction.data,
          lot: new Map([[USDC, 30_0000000n]]),
        })
      );
    if (reason === 'price')
      simulate.mockImplementationOnce(async () => {
        db.setPriceEntries([{ asset_id: XLM, price: 0.5, timestamp }]);
        return simulation;
      });
    if (reason === 'resources')
      simulate.mockResolvedValueOnce({
        ...simulation,
        minResourceFee: '75000',
        transactionData: new SorobanDataBuilder().setResourceFee(75000),
      });
    if (reason === 'prior spending') db.reserveAuctionFee(entry, network, 0, 75000);
    if (reason === 'stale')
      db.setPriceEntries([{ asset_id: XLM, price: 0.25, timestamp: timestamp - 301 }]);
    if (reason === 'zero transition') snapshot.mockResolvedValue({ ledger: 1199, auction });
    await expect(bidder.submit(bid)).resolves.toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(db.pendingFillEntries()).toHaveLength(0);
    expect(db.getAllPendingClaimEntries()).toHaveLength(0);
  });
});
