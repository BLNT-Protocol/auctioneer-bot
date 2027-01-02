import { ContractErrorType } from '@blnt-protocol/blnt-sdk';
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  Transaction,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { SorobanHelper } from '../../src/utils/soroban_helper';
import { APP_CONFIG } from '../../src/utils/config';
import { useRpc } from '../../src/utils/rpc_source';
import { FeeLimitError } from '../../src/auction_fees';
import { MissedLedger, RequoteAuction } from '../../src/liquidation_settlement';

jest.mock('../../src/utils/config.js', () => ({
  APP_CONFIG: {
    rpcURL: 'https://primary.example',
    fallbackRpcURLs: ['https://backup.example'],
    networkPassphrase: Networks.TESTNET,
    maxTransactionFee: 1_000_000,
    baseFee: 5000,
    highBaseFee: 10000,
  },
}));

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
    (helper as any).network = {
      rpc: 'http://localhost',
      passphrase: 'test',
      opts: { allowHttp: true },
    };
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
  afterEach(() => {
    useRpc(0);
    jest.restoreAllMocks();
  });

  function fixture() {
    const helper = new SorobanHelper();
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
    expect(beforeSend).toHaveBeenCalledWith(
      Buffer.from(signed.hash()).toString('hex'),
      126,
      Number(signed.fee)
    );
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

  it('pins the full signing and receipt path to the primary while a backup is selected', async () => {
    useRpc(1);
    const { helper, key, op, simulate, send } = fixture();
    expect(SorobanHelper.forObservation().network.rpc).toBe('https://backup.example');
    simulate.mockReset().mockResolvedValue(simulated(500));
    send.mockImplementation(async (tx) => {
      return {
        status: 'PENDING',
        hash: Buffer.from(tx.hash()).toString('hex'),
      } as rpc.Api.SendTransactionResponse;
    });
    const lookup = jest
      .spyOn(rpc.Server.prototype, 'getTransaction')
      .mockImplementation(async (hash) => {
        return {
          status: 'SUCCESS',
          ledger: 126,
          txHash: hash,
          resultXdr: { toXDR: () => '' },
        } as unknown as rpc.Api.GetSuccessfulTransactionResponse;
      });
    const result = await helper.submitTransaction(op, key);
    await helper.lookupTransaction(result.txHash, 126);
    await helper.submitClassicTransaction(Operation.manageData({ name: 'test', value: 'ok' }), key);
    for (const method of [
      jest.mocked(rpc.Server.prototype.getFeeStats),
      jest.mocked(rpc.Server.prototype.getAccount),
      simulate,
      send,
      lookup,
    ]) {
      expect(method).toHaveBeenCalled();
      for (const server of method.mock.contexts) {
        expect(server).toHaveProperty('serverURL.origin', APP_CONFIG.rpcURL);
      }
    }
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(send.mock.calls.map(([tx]) => tx.fee)).toEqual(['5500', '5000']);
  });

  it.each([0, 1])('forbids signing and reconciliation on observation helper %i', async (index) => {
    useRpc(index);
    const { key, op, simulate, send } = fixture();
    const helper = SorobanHelper.forObservation();
    const sign = jest.spyOn(key, 'sign');
    const receipt = jest.spyOn(rpc.Server.prototype, 'getTransaction');
    await expect(helper.submitTransaction(op, key)).rejects.toThrow('primary RPC');
    await expect(
      helper.submitClassicTransaction(Operation.manageData({ name: 'test', value: 'ok' }), key)
    ).rejects.toThrow('primary RPC');
    await expect(helper.lookupTransaction('hash', 126)).rejects.toThrow('primary RPC');
    expect(rpc.Server.prototype.getFeeStats).not.toHaveBeenCalled();
    expect(rpc.Server.prototype.getAccount).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
    expect(receipt).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not substitute a backup when the primary is unavailable or on the wrong network', async () => {
    useRpc(1);
    const { helper, key, op, send } = fixture();
    const sign = jest.spyOn(key, 'sign');
    jest.spyOn(rpc.Server.prototype, 'getNetwork').mockResolvedValue({
      passphrase: 'wrong network',
      protocolVersion: '30',
    });
    await expect(helper.verifySigningNetwork()).rejects.toThrow('network mismatch');
    jest.mocked(rpc.Server.prototype.getAccount).mockRejectedValue(new Error('unavailable'));
    await expect(helper.submitTransaction(op, key)).rejects.toThrow('unavailable');
    expect(rpc.Server.prototype.getAccount).toHaveBeenCalledTimes(1);
    expect(sign).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not reuse observation token data during signing', async () => {
    useRpc(1);
    const { helper, simulate } = fixture();
    const tokens = (token: string) => ({
      ...simulated(100),
      result: { auth: [], retval: nativeToScVal([token]) },
    });
    simulate
      .mockReset()
      .mockResolvedValueOnce(tokens(TOKEN_IN))
      .mockResolvedValueOnce(tokens(TOKEN_OUT));
    await expect(SorobanHelper.forObservation().loadCometTokens(COMET)).resolves.toEqual([
      TOKEN_IN,
    ]);
    await expect(helper.loadCometTokens(COMET)).resolves.toEqual([TOKEN_OUT]);
    expect(simulate).toHaveBeenCalledTimes(2);
  });

  it.each(['medium', 'high'] as const)(
    'rejects a %s percentile fee above the global limit before signing',
    async (level) => {
      const { helper, op, key, send } = fixture();
      helper.setFeeLevel(level);
      const sign = jest.spyOn(key, 'sign');
      jest.mocked(rpc.Server.prototype.getFeeStats).mockResolvedValue({
        sorobanInclusionFee: { p70: '1000001', p90: '1000002' },
      } as rpc.Api.GetFeeStatsResponse);
      await expect(helper.submitTransaction(op, key)).rejects.toBeInstanceOf(FeeLimitError);
      expect(sign).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  );

  it('limits classic fees and ordinary Soroban resource fees even without a liquidation policy', async () => {
    const { helper, op, key, simulate, send } = fixture();
    jest.replaceProperty(APP_CONFIG, 'maxTransactionFee', 6000);
    const sign = jest.spyOn(key, 'sign');
    simulate.mockReset().mockResolvedValue(simulated(5901));
    await expect(helper.submitTransaction(op, key)).rejects.toBeInstanceOf(FeeLimitError);
    helper.setFeeLevel('high');
    await expect(
      helper.submitClassicTransaction(Operation.manageData({ name: 'test', value: 'ok' }), key)
    ).rejects.toBeInstanceOf(FeeLimitError);
    expect(sign).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['10', '38000', '65000', '4294967295'])(
    'keeps a hard profit ceiling even with a high base fee and p90 of %s',
    async (p90) => {
      const { helper, op, key, simulate, send } = fixture();
      helper.setFeeLevel('high');
      jest.replaceProperty(APP_CONFIG, 'highBaseFee', 100000);
      const stats = jest.mocked(rpc.Server.prototype.getFeeStats);
      stats.mockResolvedValue({ sorobanInclusionFee: { p90 } } as rpc.Api.GetFeeStatsResponse);
      simulate.mockReset().mockResolvedValue(simulated(1700));
      const feeBudget = {
        inclusion: 50000,
        minInclusionFee: 25001,
        remaining: 200000,
        profit: { available: 40000, bps: 8500 },
      };
      await expect(helper.submitTransaction(op, key, { feeBudget })).rejects.toThrow('mock send');
      expect(stats).not.toHaveBeenCalled();
      const signed = send.mock.calls[0][0];
      expect(signed.signatures).toHaveLength(1);
      expect(Number(signed.fee) - 1700).toBe(32555);
    }
  );

  it('requires the exact configured minimum after resources and never signs below it', async () => {
    const { helper, op, key, simulate, send } = fixture();
    const sign = jest.spyOn(key, 'sign');
    simulate
      .mockReset()
      .mockResolvedValueOnce(simulated(1701))
      .mockResolvedValueOnce(simulated(1700));
    const feeBudget = {
      inclusion: 50000,
      minInclusionFee: 25001,
      remaining: 100000,
      profit: { available: 51702, bps: 5000 },
    };
    await expect(helper.submitTransaction(op, key, { feeBudget })).rejects.toBeInstanceOf(
      FeeLimitError
    );
    expect(sign).not.toHaveBeenCalled();
    await expect(helper.submitTransaction(op, key, { feeBudget })).rejects.toThrow('mock send');
    expect(send.mock.calls[0][0].fee).toBe('26701');
  });

  it('can exceed the fee-bumped rate from ledger 66308171 only with explicit headroom', async () => {
    const { helper, op, key, simulate, send } = fixture();
    // The fee bump and its inner operation share the inclusion bid.
    const rate = (6_900_116_850 - 116_850) / 2;
    const inclusion = rate + 1;
    const resource = 120_000;
    const feeBudget = {
      inclusion,
      minInclusionFee: inclusion,
      profit: { available: 4_284_200_000, bps: 8500 },
      remaining: inclusion + resource,
    };
    simulate.mockReset().mockResolvedValue(simulated(resource));
    const options = { feeBudget, beforeSend: jest.fn(), prepareAuthForLedger: jest.fn() };
    await expect(helper.submitTransaction(op, key, options)).rejects.toBeInstanceOf(FeeLimitError);
    expect(send).not.toHaveBeenCalled();
    jest.replaceProperty(APP_CONFIG, 'maxTransactionFee', feeBudget.remaining);
    await expect(helper.submitTransaction(op, key, options)).rejects.toThrow('mock send');
    const signed = send.mock.calls[0][0] as Transaction;
    expect(signed.signatures).toHaveLength(1);
    expect(signed.ledgerBounds).toEqual({ minLedger: 126, maxLedger: 127 });
    expect(Number(signed.fee) - resource).toBe(3_450_000_001);
  });

  it('requires fresh auction state and spendable XLM before signing a profitable quote', async () => {
    const { helper, op, key, simulate, send } = fixture();
    const sign = jest.spyOn(key, 'sign');
    simulate.mockReset().mockResolvedValue(simulated(1000));
    const feeBudget = {
      inclusion: 50000,
      minInclusionFee: 25001,
      remaining: 100000,
      profit: { available: 100000, bps: 8500 },
    };
    const revalidate = jest
      .fn()
      .mockRejectedValueOnce(new RequoteAuction())
      .mockResolvedValueOnce(26000)
      .mockResolvedValueOnce(26001);
    const submit = () => helper.submitTransaction(op, key, { feeBudget, revalidate });
    await expect(submit()).rejects.toBeInstanceOf(RequoteAuction);
    expect(revalidate).toHaveBeenCalledWith(125);
    await expect(submit()).rejects.toBeInstanceOf(FeeLimitError);
    expect(sign).not.toHaveBeenCalled();
    await expect(submit()).rejects.toThrow('mock send');
    expect(send.mock.calls[0][0].fee).toBe('26001');
  });

  it.each([124, 126])(
    'requires the primary auction read at ledger %i to match the simulation ledger',
    async (latestLedger) => {
      const { helper, key } = fixture();
      jest
        .spyOn(rpc.Server.prototype, 'getLedgerEntries')
        .mockResolvedValue({ latestLedger, entries: [] });
      await expect(helper.loadAuction(COMET, key.publicKey(), 0, 125)).rejects.toBeInstanceOf(
        RequoteAuction
      );
    }
  );

  it.each([1, 2])('pins type %i get_auction to the fill simulation ledger', async (type) => {
    const { helper, key, simulate } = fixture();
    simulate.mockReset().mockResolvedValue(simulated(500));
    await expect(helper.loadAuction(COMET, key.publicKey(), type, 126)).rejects.toBeInstanceOf(
      RequoteAuction
    );
  });

  it.each([0, 3])(
    'loads public type %i from the exact temporary key, including closed auctions',
    async (type) => {
      const { helper, simulate } = fixture();
      const user = TOKEN_OUT;
      const struct = (fields: Record<string, xdr.ScVal>) =>
        xdr.ScVal.scvMap(
          Object.entries(fields).map(
            ([name, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val })
          )
        );
      const key = xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol('Auction'),
        struct({
          auct_type: xdr.ScVal.scvU32(type),
          user: Address.fromString(user).toScVal(),
        }),
      ]);
      const side = (asset: string) =>
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({
            key: Address.fromString(asset).toScVal(),
            val: nativeToScVal(10n, { type: 'i128' }),
          }),
        ]);
      const val = xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.fromXDR('AAAAAA==', 'base64'),
          contract: Address.fromString(COMET).toScAddress(),
          key,
          durability: xdr.ContractDataDurability.temporary,
          val: struct({
            bid: side(TOKEN_OUT),
            block: xdr.ScVal.scvU32(123),
            lot: side(TOKEN_IN),
          }),
        })
      );
      const read = jest
        .spyOn(rpc.Server.prototype, 'getLedgerEntries')
        .mockResolvedValueOnce({
          latestLedger: 125,
          entries: [{ val }],
        } as rpc.Api.GetLedgerEntriesResponse)
        .mockResolvedValue({ latestLedger: 126, entries: [] });
      const snapshot = await helper.loadAuctionSnapshot(COMET, user, type);
      expect(snapshot.ledger).toBe(125);
      expect(snapshot.auction?.data).toMatchObject({
        block: 123,
        bid: new Map([[TOKEN_OUT, 10n]]),
        lot: new Map([[TOKEN_IN, 10n]]),
      });
      const requested = xdr.expectUnionVariant(read.mock.calls[0][0], 'contractData').contractData;
      expect(requested.key.toXDR('base64')).toBe(key.toXDR('base64'));
      expect(requested.durability).toBe(xdr.ContractDataDurability.temporary);
      await expect(helper.loadAuction(COMET, user, type, 125)).rejects.toBeInstanceOf(
        RequoteAuction
      );
      await expect(helper.loadAuctionSnapshot(COMET, user, type)).resolves.toEqual({ ledger: 126 });
      expect(simulate).not.toHaveBeenCalled();
    }
  );

  it('preserves the minimum after revised simulation and refuses to sign an underbid', async () => {
    const { helper, op, key, retrySimulation, simulate, send } = fixture();
    const sign = jest.spyOn(key, 'sign');
    simulate.mockResolvedValueOnce(simulated(5000));
    const feeBudget = {
      inclusion: 25001,
      minInclusionFee: 25001,
      profit: { available: 55001, bps: 5000 },
      remaining: 100000,
    };
    await expect(
      helper.submitTransaction(op, key, { feeBudget, retrySimulation })
    ).rejects.toBeInstanceOf(FeeLimitError);
    expect(rpc.Server.prototype.getFeeStats).not.toHaveBeenCalled();
    expect(retrySimulation).toHaveBeenCalledTimes(1);
    expect(sign).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('reserves the configured inclusion minimum before signing a restore', async () => {
    const { helper, op, key, simulate, send } = fixture();
    const sign = jest.spyOn(key, 'sign');
    simulate.mockReset().mockResolvedValue({
      ...simulated(1000),
      restorePreamble: {
        minResourceFee: '4000',
        transactionData: new SorobanDataBuilder().setResourceFee(4000),
      },
    });
    const feeBudget = {
      inclusion: 25001,
      minInclusionFee: 25001,
      profit: { available: 55001, bps: 5000 },
      remaining: 100000,
    };
    await expect(helper.submitTransaction(op, key, { feeBudget })).rejects.toBeInstanceOf(
      FeeLimitError
    );
    expect(sign).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('applies the smaller global limit even when the liquidation budget permits more', async () => {
    const { helper, op, key, simulate, send } = fixture();
    jest.replaceProperty(APP_CONFIG, 'maxTransactionFee', 6000);
    simulate.mockReset().mockResolvedValue(simulated(5600));
    await expect(
      helper.submitTransaction(op, key, {
        feeBudget: { inclusion: 5000, remaining: 12000 },
      })
    ).rejects.toThrow('mock send');
    expect(send.mock.calls[0][0].fee).toBe('6000');
  });

  it('rejects a restore that would exhaust the global cap before it is signed', async () => {
    const { helper, op, key, simulate, send } = fixture();
    jest.replaceProperty(APP_CONFIG, 'maxTransactionFee', 6000);
    const sign = jest.spyOn(key, 'sign');
    simulate.mockReset().mockResolvedValue({
      ...simulated(100),
      restorePreamble: {
        minResourceFee: '5000',
        transactionData: new SorobanDataBuilder().setResourceFee(5000),
      },
    });
    await expect(helper.submitTransaction(op, key)).rejects.toBeInstanceOf(FeeLimitError);
    expect(sign).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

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

  it('does not sign the fill when re-simulation still requires restoration', async () => {
    const { helper, op, key, simulate, send } = fixture();
    simulate.mockReset().mockResolvedValue({
      ...simulated(1000),
      restorePreamble: {
        minResourceFee: '2000',
        transactionData: new SorobanDataBuilder().setResourceFee(2000),
      },
    });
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
    const beforeRestore = jest.fn();
    const beforeSend = jest.fn();
    await expect(
      helper.submitTransaction(op, key, {
        feeBudget: { inclusion: 50000, remaining: 100000, profit: { available: 40000, bps: 8500 } },
        beforeRestore,
        beforeSend,
        prepareAuthForLedger: jest.fn(),
      })
    ).rejects.toBeInstanceOf(FeeLimitError);
    expect(beforeRestore).toHaveBeenCalledWith(3000);
    expect(beforeSend).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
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

  it('passes the reduced profit and reservation hooks through restore and simulation retry', async () => {
    const { helper, op, key, simulate, send, failure, retrySimulation } = fixture();
    simulate
      .mockReset()
      .mockResolvedValueOnce({
        ...simulated(1000),
        restorePreamble: {
          minResourceFee: '2000',
          transactionData: new SorobanDataBuilder().setResourceFee(2000),
        },
      })
      .mockResolvedValueOnce(failure(1209))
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
    const revalidate = jest.fn().mockResolvedValue(100000);
    const beforeRestore = jest.fn();
    const beforeSend = jest.fn();
    await expect(
      helper.submitTransaction(op, key, {
        feeBudget: { inclusion: 50000, remaining: 100000, profit: { available: 40000, bps: 8500 } },
        retrySimulation,
        prepareAuthForLedger: jest.fn(),
        revalidate,
        beforeRestore,
        beforeSend,
      })
    ).rejects.toThrow('mock send');
    expect(revalidate).toHaveBeenCalledTimes(2);
    expect(beforeRestore).toHaveBeenCalledWith(3000);
    expect(beforeRestore.mock.invocationCallOrder[0]).toBeLessThan(
      send.mock.invocationCallOrder[0]
    );
    // 85% of (40000 - 3000 - 5000) plus 5000 resources.
    expect(beforeSend).toHaveBeenCalledWith(expect.any(String), 126, 32200);
    expect(send.mock.calls.map(([tx]) => tx.fee)).toEqual(['3000', '32200']);
  });

  it('retains the global budget through restoration and a revised simulation without a liquidation policy', async () => {
    const { helper, op, key, simulate, send, failure, retrySimulation } = fixture();
    jest.replaceProperty(APP_CONFIG, 'maxTransactionFee', 10000);
    const sign = jest.spyOn(key, 'sign');
    simulate
      .mockReset()
      .mockResolvedValueOnce({
        ...simulated(100),
        restorePreamble: {
          minResourceFee: '2000',
          transactionData: new SorobanDataBuilder().setResourceFee(2000),
        },
      })
      .mockResolvedValueOnce(failure(1209))
      .mockResolvedValueOnce(simulated(7000));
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
    await expect(helper.submitTransaction(op, key, { retrySimulation })).rejects.toBeInstanceOf(
      FeeLimitError
    );
    expect(retrySimulation).toHaveBeenCalledTimes(1);
    expect(send.mock.calls.map(([tx]) => tx.fee)).toEqual(['3000']);
    expect(sign).toHaveBeenCalledTimes(1);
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
