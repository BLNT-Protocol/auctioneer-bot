import { ContractErrorType, type Pool } from '@blnt-protocol/blnt-sdk';
import { Keypair, rpc } from '@stellar/stellar-sdk';
import { BidderHandler } from '../../src/bidder_handler';
import { BidderSubmissionType, BidderSubmitter } from '../../src/bidder_submitter';
import { EventType } from '../../src/events';
import { inMemoryAuctioneerDb } from '../helpers/mocks';
import { APP_CONFIG } from '../../src/utils/config';
import { AuctionType } from '../../src/utils/db';
import { logger } from '../../src/utils/logger';
import { sendNotification } from '../../src/utils/notifier';
import { RpcSource, useRpc } from '../../src/utils/rpc_source';
import { SorobanHelper } from '../../src/utils/soroban_helper';

jest.mock('../../src/utils/config.js', () => ({
  APP_CONFIG: {
    rpcURL: 'https://one.example',
    fallbackRpcURLs: ['https://two.example'],
    pools: [],
    networkPassphrase: 'network',
  },
}));
jest.mock('../../src/utils/notifier.js', () => ({
  NotificationLevel: { HIGH: 'high' },
  sendNotification: jest.fn(),
}));
jest.mock('../../src/utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

describe('RPC selection', () => {
  const head = (sequence: number, age = 0) =>
    ({
      sequence,
      closeTime: String(Math.floor(Date.now() / 1000) - age),
    }) as rpc.Api.GetLatestLedgerResponse;
  function fixture() {
    const network = jest
      .spyOn(rpc.Server.prototype, 'getNetwork')
      .mockResolvedValue({ passphrase: 'network', protocolVersion: '30' });
    const latest = jest.spyOn(rpc.Server.prototype, 'getLatestLedger');
    return { network, latest, source: new RpcSource() };
  }
  afterEach(() => {
    useRpc(0);
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('selects the freshest provider and returns to the primary on a tie without changing active helpers', async () => {
    const { latest, source } = fixture();
    latest.mockResolvedValueOnce(head(100)).mockResolvedValueOnce(head(102));
    useRpc((await source.select()).index);
    const first = SorobanHelper.forObservation();
    expect(first.network.rpc).toBe('https://two.example');
    expect(new SorobanHelper().network.rpc).toBe('https://one.example');
    latest.mockResolvedValue(head(103));
    useRpc((await source.select()).index);
    expect(SorobanHelper.forObservation().network.rpc).toBe('https://one.example');
    expect(first.network.rpc).toBe('https://two.example');
    expect(() => useRpc(2)).toThrow();
  });

  it('rejects wrong-network, stalled and regressing heads and alerts once per outage', async () => {
    jest.replaceProperty(APP_CONFIG, 'fallbackRpcURLs', [
      'https://two.example',
      'https://three.example',
    ]);
    const { network, latest, source } = fixture();
    network.mockResolvedValueOnce({ passphrase: 'another network', protocolVersion: '30' });
    latest.mockResolvedValueOnce(head(102)).mockResolvedValueOnce(head(101));
    expect(await source.select()).toMatchObject({ index: 1, ledger: 102, dispatchLedger: 101 });
    expect(latest).toHaveBeenCalledTimes(2);
    latest.mockResolvedValueOnce(head(103, 45)).mockResolvedValue(head(100));
    await expect(source.select()).rejects.toThrow('No current RPC');
    latest.mockRejectedValue(new Error('private URL'));
    await expect(source.select()).rejects.toThrow('No current RPC');
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(jest.mocked(logger.warn).mock.calls)).not.toContain('private URL');
  });

  it('switches on transport and bidder failures without substituting a backup for the primary head', async () => {
    const { latest, source } = fixture();
    latest.mockResolvedValue(head(102));
    expect((await source.select()).index).toBe(0);
    latest.mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(head(103));
    expect(await source.select()).toMatchObject({ index: 1, primaryLedger: undefined });
    expect((await source.select()).index).toBe(0);
    source.temporarilyAvoid(0);
    expect(await source.select()).toMatchObject({ index: 1, primaryLedger: 103 });
  });

  it.each([0, 1])(
    'rejects a distant initial head from provider %i and keeps progressing',
    async (index) => {
      const { latest, source } = fixture();
      latest
        .mockResolvedValueOnce(head(index === 0 ? 1_000_000_000 : 100))
        .mockResolvedValueOnce(head(index === 1 ? 1_000_000_000 : 100));
      await expect(source.select()).resolves.toMatchObject({ index: 1 - index, ledger: 100 });
      latest.mockResolvedValue(head(101));
      await expect(source.select()).resolves.toMatchObject({ ledger: 101 });
      expect(sendNotification).not.toHaveBeenCalled();
    }
  );

  it('checks every fresh head before applying provider cooldowns', async () => {
    const { latest, source } = fixture();
    latest.mockResolvedValue(head(100));
    await source.select();
    source.temporarilyAvoid(0);
    latest.mockResolvedValueOnce(head(101)).mockResolvedValueOnce(head(1_000_000_000));
    await expect(source.select()).resolves.toMatchObject({ index: 0, ledger: 101 });
    latest.mockResolvedValueOnce(head(102)).mockRejectedValueOnce(new Error('offline'));
    await expect(source.select()).resolves.toMatchObject({ index: 0, ledger: 102 });
  });

  it('rejects an unconfirmed jump when the other provider is offline and recovers without restart', async () => {
    const { latest, source } = fixture();
    latest.mockResolvedValue(head(100));
    await source.select();
    latest.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(head(1_000_000_000));
    await expect(source.select()).rejects.toThrow('No current RPC');
    latest.mockResolvedValueOnce(head(101)).mockRejectedValueOnce(new Error('offline'));
    await expect(source.select()).resolves.toMatchObject({ index: 0, ledger: 101 });
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it('does not bank hours of unused headroom or renew the margin on every solo poll', async () => {
    jest.useFakeTimers();
    const { latest, source } = fixture();
    latest.mockResolvedValue(head(100));
    await source.select();
    jest.advanceTimersByTime(3_600_000);
    const solo = (ledger: number) => {
      latest.mockResolvedValueOnce(head(ledger)).mockRejectedValueOnce(new Error('offline'));
      return source.select();
    };
    await expect(solo(1000)).resolves.toMatchObject({ ledger: 1000 });
    await expect(solo(2000)).rejects.toThrow('No current RPC');
    await expect(solo(1008)).resolves.toMatchObject({ ledger: 1008 });
    await expect(solo(1016)).rejects.toThrow('No current RPC');
    jest.advanceTimersByTime(1000);
    await expect(solo(1009)).rejects.toThrow('No current RPC');
    jest.advanceTimersByTime(2000);
    await expect(solo(1009)).resolves.toMatchObject({ ledger: 1009 });
  });

  it('bounds cumulative backup drift and immediately accepts a returning primary below that observation', async () => {
    jest.useFakeTimers();
    const { latest, source } = fixture();
    latest.mockResolvedValue(head(100));
    await source.select();
    const solo = (ledger: number) => {
      latest.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(head(ledger));
      return source.select();
    };
    for (let ledger = 101; ledger <= 108; ledger++) {
      jest.advanceTimersByTime(1000);
      await expect(solo(ledger)).resolves.toMatchObject({ ledger, dispatchLedger: 100 });
    }
    jest.advanceTimersByTime(3_600_000);
    await expect(solo(109)).rejects.toThrow('No current RPC');
    latest.mockResolvedValueOnce(head(102)).mockRejectedValueOnce(new Error('offline'));
    await expect(source.select()).resolves.toMatchObject({
      index: 0,
      ledger: 102,
      dispatchLedger: 102,
    });
  });

  it('accepts two matching backup heads below a provisional observation without regressing confirmed progress', async () => {
    jest.replaceProperty(APP_CONFIG, 'fallbackRpcURLs', [
      'https://two.example',
      'https://three.example',
    ]);
    const { latest, source } = fixture();
    latest.mockResolvedValue(head(100));
    await source.select();
    latest
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(head(108))
      .mockRejectedValueOnce(new Error('offline'));
    await expect(source.select()).resolves.toMatchObject({ ledger: 108, dispatchLedger: 100 });
    latest.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(head(102));
    await expect(source.select()).resolves.toMatchObject({
      ledger: 102,
      dispatchLedger: 102,
      primaryLedger: undefined,
    });
    latest.mockResolvedValue(head(101));
    await expect(source.select()).rejects.toThrow('No current RPC');
  });

  it('does not use a lone provider to initialize a multi-provider collector', async () => {
    const { latest, source } = fixture();
    latest.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(head(1_000_000_000));
    await expect(source.select()).rejects.toThrow('No current RPC');
    expect(sendNotification).toHaveBeenCalledWith(
      expect.stringContaining('two fresh providers'),
      'high'
    );
    latest.mockResolvedValue(head(100));
    await expect(source.select()).resolves.toMatchObject({ ledger: 100 });
  });

  it('does not let a regressing peer block the provider that is still progressing', async () => {
    const { latest, source } = fixture();
    latest.mockResolvedValue(head(1000));
    await source.select();
    latest.mockResolvedValueOnce(head(500)).mockResolvedValueOnce(head(1001));
    await expect(source.select()).resolves.toMatchObject({ index: 1, ledger: 1001 });
  });

  it('keeps bounding the leader against a progressing peer behind the last selected head', async () => {
    jest.useFakeTimers();
    const { latest, source } = fixture();
    latest.mockResolvedValueOnce(head(100)).mockResolvedValueOnce(head(108));
    await expect(source.select()).resolves.toMatchObject({ ledger: 108, dispatchLedger: 100 });
    jest.advanceTimersByTime(4000);
    latest.mockResolvedValueOnce(head(101)).mockResolvedValueOnce(head(112));
    await expect(source.select()).resolves.toMatchObject({
      index: 0,
      ledger: 101,
      dispatchLedger: 101,
    });
    latest.mockResolvedValueOnce(head(108)).mockRejectedValueOnce(new Error('offline'));
    await expect(source.select()).resolves.toMatchObject({ index: 0, ledger: 108 });
  });

  it('still starts and progresses with only the primary configured', async () => {
    jest.replaceProperty(APP_CONFIG, 'fallbackRpcURLs', []);
    const { latest, source } = fixture();
    latest.mockResolvedValueOnce(head(100)).mockResolvedValueOnce(head(101));
    await expect(source.select()).resolves.toMatchObject({ ledger: 100 });
    await expect(source.select()).resolves.toMatchObject({ ledger: 101 });
  });

  it('lets the primary catch up when a backup repeatedly reports the last confirmed head', async () => {
    jest.useFakeTimers();
    const { latest, source } = fixture();
    latest.mockResolvedValue(head(100));
    await source.select();
    jest.advanceTimersByTime(60_000);
    latest.mockResolvedValueOnce(head(115)).mockResolvedValueOnce(head(100));
    await expect(source.select()).resolves.toMatchObject({ index: 0, dispatchLedger: 115 });
  });

  it('allows ordinary catch-up after downtime and a larger gap confirmed by another provider', async () => {
    jest.useFakeTimers();
    const { latest, source } = fixture();
    latest.mockResolvedValue(head(100));
    await source.select();
    jest.advanceTimersByTime(120_000);
    latest.mockResolvedValueOnce(head(130)).mockRejectedValueOnce(new Error('offline'));
    await expect(source.select()).resolves.toMatchObject({ ledger: 130 });
    latest.mockResolvedValueOnce(head(2000)).mockResolvedValueOnce(head(2001));
    await expect(source.select()).resolves.toMatchObject({ ledger: 2001 });
  });

  it('rejects out-of-range sequences even when every provider agrees', async () => {
    const { latest, source } = fixture();
    latest.mockResolvedValue(head(2 ** 32));
    await expect(source.select()).rejects.toThrow('No current RPC');
    latest.mockResolvedValue(head(100));
    await expect(source.select()).resolves.toMatchObject({ ledger: 100 });
  });

  it('prefers two agreeing providers when a third is far behind', async () => {
    jest.replaceProperty(APP_CONFIG, 'fallbackRpcURLs', [
      'https://two.example',
      'https://three.example',
    ]);
    const { latest, source } = fixture();
    latest
      .mockResolvedValueOnce(head(100))
      .mockResolvedValueOnce(head(2000))
      .mockResolvedValueOnce(head(2001));
    await expect(source.select()).resolves.toMatchObject({ index: 2, ledger: 2001 });
  });

  describe('bidder reads', () => {
    const pool = 'CACSQWCMKG45TUHCQ3LXHOB7YEEJH4W376ZHQPXH2IZ3TE4NJHFZMCY7';
    const user = Keypair.random().publicKey();
    const send = jest.fn();

    beforeEach(() => {
      // Exercise the bidder's IPC path without sending anything to a Jest parent.
      jest.replaceProperty(
        globalThis,
        'process',
        Object.create(process, { connected: { value: true }, send: { value: send } })
      );
    });

    it('uses a backup for monitoring and the primary for scheduling and removing a missing auction', async () => {
      const { latest, source } = fixture();
      latest
        .mockResolvedValueOnce(head(100))
        .mockResolvedValueOnce(head(101))
        .mockResolvedValue(head(100));
      useRpc((await source.select()).index);
      expect(SorobanHelper.forObservation().network.rpc).toBe('https://two.example');
      const entries = jest
        .spyOn(rpc.Server.prototype, 'getLedgerEntries')
        .mockResolvedValue({ entries: [], latestLedger: 100 });
      const simulate = jest
        .spyOn(rpc.Server.prototype, 'simulateTransaction')
        .mockRejectedValue(new Error('unexpected simulation'));
      const db = inMemoryAuctioneerDb();
      try {
        jest.replaceProperty(APP_CONFIG, 'pools', [
          { poolAddress: pool } as (typeof APP_CONFIG.pools)[number],
        ]);
        const auctionEntry = {
          pool_id: pool,
          user_id: user,
          auction_type: AuctionType.Liquidation,
          start_block: 80,
          fill_block: 101,
          updated: 100,
          filler: Keypair.random().publicKey(),
        };
        db.setAuctionEntry(auctionEntry);
        const submitter = new BidderSubmitter(db);
        const queue = jest.spyOn(submitter, 'addSubmission').mockImplementation(() => {});
        const handler = new BidderHandler(db, submitter);
        await handler.processEvent({ type: EventType.LEDGER, timestamp: Date.now(), ledger: 101 });
        expect(db.getAuctionEntry(pool, user, AuctionType.Liquidation)).toEqual(auctionEntry);
        expect(queue).toHaveBeenCalledWith({ type: BidderSubmissionType.BID, auctionEntry }, 0);
        expect(entries.mock.contexts[0]).toHaveProperty('serverURL.origin', 'https://two.example');
        expect(entries.mock.contexts[1]).toHaveProperty('serverURL.origin', APP_CONFIG.rpcURL);
        await submitter.submit(queue.mock.calls[0][0]);
        expect(entries).toHaveBeenCalledTimes(3);
        expect(entries.mock.contexts.at(-1)).toHaveProperty('serverURL.origin', APP_CONFIG.rpcURL);
        expect(db.getAuctionEntry(pool, user, AuctionType.Liquidation)).toBeUndefined();
        expect(simulate).not.toHaveBeenCalled();
      } finally {
        db.close();
      }
    });

    it.each([
      [
        'auction',
        (helper: SorobanHelper) => helper.loadAuction(pool, user, AuctionType.Liquidation),
      ],
      ['pool', (helper: SorobanHelper) => helper.loadPool(pool)],
      ['positions', (helper: SorobanHelper) => helper.loadUser(pool, user)],
      ['allowance', (helper: SorobanHelper) => helper.loadAllowance(pool, user, pool)],
    ] as const)('switches on a failed %s read even with equal ledger heads', async (_, read) => {
      const { latest, source } = fixture();
      latest.mockResolvedValue(head(103));
      expect((await source.select()).index).toBe(0);
      const failure = new Error('ledger entries unavailable');
      const entries = jest
        .spyOn(rpc.Server.prototype, 'getLedgerEntries')
        .mockRejectedValue(failure);
      await expect(read(SorobanHelper.forObservation())).rejects.toBe(failure);
      expect(entries).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({ type: 'rpcFailure', index: 0 });
      source.temporarilyAvoid(send.mock.calls[0][0].index);
      expect((await source.select()).index).toBe(1);
    });

    it('reports SDK oracle read failures once, without retrying the request', async () => {
      const helper = SorobanHelper.forObservation();
      const failure = new Error('oracle RPC unavailable');
      const loadOracle = jest.fn().mockRejectedValue(failure);
      jest.spyOn(helper, 'loadPool').mockResolvedValue({ loadOracle } as unknown as Pool);
      await expect(helper.loadPoolOracle(pool)).rejects.toBe(failure);
      expect(loadOracle).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({ type: 'rpcFailure', index: 0 });
    });

    it('distinguishes a missing backstop auction from a rejected simulation request', async () => {
      const helper = SorobanHelper.forObservation();
      const failure = new Error('simulation RPC unavailable');
      jest
        .spyOn(rpc.Server.prototype, 'simulateTransaction')
        .mockResolvedValueOnce({
          _parsed: true,
          id: '1',
          latestLedger: 103,
          error: `Error(Contract, #${ContractErrorType.PoolBadRequest})`,
          events: [],
        })
        .mockRejectedValueOnce(failure);
      await expect(helper.loadAuction(pool, user, AuctionType.Interest)).resolves.toBeUndefined();
      expect(send).not.toHaveBeenCalled();
      await expect(helper.loadAuction(pool, user, AuctionType.Interest)).rejects.toBe(failure);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({ type: 'rpcFailure', index: 0 });
    });

    it('keeps a healthy provider on an absent auction, empty positions or invalid pool data', async () => {
      jest.spyOn(rpc.Server.prototype, 'getLedgerEntries').mockResolvedValue({
        entries: [],
        latestLedger: 103,
      });
      const helper = SorobanHelper.forObservation();
      await expect(
        helper.loadAuction(pool, user, AuctionType.Liquidation)
      ).resolves.toBeUndefined();
      expect((await helper.loadUser(pool, user)).positions.collateral.size).toBe(0);
      await expect(helper.loadPool(pool)).rejects.toThrow('Unable to parse v3 pool metadata');
      expect(send).not.toHaveBeenCalled();
    });

    it('ignores failures from a previous provider after a switch', async () => {
      const helper = SorobanHelper.forObservation();
      useRpc(1);
      const failure = new Error('old provider unavailable');
      jest.spyOn(rpc.Server.prototype, 'getLedgerEntries').mockRejectedValue(failure);
      await expect(helper.loadAuction(pool, user, AuctionType.Liquidation)).rejects.toBe(failure);
      expect(send).not.toHaveBeenCalled();
    });
  });
});
