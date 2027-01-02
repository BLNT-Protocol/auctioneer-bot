// config.test.ts
import { Keypair } from '@stellar/stellar-sdk';
import {
  validateAppConfig,
  validateAuctionProfit,
  validatePoolConfig,
  validatePriceSource,
} from '../../src/utils/config';

describe('validateAppConfig', () => {
  function buildConfig(): any {
    return {
      name: 'App',
      rpcURL: 'http://localhost',
      networkPassphrase: 'Test',
      backstopAddress: 'backstop',
      usdcAddress: 'usdc',
      usdcAsset: 'USDC:issuer',
      workerKeypair: Keypair.random().secret(),
      fillerKeypair: Keypair.random().secret(),
      pools: [
        {
          poolAddress: 'pool',
          defaultProfitPct: 1,
          minHealthFactor: 1,
          primaryAsset: 'asset',
          minPrimaryCollateral: '100',
          forceFill: true,
          supportedBid: ['bid'],
          supportedLot: ['lot'],
        },
      ],
      priceSources: [{ assetId: 'asset', type: 'binance', symbol: 'symbol' }],
      slackWebhook: 'http://webhook',
      horizonURL: 'http://horizon',
    };
  }

  it('should return false for non-object config', () => {
    expect(validateAppConfig(null)).toBe(false);
    expect(validateAppConfig('string')).toBe(false);
  });

  it('should return false for config with missing or incorrect properties', () => {
    const invalidConfig = buildConfig();
    invalidConfig.slackWebhook = 123;
    expect(validateAppConfig(invalidConfig)).toBe(false);

    const missingUsdcAsset = buildConfig();
    delete missingUsdcAsset.usdcAsset;
    expect(validateAppConfig(missingUsdcAsset)).toBe(false);
  });

  it('should require usdcAsset formatted as code:issuer', () => {
    const config = buildConfig();
    config.usdcAsset = 'USDC';
    expect(validateAppConfig(config)).toBe(false);
  });

  it('should return false for non-number base fee', () => {
    const config = buildConfig();
    config.highBaseFee = 10000;
    config.baseFee = '5000';
    expect(validateAppConfig(config)).toBe(false);

    const config2 = buildConfig();
    config2.baseFee = 5000;
    config2.highBaseFee = '10000';
    expect(validateAppConfig(config2)).toBe(false);
  });

  it('should return true for valid config and apply defaults', () => {
    const config = buildConfig();
    expect(validateAppConfig(config)).toBe(true);
    expect(config.slippage).toEqual(0.01);
    expect(config.minInterestValue).toEqual(20);
    expect(config.maxTransactionFee).toBe(1_000_000);
  });

  it('validates the mandatory transaction ceiling and both configured fee levels', () => {
    for (const maxTransactionFee of [null, 0, 99, 100.1, Infinity, '1000', 2 ** 32]) {
      expect(validateAppConfig({ ...buildConfig(), maxTransactionFee })).toBe(false);
    }
    for (const fee of [-1, 1.2, NaN, 2 ** 32]) {
      expect(validateAppConfig({ ...buildConfig(), baseFee: fee })).toBe(false);
      expect(validateAppConfig({ ...buildConfig(), highBaseFee: fee })).toBe(false);
    }
    const config = { ...buildConfig(), maxTransactionFee: 20000 };
    expect(validateAppConfig(config)).toBe(true);
    expect(config.maxTransactionFee).toBe(20000);
  });

  it('keeps the liquidation minimum subject to the transaction and auction limits', () => {
    const fees = {
      profitBps: 8500,
      maxAuctionFee: 250000,
      maxInclusionFee: 50000,
      maxTransactionFee: 200000,
    };
    const config = (minInclusionFee: unknown) => ({
      ...buildConfig(),
      liquidationFees: { ...fees, minInclusionFee },
    });
    expect(validateAppConfig(config(50000))).toBe(true);
    for (const value of [null, 99, 100.5, '15000', 50001]) {
      expect(validateAppConfig(config(value))).toBe(false);
    }
    expect(validateAppConfig({ ...config(25001), maxTransactionFee: 25000 })).toBe(false);
  });

  it('should return true for valid config with optional fields', () => {
    const config = buildConfig();
    config.fallbackRpcURLs = ['https://rpc.example.com'];
    config.liquidationFees = { profitBps: 50, maxInclusionFee: 50000, maxTransactionFee: 200000 };
    config.highBaseFee = 10000;
    config.baseFee = 5000;
    config.slippage = 0.02;
    config.minInterestValue = 50;
    expect(validateAppConfig(config)).toBe(true);
    expect(config.slippage).toEqual(0.02);
    expect(config.minInterestValue).toEqual(50);
  });

  it('can initialize notifications before the collector loads the config directly', () => {
    const config = { ...buildConfig(), notificationLevel: 'med' };
    const originalEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      jest.isolateModules(() => {
        jest.doMock('fs', () => ({
          ...jest.requireActual('fs'),
          readFileSync: () => JSON.stringify(config),
        }));
        jest.doMock('../../src/utils/logger', () => ({ logger: {} }));
        const { NotificationLevel } = require('../../src/utils/notifier');
        const { APP_CONFIG } = require('../../src/utils/config');
        expect(APP_CONFIG.notificationLevel).toBe(NotificationLevel.MED);
      });
    } finally {
      process.env.NODE_ENV = originalEnv;
      jest.dontMock('../../src/utils/logger');
      jest.dontMock('fs');
    }
  });

  it('rejects invalid RPC providers and incomplete or unsafe fee bounds', () => {
    for (const urls of [
      ['http://localhost'],
      [''],
      ['file:///tmp/x'],
      [false],
      'https://example.com',
    ]) {
      expect(validateAppConfig({ ...buildConfig(), fallbackRpcURLs: urls })).toBe(false);
    }
    const valid = { profitBps: 100, maxInclusionFee: 5000, maxTransactionFee: 10000 };
    for (const fees of [
      null,
      {},
      { ...valid, profitBps: 10001 },
      { ...valid, profitBps: -1 },
      { ...valid, profitBps: 0 },
      { ...valid, slippageBps: -1 },
      { ...valid, slippageBps: 10000 },
      { ...valid, unwindFeeReserve: -1 },
      { ...valid, unwindFeeReserve: 0.5 },
      { ...valid, minInclusionFee: 500, maxAuctionFee: 499 },
      { ...valid, maxAuctionFee: 2 ** 32 },
      { ...valid, maxInclusionFee: 100.5 },
      { ...valid, maxInclusionFee: 99 },
      { ...valid, maxTransactionFee: 4999 },
      { ...valid, maxTransactionFee: 2 ** 32 },
      { ...valid, maxPriceAge: 0 },
      { ...valid, maxPriceAge: -1 },
      { ...valid, maxPriceAge: 300.5 },
      { ...valid, maxPriceAge: '600' },
      { ...valid, maxPriceAge: 3601 },
    ]) {
      expect(validateAppConfig({ ...buildConfig(), liquidationFees: fees })).toBe(false);
    }
    for (const maxPriceAge of [undefined, 1, 600, 3600]) {
      expect(
        validateAppConfig({ ...buildConfig(), liquidationFees: { ...valid, maxPriceAge } })
      ).toBe(true);
    }
  });

  it('should require complete deployment bindings when the auction filler is configured', () => {
    const incomplete = buildConfig();
    incomplete.auctionFillerAddress = 'filler';
    expect(validateAppConfig(incomplete)).toBe(false);

    const complete = buildConfig();
    complete.auctionFillerAddress = 'filler';
    complete.auctionFillerBlntAddress = 'blnt';
    complete.auctionFillerXlmAddress = 'xlm';
    complete.auctionFillerBlntUsdcAddress = 'blnt-usdc';
    complete.auctionFillerBlntXlmAddress = 'blnt-xlm';
    expect(validateAppConfig(complete)).toBe(true);
  });

  it('requires a complete helper and validates atomic fee limits independently', () => {
    const fees = {
      profitBps: 8500,
      minInclusionFee: 25001,
      maxInclusionFee: 50000,
      maxTransactionFee: 100000,
    };
    const config = (atomicFees: unknown) => ({
      ...buildConfig(),
      auctionFillerAddress: 'helper',
      auctionFillerBlntAddress: 'blnt',
      auctionFillerXlmAddress: 'xlm',
      auctionFillerBlntUsdcAddress: 'blnt-usdc',
      auctionFillerBlntXlmAddress: 'blnt-xlm',
      atomicFees,
    });
    expect(validateAppConfig({ ...buildConfig(), atomicFees: fees })).toBe(false);
    expect(validateAppConfig({ ...config(fees), maxTransactionFee: 25000 })).toBe(false);
    expect(validateAppConfig(config(null))).toBe(false);
    expect(validateAppConfig(config({ ...fees, profitBps: 0 }))).toBe(false);
    expect(validateAppConfig(config({ ...fees, maxAuctionFee: 25000 }))).toBe(false);
    expect(validateAppConfig(config(fees))).toBe(true);
    expect(
      validateAppConfig({ ...config(fees), liquidationFees: { ...fees, profitBps: 100 } })
    ).toBe(true);
  });

  it('should reject empty auction filler deployment bindings', () => {
    const fields = [
      'auctionFillerAddress',
      'auctionFillerBlntAddress',
      'auctionFillerXlmAddress',
      'auctionFillerBlntUsdcAddress',
      'auctionFillerBlntXlmAddress',
    ];
    for (const field of fields) {
      const config = buildConfig();
      config.auctionFillerAddress = 'filler';
      config.auctionFillerBlntAddress = 'blnt';
      config.auctionFillerXlmAddress = 'xlm';
      config.auctionFillerBlntUsdcAddress = 'blnt-usdc';
      config.auctionFillerBlntXlmAddress = 'blnt-xlm';
      config[field] = '   ';
      expect(validateAppConfig(config)).toBe(false);
    }
  });

  it('should return false for non-number slippage or min interest value', () => {
    const config = buildConfig();
    config.slippage = '0.01';
    expect(validateAppConfig(config)).toBe(false);

    const config2 = buildConfig();
    config2.minInterestValue = '20';
    expect(validateAppConfig(config2)).toBe(false);
  });

  it('should validate notification level', () => {
    const config = buildConfig();
    config.notificationLevel = 'medium';
    expect(validateAppConfig(config)).toBe(false);

    const config2 = buildConfig();
    config2.notificationLevel = 1;
    expect(validateAppConfig(config2)).toBe(false);

    const config3 = buildConfig();
    config3.notificationLevel = 'low';
    expect(validateAppConfig(config3)).toBe(true);
  });
});

