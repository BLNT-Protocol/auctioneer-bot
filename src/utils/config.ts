import { Keypair } from '@stellar/stellar-sdk';
import { readFileSync } from 'fs';
import { parse } from './json.js';
import { NotificationLevel } from './notification_level.js';

export enum PriceSourceType {
  BINANCE = 'binance',
  COINBASE = 'coinbase',
  DEX = 'dex',
}

export interface PriceSourceBase {
  assetId: string;
  type: PriceSourceType;
}

export interface ExchangePriceSource extends PriceSourceBase {
  type: PriceSourceType.BINANCE | PriceSourceType.COINBASE;
  symbol: string;
}

export interface DexPriceSource extends PriceSourceBase {
  type: PriceSourceType.DEX;
  sourceAsset: string;
  destAsset: string;
  destAmount: string;
}

export type PriceSource = ExchangePriceSource | DexPriceSource;

export interface AuctionProfit {
  profitPct: number;
  supportedBid: string[];
  supportedLot: string[];
}

export interface PoolConfig {
  poolAddress: string;
  minPrimaryCollateral: bigint;
  primaryAsset: string;
  minHealthFactor: number;
  defaultProfitPct: number;
  forceFill: boolean;
  supportedBid: string[];
  supportedLot: string[];
}

export interface AuctionFees {
  profitBps: number;
  slippageBps?: number;
  unwindFeeReserve?: number;
  minInclusionFee?: number;
  maxInclusionFee: number;
  maxTransactionFee: number;
  maxAuctionFee?: number;
  maxPriceAge?: number;
}

export interface AppConfig {
  name: string;
  rpcURL: string;
  fallbackRpcURLs?: string[];
  maxTransactionFee: number;
  liquidationFees?: AuctionFees;
  atomicFees?: AuctionFees;
  networkPassphrase: string;
  backstopAddress: string;
  usdcAddress: string;
  // Optional atomic BLNT V3 interest/protocol-fee auction filler contract.
  auctionFillerAddress: string | undefined;
  auctionFillerBlntAddress: string | undefined;
  auctionFillerXlmAddress: string | undefined;
  auctionFillerBlntUsdcAddress: string | undefined;
  auctionFillerBlntXlmAddress: string | undefined;
  // The classic Stellar asset for `usdcAddress`, formatted as `code:issuer`
  usdcAsset: string;
  workerKeypair: Keypair;
  fillerKeypair: Keypair;
  pools: PoolConfig[];
  // default fields
  // (Default - 0.01) The max slippage allowed when buying XLM or minting LP tokens, as a decimal
  slippage: number;
  // (Default - 20) The minimum backstop credit value required to create an interest auction
  minInterestValue: number;
  // optional fields
  notificationLevel: NotificationLevel | undefined;
  horizonURL: string | undefined;
  priceSources: PriceSource[] | undefined;
  profits: AuctionProfit[] | undefined;
  slackWebhook: string | undefined;
  discordWebhook: string | undefined;
  highBaseFee: number | undefined;
  baseFee: number | undefined;
}

const DEFAULT_MAX_TRANSACTION_FEE = 1_000_000;
const MAX_PRICE_AGE_LIMIT = 3600;
let APP_CONFIG: AppConfig;
if (process.env.NODE_ENV !== 'test') {
  APP_CONFIG = parse<AppConfig>(readFileSync('./data/config.json', 'utf-8'));
  let isValid = validateAppConfig(APP_CONFIG);
  if (!isValid) {
    throw new Error('Invalid config file');
  }
}

export { APP_CONFIG };

function validRpcURL(value: unknown): boolean {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
}

function validAuctionFees(fees: AuctionFees, globalCap: number): boolean {
  return (
    !!fees &&
    Number.isSafeInteger(fees.profitBps) &&
    fees.profitBps > 0 &&
    fees.profitBps <= 10000 &&
    (fees.slippageBps === undefined ||
      (validFee(fees.slippageBps, 0) && fees.slippageBps < 10000)) &&
    (fees.unwindFeeReserve === undefined || validFee(fees.unwindFeeReserve, 0)) &&
    (fees.maxAuctionFee === undefined ||
      validFee(fees.maxAuctionFee, fees.minInclusionFee ?? 100)) &&
    (fees.maxPriceAge === undefined ||
      (validFee(fees.maxPriceAge, 1) && fees.maxPriceAge <= MAX_PRICE_AGE_LIMIT)) &&
    validFee(fees.maxInclusionFee, 100) &&
    (fees.minInclusionFee === undefined ||
      (validFee(fees.minInclusionFee, 100) &&
        fees.minInclusionFee <= Math.min(globalCap, fees.maxInclusionFee))) &&
    validFee(fees.maxTransactionFee, fees.maxInclusionFee)
  );
}

function validFee(value: unknown, minimum: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= 0xffffffff
  );
}

