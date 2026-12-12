import { Address, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { SorobanHelper } from '../../src/utils/soroban_helper';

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