describe('validatePoolConfig', () => {
  it('should return false for non-object pool config', () => {
    expect(validatePoolConfig(null)).toBe(false);
    expect(validatePoolConfig('string')).toBe(false);
  });

  it('should return false for pool config with missing or incorrect properties', () => {
    const invalidPoolConfig = {
      poolAddress: 'pool',
      defaultProfitPct: '1', // Invalid type
      minHealthFactor: 1,
      primaryAsset: 'asset',
      minPrimaryCollateral: '100',
      forceFill: true,
      supportedBid: ['bid'],
      supportedLot: ['lot'],
    };
    expect(validatePoolConfig(invalidPoolConfig)).toBe(false);
  });

  it('should return true for valid filler', () => {
    const validPoolConfig = {
      poolAddress: 'pool',
      defaultProfitPct: 1,
      minHealthFactor: 1,
      primaryAsset: 'asset',
      minPrimaryCollateral: '100',
      forceFill: true,
      supportedBid: ['bid'],
      supportedLot: ['lot'],
    };
    expect(validatePoolConfig(validPoolConfig)).toBe(true);
  });
});

describe('validatePriceSource', () => {
  it('should return false for non-object priceSource', () => {
    expect(validatePriceSource(null)).toBe(false);
    expect(validatePriceSource('string')).toBe(false);
  });

  it('should return false for exchangePriceSource with missing or incorrect properties', () => {
    const invalidPriceSource = {
      assetId: 'asset',
      type: 'invalidType', // Invalid type
      symbol: 'symbol',
    };
    expect(validatePriceSource(invalidPriceSource)).toBe(false);
  });

  it('should return true for valid exchangePriceSource', () => {
    const validPriceSource = {
      assetId: 'asset',
      type: 'binance',
      symbol: 'symbol',
    };
    expect(validatePriceSource(validPriceSource)).toBe(true);
  });

  it('should return false for dexPriceSource with missing or incorrect properties', () => {
    const validPriceSource = {
      assetId: 'CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV',
      type: 'dex',
      sourceAsset: 'EURC-GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2',
      destAsset: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      destAmount: '1000',
    };
    expect(validatePriceSource(validPriceSource)).toBe(false);
  });

  it('should return true for valid dexPriceSource', () => {
    const validPriceSource = {
      assetId: 'CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV',
      type: 'dex',
      sourceAsset: 'EURC:GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2',
      destAsset: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      destAmount: '1000',
    };
    expect(validatePriceSource(validPriceSource)).toBe(true);
  });
});

describe('validateAuctionProfit', () => {
  it('should return false for non-object profits', () => {
    expect(validateAuctionProfit(null)).toBe(false);
    expect(validateAuctionProfit('string')).toBe(false);
  });

  it('should return false for profits with missing or incorrect properties', () => {
    const invalidProfits = {
      profitPct: 1,
      supportedBid: ['asset1', 'asset2'],
      supportedLot: 'asset2', // Invalid type
    };
    expect(validateAuctionProfit(invalidProfits)).toBe(false);
  });

  it('should return true for valid profits', () => {
    const validProfits = {
      profitPct: 1,
      supportedBid: ['asset1', 'asset2'],
      supportedLot: ['asset2'],
    };
    expect(validateAuctionProfit(validProfits)).toBe(true);
  });
});