export function validateAppConfig(config: any): boolean {
  if (typeof config !== 'object' || config === null) {
    return false;
  }

  const auctionFillerFields = [
    config.auctionFillerAddress,
    config.auctionFillerBlntAddress,
    config.auctionFillerXlmAddress,
    config.auctionFillerBlntUsdcAddress,
    config.auctionFillerBlntXlmAddress,
  ];
  const hasAuctionFillerConfig = auctionFillerFields.some((value) => value !== undefined);
  const hasCompleteAuctionFillerConfig = auctionFillerFields.every(
    (value) => typeof value === 'string' && value.trim().length > 0
  );

  if (
    typeof config.name !== 'string' ||
    !validRpcURL(config.rpcURL) ||
    (config.fallbackRpcURLs !== undefined &&
      (!Array.isArray(config.fallbackRpcURLs) ||
        !config.fallbackRpcURLs.every(validRpcURL) ||
        new Set([config.rpcURL, ...config.fallbackRpcURLs]).size !==
          config.fallbackRpcURLs.length + 1)) ||
    typeof config.networkPassphrase !== 'string' ||
    typeof config.backstopAddress !== 'string' ||
    typeof config.usdcAddress !== 'string' ||
    (hasAuctionFillerConfig && !hasCompleteAuctionFillerConfig) ||
    typeof config.usdcAsset !== 'string' ||
    !config.usdcAsset.includes(':') ||
    typeof config.workerKeypair !== 'string' ||
    typeof config.fillerKeypair !== 'string' ||
    !Array.isArray(config.pools) ||
    // default fields
    (config.slippage !== undefined && typeof config.slippage !== 'number') ||
    (config.minInterestValue !== undefined && typeof config.minInterestValue !== 'number') ||
    (config.notificationLevel !== undefined &&
      !Object.values(NotificationLevel).includes(config.notificationLevel)) ||
    // optional fields
    (config.horizonURL !== undefined && typeof config.horizonURL !== 'string') ||
    (config.priceSources !== undefined && !Array.isArray(config.priceSources)) ||
    (config.profits !== undefined && !Array.isArray(config.profits)) ||
    (config.slackWebhook !== undefined && typeof config.slackWebhook !== 'string') ||
    (config.discordWebhook !== undefined && typeof config.discordWebhook !== 'string') ||
    (config.maxTransactionFee !== undefined && !validFee(config.maxTransactionFee, 100)) ||
    (config.liquidationFees !== undefined &&
      !validAuctionFees(
        config.liquidationFees,
        config.maxTransactionFee ?? DEFAULT_MAX_TRANSACTION_FEE
      )) ||
    (config.atomicFees !== undefined &&
      (!hasCompleteAuctionFillerConfig ||
        !validAuctionFees(
          config.atomicFees,
          config.maxTransactionFee ?? DEFAULT_MAX_TRANSACTION_FEE
        ))) ||
    (config.highBaseFee !== undefined && !validFee(config.highBaseFee, 0)) ||
    (config.baseFee !== undefined && !validFee(config.baseFee, 0))
  ) {
    console.log('Invalid app config');
    return false;
  }

  config.workerKeypair = Keypair.fromSecret(config.workerKeypair);
  config.fillerKeypair = Keypair.fromSecret(config.fillerKeypair);
  config.slippage = config.slippage ?? 0.01;
  config.minInterestValue = config.minInterestValue ?? 20;
  config.maxTransactionFee ??= DEFAULT_MAX_TRANSACTION_FEE;

  return (
    config.pools.every(validatePoolConfig) &&
    (config.priceSources === undefined || config.priceSources.every(validatePriceSource)) &&
    (config.profits === undefined || config.profits.every(validateAuctionProfit))
  );
}

export function validatePoolConfig(config: any): boolean {
  if (typeof config !== 'object' || config === null) {
    return false;
  }

  if (
    typeof config.poolAddress === 'string' &&
    typeof config.minPrimaryCollateral === 'string' &&
    typeof config.primaryAsset === 'string' &&
    typeof config.minHealthFactor === 'number' &&
    typeof config.defaultProfitPct === 'number' &&
    typeof config.forceFill === 'boolean' &&
    Array.isArray(config.supportedBid) &&
    config.supportedBid.every((item: any) => typeof item === 'string') &&
    Array.isArray(config.supportedLot) &&
    config.supportedLot.every((item: any) => typeof item === 'string')
  ) {
    config.minPrimaryCollateral = BigInt(config.minPrimaryCollateral);
    return true;
  }
  console.log('Invalid pool config', config);
  return false;
}

export function validatePriceSource(priceSource: any): boolean {
  if (
    typeof priceSource !== 'object' ||
    priceSource === null ||
    priceSource.type === undefined ||
    typeof priceSource.assetId !== 'string'
  ) {
    return false;
  }

  switch (priceSource.type) {
    case PriceSourceType.BINANCE:
    case PriceSourceType.COINBASE:
      if (typeof priceSource.symbol === 'string') {
        return true;
      }
      break;
    case PriceSourceType.DEX:
      if (
        typeof priceSource.sourceAsset === 'string' &&
        priceSource.sourceAsset.includes(':') &&
        typeof priceSource.destAsset === 'string' &&
        priceSource.destAsset.includes(':') &&
        typeof priceSource.destAmount === 'string'
      ) {
        return true;
      }
      break;
    default:
      console.log('Invalid price source (unkown type)', priceSource);
      return false;
  }

  console.log('Invalid price source', priceSource);
  return false;
}

export function validateAuctionProfit(profits: any): boolean {
  if (typeof profits !== 'object' || profits === null) {
    return false;
  }

  if (
    typeof profits.profitPct === 'number' &&
    Array.isArray(profits.supportedBid) &&
    profits.supportedBid.every((item: any) => typeof item === 'string') &&
    Array.isArray(profits.supportedLot) &&
    profits.supportedLot.every((item: any) => typeof item === 'string')
  ) {
    return true;
  }

  console.log('Invalid profit', profits);
  return false;
}
