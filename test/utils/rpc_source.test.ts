import { AuctionType, ContractErrorType, type Pool } from '@blnt-protocol/blnt-sdk';
import { Keypair, rpc } from '@stellar/stellar-sdk';
import { logger } from '../../src/utils/logger';
import { sendNotification } from '../../src/utils/notifier';
import { RpcSource, useRpc } from '../../src/utils/rpc_source';
import { SorobanHelper } from '../../src/utils/soroban_helper';

jest.mock('../../src/utils/config.js', () => ({
  APP_CONFIG: {
    rpcURL: 'https://one.example',
    fallbackRpcURLs: ['https://two.example'],
    networkPassphrase: 'network',
  },
}));
jest.mock('../../src/utils/notifier.js', () => ({
  NotificationLevel: { HIGH: 'high' },
  sendNotification: jest.fn(),
}));
jest.mock('../../src/utils/logger.js', () => ({ logger: { warn: jest.fn(), error: jest.fn() } }));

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
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('selects the freshest provider and returns to the primary on a tie without changing active helpers', async () => {
    const { latest, source } = fixture();
    latest.mockResolvedValueOnce(head(100)).mockResolvedValueOnce(head(102));
    useRpc((await source.select()).index);
    const first = new SorobanHelper();
    expect(first.network.rpc).toBe('https://two.example');
    latest.mockResolvedValue(head(103));
    useRpc((await source.select()).index);
    expect(new SorobanHelper().network.rpc).toBe('https://one.example');
    expect(first.network.rpc).toBe('https://two.example');
    expect(() => useRpc(2)).toThrow();
  });

  it('rejects wrong-network, stalled and regressing heads and alerts once per outage', async () => {
    const { network, latest, source } = fixture();
    network.mockResolvedValueOnce({ passphrase: 'another network', protocolVersion: '30' });
    latest.mockResolvedValueOnce(head(102));
    expect(await source.select()).toMatchObject({ index: 1, ledger: 102 });
    latest.mockResolvedValueOnce(head(103, 45)).mockResolvedValueOnce(head(101));
    await expect(source.select()).rejects.toThrow('No current RPC');
    latest.mockRejectedValue(new Error('private URL'));
    await expect(source.select()).rejects.toThrow('No current RPC');
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(jest.mocked(logger.warn).mock.calls)).not.toContain('private URL');
  });

  it('switches on transport and event range failures', async () => {
    const { latest, source } = fixture();
    latest.mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(head(103));
    expect((await source.select()).index).toBe(1);
    expect((await source.select()).index).toBe(0);
    source.temporarilyAvoid(0);
    expect((await source.select()).index).toBe(1);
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
      await expect(read(new SorobanHelper())).rejects.toBe(failure);
      expect(entries).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({ type: 'rpcFailure', index: 0 });
      source.temporarilyAvoid(send.mock.calls[0][0].index);
      expect((await source.select()).index).toBe(1);
    });

    it('reports SDK oracle read failures once, without retrying the request', async () => {
      const helper = new SorobanHelper();
      const failure = new Error('oracle RPC unavailable');
      const loadOracle = jest.fn().mockRejectedValue(failure);
      jest.spyOn(helper, 'loadPool').mockResolvedValue({ loadOracle } as unknown as Pool);
      await expect(helper.loadPoolOracle(pool)).rejects.toBe(failure);
      expect(loadOracle).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({ type: 'rpcFailure', index: 0 });
    });

    it('distinguishes a missing backstop auction from a rejected simulation request', async () => {
      const helper = new SorobanHelper();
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
      const helper = new SorobanHelper();
      await expect(
        helper.loadAuction(pool, user, AuctionType.Liquidation)
      ).resolves.toBeUndefined();
      expect((await helper.loadUser(pool, user)).positions.collateral.size).toBe(0);
      await expect(helper.loadPool(pool)).rejects.toThrow('Unable to parse v3 pool metadata');
      expect(send).not.toHaveBeenCalled();
    });

    it('ignores failures from a previous provider after a switch', async () => {
      const helper = new SorobanHelper();
      useRpc(1);
      const failure = new Error('old provider unavailable');
      jest.spyOn(rpc.Server.prototype, 'getLedgerEntries').mockRejectedValue(failure);
      await expect(helper.loadAuction(pool, user, AuctionType.Liquidation)).rejects.toBe(failure);
      expect(send).not.toHaveBeenCalled();
    });
  });
});
