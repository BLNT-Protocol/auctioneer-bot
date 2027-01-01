import type { ChildProcess } from 'node:child_process';
import { nativeToScVal, rpc } from '@stellar/stellar-sdk';
import { PoolEventType } from '@blnt-protocol/blnt-sdk';
import { runCollector } from '../src/collector';
import type { PoolEventHandler } from '../src/pool_event_handler';
import { sendNotification } from '../src/utils/notifier';
import { inMemoryAuctioneerDb } from './helpers/mocks';

jest.mock('../src/utils/config.js', () => ({
  APP_CONFIG: {
    pools: [{ poolAddress: 'pool' }],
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

it('alerts on a missed liquidation, preserves the event checkpoint and never dispatches a ledger twice', async () => {
  const db = inMemoryAuctioneerDb();
  try {
    db.setStatusEntry({ name: 'collector', latest_ledger: 100 });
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
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({
        ...page,
        events: [event('second', 110), event('future', 111)],
        cursor: 'end',
        latestLedger: 111,
      });
    const poll = () =>
      runCollector(
        worker,
        bidder,
        db,
        { _getEvents: events } as unknown as rpc.Server,
        handler,
        110
      );
    await expect(poll()).rejects.toMatchObject({ code: -32600 });
    await expect(poll()).rejects.toThrow('history');
    await expect(poll()).rejects.toThrow('history');
    await expect(poll()).rejects.toThrow('lost connection');
    expect(db.getStatusEntry('collector')?.latest_ledger).toBe(100);
    await poll();
    expect(events).toHaveBeenCalledTimes(7);
    for (const [range] of events.mock.calls) {
      if (!range.cursor) expect(range).toMatchObject({ startLedger: 101, endLedger: 111 });
    }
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
