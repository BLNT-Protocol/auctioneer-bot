import type { ChildProcess } from 'node:child_process';
import { Keypair, nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';
import { PoolEventType } from '@blnt-protocol/blnt-sdk';
import { initializeCollector, runCollector } from '../src/collector';
import { RpcSource, useRpc } from '../src/utils/rpc_source';
import type { PoolEventHandler } from '../src/pool_event_handler';
import { sendNotification } from '../src/utils/notifier';
import { inMemoryAuctioneerDb } from './helpers/mocks';

jest.mock('../src/utils/config.js', () => ({
  APP_CONFIG: {
    pools: [{ poolAddress: 'pool' }],
    rpcURL: 'https://one.example',
    networkPassphrase: 'test-network',
    fallbackRpcURLs: ['https://two.example'],
  },
}));
jest.mock('../src/utils/notifier.js', () => ({
  NotificationLevel: { HIGH: 'high' },
  sendNotification: jest.fn(),
}));
jest.mock('../src/utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

afterEach(() => {
  useRpc(0);
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

it('alerts on a missed liquidation, preserves the event checkpoint and never dispatches a ledger twice', async () => {
  const db = inMemoryAuctioneerDb();
  try {
    db.setStatusEntry({ name: 'collector', latest_ledger: 100 });
    initializeCollector(db, { index: 1, ledger: 110, dispatchLedger: 110, primaryLedger: 110 });
    db.setAuctionEntry({
      pool_id: 'pool',
      user_id: 'borrower',
      filler: 'filler',
      auction_type: 0,
      start_block: 50,
      fill_block: 104,
      updated: 100,
    });
    const worker = { send: jest.fn() } as unknown as ChildProcess;
    const bidder = { send: jest.fn() } as unknown as ChildProcess;
    const handler = {
      processEventWithRetryAndDeadLetter: jest.fn(),
    } as unknown as PoolEventHandler;
    const event = (id: string, ledger: number) => ({
      type: 'contract',
      contractId: 'pool',
      id,
      ledger,
      topic: [nativeToScVal(PoolEventType.SetStatus, { type: 'symbol' }).toXDR('base64')],
      value: nativeToScVal(1, { type: 'u32' }).toXDR('base64'),
    });
    const page = {
      events: [event('first', 105)],
      cursor: 'next',
      oldestLedger: 90,
      latestLedger: 110,
    };
    const events = jest
      .fn()
      .mockRejectedValueOnce({ code: -32600 })
      .mockResolvedValueOnce({ events: [], oldestLedger: 104, latestLedger: 110 })
      .mockResolvedValueOnce({ events: [], oldestLedger: 90, latestLedger: 109 })
      .mockResolvedValueOnce(page)
      .mockRejectedValueOnce(new Error('lost connection after first page'))
      .mockResolvedValueOnce({ events: [], oldestLedger: 90, latestLedger: 103 })
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({
        ...page,
        events: [event('second', 110), event('future', 111)],
        cursor: 'end',
        latestLedger: 111,
      });
    jest.spyOn(rpc.Server.prototype, '_getEvents').mockImplementation(events);
    const poll = (primaryLedger = 110) =>
      runCollector(
        worker,
        bidder,
        db,
        { index: 1, ledger: 110, dispatchLedger: 110, primaryLedger },
        handler
      );
    await expect(poll()).rejects.toMatchObject({ code: -32600 });
    await expect(poll()).rejects.toThrow('history');
    await expect(poll()).rejects.toThrow('history');
    await expect(poll()).rejects.toThrow('lost connection');
    expect(db.getStatusEntry('collector')?.latest_ledger).toBe(100);
    await poll(103);
    expect(db.getStatusEntry('collector')?.latest_ledger).toBe(103);
    await poll();
    expect(events).toHaveBeenCalledTimes(8);
    expect(
      events.mock.calls
        .filter(([range]) => !range.cursor)
        .map(([range]) => [range.startLedger, range.endLedger])
    ).toEqual([
      [101, 111],
      [101, 111],
      [101, 111],
      [101, 111],
      [101, 104],
      [104, 111],
    ]);
    expect(
      jest
        .mocked(handler.processEventWithRetryAndDeadLetter)
        .mock.calls.map(([msg]) => msg.event.ledger)
    ).toEqual([105, 110]);
    expect(db.getStatusEntry('collector')?.latest_ledger).toBe(110);
    expect(bidder.send).toHaveBeenCalledTimes(1);
    expect(worker.send).toHaveBeenCalledTimes(3);
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(sendNotification).toHaveBeenCalledWith(
      expect.stringContaining('crossed 1 liquidation targets'),
      'high'
    );
  } finally {
    db.close();
  }
});

it('requires a primary ledger to initialize an empty database and preserves the first range on restart', () => {
  const db = inMemoryAuctioneerDb();
  try {
    const head = { index: 1, ledger: 301, dispatchLedger: 300, primaryLedger: undefined };
    expect(() => initializeCollector(db, head)).toThrow('Missing primary RPC startup ledger');
    expect(db.getStatusEntry('collector')).toBeUndefined();
    initializeCollector(db, { ...head, primaryLedger: 300 });
    initializeCollector(db, { index: 0, ledger: 305, dispatchLedger: 305, primaryLedger: 305 });
    expect(db.getStatusEntry('collector')?.latest_ledger).toBe(299);
  } finally {
    db.close();
  }
});

it('reads NewAuction from the primary when a leading backup reports no events and catches up after an outage', async () => {
  const db = inMemoryAuctioneerDb();
  try {
    const worker = { send: jest.fn() } as unknown as ChildProcess;
    const bidder = { send: jest.fn() } as unknown as ChildProcess;
    const handle = jest.fn();
    const handler = { processEventWithRetryAndDeadLetter: handle } as unknown as PoolEventHandler;
    const user = Keypair.random().publicKey();
    const { ScVal, ScMapEntry } = xdr;
    const auction = {
      type: 'contract',
      contractId: 'pool',
      id: 'new',
      ledger: 200,
      topic: [
        ScVal.scvSymbol(PoolEventType.NewAuction),
        ScVal.scvU32(0),
        nativeToScVal(user, { type: 'address' }),
      ].map((topic) => topic.toXDR('base64')),
      value: ScVal.scvVec([
        ScVal.scvU32(100),
        ScVal.scvMap([
          new ScMapEntry({ key: ScVal.scvSymbol('bid'), val: ScVal.scvMap([]) }),
          new ScMapEntry({ key: ScVal.scvSymbol('block'), val: ScVal.scvU32(201) }),
          new ScMapEntry({ key: ScVal.scvSymbol('lot'), val: ScVal.scvMap([]) }),
        ]),
      ]).toXDR('base64'),
    };
    const head = (sequence: number) =>
      ({
        sequence,
        closeTime: String(Math.floor(Date.now() / 1000)),
      }) as rpc.Api.GetLatestLedgerResponse;
    jest
      .spyOn(rpc.Server.prototype, 'getNetwork')
      .mockResolvedValue({ passphrase: 'test-network', protocolVersion: '30' });
    jest
      .spyOn(rpc.Server.prototype, 'getLatestLedger')
      .mockResolvedValueOnce(head(200))
      .mockResolvedValueOnce(head(201))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(head(202))
      .mockResolvedValueOnce(head(201))
      .mockResolvedValueOnce(head(202))
      .mockResolvedValue(head(202));
    const events = jest
      .spyOn(rpc.Server.prototype, '_getEvents')
      .mockImplementation(async function (this: rpc.Server, request) {
        const primary = this.serverURL.hostname === 'one.example';
        return {
          oldestLedger: 190,
          latestLedger: 202,
          cursor: 'next',
          events: primary && request.startLedger === 200 ? [auction] : [],
        } as rpc.Api.RawGetEventsResponse;
      });
    const source = new RpcSource();
    const first = await source.select();
    expect(first).toEqual({ index: 1, ledger: 201, dispatchLedger: 200, primaryLedger: 200 });
    useRpc(first.index);
    initializeCollector(db, first);
    expect(db.getStatusEntry('collector')?.latest_ledger).toBe(199);
    await runCollector(worker, bidder, db, first, handler);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle.mock.calls[0][0].event).toMatchObject({
      eventType: PoolEventType.NewAuction,
      ledger: 200,
      user,
    });
    expect(db.getStatusEntry('collector')?.latest_ledger).toBe(200);

    const offline = await source.select();
    await runCollector(worker, bidder, db, offline, handler);
    expect(bidder.send).toHaveBeenCalledTimes(1);
    expect(db.getStatusEntry('collector')?.latest_ledger).toBe(200);
    expect(events).toHaveBeenCalledTimes(2);
    await runCollector(worker, bidder, db, await source.select(), handler);
    expect(db.getStatusEntry('collector')?.latest_ledger).toBe(201);
    await runCollector(worker, bidder, db, await source.select(), handler);
    expect(db.getStatusEntry('collector')?.latest_ledger).toBe(202);
    expect(events.mock.calls.map(([request]) => request.startLedger)).toEqual([
      200,
      undefined,
      201,
      202,
    ]);
    for (const server of events.mock.contexts)
      expect(server).toHaveProperty('serverURL.hostname', 'one.example');
    expect(
      jest
        .mocked(bidder.send)
        .mock.calls.map(([msg]) => JSON.parse((msg as { data: string }).data).ledger)
    ).toEqual([200, 201, 202]);
  } finally {
    db.close();
  }
});
