import { ContractErrorType } from '@blnt-protocol/blnt-sdk';
import {
  Account,
  Contract,
  Keypair,
  Networks,
  SorobanDataBuilder,
  Transaction,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import { SorobanHelper } from '../../src/utils/soroban_helper';
import { FeeLimitError } from '../../src/liquidation_fees';
import { MissedLedger } from '../../src/liquidation_settlement';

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
    const beforeSend = jest.fn();
    await expect(
      helper.submitTransaction(op, key, { retrySimulation, prepareAuthForLedger, beforeSend })
    ).rejects.toThrow('mock send');
    expect(prepareAuthForLedger).toHaveBeenCalledWith([], 126);
    expect(send).toHaveBeenCalledTimes(1);
    const signed = send.mock.calls[0][0] as Transaction;
    expect(signed.ledgerBounds).toEqual({ minLedger: 126, maxLedger: 127 });
    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(beforeSend).toHaveBeenCalledWith(Buffer.from(signed.hash()).toString('hex'), 126);
    expect(beforeSend.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
    expect(signed.signatures).toHaveLength(1);
    expect(signed.operations).toEqual(simulate.mock.calls[1][0].operations);
    expect(signed.operations).not.toEqual(simulate.mock.calls[0][0].operations);
  });

  function simulated(resource: number) {
    return {
      _parsed: true as const,
      id: '2',
      latestLedger: 125,
      events: [],
      minResourceFee: String(resource),
      transactionData: new SorobanDataBuilder().setResourceFee(resource),
      result: { auth: [], retval: nativeToScVal(1n) },
    };
  }

  it('caps the signed fee after a revised simulation and reports an accepted miss', async () => {
    const { helper, op, key, retrySimulation, simulate, send } = fixture();
    simulate.mockResolvedValueOnce(simulated(9000));
    send.mockImplementationOnce(
      async (tx) =>
        ({
          status: 'PENDING',
          hash: Buffer.from(tx.hash()).toString('hex'),
        }) as rpc.Api.SendTransactionResponse
    );
    jest.spyOn(rpc.Server.prototype, 'getTransaction').mockImplementation(
      async (hash) =>
        ({
          status: 'NOT_FOUND',
          txHash: hash,
          latestLedger: 126,
          oldestLedger: 100,
        }) as rpc.Api.GetMissingTransactionResponse
    );
    const beforeSend = jest.fn();
    await expect(
      helper.submitTransaction(op, key, {
        feeBudget: { inclusion: 5000, remaining: 10000 },
        retrySimulation,
        beforeSend,
        prepareAuthForLedger: jest.fn(),
      })
    ).rejects.toBeInstanceOf(MissedLedger);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].fee).toBe('10000');
    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(rpc.Server.prototype.getFeeStats).not.toHaveBeenCalled();
  });

  it('never signs or broadcasts a fill when resources exhaust the fee cap', async () => {
    const { helper, op, key, retrySimulation, simulate, send } = fixture();
    simulate.mockResolvedValueOnce(simulated(9901));
    const beforeSend = jest.fn();
    await expect(
      helper.submitTransaction(op, key, {
        feeBudget: { inclusion: 1000, remaining: 10000 },
        retrySimulation,
        beforeSend,
        prepareAuthForLedger: jest.fn(),
      })
    ).rejects.toBeInstanceOf(FeeLimitError);
    expect(send).not.toHaveBeenCalled();
    expect(beforeSend).not.toHaveBeenCalled();
  });

  it('deducts an automatic restoration before sizing the final transaction', async () => {
    const { helper, op, key, simulate, send } = fixture();
    simulate
      .mockReset()
      .mockResolvedValueOnce({
        ...simulated(1000),
        restorePreamble: {
          minResourceFee: '2000',
          transactionData: new SorobanDataBuilder().setResourceFee(2000),
        },
      })
      .mockResolvedValueOnce(simulated(5000));
    send.mockResolvedValueOnce({
      status: 'PENDING',
      hash: 'restore',
    } as rpc.Api.SendTransactionResponse);
    jest.spyOn(rpc.Server.prototype, 'getTransaction').mockResolvedValueOnce({
      status: 'SUCCESS',
      txHash: 'restore',
      ledger: 124,
      resultXdr: { toXDR: () => '' },
    } as unknown as rpc.Api.GetSuccessfulTransactionResponse);
    await expect(
      helper.submitTransaction(op, key, {
        feeBudget: { inclusion: 5000, remaining: 10000 },
        beforeSend: jest.fn(),
        prepareAuthForLedger: jest.fn(),
      })
    ).rejects.toThrow('mock send');
    expect(send.mock.calls.map(([tx]) => tx.fee)).toEqual(['3000', '7000']);
  });

  it('polls the original hash on duplicate broadcast without sending a second time', async () => {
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
    const beforeSend = jest.fn();
    send.mockImplementationOnce(
      async (tx) =>
        ({
          status: 'DUPLICATE',
          hash: Buffer.from(tx.hash()).toString('hex'),
        }) as rpc.Api.SendTransactionResponse
    );
    const lookup = jest.spyOn(rpc.Server.prototype, 'getTransaction').mockImplementation(
      async (hash) =>
        ({
          status: 'SUCCESS',
          ledger: 126,
          txHash: hash,
          resultXdr: { toXDR: () => '' },
        }) as unknown as rpc.Api.GetSuccessfulTransactionResponse
    );
    await expect(
      helper.submitTransaction(op, key, {
        retrySimulation,
        beforeSend,
        prepareAuthForLedger: jest.fn(),
      })
    ).resolves.toMatchObject({ ledger: 126 });
    expect(lookup).toHaveBeenCalledWith(beforeSend.mock.calls[0][0]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('fails closed if the signed liquidation cannot be saved', async () => {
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
    const beforeSend = () => {
      throw new Error('DB unavailable');
    };
    await expect(
      helper.submitTransaction(op, key, {
        retrySimulation,
        beforeSend,
        prepareAuthForLedger: jest.fn(),
      })
    ).rejects.toThrow('DB unavailable');
    expect(send).not.toHaveBeenCalled();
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
