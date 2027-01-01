import { ContractErrorType } from '@blnt-protocol/blnt-sdk';
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  SorobanDataBuilder,
  Transaction,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { SorobanHelper } from '../../src/utils/soroban_helper';

jest.mock('../../src/utils/config.js', () => ({ APP_CONFIG: {} }));

const COMET = 'CDQMIKIHKA5UY3FQJ2UDTLNX3GOPD3GPNZWSPTOBVOHEUMQJQXOPC7Y3';
const TOKEN_IN = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';
const TOKEN_OUT = 'CCBNWP5L7ZSXA3DBWCMFAVKFVRW3ZHWO7B5J557W42O64DDZNPJP7VDS';
const I128_MAX = 2n ** 127n - 1n;

describe('SorobanHelper Comet quotes', () => {
  it('does not impose an artificial maximum input on exact-output deposits', async () => {
    const helper = Object.create(SorobanHelper.prototype) as SorobanHelper;
    const simCometCall = jest.fn().mockResolvedValue(1n);
    (helper as any).simCometCall = simCometCall;

    await helper.simCometDepositTokenIn(COMET, TOKEN_IN, 2_000_000_0000000n);

    const args = simCometCall.mock.calls[0][2];
    expect(scValToNative(args[2])).toBe(I128_MAX);
  });

  it('does not impose an artificial maximum input on exact-output swaps', async () => {
    const helper = Object.create(SorobanHelper.prototype) as SorobanHelper;
    const simCall = jest.fn().mockResolvedValue({
      transactionData: '',
      result: { retval: nativeToScVal([1n, 1n]) },
    });
    (helper as any).simCall = simCall;

    await helper.simCometSwapTokenIn(COMET, TOKEN_IN, TOKEN_OUT, 2_000_000_0000000n);

    const args = simCall.mock.calls[0][2];
    expect(scValToNative(args[1])).toBe(I128_MAX);
    expect(scValToNative(args[4])).toBe(I128_MAX);
  });
});

describe('SorobanHelper loadAllowance', () => {
  const FILLER = 'GAVG3ODZ4SAVK2WJL3F3RT265RL7P6QNOMA6NL3XDAREKSX3OWWMXF4R';
  const BACKSTOP = 'CAHCUKBPTW5DR5RNXOHCTJD5U76A6EEZXYZAQFRQEEQRXQ3CRUZ6Z3MO';

  const mockAllowance = (value?: Record<string, unknown>) => {
    const entries =
      value === undefined
        ? []
        : [
            {
              val: xdr.LedgerEntryData.contractData(
                new xdr.ContractDataEntry({
                  ext: xdr.ExtensionPoint.fromXDR('AAAAAA==', 'base64'),
                  contract: Address.fromString(TOKEN_IN).toScAddress(),
                  key: xdr.ScVal.scvSymbol('Allowance'),
                  durability: xdr.ContractDataDurability.temporary,
                  val: nativeToScVal(value),
                })
              ),
            },
          ];
    jest
      .spyOn(rpc.Server.prototype, 'getLedgerEntries')
      .mockResolvedValue({ entries, latestLedger: 1 } as any);
  };

  const load = () => {
    const helper = Object.create(SorobanHelper.prototype) as SorobanHelper;
    helper.network = { rpc: 'http://localhost', passphrase: 'test', opts: { allowHttp: true } };
    return helper.loadAllowance(TOKEN_IN, FILLER, BACKSTOP);
  };

  afterEach(() => jest.restoreAllMocks());

  // stellar asset contracts use `live_until_ledger`, other tokens may use `expiration_ledger`
  it.each(['live_until_ledger', 'expiration_ledger'])('parses %s', async (field) => {
    mockAllowance({ amount: 201912211n, [field]: 65950710 });
    const allowance = await load();
    expect(allowance.amount).toBe(201912211n);
    expect(Number(allowance.expiration_ledger)).toBe(65950710);
  });

  it('returns an empty allowance if no entry exists', async () => {
    mockAllowance();
    expect(await load()).toEqual({ amount: 0n, expiration_ledger: 0 });
  });

  it('throws if the expiration is missing', async () => {
    mockAllowance({ amount: 1n });
    await expect(load()).rejects.toThrow('Invalid allowance data');
  });
});

describe('SorobanHelper simulation retry', () => {
  afterEach(() => jest.restoreAllMocks());

  function fixture() {
    const helper = Object.create(SorobanHelper.prototype) as SorobanHelper;
    helper.network = { rpc: 'https://invalid.example', passphrase: Networks.TESTNET };
    const key = Keypair.random();
    const op = new Contract(COMET).call('submit').toXDR('base64');
    const replacement = new Contract(COMET).call('submit', nativeToScVal(1n)).toXDR('base64');
    const retrySimulation = jest.fn().mockResolvedValue(replacement);
    jest.spyOn(rpc.Server.prototype, 'getFeeStats').mockResolvedValue({
      sorobanInclusionFee: { p70: '5000' },
    } as rpc.Api.GetFeeStatsResponse);
    jest
      .spyOn(rpc.Server.prototype, 'getAccount')
      .mockImplementation(async () => new Account(key.publicKey(), '1'));
    const failure = (code: number) =>
      ({
        _parsed: true,
        id: '1',
        latestLedger: 123,
        error: `Error(Contract, #${code})`,
        events: [],
      }) as rpc.Api.SimulateTransactionErrorResponse;
    const simulate = jest
      .spyOn(rpc.Server.prototype, 'simulateTransaction')
      .mockResolvedValueOnce(failure(1209));
    const send = jest
      .spyOn(rpc.Server.prototype, 'sendTransaction')
      .mockRejectedValue(new Error('mock send'));
    return { helper, op, key, retrySimulation, failure, simulate, send };
  }

  it('signs only the revised transaction with the new simulation ledger bounds', async () => {
    const { helper, op, key, retrySimulation, simulate, send } = fixture();
    simulate.mockResolvedValueOnce({
      _parsed: true,
      id: '2',
      latestLedger: 125,
      events: [],
      minResourceFee: '100',
      transactionData: new SorobanDataBuilder(),
      result: { auth: [], retval: nativeToScVal(1n) },
    });
    const prepareAuthForLedger = jest.fn();
    await expect(
      helper.submitTransaction(op, key, { retrySimulation, prepareAuthForLedger })
    ).rejects.toThrow('mock send');
    expect(prepareAuthForLedger).toHaveBeenCalledWith([], 126);
    expect(send).toHaveBeenCalledTimes(1);
    const signed = send.mock.calls[0][0] as Transaction;
    expect(signed.ledgerBounds).toEqual({ minLedger: 126, maxLedger: 127 });
    expect(signed.signatures).toHaveLength(1);
    expect(signed.operations).toEqual(simulate.mock.calls[1][0].operations);
    expect(signed.operations).not.toEqual(simulate.mock.calls[0][0].operations);
  });

  it('rebuilds once before signing and propagates the second simulation failure', async () => {
    const { helper, op, key, retrySimulation, failure, simulate, send } = fixture();
    simulate.mockResolvedValueOnce(failure(1200));
    await expect(helper.submitTransaction(op, key, { retrySimulation })).rejects.toMatchObject({
      type: ContractErrorType.PoolBadRequest,
    });
    expect(retrySimulation).toHaveBeenCalledWith(ContractErrorType.InternalReserveNotFound, 123);
    expect(retrySimulation).toHaveBeenCalledTimes(1);
    expect(simulate).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });
});
