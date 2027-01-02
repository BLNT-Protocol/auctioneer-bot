import { Auction } from '@blnt-protocol/blnt-sdk';
import { Keypair } from '@stellar/stellar-sdk';
import { AuctionFill, calculateAuctionFill } from '../src/auction';
import { BidderHandler } from '../src/bidder_handler';
import { AuctionBid, BidderSubmissionType, BidderSubmitter } from '../src/bidder_submitter';
import { AppEvent, EventType, LedgerEvent } from '../src/events';
import { APP_CONFIG, AppConfig, PoolConfig } from '../src/utils/config';
import { AuctioneerDatabase, AuctionEntry, AuctionType } from '../src/utils/db';
import { logger } from '../src/utils/logger';
import { NotificationLevel, sendNotification } from '../src/utils/notifier';
import { SorobanHelper } from '../src/utils/soroban_helper';
import { inMemoryAuctioneerDb } from './helpers/mocks';

jest.mock('../src/utils/logger.js', () => ({
  logger: {
    error: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
  },
}));
jest.mock('../src/utils/config.js', () => {
  let config: AppConfig = {
    backstopAddress: 'backstopAddress',
    workerKeypair: Keypair.random(),
    fillerKeypair: Keypair.random(),
    pools: [
      {
        poolAddress: 'pool1',
        primaryAsset: 'USD',
        minPrimaryCollateral: 100n,
        minHealthFactor: 1.1,
        defaultProfitPct: 0.05,
        forceFill: true,
        supportedBid: ['USD', 'BTC', 'LP', 'XLM'],
        supportedLot: ['USD', 'BTC', 'ETH'],
      },
      {
        poolAddress: 'pool2',
        primaryAsset: 'USD',
        minPrimaryCollateral: 100n,
        minHealthFactor: 1.1,
        defaultProfitPct: 0.05,
        forceFill: true,
        supportedBid: ['USD', 'BTC', 'LP', 'XLM'],
        supportedLot: ['USD', 'BTC', 'ETH'],
      },
    ],
  } as AppConfig;
  return {
    APP_CONFIG: config,
  };
});
jest.mock('../src/liquidations');
jest.mock('../src/utils/soroban_helper');
jest.mock('../src/bidder_submitter');
jest.mock('../src/auction');
jest.mock('../src/utils/notifier');

