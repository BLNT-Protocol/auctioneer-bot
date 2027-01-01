import { rpc } from '@stellar/stellar-sdk';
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
});
