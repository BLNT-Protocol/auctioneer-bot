import {
  Auction,
  ContractError,
  ContractErrorType,
  Pool,
  PoolContractV2,
  FixedMath,
  PoolUser,
  Positions,
  Request,
  RequestType,
  ScaledAuction,
} from '@blnt-protocol/blnt-sdk';
import { Address, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { AuctionFill, calculateAuctionFill } from '../src/auction';
import {
  AuctionBid,
  BidderSubmissionType,
  BidderSubmitter,
  FillerUnwind,
  InterestBidPrep,
} from '../src/bidder_submitter';
import { prepareInterestBid } from '../src/bid_token';
import { canFillerBid, getFillerAvailableBalances, managePositions } from '../src/filler';
import { AuctioneerDatabase, AuctionEntry, AuctionType, FilledAuctionEntry } from '../src/utils/db';
import { logger } from '../src/utils/logger';
import { sendNotification } from '../src/utils/notifier';
import { SorobanHelper } from '../src/utils/soroban_helper';
import { inMemoryAuctioneerDb, mockPool, mockPoolOracle, XLM } from './helpers/mocks';
import { stringify } from '../src/utils/json';
import { Api } from '@stellar/stellar-sdk/rpc';
import { APP_CONFIG } from '../src/utils/config';
import { MissedLedger } from '../src/liquidation_settlement';
import { FeeLimitError } from '../src/auction_fees';

// Mock dependencies

jest.mock('../src/utils/soroban_helper');
jest.mock('../src/auction');
jest.mock('../src/utils/notifier');
jest.mock('../src/filler', () => ({
  ...jest.requireActual('../src/filler'),
  canFillerBid: jest.fn(),
  getFillerAvailableBalances: jest.fn(),
  managePositions: jest.fn(),
}));
jest.mock('../src/bid_token');
jest.mock('../src/utils/soroban_helper');

const fillerPubkey = 'GDMDYVZ7CQC2HLP3VONMAXQPGIQDNDQHQWLJZ7YTDGXUM32DVKOQHYGT';
jest.mock('../src/utils/config.js', () => {
  return {
    APP_CONFIG: {
      rpcURL: 'http://localhost:8000/rpc',
      networkPassphrase: 'Public Global Stellar Network ; September 2015',
      backstopAddress: 'CAS3FL6TLZKDGGSISDBWGGPXT3NRR4DYTZD7YOD3HMYO6LTJUVGRVEAM',
      usdcAddress: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
      fillerKeypair: Keypair.fromPublicKey(
        'GDMDYVZ7CQC2HLP3VONMAXQPGIQDNDQHQWLJZ7YTDGXUM32DVKOQHYGT'
      ),
      slippage: 0.01,
      pools: [
        {
          poolAddress: 'CBP7NO6F7FRDHSOFQBT2L2UWYIZ2PU76JKVRYAQTG3KZSQLYAOKIF2WB', // mockPool.id
          primaryAsset: 'USD',
          minPrimaryCollateral: FixedMath.toFixed(100, 7),
          minHealthFactor: 1.1,
          defaultProfitPct: 0.05,
          forceFill: true,
          supportedBid: ['*'],
          supportedLot: ['*'],
        },
      ],
    },
  };
});

jest.mock('../src/utils/logger.js', () => ({
  logger: {
    error: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
  },
}));

describe('BidderSubmitter', () => {
  let bidderSubmitter: BidderSubmitter;
  let mockDb: AuctioneerDatabase;
  let mockedSorobanHelper = new SorobanHelper() as jest.Mocked<SorobanHelper>;
  let mockedSorobanHelperConstructor = SorobanHelper as jest.MockedClass<typeof SorobanHelper>;
  mockedSorobanHelperConstructor.mockReturnValue(mockedSorobanHelper);

  const mockedSendSlackNotif = sendNotification as jest.MockedFunction<typeof sendNotification>;
  const mockedCalcAuctionFill = calculateAuctionFill as jest.MockedFunction<
    typeof calculateAuctionFill
  >;
  const mockedManagePositions = managePositions as jest.MockedFunction<typeof managePositions>;
  const mockedPrepareInterestBid = prepareInterestBid as jest.MockedFunction<
    typeof prepareInterestBid
  >;
  const mockedGetFilledAvailableBalances = getFillerAvailableBalances as jest.MockedFunction<
    typeof getFillerAvailableBalances
  >;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(canFillerBid).mockImplementation(jest.requireActual('../src/filler').canFillerBid);
    mockedSorobanHelper.loadLatestLedger.mockResolvedValue(999);
    APP_CONFIG.auctionFillerAddress = undefined;
    APP_CONFIG.liquidationFees = undefined;
    mockDb = inMemoryAuctioneerDb();
    jest.spyOn(mockDb, 'deleteAuctionEntry');
    jest.spyOn(mockDb, 'setFilledAuctionEntry');
    jest.spyOn(mockDb, 'setPendingClaimEntry');
    jest.spyOn(mockDb, 'deletePendingClaimEntry');
    bidderSubmitter = new BidderSubmitter(mockDb);
  });

  afterEach(() => mockDb.close());

  function liquidation(start: number): AuctionBid {
    const user = Keypair.random().publicKey();
    mockedSorobanHelper.loadAuction.mockResolvedValue(
      new Auction(user, AuctionType.Liquidation, {
        block: start,
        bid: new Map(),
        lot: new Map(),
      })
    );
    return {
      type: BidderSubmissionType.BID,
      auctionEntry: {
        pool_id: mockPool.id,
        user_id: user,
        auction_type: AuctionType.Liquidation,
        filler: fillerPubkey,
        start_block: start,
        fill_block: 999,
        updated: start,
      },
    };
  }

  it('deletes only a matching stale liquidation at age 500', async () => {
    const bid = liquidation(499);
    const entry = bid.auctionEntry;
    expect(await bidderSubmitter.submit(bid)).toBe(true);
    expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalledWith(
      new PoolContractV2(mockPool.id).delAuction(AuctionType.Liquidation, entry.user_id),
      APP_CONFIG.fillerKeypair
    );
    expect(mockedCalcAuctionFill).not.toHaveBeenCalled();
    expect(mockDb.deleteAuctionEntry).toHaveBeenCalledWith(mockPool.id, entry.user_id, 0, 499);
    expect(mockDb.setFilledAuctionEntry).not.toHaveBeenCalled();
  });

  it('keeps a newly observed auction while the signing primary is behind its creation ledger', async () => {
    const bid = liquidation(1001);
    expect(await bidderSubmitter.submit(bid)).toBe(true);
    expect(mockedSorobanHelper.loadAuction).not.toHaveBeenCalled();
    expect(mockDb.deleteAuctionEntry).not.toHaveBeenCalled();
    expect(mockedSorobanHelper.submitTransaction).not.toHaveBeenCalled();
  });

  it('drops replaced auctions and waits through the last positive bid ledger', async () => {
    const bid = liquidation(990);
    bid.auctionEntry.start_block = 400;
    expect(await bidderSubmitter.submit(bid)).toBe(true);
    expect(mockDb.deleteAuctionEntry).toHaveBeenCalledWith(
      mockPool.id,
      bid.auctionEntry.user_id,
      0,
      400
    );
    expect(await bidderSubmitter.submit(liquidation(600))).toBe(true);
    expect(mockedCalcAuctionFill).not.toHaveBeenCalled();
    expect(mockedSorobanHelper.submitTransaction).not.toHaveBeenCalled();
  });

  it('defers deterministic failures per instance without delaying cleanup or transport retries', async () => {
    const bid = liquidation(700);
    const fail = () => new ContractError(ContractErrorType.InternalReserveNotFound);
    mockedCalcAuctionFill.mockRejectedValueOnce(fail());
    expect(await bidderSubmitter.submit(bid)).toBe(true);
    // A second job may already have been queued while the first was pricing.
    expect(await bidderSubmitter.submit(bid)).toBe(true);
    expect(mockedCalcAuctionFill).toHaveBeenCalledTimes(1);
    expect(bidderSubmitter.isDeferred(bid.auctionEntry, 1003)).toBe(true);
    expect(bidderSubmitter.isDeferred({ ...bid.auctionEntry, start_block: 999 }, 1003)).toBe(false);
    expect(bidderSubmitter.isDeferred(bid.auctionEntry, 1004)).toBe(false);
    const almostZero = liquidation(601);
    mockedCalcAuctionFill.mockRejectedValueOnce(fail());
    expect(await bidderSubmitter.submit(almostZero)).toBe(true);
    expect(bidderSubmitter.isDeferred(almostZero.auctionEntry, 1001)).toBe(false);
    const almostStale = liquidation(500);
    mockedCalcAuctionFill.mockRejectedValueOnce(fail());
    expect(await bidderSubmitter.submit(almostStale)).toBe(true);
    expect(bidderSubmitter.isDeferred(almostStale.auctionEntry, 1000)).toBe(false);
    mockedCalcAuctionFill.mockRejectedValueOnce(new Error('RPC unavailable'));
    expect(await bidderSubmitter.submit(almostStale)).toBe(false);
  });

  describe('single-ledger liquidation recovery', () => {
    const hash = 'liquidation-hash';

    function quotedLiquidation() {
      const bid = liquidation(800);
      const entry = bid.auctionEntry;
      const auction = new Auction(entry.user_id, AuctionType.Liquidation, {
        block: 800,
        bid: new Map([['USD', 200n]]),
        lot: new Map([['USD', 400n]]),
      });
      mockedSorobanHelper.loadAuction.mockResolvedValue(auction);
      mockedCalcAuctionFill.mockResolvedValue({
        block: 1000,
        percent: 100,
        bidValue: 20,
        lotValue: 21,
        requests: [
          {
            request_type: RequestType.FillUserLiquidationAuction,
            address: auction.user,
            amount: 100n,
          },
        ],
      });
      return bid;
    }

    it('records an immediately confirmed attempt and removes the pending hash', async () => {
      const bid = quotedLiquidation();
      bidderSubmitter.addSubmission = jest.fn();
      mockedSorobanHelper.submitTransaction.mockImplementationOnce(async (_, __, options) => {
        options!.beforeSend!(hash, 1000, 6000);
        return { txHash: hash, ledger: 1000, createdAt: 123 } as any;
      });
      await bidderSubmitter.submit(bid);
      expect(mockDb.pendingFillEntries()).toEqual([]);
      expect(mockDb.setFilledAuctionEntry).toHaveBeenCalledTimes(1);
      expect(bidderSubmitter.addSubmission).toHaveBeenCalledTimes(1);
    });

    it('rechecks a failed simulation and retires a closed auction without backoff', async () => {
      const bid = quotedLiquidation();
      mockedSorobanHelper.submitTransaction.mockImplementationOnce(async () => {
        mockedSorobanHelper.loadAuction.mockResolvedValue(undefined);
        throw new ContractError(ContractErrorType.PoolBadRequest);
      });
      expect(await bidderSubmitter.submit(bid)).toBe(true);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('simulation failed, auction closed'),
        expect.anything()
      );
      expect(bidderSubmitter.isDeferred(bid.auctionEntry, 999)).toBe(false);
      expect(mockDb.pendingFillEntries()).toEqual([]);
    });

    async function interrupted() {
      const bid = quotedLiquidation();
      const entry = bid.auctionEntry;
      mockedSorobanHelper.submitTransaction.mockImplementationOnce(async (_, __, options) => {
        options!.beforeSend!(hash, 1000, 6000);
        throw new Error('lost response');
      });
      expect(await bidderSubmitter.submit(bid)).toBe(true);
      expect(mockDb.getPendingFill(entry)).toMatchObject({
        hash,
        ledger: 1000,
        data: { block: 800, bid: new Map([['USD', 200n]]), lot: new Map([['USD', 400n]]) },
      });
      return bid;
    }

    const expired = {
      status: Api.GetTransactionStatus.NOT_FOUND,
      txHash: hash,
      oldestLedger: 990,
      latestLedger: 1000,
      oldestLedgerCloseTime: 1,
      latestLedgerCloseTime: 2,
    } as Api.GetMissingTransactionResponse;

    it('queues a fresh quote immediately after an accepted bid misses its ledger', async () => {
      const bid = quotedLiquidation();
      mockDb.setAuctionEntry(bid.auctionEntry);
      bidderSubmitter.processing = true;
      mockedSorobanHelper.submitTransaction.mockImplementationOnce(async (_, __, options) => {
        options!.beforeSend!(hash, 1000, 6000);
        throw new MissedLedger(expired);
      });
      await bidderSubmitter.submit(bid);
      expect(mockDb.pendingFillEntries()).toHaveLength(0);
      expect(mockedSorobanHelper.lookupTransaction).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('possible inclusion contention')
      );
      expect(bidderSubmitter.submissions).toHaveLength(1);
      const next = bidderSubmitter.submissions[0].submission;
      expect(next).toMatchObject({ expiredLedger: 1000 });
      // A lagging provider cannot replay the old ledger.
      await bidderSubmitter.submit(next);
      expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalledTimes(1);
      mockedSorobanHelper.loadLatestLedger.mockResolvedValueOnce(1000);
      mockedSorobanHelper.submitTransaction.mockImplementationOnce(async (_, __, options) => {
        options!.beforeSend!('new-hash', 1001, 6000);
        throw new Error('response unavailable');
      });
      await bidderSubmitter.submit(next);
      expect(mockedCalcAuctionFill).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        1001,
        mockedSorobanHelper,
        mockDb
      );
      expect(mockDb.getPendingFill(bid.auctionEntry)?.hash).toBe('new-hash');
    });

    it('reprices the live remainder after a competing fill, never a replacement', async () => {
      const bid = await interrupted();
      mockDb.setAuctionEntry(bid.auctionEntry);
      bidderSubmitter.processing = true;
      mockedSorobanHelper.lookupTransaction.mockResolvedValueOnce(expired);
      mockedSorobanHelper.loadAuction.mockResolvedValueOnce(
        new Auction(bid.auctionEntry.user_id, AuctionType.Liquidation, {
          block: 800,
          bid: new Map([['USD', 100n]]),
          lot: new Map([['USD', 200n]]),
        })
      );
      await bidderSubmitter.submit(bid);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('competing fill observed'));
      expect(bidderSubmitter.submissions).toHaveLength(1);
      const fresh = bidderSubmitter.submissions[0].submission;
      mockedSorobanHelper.loadLatestLedger.mockResolvedValueOnce(1001);
      mockedSorobanHelper.loadAuction.mockResolvedValueOnce(
        new Auction(bid.auctionEntry.user_id, AuctionType.Liquidation, {
          block: 1001,
          bid: new Map(),
          lot: new Map(),
        })
      );
      await bidderSubmitter.submit(fresh);
      expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalledTimes(1);
    });

    it.each([null, 0, 1001])(
      'keeps an unverified miss pending for oldest ledger %s',
      async (oldestLedger) => {
        const bid = quotedLiquidation();
        mockDb.setAuctionEntry(bid.auctionEntry);
        mockedSorobanHelper.submitTransaction.mockImplementationOnce(async (_, __, options) => {
          options!.beforeSend!(hash, 1000, 6000);
          throw new MissedLedger({
            ...expired,
            oldestLedger: oldestLedger as number,
            latestLedger: 1100,
          });
        });
        await bidderSubmitter.submit(bid);
        expect(mockDb.getPendingFill(bid.auctionEntry)?.hash).toBe(hash);
        expect(bidderSubmitter.submissions).toHaveLength(0);
      }
    );

    function configureFees() {
      APP_CONFIG.liquidationFees = {
        profitBps: 8500,
        minInclusionFee: 2500,
        maxInclusionFee: 3000,
        maxTransactionFee: 10000,
      };
      const timestamp = Math.floor(Date.now() / 1000);
      mockDb.setPriceEntries([
        { asset_id: XLM, price: 0.25, timestamp },
        { asset_id: 'USD', price: 1, timestamp },
      ]);
      const units = (amount: bigint) => Number(amount) / 10;
      mockedSorobanHelper.loadPool.mockResolvedValue({
        reserves: new Map([
          ['USD', { toAssetFromBTokenFloat: units, toAssetFromDTokenFloat: units }],
        ]),
      } as unknown as Pool);
      mockedSorobanHelper.loadPoolOracle.mockResolvedValue(mockPoolOracle);
      mockedGetFilledAvailableBalances.mockResolvedValue(new Map([[XLM, 1_0000000n]]));
    }

    it('passes the configured liquidation fee cap and defers an unaffordable fill', async () => {
      configureFees();
      const bid = quotedLiquidation();
      mockedSorobanHelper.submitTransaction.mockRejectedValueOnce(new FeeLimitError('over cap'));
      expect(await bidderSubmitter.submit(bid)).toBe(true);
      expect(mockedSorobanHelper.submitTransaction.mock.calls[0][2]?.feeBudget).toEqual({
        inclusion: 3000,
        minInclusionFee: 2500,
        remaining: 10000,
        profit: { available: 30600000, bps: 8500 },
      });
      expect(bidderSubmitter.isDeferred(bid.auctionEntry, 1000)).toBe(true);
      expect(mockDb.pendingFillEntries()).toHaveLength(0);
    });

    it.each(['partial', 'closed', 'price', 'stale'])(
      'discards a simulated quote on a %s change before signing',
      async (change) => {
        configureFees();
        const bid = quotedLiquidation();
        const broadcast = jest.fn();
        mockedSorobanHelper.submitTransaction.mockImplementationOnce(async (_, __, options) => {
          if (change === 'partial') {
            mockedSorobanHelper.loadAuction.mockResolvedValueOnce(
              new Auction(bid.auctionEntry.user_id, AuctionType.Liquidation, {
                block: 800,
                bid: new Map([['USD', 100n]]),
                lot: new Map([['USD', 200n]]),
              })
            );
          } else if (change === 'closed') {
            mockedSorobanHelper.loadAuction.mockResolvedValueOnce(undefined);
          } else {
            mockDb.setPriceEntries([
              {
                asset_id: XLM,
                price: 0.5,
                timestamp: Math.floor(Date.now() / 1000) - (change === 'stale' ? 301 : 0),
              },
            ]);
          }
          await options!.revalidate!(999);
          broadcast();
          throw new Error('invalidated quote sent');
        });
        expect(await bidderSubmitter.submit(bid)).toBe(true);
        expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalledTimes(1);
        expect(broadcast).not.toHaveBeenCalled();
        expect(mockDb.pendingFillEntries()).toHaveLength(0);
      }
    );

    it.each([
      ['SUCCESS', 1500n, 1500],
      ['FAILED', 4000n, 4000],
      ['FAILED', undefined, 6000],
      ['FAILED', -1n, 6000],
      ['FAILED', 10000n, 6000],
      ['NOT_FOUND', undefined, 0],
    ] as const)(
      'settles a reserved fee once after restart for %s with fee %s',
      async (status, feeCharged, expected) => {
        configureFees();
        const bid = await interrupted();
        const entry = bid.auctionEntry;
        const network = APP_CONFIG.networkPassphrase;
        const restarted = new BidderSubmitter(mockDb);
        restarted.processing = true;
        expect(mockDb.auctionSpent(entry, network)).toBe(6000);
        expect(mockDb.auctionSpent({ ...entry, start_block: 801 }, network)).toBe(0);
        expect(mockDb.auctionSpent(entry, 'other network')).toBe(0);
        mockedSorobanHelper.lookupTransaction.mockResolvedValueOnce({
          ...expired,
          latestLedger: 999,
        });
        await restarted.submit(bid);
        expect(mockDb.auctionSpent(entry, network)).toBe(6000);
        mockedSorobanHelper.lookupTransaction.mockResolvedValueOnce({
          ...expired,
          status,
          ledger: 1000,
          createdAt: 120,
          resultXdr: { feeCharged },
        } as any);
        await restarted.submit(bid);
        expect(mockDb.getPendingFill(entry)).toBeUndefined();
        expect(mockDb.resolveFill(hash, 'not-included')).toBe(false);
        expect(mockDb.auctionSpent(entry, network)).toBe(expected);
      }
    );

    it('shares one allowance across restores, failures, restarts and the remaining auction', async () => {
      configureFees();
      const bid = quotedLiquidation();
      const entry = bid.auctionEntry;
      const network = APP_CONFIG.networkPassphrase;
      mockedSorobanHelper.submitTransaction.mockImplementationOnce(async (_, __, options) => {
        options!.beforeRestore!(3000);
        options!.beforeSend!(hash, 1000, 6000);
        throw new Error('lost response');
      });
      await bidderSubmitter.submit(bid);
      expect(mockDb.auctionSpent(entry, network)).toBe(9000);
      mockedSorobanHelper.lookupTransaction.mockResolvedValueOnce({
        status: 'FAILED',
        txHash: hash,
        ledger: 1000,
        resultXdr: { feeCharged: 5000n },
      } as any);
      mockedSorobanHelper.loadAuction.mockResolvedValue(
        new Auction(entry.user_id, AuctionType.Liquidation, {
          block: 800,
          bid: new Map([['USD', 150n]]),
          lot: new Map([['USD', 300n]]),
        })
      );
      await bidderSubmitter.submit(bid);
      expect(mockDb.auctionSpent(entry, network)).toBe(8000);
      const restarted = new BidderSubmitter(mockDb);
      await restarted.submit(bid);
      expect(restarted.isDeferred(entry, 1000)).toBe(true);
      expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalledTimes(1);
    });

    it('rejects stale spend and rolls back the debit on a duplicate pending attempt', async () => {
      configureFees();
      const bid = await interrupted();
      const entry = bid.auctionEntry;
      const network = APP_CONFIG.networkPassphrase;
      const attempt = mockDb.getPendingFill(entry)!;
      expect(() => mockDb.reserveAuctionFee(entry, network, 0, 1000)).toThrow(FeeLimitError);
      expect(() => mockDb.savePendingFill({ ...attempt, hash: 'duplicate' }, 6000)).toThrow();
      expect(mockDb.auctionSpent(entry, network)).toBe(6000);
      jest.mocked(mockDb.setFilledAuctionEntry).mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      expect(() => mockDb.resolveFill(hash, 1500n, {} as FilledAuctionEntry)).toThrow('disk full');
      expect(mockDb.auctionSpent(entry, network)).toBe(6000);
      expect(mockDb.getPendingFill(entry)).toEqual(attempt);
    });

    it('recovers a missing response after restart and auction removal exactly once', async () => {
      const bid = await interrupted();
      const restarted = new BidderSubmitter(mockDb);
      restarted.processing = true;
      restarted.recoverPendingFills();
      restarted.recoverPendingFills();
      expect(restarted.submissions).toHaveLength(1);
      const job = restarted.submissions[0].submission;
      mockedSorobanHelper.lookupTransaction.mockResolvedValue({
        status: 'SUCCESS',
        txHash: hash,
        ledger: 1000,
        createdAt: 120,
        latestLedgerCloseTime: 150,
      } as any);
      await restarted.submit(job);
      await restarted.submit(job);
      expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalledTimes(1);
      expect(mockedSorobanHelper.loadAuction).toHaveBeenCalledTimes(1);
      expect(mockDb.setFilledAuctionEntry).toHaveBeenCalledTimes(1);
      expect(mockDb.setFilledAuctionEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          timestamp: 120,
          tx_hash: hash,
          fill_block: 1000,
          bid: new Map([['USD', 200n]]),
        })
      );
      expect(restarted.submissions.map((s) => s.submission.type)).toEqual(['bid', 'unwind']);
      expect(mockDb.getPendingFill(bid.auctionEntry)).toBeUndefined();
    });

    it('retains the hash for lagging, unavailable or pruned RPC history and warns once', async () => {
      const bid = await interrupted();
      mockedSorobanHelper.lookupTransaction
        .mockResolvedValueOnce({
          status: 'NOT_FOUND',
          txHash: hash,
          latestLedger: 999,
          oldestLedger: 1,
        } as any)
        .mockRejectedValueOnce(new Error('RPC down'))
        .mockResolvedValueOnce({
          status: 'NOT_FOUND',
          txHash: hash,
          latestLedger: 1100,
          oldestLedger: 1001,
        } as any)
        .mockResolvedValueOnce({ status: 'SUCCESS', txHash: 'different', ledger: 1000 } as any);
      for (let i = 0; i < 4; i++) await bidderSubmitter.submit(bid);
      expect(mockDb.getPendingFill(bid.auctionEntry)?.hash).toBe(hash);
      expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalledTimes(1);
      expect(mockedSendSlackNotif).toHaveBeenCalledTimes(1);
      expect(mockDb.setFilledAuctionEntry).not.toHaveBeenCalled();
    });

    it('backs off an unchanged failed execution but allows the replacement immediately', async () => {
      const bid = await interrupted();
      mockedSorobanHelper.lookupTransaction.mockResolvedValue({
        status: 'FAILED',
        txHash: hash,
        ledger: 1000,
      } as any);
      await bidderSubmitter.submit(bid);
      expect(bidderSubmitter.isDeferred(bid.auctionEntry, 1004)).toBe(true);
      expect(bidderSubmitter.isDeferred({ ...bid.auctionEntry, start_block: 1002 }, 1004)).toBe(
        false
      );
      expect(bidderSubmitter.isDeferred(bid.auctionEntry, 1005)).toBe(false);
    });

    it.each([
      ['FAILED', 'execution failed'],
      ['NOT_FOUND', 'expired without inclusion'],
    ])(
      'releases a confirmed %s outcome for a fresh quote without resubmitting',
      async (status, outcome) => {
        const bid = await interrupted();
        mockedSorobanHelper.lookupTransaction.mockResolvedValue({
          status,
          txHash: hash,
          ledger: 1000,
          latestLedger: 1000,
          oldestLedger: 500,
        } as any);
        mockedSorobanHelper.loadAuction.mockResolvedValue(
          new Auction(bid.auctionEntry.user_id, AuctionType.Liquidation, {
            block: 800,
            bid: new Map([['USD', 150n]]),
            lot: new Map([['USD', 300n]]),
          })
        );
        await bidderSubmitter.submit(bid);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(outcome + ', auction partial fill')
        );
        expect(mockDb.getPendingFill(bid.auctionEntry)).toBeUndefined();
        expect(bidderSubmitter.isDeferred(bid.auctionEntry, 1001)).toBe(false);
        expect(mockDb.setFilledAuctionEntry).not.toHaveBeenCalled();
        expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalledTimes(1);
      }
    );

    it('does not overwrite an unresolved hash or lose it on a failed settlement write', async () => {
      const bid = await interrupted();
      const row = mockDb.getPendingFill(bid.auctionEntry)!;
      expect(() => mockDb.savePendingFill({ ...row, hash: 'replacement' })).toThrow();
      jest.mocked(mockDb.setFilledAuctionEntry).mockImplementationOnce(() => {
        throw new Error('write failed');
      });
      mockedSorobanHelper.lookupTransaction.mockResolvedValue({
        status: 'SUCCESS',
        txHash: hash,
        ledger: 1000,
        createdAt: 120,
      } as any);
      await bidderSubmitter.submit(bid);
      expect(mockDb.getPendingFill(bid.auctionEntry)).toEqual(row);
      expect(mockDb.getPendingFill({ ...bid.auctionEntry, start_block: 801 })).toBeUndefined();
      expect(bidderSubmitter.submissions).toHaveLength(0);
    });
  });

  it('checks supported assets again using the primary auction before pricing or signing', async () => {
    const bid = liquidation(800);
    const auction = new Auction(bid.auctionEntry.user_id, AuctionType.Liquidation, {
      block: 800,
      bid: new Map([['unsupported', 1n]]),
      lot: new Map(),
    });
    mockedSorobanHelper.loadAuction.mockResolvedValue(auction);
    jest.replaceProperty(APP_CONFIG.pools[0], 'supportedBid', ['USD']);
    try {
      expect(await bidderSubmitter.submit(bid)).toBe(true);
      expect(canFillerBid).toHaveBeenCalledWith(mockPool.id, auction.data);
      expect(mockedCalcAuctionFill).not.toHaveBeenCalled();
      expect(mockedSorobanHelper.submitTransaction).not.toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('should submit a bid successfully', async () => {
    bidderSubmitter.addSubmission = jest.fn();

    let auction = new Auction(Keypair.random().publicKey(), AuctionType.Liquidation, {
      bid: new Map<string, bigint>([['USD', BigInt(1000)]]),
      lot: new Map<string, bigint>([['USD', BigInt(2000)]]),
      block: 800,
    });
    mockedSorobanHelper.loadAuction.mockResolvedValue(auction);
    let auction_fill: AuctionFill = {
      percent: 50,
      block: 1000,
      bidValue: 1.234,
      lotValue: 2.345,
      requests: [
        {
          request_type: RequestType.FillUserLiquidationAuction,
          address: auction.user,
          amount: 50n,
        },
      ],
    };
    mockedCalcAuctionFill.mockResolvedValue(auction_fill);
    let submissionResult: any = {
      // Inclusion is delayed 100 ledgers past the planned fill. The bid side
      // falls from 100% to 50%, while the lot remains at 100%.
      ledger: 1100,
      txHash: 'mock-tx-hash',
      latestLedgerCloseTime: Date.now(),
    };
    mockedSorobanHelper.submitTransaction.mockResolvedValue(submissionResult);

    const submission: AuctionBid = {
      type: BidderSubmissionType.BID,
      auctionEntry: {
        pool_id: mockPool.id,
        user_id: auction.user,
        auction_type: AuctionType.Liquidation,
        filler: fillerPubkey,
        start_block: 800,
        fill_block: 1000,
      } as AuctionEntry,
    };

    const result = await bidderSubmitter.submit(submission);

    const expectedFillEntry: FilledAuctionEntry = {
      tx_hash: 'mock-tx-hash',
      pool_id: mockPool.id,
      filler: submission.auctionEntry.filler,
      user_id: auction.user,
      auction_type: submission.auctionEntry.auction_type,
      bid: new Map<string, bigint>([['USD', BigInt(250)]]),
      bid_total: auction_fill.bidValue / 2,
      lot: new Map<string, bigint>([['USD', BigInt(1000)]]),
      lot_total: auction_fill.lotValue,
      est_profit: auction_fill.lotValue - auction_fill.bidValue / 2,
      fill_block: submissionResult.ledger,
      timestamp: submissionResult.latestLedgerCloseTime,
    };
    expect(result).toBe(true);
    expect(mockedSorobanHelper.loadAuction).toHaveBeenCalledWith(
      mockPool.id,
      submission.auctionEntry.user_id,
      submission.auctionEntry.auction_type
    );
    expect(mockedSorobanHelper.setFeeLevel).toHaveBeenCalledTimes(0);
    // only interest auctions require acquiring a bid token
    expect(mockedPrepareInterestBid).not.toHaveBeenCalled();
    expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalled();
    expect(mockDb.setFilledAuctionEntry).toHaveBeenCalledWith(expectedFillEntry);
    expect(bidderSubmitter.addSubmission).toHaveBeenCalledWith(
      {
        type: BidderSubmissionType.UNWIND,
        poolId: mockPool.id,
        filledAuction: {
          type: submission.auctionEntry.auction_type,
          user: submission.auctionEntry.user_id,
          scaleBlock: submissionResult.ledger,
          filled: false,
          fillHash: undefined,
          data: {
            bid: expectedFillEntry.bid,
            lot: expectedFillEntry.lot,
            block: submission.auctionEntry.start_block,
          },
        } as ScaledAuction,
      },
      2
    );
  });

  it('should submit a high includsion fee bid with high profit', async () => {
    bidderSubmitter.addSubmission = jest.fn();

    let auction = new Auction(Keypair.random().publicKey(), AuctionType.Liquidation, {
      bid: new Map<string, bigint>([['USD', BigInt(1000)]]),
      lot: new Map<string, bigint>([['USD', BigInt(2000)]]),
      block: 800,
    });
    mockedSorobanHelper.loadAuction.mockResolvedValue(auction);
    let auction_fill: AuctionFill = {
      percent: 50,
      block: 1000,
      bidValue: 12.34,
      lotValue: 23.45,
      requests: [
        {
          request_type: RequestType.FillUserLiquidationAuction,
          address: auction.user,
          amount: 50n,
        },
      ],
    };
    mockedCalcAuctionFill.mockResolvedValue(auction_fill);
    let submissionResult: any = {
      ledger: 1000,
      txHash: 'mock-tx-hash',
      latestLedgerCloseTime: Date.now(),
    };
    mockedSorobanHelper.submitTransaction.mockResolvedValue(submissionResult);

    const submission: AuctionBid = {
      type: BidderSubmissionType.BID,
      auctionEntry: {
        pool_id: mockPool.id,
        user_id: auction.user,
        auction_type: AuctionType.Liquidation,
        filler: fillerPubkey,
        start_block: 800,
        fill_block: 1000,
      } as AuctionEntry,
    };

    const result = await bidderSubmitter.submit(submission);

    const expectedFillEntry: FilledAuctionEntry = {
      tx_hash: 'mock-tx-hash',
      pool_id: mockPool.id,
      filler: submission.auctionEntry.filler,
      user_id: auction.user,
      auction_type: submission.auctionEntry.auction_type,
      bid: new Map<string, bigint>([['USD', BigInt(500)]]),
      bid_total: auction_fill.bidValue,
      lot: new Map<string, bigint>([['USD', BigInt(1000)]]),
      lot_total: auction_fill.lotValue,
      est_profit: auction_fill.lotValue - auction_fill.bidValue,
      fill_block: submissionResult.ledger,
      timestamp: submissionResult.latestLedgerCloseTime,
    };
    expect(result).toBe(true);
    expect(mockedSorobanHelper.loadAuction).toHaveBeenCalledWith(
      mockPool.id,
      submission.auctionEntry.user_id,
      submission.auctionEntry.auction_type
    );
    expect(mockedSorobanHelper.setFeeLevel).toHaveBeenCalledWith('high');
    expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalled();
    expect(mockDb.setFilledAuctionEntry).toHaveBeenCalledWith(expectedFillEntry);
    expect(bidderSubmitter.addSubmission).toHaveBeenCalledWith(
      {
        type: BidderSubmissionType.UNWIND,
        poolId: mockPool.id,
        filledAuction: {
          type: submission.auctionEntry.auction_type,
          user: submission.auctionEntry.user_id,
          scaleBlock: auction_fill.block,
          filled: false,
          fillHash: undefined,
          data: {
            bid: expectedFillEntry.bid,
            lot: expectedFillEntry.lot,
            block: submission.auctionEntry.start_block,
          },
        } as ScaledAuction,
      },
      2
    );
  });

  it('returns true if auction is undefined to return auction entry to handler', async () => {
    bidderSubmitter.addSubmission = jest.fn();
    mockedSorobanHelper.loadAuction.mockResolvedValue(undefined);
    mockedSorobanHelperConstructor.mockReturnValue(mockedSorobanHelper);
    const submission: AuctionBid = {
      type: BidderSubmissionType.BID,
      auctionEntry: {
        pool_id: mockPool.id,
        user_id: 'test-user',
        auction_type: AuctionType.Liquidation,
      } as AuctionEntry,
    };

    const result = await bidderSubmitter.submit(submission);

    expect(result).toBe(true);
  });

  it('should manage positions during unwind', async () => {
    const fillerBalance = new Map<string, bigint>([['USD', 123n]]);
    const unwindRequest: Request[] = [
      {
        request_type: RequestType.Repay,
        address: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
        amount: 123n,
      },
    ];

    bidderSubmitter.addSubmission = jest.fn();
    mockedSorobanHelper.loadPool.mockResolvedValue(mockPool);
    mockedSorobanHelper.loadPoolOracle.mockResolvedValue(mockPoolOracle);
    mockedSorobanHelper.loadUser.mockResolvedValue(
      new PoolUser('test-user', new Positions(new Map(), new Map(), new Map()), new Map())
    );
    mockedSorobanHelper.submitTransaction.mockResolvedValue({
      ledger: 12345,
      txHash: 'mock-tx-hash',
    } as Api.GetSuccessfulTransactionResponse);
    mockedGetFilledAvailableBalances.mockResolvedValue(fillerBalance);

    mockedManagePositions.mockReturnValue(unwindRequest);

    const submission: FillerUnwind = {
      type: BidderSubmissionType.UNWIND,
      poolId: mockPool.id,
      filledAuction: {
        type: AuctionType.Liquidation,
        user: Keypair.random().publicKey(),
        data: {
          bid: new Map<string, bigint>(),
          lot: new Map<string, bigint>(),
          block: 0,
        },
        scaleBlock: 0,
        filled: true,
        fillHash: 'hash',
      },
    };
    let result = await bidderSubmitter.submit(submission);

    expect(result).toBe(true);
    expect(mockedGetFilledAvailableBalances).toHaveBeenCalledWith(
      ['USD', ...Array.from(mockPool.reserves.keys())],
      mockedSorobanHelper
    );
    expect(mockedManagePositions).toHaveBeenCalled();
    expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalled();
    expect(bidderSubmitter.addSubmission).toHaveBeenCalledWith(submission, 2);
  });

  it('should stop submitting unwind events when no action is taken', async () => {
    const fillerBalance = new Map<string, bigint>([['USD', 123n]]);
    const unwindRequest: Request[] = [];

    bidderSubmitter.addSubmission = jest.fn();
    mockedSorobanHelper.loadPool.mockResolvedValue(mockPool);
    mockedSorobanHelper.loadPoolOracle.mockResolvedValue(mockPoolOracle);
    mockedSorobanHelper.loadUser.mockResolvedValue(
      new PoolUser('test-user', new Positions(new Map(), new Map(), new Map()), new Map())
    );
    mockedGetFilledAvailableBalances.mockResolvedValue(fillerBalance);

    mockedManagePositions.mockReturnValue(unwindRequest);

    const submission: FillerUnwind = {
      type: BidderSubmissionType.UNWIND,
      poolId: mockPool.id,
      filledAuction: {
        type: AuctionType.BadDebt,
        user: Keypair.random().publicKey(),
        data: {
          bid: new Map<string, bigint>(),
          lot: new Map<string, bigint>(),
          block: 0,
        },
        scaleBlock: 0,
        filled: true,
        fillHash: 'hash',
      },
    };
    let result = await bidderSubmitter.submit(submission);

    expect(result).toBe(true);
    expect(mockedGetFilledAvailableBalances).toHaveBeenCalledWith(
      ['USD', ...Array.from(mockPool.reserves.keys())],
      mockedSorobanHelper
    );
    expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalledTimes(0);
    expect(bidderSubmitter.addSubmission).toHaveBeenCalledTimes(0);
  });

  it('should stop submitting unwind events and send slack notification when liabilities remain', async () => {
    const fillerBalance = new Map<string, bigint>([['USD', 123n]]);
    const unwindRequest: Request[] = [];
    const fillerPositions = new Positions(new Map([[0, 123n]]), new Map([[1, 123n]]), new Map());

    bidderSubmitter.addSubmission = jest.fn();
    mockedSorobanHelper.loadPool.mockResolvedValue(mockPool);
    mockedSorobanHelper.loadPoolOracle.mockResolvedValue(mockPoolOracle);
    mockedSorobanHelper.loadUser.mockResolvedValue(
      new PoolUser('test-user', fillerPositions, new Map())
    );
    mockedGetFilledAvailableBalances.mockResolvedValue(fillerBalance);

    mockedManagePositions.mockReturnValue(unwindRequest);

    const submission: FillerUnwind = {
      type: BidderSubmissionType.UNWIND,
      poolId: mockPool.id,
      filledAuction: {
        type: AuctionType.Liquidation,
        user: Keypair.random().publicKey(),
        data: {
          bid: new Map<string, bigint>(),
          lot: new Map<string, bigint>(),
          block: 0,
        },
        scaleBlock: 0,
        filled: true,
        fillHash: 'hash',
      },
    };
    let result = await bidderSubmitter.submit(submission);

    expect(result).toBe(true);
    expect(mockedGetFilledAvailableBalances).toHaveBeenCalledWith(
      ['USD', ...Array.from(mockPool.reserves.keys())],
      mockedSorobanHelper
    );
    expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalledTimes(0);
    expect(bidderSubmitter.addSubmission).toHaveBeenCalledTimes(0);
    expect(mockedSendSlackNotif).toHaveBeenCalledWith(
      `Filler has liabilities that cannot be removed\n` +
        `Filler: ${fillerPubkey}\n` +
        `Pool: ${submission.poolId}\n` +
        `Positions: ${stringify(fillerPositions, 2)}`,
      'high'
    );
  });

  it('should recover persisted atomic claims without queuing duplicates', () => {
    const claim = {
      id: `${mockPool.id}:${AuctionType.Interest}:750`,
      filler_address: mockPool.id,
      pool_id: mockPool.id,
      auction_type: AuctionType.Interest,
      assets: ['USD'],
    };
    APP_CONFIG.auctionFillerAddress = mockPool.id;
    mockDb.getAllPendingClaimEntries = jest.fn().mockReturnValue([claim]);
    bidderSubmitter.addSubmission = jest.fn((submission, maxRetries) => {
      bidderSubmitter['submissions'].push({
        retries: maxRetries,
        timestamp: 0,
        minRetryTimeout: 1000,
        submission,
      });
    });

    bidderSubmitter.recoverPendingClaims();
    bidderSubmitter.recoverPendingClaims();

    expect(bidderSubmitter.addSubmission).toHaveBeenCalledTimes(1);
    expect(bidderSubmitter.addSubmission).toHaveBeenCalledWith(
      expect.objectContaining({
        type: BidderSubmissionType.UNWIND,
        poolId: mockPool.id,
        claimAuctionFiller: true,
        auctionFillerAddress: mockPool.id,
        pendingClaimId: claim.id,
        claimAssets: claim.assets,
      }),
      2
    );
  });

  it('should delete a persisted atomic claim only after a confirmed claim transaction', async () => {
    APP_CONFIG.auctionFillerAddress = mockPool.id;
    mockedSorobanHelper.submitTransaction.mockResolvedValue({
      ledger: 12345,
      txHash: 'claim-hash',
    } as Api.GetSuccessfulTransactionResponse);
    const pendingClaimId = `${mockPool.id}:${AuctionType.Interest}:750`;
    const submission: FillerUnwind = {
      type: BidderSubmissionType.UNWIND,
      poolId: mockPool.id,
      claimAuctionFiller: true,
      auctionFillerAddress: mockPool.id,
      pendingClaimId,
      claimAssets: ['CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'],
      filledAuction: {
        type: AuctionType.Interest,
        user: fillerPubkey,
        data: {
          bid: new Map(),
          lot: new Map([['CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75', 1n]]),
          block: 750,
        },
        scaleBlock: 1000,
        filled: true,
        fillHash: 'fill-hash',
      },
    };

    await expect(bidderSubmitter.submit(submission)).resolves.toBe(true);

    expect(mockDb.deletePendingClaimEntry).toHaveBeenCalledWith(pendingClaimId);
  });

  describe('interest auctions', () => {
    const tierToken = 'CDQMIKIHKA5UY3FQJ2UDTLNX3GOPD3GPNZWSPTOBVOHEUMQJQXOPC7Y3';
    const backstop = 'CAHCUKBPTW5DR5RNXOHCTJD5U76A6EEZXYZAQFRQEEQRXQ3CRUZ6Z3MO';
    let auction: Auction;
    let submission: AuctionBid;

    beforeEach(() => {
      bidderSubmitter.addSubmission = jest.fn();
      auction = new Auction(backstop, AuctionType.Interest, {
        bid: new Map<string, bigint>([[tierToken, BigInt(1000e7)]]),
        lot: new Map<string, bigint>([
          ['CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75', BigInt(70e7)],
        ]),
        block: 750,
      });
      mockedSorobanHelper.loadAuction.mockResolvedValue(auction);
      mockedCalcAuctionFill.mockResolvedValue({
        percent: 100,
        block: 1000,
        bidValue: 60,
        fullBidValue: 80,
        lotValue: 70,
        requests: [
          { request_type: RequestType.FillInterestAuction, address: backstop, amount: 100n },
        ],
      });
      submission = {
        type: BidderSubmissionType.BID,
        auctionEntry: {
          pool_id: mockPool.id,
          user_id: backstop,
          auction_type: AuctionType.Interest,
          filler: fillerPubkey,
          start_block: 750,
          fill_block: 1000,
        } as AuctionEntry,
      };
    });

    it('prepares the bid token then fills the interest auction directly with the pool', async () => {
      mockedSorobanHelper.submitTransaction.mockResolvedValue({
        ledger: 1001,
        txHash: 'mock-tx-hash',
        latestLedgerCloseTime: Date.now(),
      } as any);

      const result = await bidderSubmitter.submit(submission);

      expect(result).toBe(true);
      // latest ledger is 999, so the next ledger is 1000
      expect(mockedPrepareInterestBid).toHaveBeenCalledWith(
        mockPool.id,
        auction,
        100,
        1000,
        80,
        mockedSorobanHelper,
        mockDb
      );
      expect(mockedSorobanHelper.submitTransaction).toHaveBeenCalledTimes(1);
      const body = xdr.expectUnionVariant(
        xdr.Operation.fromXDR(mockedSorobanHelper.submitTransaction.mock.calls[0][0], 'base64')
          .body,
        'invokeHostFunction'
      );
      const submitOp = xdr.expectUnionVariant(
        body.invokeHostFunctionOp.hostFunction,
        'hostFunctionTypeInvokeContract'
      ).invokeContract;
      expect(submitOp.functionName.toString()).toEqual('submit');
      expect(Address.fromScAddress(submitOp.contractAddress).toString()).toEqual(mockPool.id);
      // the bid is prepared before the fill is submitted
      expect(mockedPrepareInterestBid.mock.invocationCallOrder[0]).toBeLessThan(
        mockedSorobanHelper.submitTransaction.mock.invocationCallOrder[0]
      );
      expect(mockedSorobanHelper.submitTransaction.mock.calls[0][2]).toEqual({
        prepareAuthForLedger: expect.any(Function),
      });
      expect(mockDb.setFilledAuctionEntry).toHaveBeenCalled();
      // the lot is sent directly to the filler, so no unwind is required
      expect(bidderSubmitter.addSubmission).not.toHaveBeenCalled();
    });

    it('keeps high percentile fees for profitable direct bid preparation', async () => {
      mockedCalcAuctionFill.mockResolvedValueOnce({
        percent: 100,
        block: 1000,
        bidValue: 55,
        fullBidValue: 75,
        lotValue: 70,
        requests: [],
      });
      mockedPrepareInterestBid.mockRejectedValueOnce(new Error('stop after preparation'));
      await bidderSubmitter.submit(submission);
      expect(mockedSorobanHelper.setFeeLevel).toHaveBeenCalledWith('high');
      expect(mockedSorobanHelper.setFeeLevel.mock.invocationCallOrder[0]).toBeLessThan(
        mockedPrepareInterestBid.mock.invocationCallOrder[0]
      );
    });

    it('persists an atomic lot claim before submitting the fill', async () => {
      const blnt = 'CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV';
      const xlm = 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA';
      const blntXlm = 'CAUIKL3IYGMERDRUN6YSCLWVAKIFG5Q4YJHUKM4S4NJZQIA3BAS6OJPK';
      APP_CONFIG.auctionFillerAddress = mockPool.id;
      APP_CONFIG.auctionFillerBlntAddress = blnt;
      APP_CONFIG.auctionFillerXlmAddress = xlm;
      APP_CONFIG.auctionFillerBlntUsdcAddress = tierToken;
      APP_CONFIG.auctionFillerBlntXlmAddress = blntXlm;
      APP_CONFIG.slippage = 0.01;
      mockedSorobanHelper.loadAuctionSnapshot.mockResolvedValueOnce({ ledger: 999, auction });
      mockedSorobanHelper.simContractCall.mockResolvedValue(
        nativeToScVal(fillerPubkey, { type: 'address' })
      );
      mockedSorobanHelper.loadCometTokens
        .mockResolvedValueOnce([blnt, APP_CONFIG.usdcAddress])
        .mockResolvedValueOnce([blnt, xlm]);
      mockedSorobanHelper.simCometDepositTokenIn.mockResolvedValue(50_000_000n);
      mockedSorobanHelper.submitTransaction.mockResolvedValue({
        ledger: 1002,
        txHash: 'atomic-fill-hash',
        latestLedgerCloseTime: Date.now(),
      } as any);

      await expect(bidderSubmitter.submit(submission)).resolves.toBe(true);

      const pendingClaimId = `${mockPool.id}:${backstop}:${AuctionType.Interest}:750`;
      const setPendingClaim = mockDb.setPendingClaimEntry as jest.Mock;
      const setFilledAuction = mockDb.setFilledAuctionEntry as jest.Mock;
      expect(setPendingClaim).toHaveBeenCalledWith({
        id: pendingClaimId,
        filler_address: mockPool.id,
        pool_id: mockPool.id,
        auction_type: AuctionType.Interest,
        assets: [APP_CONFIG.usdcAddress],
      });
      expect(setPendingClaim.mock.invocationCallOrder[0]).toBeLessThan(
        mockedSorobanHelper.submitTransaction.mock.invocationCallOrder[0]
      );
      const recordedFill = setFilledAuction.mock.calls[0][0];
      expect(recordedFill.bid_total).toBeCloseTo(59.2);
      expect(recordedFill.lot_total).toBeCloseTo(70);
      expect(recordedFill.est_profit).toBeCloseTo(10.8);
      expect(recordedFill.fill_block).toBe(1002);
      expect(bidderSubmitter.addSubmission).toHaveBeenCalledWith(
        expect.objectContaining({
          claimAuctionFiller: true,
          auctionFillerAddress: mockPool.id,
          pendingClaimId,
          claimAssets: [APP_CONFIG.usdcAddress],
        }),
        2
      );
    });

    it('does not fill if preparing the bid fails', async () => {
      mockedPrepareInterestBid.mockRejectedValue(new Error('Insufficient USDC to bid'));

      const result = await bidderSubmitter.submit(submission);

      expect(result).toBe(false);
      expect(mockedSorobanHelper.submitTransaction).not.toHaveBeenCalled();
      expect(mockDb.setFilledAuctionEntry).not.toHaveBeenCalled();
    });

    describe('bid preparation', () => {
      let prep: InterestBidPrep;

      beforeEach(() => {
        mockedPrepareInterestBid.mockResolvedValue(undefined);
        prep = {
          type: BidderSubmissionType.PREPARE,
          auctionEntry: submission.auctionEntry,
          fillBlock: 1000,
          percent: 100,
          fullBidValue: 80,
        };
      });

      it('prepares the bid for the planned fill block ahead of time', async () => {
        mockedSorobanHelper.loadLatestLedger.mockResolvedValue(990);

        await expect(bidderSubmitter.submit(prep)).resolves.toBe(true);

        expect(mockedPrepareInterestBid).toHaveBeenCalledWith(
          mockPool.id,
          auction,
          100,
          1000,
          80,
          mockedSorobanHelper,
          mockDb,
          2
        );
        expect(mockedCalcAuctionFill).toHaveBeenCalledWith(
          APP_CONFIG.pools[0],
          auction,
          991,
          mockedSorobanHelper,
          mockDb
        );
        expect(mockedSorobanHelper.submitTransaction).not.toHaveBeenCalled();
      });

      function mockRequote(block: number, fullBidValue: number) {
        mockedSorobanHelper.loadLatestLedger.mockResolvedValue(990);
        mockedCalcAuctionFill.mockResolvedValue({
          percent: 100,
          block,
          bidValue: 60,
          fullBidValue,
          lotValue: 70,
          requests: [],
        });
      }

      it.each([
        ['the fill block moved later', 1001, 80],
        // e.g. a force filled auction, where the fill block is capped
        ['the bid costs more at the same fill block', 1000, 81],
        ['the fill is now due', 991, 80],
      ])('does not acquire tokens if %s while queued', async (_reason, block, fullBidValue) => {
        mockRequote(block, fullBidValue);

        await expect(bidderSubmitter.submit(prep)).resolves.toBe(true);

        expect(mockedPrepareInterestBid).not.toHaveBeenCalled();
      });

      it.each([
        ['queued', 80.5, 80],
        ['current', 75, 75],
      ])('limits the cost to the %s quote when it is lower', async (_name, current, limit) => {
        mockRequote(998, current);

        await expect(bidderSubmitter.submit(prep)).resolves.toBe(true);

        expect(mockedPrepareInterestBid).toHaveBeenCalledWith(
          mockPool.id,
          auction,
          100,
          998,
          limit,
          mockedSorobanHelper,
          mockDb,
          2
        );
      });

      async function expectSkippedInterestAuction() {
        mockedSorobanHelper.loadLatestLedger.mockResolvedValueOnce(990);
        await expect(bidderSubmitter.submit(prep)).resolves.toBe(true);
        await expect(bidderSubmitter.submit(submission)).resolves.toBe(true);

        expect(mockedCalcAuctionFill).not.toHaveBeenCalled();
        expect(mockedPrepareInterestBid).not.toHaveBeenCalled();
        expect(mockedSorobanHelper.submitTransaction).not.toHaveBeenCalled();
      }

      it('discards queued work when the interest auction is gone', async () => {
        mockedSorobanHelper.loadAuction.mockResolvedValue(undefined);
        await expectSkippedInterestAuction();
      });

      it('discards queued work even when the replacement has the same supported assets', async () => {
        mockedSorobanHelper.loadAuction.mockResolvedValue(
          new Auction(backstop, AuctionType.Interest, { ...auction.data, block: 990 })
        );
        await expectSkippedInterestAuction();
      });

      it.each(['supportedBid', 'supportedLot'] as const)(
        'checks %s on the live auction before preparing or filling',
        async (field) => {
          const restriction = jest.replaceProperty(APP_CONFIG.pools[0], field, ['other']);
          try {
            await expectSkippedInterestAuction();
          } finally {
            restriction.restore();
          }
        }
      );

      it('skips preparation once the fill block is next', async () => {
        mockedSorobanHelper.loadLatestLedger.mockResolvedValue(999);

        await expect(bidderSubmitter.submit(prep)).resolves.toBe(true);

        expect(mockedPrepareInterestBid).not.toHaveBeenCalled();
      });

      it('skips preparation when the atomic auction filler is configured', async () => {
        APP_CONFIG.auctionFillerAddress = mockPool.id;
        mockedSorobanHelper.loadLatestLedger.mockResolvedValue(990);

        await expect(bidderSubmitter.submit(prep)).resolves.toBe(true);

        expect(mockedPrepareInterestBid).not.toHaveBeenCalled();
      });

      it('retries a transient failure but stops if the interest tier rotates before retry', async () => {
        mockedSorobanHelper.loadLatestLedger.mockResolvedValue(990);
        mockedPrepareInterestBid.mockRejectedValueOnce(new Error('approve failed'));
        await expect(bidderSubmitter.submit(prep)).resolves.toBe(false);

        mockedSorobanHelper.loadAuction.mockResolvedValue(
          new Auction(backstop, AuctionType.Interest, {
            ...auction.data,
            block: 991,
            bid: new Map([[APP_CONFIG.usdcAddress, 100_0000000n]]),
          })
        );
        await expect(bidderSubmitter.submit(prep)).resolves.toBe(true);
        expect(mockedPrepareInterestBid).toHaveBeenCalledTimes(1);
      });

      it('detects a queued preparation for the auction', () => {
        bidderSubmitter.submissions = [
          { retries: 2, timestamp: 0, minRetryTimeout: 1000, submission: prep },
        ];
        expect(bidderSubmitter.containsPrepare(submission.auctionEntry)).toBe(true);
        expect(
          bidderSubmitter.containsPrepare({ ...submission.auctionEntry, start_block: 990 })
        ).toBe(false);
        expect(bidderSubmitter.containsAuction(submission.auctionEntry)).toBe(false);
        expect(
          bidderSubmitter.containsPrepare({ ...submission.auctionEntry, user_id: 'other' })
        ).toBe(false);
      });
    });
  });

  it('should return true if auction is in the queue', () => {
    const auctionEntry: AuctionEntry = {
      pool_id: mockPool.id,
      user_id: 'test-user',
      auction_type: AuctionType.Liquidation,
    } as AuctionEntry;

    bidderSubmitter.addSubmission(
      {
        type: BidderSubmissionType.BID,
        auctionEntry: auctionEntry,
      } as AuctionBid,
      1
    );

    expect(bidderSubmitter.containsAuction(auctionEntry)).toBe(true);
  });

  it('should return false if auction is not in the queue', () => {
    const auctionEntry: AuctionEntry = {
      pool_id: mockPool.id,
      user_id: 'test-user',
      auction_type: AuctionType.Liquidation,
    } as AuctionEntry;

    bidderSubmitter['submissions'] = [];

    expect(bidderSubmitter.containsAuction(auctionEntry)).toBe(false);
  });

  it('should distinguish auctions with the same type and user in different pools', () => {
    const queuedAuction: AuctionEntry = {
      pool_id: mockPool.id,
      user_id: 'test-user',
      auction_type: AuctionType.Interest,
    } as AuctionEntry;
    bidderSubmitter.addSubmission(
      {
        type: BidderSubmissionType.BID,
        auctionEntry: queuedAuction,
      } as AuctionBid,
      1
    );

    expect(
      bidderSubmitter.containsAuction({
        ...queuedAuction,
        pool_id: 'CB2GWHIXFZ2L6KTVKGWMLTV67B3HTGC4UKTHDLQHNWQE6O7VDXP3EAGT',
      })
    ).toBe(false);
  });

  it('should handle dropped bid', async () => {
    const submission: AuctionBid = {
      type: BidderSubmissionType.BID,
      auctionEntry: {
        user_id: 'test-user',
        pool_id: mockPool.id,
        auction_type: AuctionType.Liquidation,
        start_block: 900,
        fill_block: 1000,
      } as AuctionEntry,
    };

    await bidderSubmitter.onDrop(submission);

    expect(mockDb.deleteAuctionEntry).toHaveBeenCalledTimes(0);
    expect(logger.error).toHaveBeenCalledWith(
      `Dropped auction bid\n` +
        `Type: ${AuctionType[submission.auctionEntry.auction_type]}\n` +
        `Pool: ${mockPool.id}\n` +
        `User: ${submission.auctionEntry.user_id}\n` +
        `Start Block: ${submission.auctionEntry.start_block}\n` +
        `Fill Block: ${submission.auctionEntry.fill_block}\n` +
        `Filler: ${fillerPubkey}\n`
    );
    expect(mockedSendSlackNotif).toHaveBeenCalledWith(
      `Dropped auction bid\n` +
        `Type: ${AuctionType[submission.auctionEntry.auction_type]}\n` +
        `Pool: ${mockPool.id}\n` +
        `User: ${submission.auctionEntry.user_id}\n` +
        `Start Block: ${submission.auctionEntry.start_block}\n` +
        `Fill Block: ${submission.auctionEntry.fill_block}\n` +
        `Filler: ${fillerPubkey}\n`,
      'high'
    );
  });

  it('should handle dropped unwind', async () => {
    const submission: FillerUnwind = {
      type: BidderSubmissionType.UNWIND,
      poolId: mockPool.id,
      filledAuction: {
        type: AuctionType.Liquidation,
        user: fillerPubkey,
        data: {
          bid: new Map<string, bigint>(),
          lot: new Map<string, bigint>(),
          block: 0,
        },
        scaleBlock: 0,
        filled: true,
        fillHash: 'hash',
      },
    };

    await bidderSubmitter.onDrop(submission);

    expect(logger.error).toHaveBeenCalledWith(
      `Dropped filler unwind\n` + `Filler: ${fillerPubkey}\n` + `Pool: ${mockPool.id}`
    );
    expect(mockedSendSlackNotif).toHaveBeenCalledWith(
      `Dropped filler unwind\n` + `Filler: ${fillerPubkey}\n` + `Pool: ${mockPool.id}`,
      'high'
    );
  });
});