describe('BidderHandler', () => {
  let bidderHandler: BidderHandler;
  let db: AuctioneerDatabase;
  let mockedBidderSubmitter: jest.Mocked<BidderSubmitter>;
  let mockedSorobanHelper: jest.Mocked<SorobanHelper> =
    new SorobanHelper() as jest.Mocked<SorobanHelper>;
  let mockedCalcAuctionFill = calculateAuctionFill as jest.MockedFunction<
    typeof calculateAuctionFill
  >;
  let mockedSendSlackNotif = sendNotification as jest.MockedFunction<typeof sendNotification>;

  beforeEach(() => {
    jest.resetAllMocks();
    db = inMemoryAuctioneerDb();
    mockedBidderSubmitter = new BidderSubmitter(db) as jest.Mocked<BidderSubmitter>;
    jest.mocked(SorobanHelper).mockImplementation(() => mockedSorobanHelper);
    jest.mocked(SorobanHelper.forObservation).mockReturnValue(mockedSorobanHelper);
    bidderHandler = new BidderHandler(db, mockedBidderSubmitter);
  });

  describe('liquidation progress alerts', () => {
    const entry: AuctionEntry = {
      pool_id: 'pool1',
      user_id: 'borrower',
      filler: APP_CONFIG.fillerKeypair.publicKey(),
      auction_type: AuctionType.Liquidation,
      start_block: 800,
      fill_block: 1000,
      updated: 990,
    };
    function live(block: number, remaining = 200n) {
      return new Auction(entry.user_id, AuctionType.Liquidation, {
        bid: new Map([['USD', remaining]]),
        lot: new Map([['EUR', remaining]]),
        block,
      });
    }
    async function tick(ledger: number) {
      await bidderHandler.processEvent({ type: EventType.LEDGER, ledger } as LedgerEvent);
      await new Promise((resolve) => setImmediate(resolve));
    }
    beforeEach(() => {
      db.setAuctionEntry(entry);
      mockedSorobanHelper.loadAuction.mockResolvedValue(live(800));
      mockedBidderSubmitter.containsAuction.mockReturnValue(true);
    });

    it('keeps a future observation out of the persisted quote and queues a due primary bid', async () => {
      const observer = { loadAuction: jest.fn().mockResolvedValue(live(5000)) };
      jest
        .mocked(SorobanHelper.forObservation)
        .mockReturnValue(observer as unknown as SorobanHelper);
      mockedBidderSubmitter.containsAuction.mockReturnValue(false);
      mockedCalcAuctionFill.mockResolvedValue({
        block: 1001,
        percent: 100,
        lotValue: 101,
        bidValue: 100,
        requests: [],
      });
      await tick(1000);
      expect(observer.loadAuction).toHaveBeenCalledTimes(1);
      expect(mockedCalcAuctionFill).toHaveBeenCalledWith(
        APP_CONFIG.pools[0],
        live(800),
        1001,
        mockedSorobanHelper,
        db
      );
      const saved = db.getAuctionEntry(entry.pool_id, entry.user_id, entry.auction_type);
      expect(saved).toEqual({ ...entry, fill_block: 1001, updated: 1000 });
      expect(mockedBidderSubmitter.addSubmission).toHaveBeenCalledWith(
        { type: BidderSubmissionType.BID, auctionEntry: saved },
        10
      );
    });

    it('leaves the schedule intact when only the monitor can load the auction', async () => {
      const observer = { loadAuction: jest.fn().mockResolvedValue(live(800)) };
      jest
        .mocked(SorobanHelper.forObservation)
        .mockReturnValue(observer as unknown as SorobanHelper);
      mockedBidderSubmitter.containsAuction.mockReturnValue(false);
      mockedSorobanHelper.loadAuction.mockRejectedValue(new Error('primary unavailable'));
      await tick(1000);
      expect(observer.loadAuction).toHaveBeenCalledTimes(1);
      expect(db.getAuctionEntry(entry.pool_id, entry.user_id, entry.auction_type)).toEqual(entry);
      expect(mockedCalcAuctionFill).not.toHaveBeenCalled();
      expect(mockedBidderSubmitter.addSubmission).not.toHaveBeenCalled();
    });

    it('continues through queued and deferred bids and resets after a partial fill', async () => {
      await tick(1000);
      db.setAuctionEntry({ ...entry, fill_block: 1020, updated: 1019 });
      mockedBidderSubmitter.containsAuction.mockReturnValue(false);
      mockedBidderSubmitter.isDeferred.mockReturnValue(true);
      await tick(1015);
      expect(mockedSendSlackNotif).not.toHaveBeenCalled();
      await tick(1020);
      await tick(1025);
      expect(mockedSendSlackNotif).toHaveBeenCalledWith(
        expect.stringContaining('Liquidation stalled'),
        NotificationLevel.HIGH
      );
      expect(mockedSendSlackNotif.mock.calls[0][0]).toContain('First due quote: 1000');
      mockedSorobanHelper.loadAuction.mockResolvedValue(live(800, 100n));
      await tick(1030);
      await tick(1045);
      expect(mockedSendSlackNotif).toHaveBeenCalledTimes(1);
      await tick(1050);
      expect(mockedSendSlackNotif).toHaveBeenCalledTimes(2);
      expect(mockedBidderSubmitter.addSubmission).not.toHaveBeenCalled();
    });

    it('warns once at each age boundary even if pricing never produced a quote', async () => {
      db.setAuctionEntry({ ...entry, fill_block: 0 });
      await tick(1149);
      expect(mockedSorobanHelper.loadAuction).not.toHaveBeenCalled();
      for (const l of [1150, 1151, 1199, 1200, 1200, 1198, 1299, 1300, 1308]) await tick(l);
      expect(mockedSendSlackNotif).toHaveBeenCalledTimes(3);
      for (const age of [350, 400, 500])
        expect(mockedSendSlackNotif).toHaveBeenCalledWith(
          expect.stringContaining('age: ' + age),
          NotificationLevel.HIGH
        );
    });

    it('ignores closed, replaced and non-liquidation auctions and late reads', async () => {
      let release!: (auction: Auction) => void;
      mockedSorobanHelper.loadAuction.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        })
      );
      await tick(1150);
      db.setAuctionEntry({ ...entry, start_block: 801 });
      mockedSorobanHelper.loadAuction
        .mockResolvedValueOnce(live(802))
        .mockResolvedValueOnce(undefined);
      await tick(1151);
      release(live(800));
      await tick(1156);
      db.deleteAuctionEntry(entry.pool_id, entry.user_id, entry.auction_type);
      db.setAuctionEntry({ ...entry, auction_type: AuctionType.BadDebt });
      await tick(1200);
      expect(mockedSorobanHelper.loadAuction).toHaveBeenCalledTimes(3);
      expect(mockedSendSlackNotif).not.toHaveBeenCalled();
    });
  });

  it('queues stale liquidation cleanup without pricing and respects deferral', async () => {
    const entry: AuctionEntry = {
      pool_id: 'pool1',
      user_id: 'user',
      auction_type: AuctionType.Liquidation,
      filler: APP_CONFIG.fillerKeypair.publicKey(),
      start_block: 500,
      fill_block: 0,
      updated: 500,
    };
    db.setAuctionEntry(entry);
    const event = { type: EventType.LEDGER, ledger: 1000 } as LedgerEvent;
    mockedBidderSubmitter.isDeferred.mockReturnValueOnce(true);
    await bidderHandler.processEvent(event);
    expect(mockedBidderSubmitter.addSubmission).not.toHaveBeenCalled();
    await bidderHandler.processEvent(event);
    expect(mockedBidderSubmitter.addSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ auctionEntry: entry }),
      0
    );
    expect(mockedCalcAuctionFill).not.toHaveBeenCalled();
  });

  it('should update new auction entries on ledger event', async () => {
    let ledger = 1000;
    let auction_1: AuctionEntry = {
      pool_id: 'pool1',
      user_id: 'user1',
      auction_type: AuctionType.Liquidation,
      filler: APP_CONFIG.fillerKeypair.publicKey(),
      start_block: ledger - 15,
      fill_block: ledger + 180,
      updated: ledger - 14,
    };
    let auction_2: AuctionEntry = {
      pool_id: 'pool2',
      user_id: 'user2',
      auction_type: AuctionType.Liquidation,
      filler: APP_CONFIG.fillerKeypair.publicKey(),
      start_block: ledger - 1,
      fill_block: 0,
      updated: 0,
    };
    db.setAuctionEntry(auction_1);
    db.setAuctionEntry(auction_2);
    mockedSorobanHelper.loadAuction.mockResolvedValue(
      new Auction('teapot', AuctionType.Liquidation, {
        bid: new Map<string, bigint>(),
        lot: new Map<string, bigint>(),
        block: ledger - 1,
      })
    );
    let fill_calc: AuctionFill = {
      block: 1200,
      percent: 50,
      lotValue: 1000,
      bidValue: 900,
      requests: [],
    };
    mockedCalcAuctionFill.mockResolvedValue(fill_calc);

    const Pool1AppEvent: AppEvent = {
      type: EventType.LEDGER,
      ledger,
    } as LedgerEvent;
    await bidderHandler.processEvent(Pool1AppEvent);
    const Pool2AppEvent: AppEvent = {
      type: EventType.LEDGER,
      ledger,
    } as LedgerEvent;
    await bidderHandler.processEvent(Pool2AppEvent);

    expect(mockedSorobanHelper.loadAuction).toHaveBeenCalledTimes(1);
    // validate auction 2 is updated
    let new_auction_2 = db.getAuctionEntry(
      auction_2.pool_id,
      auction_2.user_id,
      auction_2.auction_type
    );
    expect(new_auction_2).toBeDefined();
    expect(new_auction_2?.user_id).toEqual(auction_2.user_id);
    expect(new_auction_2?.auction_type).toEqual(auction_2.auction_type);
    expect(new_auction_2?.filler).toEqual(auction_2.filler);
    expect(new_auction_2?.start_block).toEqual(auction_2.start_block);
    expect(new_auction_2?.fill_block).toEqual(fill_calc.block);
    expect(new_auction_2?.updated).toEqual(ledger);
    expect(mockedSendSlackNotif).toHaveBeenCalledTimes(1);

    // validate auction 1 is not updated
    let new_auction_1 = db.getAuctionEntry(
      auction_1.pool_id,
      auction_1.user_id,
      auction_1.auction_type
    );
    expect(new_auction_1?.fill_block).toEqual(auction_1.fill_block);
    expect(new_auction_1?.updated).toEqual(auction_1.updated);
  });

  it('should update auction entries on the 10th block and less than 5 blocks on ledger event', async () => {
    let ledger = 1000; // nextLedger is 1001
    let auction_1: AuctionEntry = {
      pool_id: 'pool1',
      user_id: 'user1',
      auction_type: AuctionType.Liquidation,
      filler: APP_CONFIG.fillerKeypair.publicKey(),
      start_block: ledger - 15,
      fill_block: ledger + 1 + 150, // to fill in 150 blocks from next ledger
      updated: ledger - 10,
    };
    let auction_2: AuctionEntry = {
      pool_id: 'pool1',
      user_id: 'backstop',
      auction_type: AuctionType.Interest,
      filler: APP_CONFIG.fillerKeypair.publicKey(),
      start_block: ledger - 240,
      fill_block: ledger + 5,
      updated: ledger - 5,
    };
    db.setAuctionEntry(auction_1);
    db.setAuctionEntry(auction_2);
    mockedSorobanHelper.loadAuction.mockResolvedValue(
      new Auction('teapot', AuctionType.Liquidation, {
        bid: new Map<string, bigint>(),
        lot: new Map<string, bigint>(),
        block: ledger - 1,
      })
    );
    let fill_calc_1: AuctionFill = {
      block: 1200,
      percent: 50,
      lotValue: 1000,
      bidValue: 900,
      requests: [],
    };
    let fill_calc_2: AuctionFill = {
      block: 1002,
      percent: 60,
      lotValue: 1000,
      bidValue: 900,
      requests: [],
    };
    mockedCalcAuctionFill.mockResolvedValueOnce(fill_calc_1).mockResolvedValueOnce(fill_calc_2);

    const appEvent: AppEvent = {
      type: EventType.LEDGER,
      ledger,
    } as LedgerEvent;
    await bidderHandler.processEvent(appEvent);

    // validate auction 1 is updated
    let new_auction_1 = db.getAuctionEntry(
      auction_1.pool_id,
      auction_1.user_id,
      auction_1.auction_type
    );
    expect(new_auction_1?.fill_block).toEqual(fill_calc_1.block);
    expect(new_auction_1?.updated).toEqual(ledger);

    // validate auction 2 is updated
    let new_auction_2 = db.getAuctionEntry(
      auction_2.pool_id,
      auction_2.user_id,
      auction_2.auction_type
    );
    expect(new_auction_2?.fill_block).toEqual(fill_calc_2.block);
    expect(new_auction_2?.updated).toEqual(ledger);
  });

  it('should place auction on submitter queue if fill block is reached or past on ledger event', async () => {
    let ledger = 1000; // nextLedger is 1001
    let auction_1: AuctionEntry = {
      pool_id: 'pool1',
      user_id: 'user1',
      auction_type: AuctionType.Liquidation,
      filler: APP_CONFIG.fillerKeypair.publicKey(),
      start_block: ledger - 150,
      fill_block: ledger + 3,
      updated: ledger - 1,
    };
    let auction_2: AuctionEntry = {
      pool_id: 'pool1',
      user_id: 'backstop',
      auction_type: AuctionType.Interest,
      filler: APP_CONFIG.fillerKeypair.publicKey(),
      start_block: ledger - 240,
      fill_block: ledger - 5,
      updated: ledger - 2,
    };
    db.setAuctionEntry(auction_1);
    db.setAuctionEntry(auction_2);
    mockedSorobanHelper.loadAuction.mockResolvedValue(
      new Auction('teapot', AuctionType.Liquidation, {
        bid: new Map<string, bigint>(),
        lot: new Map<string, bigint>(),
        block: ledger - 1,
      })
    );
    let fill_calc_1: AuctionFill = {
      block: 1001,
      percent: 50,
      lotValue: 1000,
      bidValue: 900,
      requests: [],
    };

    let fill_calc_2: AuctionFill = {
      block: 995,
      percent: 60,
      lotValue: 1000,
      bidValue: 900,
      requests: [],
    };
    mockedCalcAuctionFill.mockResolvedValueOnce(fill_calc_1).mockResolvedValueOnce(fill_calc_2);

    const appEvent: AppEvent = {
      type: EventType.LEDGER,
      ledger,
    } as LedgerEvent;
    await bidderHandler.processEvent(appEvent);

    // validate auction 1 is placed on submission queue
    let new_auction_1 = db.getAuctionEntry(
      auction_1.pool_id,
      auction_1.user_id,
      auction_1.auction_type
    );
    expect(new_auction_1?.fill_block).toEqual(fill_calc_1.block);
    expect(new_auction_1?.updated).toEqual(ledger);

    let submission_1: AuctionBid = {
      type: BidderSubmissionType.BID,
      auctionEntry: new_auction_1 as AuctionEntry,
    };
    expect(mockedBidderSubmitter.addSubmission).toHaveBeenCalledWith(submission_1, 10);

    // validate auction 2 is placed on submission queue
    let new_auction_2 = db.getAuctionEntry(
      auction_2.pool_id,
      auction_2.user_id,
      auction_2.auction_type
    );
    expect(new_auction_2?.fill_block).toEqual(fill_calc_2.block);
    expect(new_auction_2?.updated).toEqual(ledger);

    let submission_2: AuctionBid = {
      type: BidderSubmissionType.BID,
      auctionEntry: new_auction_1 as AuctionEntry,
    };
    expect(mockedBidderSubmitter.addSubmission).toHaveBeenCalledWith(submission_2, 10);
  });

  it('should skip an auction if it is already on the submission queue on ledger event', async () => {
    let ledger = 1000; // nextLedger is 1001
    let auction_1: AuctionEntry = {
      pool_id: 'pool1',
      user_id: 'user1',
      auction_type: AuctionType.Liquidation,
      filler: APP_CONFIG.fillerKeypair.publicKey(),
      start_block: ledger - 150,
      fill_block: ledger,
      updated: ledger - 1,
    };
    db.setAuctionEntry(auction_1);
    mockedSorobanHelper.loadAuction.mockResolvedValue(
      new Auction('teapot', AuctionType.Liquidation, {
        bid: new Map<string, bigint>(),
        lot: new Map<string, bigint>(),
        block: ledger - 1,
      })
    );
    let fill_calc_1: AuctionFill = {
      block: 1001,
      percent: 50,
      lotValue: 1000,
      bidValue: 900,
      requests: [],
    };
    mockedCalcAuctionFill.mockResolvedValue(fill_calc_1);
    mockedBidderSubmitter.containsAuction.mockReturnValue(true);

    const appEvent: AppEvent = { type: EventType.LEDGER, ledger } as LedgerEvent;
    await bidderHandler.processEvent(appEvent);

    // validate auction 1 is not updated
    let new_auction_1 = db.getAuctionEntry(
      auction_1.pool_id,
      auction_1.user_id,
      auction_1.auction_type
    );
    expect(new_auction_1?.fill_block).toEqual(auction_1.fill_block);
    expect(new_auction_1?.updated).toEqual(auction_1.updated);
    expect(mockedBidderSubmitter.addSubmission).toHaveBeenCalledTimes(0);
  });

  describe('interest bid preparation', () => {
    const ledger = 1000; // nextLedger is 1001
    let interestEntry: AuctionEntry;

    beforeEach(() => {
      APP_CONFIG.auctionFillerAddress = undefined;
      interestEntry = {
        pool_id: 'pool1',
        user_id: 'backstop',
        auction_type: AuctionType.Interest,
        filler: APP_CONFIG.fillerKeypair.publicKey(),
        start_block: ledger - 10,
        fill_block: 0,
        updated: ledger - 1,
      };
      db.setAuctionEntry(interestEntry);
      mockedSorobanHelper.loadAuction.mockResolvedValue(
        new Auction('backstop', AuctionType.Interest, {
          bid: new Map<string, bigint>(),
          lot: new Map<string, bigint>(),
          block: ledger - 10,
        })
      );
    });

    afterEach(() => {
      APP_CONFIG.auctionFillerAddress = undefined;
    });

    function mockFillAt(block: number) {
      mockedCalcAuctionFill.mockResolvedValue({
        block,
        percent: 100,
        lotValue: 20,
        bidValue: 19,
        fullBidValue: 21,
        requests: [],
      });
    }

    it('queues a preparation when the fill block is ahead', async () => {
      mockFillAt(1020);

      await bidderHandler.processEvent({ type: EventType.LEDGER, ledger } as LedgerEvent);

      expect(mockedBidderSubmitter.addSubmission).toHaveBeenCalledTimes(1);
      expect(mockedBidderSubmitter.addSubmission).toHaveBeenCalledWith(
        {
          type: BidderSubmissionType.PREPARE,
          auctionEntry: { ...interestEntry, fill_block: 1020, updated: ledger },
          fillBlock: 1020,
          percent: 100,
          fullBidValue: 21,
        },
        2
      );
    });

    it('does not queue a preparation when the fill is imminent', async () => {
      mockFillAt(1002);

      await bidderHandler.processEvent({ type: EventType.LEDGER, ledger } as LedgerEvent);

      expect(mockedBidderSubmitter.addSubmission).not.toHaveBeenCalled();
    });

    it('does not queue a duplicate preparation', async () => {
      mockFillAt(1020);
      mockedBidderSubmitter.containsPrepare.mockReturnValue(true);

      await bidderHandler.processEvent({ type: EventType.LEDGER, ledger } as LedgerEvent);

      expect(mockedBidderSubmitter.addSubmission).not.toHaveBeenCalled();
    });

    it('does not queue a preparation when the atomic auction filler is configured', async () => {
      APP_CONFIG.auctionFillerAddress = 'filler';
      mockFillAt(1020);

      await bidderHandler.processEvent({ type: EventType.LEDGER, ledger } as LedgerEvent);

      expect(mockedBidderSubmitter.addSubmission).not.toHaveBeenCalled();
    });

    it.each([AuctionType.Interest, AuctionType.ProtocolFee])(
      'sends a due type %i directly to the signer for one fresh quote',
      async (type) => {
        APP_CONFIG.auctionFillerAddress = 'filler';
        db.deleteAuctionEntry(
          interestEntry.pool_id,
          interestEntry.user_id,
          interestEntry.auction_type
        );
        const due = { ...interestEntry, auction_type: type, fill_block: ledger + 1 };
        db.setAuctionEntry(due);
        await bidderHandler.processEvent({ type: EventType.LEDGER, ledger } as LedgerEvent);
        expect(mockedCalcAuctionFill).not.toHaveBeenCalled();
        expect(mockedSorobanHelper.loadAuction).not.toHaveBeenCalled();
        expect(mockedBidderSubmitter.addSubmission).toHaveBeenCalledWith(
          { type: BidderSubmissionType.BID, auctionEntry: due },
          10
        );
      }
    );
  });

  it('should skip an auction if processing throws on ledger event', async () => {
    let ledger = 1000; // nextLedger is 1001
    let auction_1: AuctionEntry = {
      pool_id: 'pool1',
      user_id: 'user1',
      auction_type: AuctionType.Liquidation,
      filler: APP_CONFIG.fillerKeypair.publicKey(),
      start_block: ledger - 15,
      fill_block: ledger + 1 + 150,
      updated: ledger - 10,
    };
    let auction_2: AuctionEntry = {
      pool_id: 'pool1',
      user_id: 'backstop',
      auction_type: AuctionType.Interest,
      filler: APP_CONFIG.fillerKeypair.publicKey(),
      start_block: ledger - 240,
      fill_block: ledger + 5,
      updated: ledger - 5,
    };
    db.setAuctionEntry(auction_1);
    db.setAuctionEntry(auction_2);
    mockedSorobanHelper.loadAuction
      .mockRejectedValueOnce(new Error('teapot'))
      .mockResolvedValueOnce(
        new Auction('teapot', AuctionType.Liquidation, {
          bid: new Map<string, bigint>(),
          lot: new Map<string, bigint>(),
          block: ledger - 1,
        })
      );
    let fill_calc_2: AuctionFill = {
      block: 1002,
      percent: 60,
      lotValue: 1000,
      bidValue: 900,
      requests: [],
    };
    mockedCalcAuctionFill.mockResolvedValue(fill_calc_2);

    const appEvent1: AppEvent = {
      type: EventType.LEDGER,
      ledger,
    } as LedgerEvent;
    await bidderHandler.processEvent(appEvent1);

    // validate auction 1 is not updated (error)
    let new_auction_1 = db.getAuctionEntry(
      auction_1.pool_id,
      auction_1.user_id,
      auction_1.auction_type
    );
    expect(new_auction_1?.fill_block).toEqual(auction_1.fill_block);
    expect(new_auction_1?.updated).toEqual(auction_1.updated);
    expect(logger.error).toHaveBeenCalledTimes(1);

    // validate auction 2 is updated
    let new_auction_2 = db.getAuctionEntry(
      auction_2.pool_id,
      auction_2.user_id,
      auction_2.auction_type
    );
    expect(new_auction_2?.fill_block).toEqual(fill_calc_2.block);
    expect(new_auction_2?.updated).toEqual(ledger);
  });

  it('should delete an auction if unable to find pool config', async () => {
    let ledger = 1000; // nextLedger is 1001
    let auction_1: AuctionEntry = {
      pool_id: 'pool3',
      user_id: 'user1',
      auction_type: AuctionType.Liquidation,
      filler: Keypair.random().publicKey(),
      start_block: ledger - 150,
      fill_block: ledger + 5,
      updated: ledger - 5,
    };

    db.setAuctionEntry(auction_1);
    mockedSorobanHelper.loadAuction.mockResolvedValueOnce(
      new Auction('teapot', AuctionType.Liquidation, {
        bid: new Map<string, bigint>(),
        lot: new Map<string, bigint>(),
        block: ledger - 1,
      })
    );

    const appEvent1: AppEvent = {
      type: EventType.LEDGER,
      ledger,
    } as LedgerEvent;
    await bidderHandler.processEvent(appEvent1);

    // validate auction 1 is not updated (error)
    let new_auction_1 = db.getAuctionEntry(
      auction_1.pool_id,
      auction_1.user_id,
      auction_1.auction_type
    );
    expect(new_auction_1).toBe(undefined);
  });
});
