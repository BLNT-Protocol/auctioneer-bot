import {
  Auction,
  AuctionData,
  AuctionType,
  ContractErrorType,
  PoolContractV2,
  Pool,
  Positions,
  Request,
  RequestType,
  ReserveConfigV2,
} from '@blnt-protocol/blnt-sdk';
import { Asset, type rpc } from '@stellar/stellar-sdk';
import { checkFillerSupport, getFillerAvailableBalances } from './filler.js';
import { APP_CONFIG, PoolConfig } from './utils/config.js';
import { SorobanHelper, SubmitTransactionOptions } from './utils/soroban_helper.js';

export const ZERO_BID_AGE = 400;
export const STALE_LIQUIDATION_AGE = 500;

// Limit each temporary supply to two base units. With at least six decimals,
// even the gross amount is at most 0.000002 tokens per reserve.
const MAX_SUPPLY = 2n;
const MIN_OPERATIONAL_B_RATE = 100_000_000_000n; // V3 uses 12 decimals.

// Stellar deducts fees before execution. Leave the filler's existing 50 XLM
// floor, all planned native transfers and room for a temporary reserve supply.
export async function liquidationFeeBalance(
  helper: SorobanHelper,
  requests: Request[]
): Promise<number> {
  const xlm = Asset.native().contractId(APP_CONFIG.networkPassphrase);
  const balances = await getFillerAvailableBalances([xlm], helper);
  let available = (balances.get(xlm) ?? 0n) - MAX_SUPPLY;
  for (const request of requests) {
    if (
      request.address.toString() === xlm &&
      [RequestType.Repay, RequestType.SupplyCollateral, RequestType.Supply].includes(
        request.request_type
      )
    )
      available -= request.amount;
  }
  return available <= 0n ? 0 : Number(available > 0xffffffffn ? 0xffffffffn : available);
}

function supportedSupply(pool: Pool, index: number, shares: bigint): bigint | undefined {
  const reserve = pool.reserves.get(pool.metadata.reserveList[index]);
  if (
    !reserve ||
    reserve.config.index !== index ||
    !(reserve.config instanceof ReserveConfigV2) ||
    reserve.data.bRate < 0n
  ) {
    return undefined;
  }
  if (reserve.toAssetFromBToken(shares) === 0n) return 0n;
  if (
    !reserve.config.enabled ||
    reserve.config.decimals < 6 ||
    reserve.data.bRate < MIN_OPERATIONAL_B_RATE
  ) {
    return undefined;
  }
  for (let amount = 1n; amount <= MAX_SUPPLY; amount++) {
    const minted = reserve.toBTokensFromAssetFloor(amount);
    if (
      minted > 0n &&
      reserve.toAssetFromBToken(minted) > 0n &&
      reserve.toAssetFromBToken(reserve.data.bSupply + minted) <= reserve.config.supply_cap
    ) {
      return amount;
    }
  }
  return undefined;
}

/** A full V3 liquidation can require a write for a collateral reserve
 * outside the delivered assets. Account for those reserves in the same
 * submit and unwind only the new, non-collateral supply. */
function planReserveSupplies(
  pool: Pool,
  config: PoolConfig,
  borrower: Positions,
  filler: Positions,
  touched: Set<string>
): Map<string, bigint> | undefined {
  if (pool.metadata.status > 3 || borrower.collateral.size > pool.metadata.maxPositions) {
    return undefined;
  }
  const extra = new Map<string, bigint>();
  for (const [index, shares] of borrower.collateral) {
    const asset = pool.metadata.reserveList[index];
    if (touched.has(asset)) continue;
    if (!asset || shares <= 0n || !checkFillerSupport(config, [asset], [asset])) return undefined;
    const amount = supportedSupply(pool, index, shares);
    if (amount === undefined) return undefined;
    if (amount === 0n) continue;
    if ((filler.supply.get(index) ?? 0n) !== 0n) return undefined;
    extra.set(asset, amount);
  }
  return extra.size > 0 ? extra : undefined;
}

async function completeLiquidation(
  helper: SorobanHelper,
  config: PoolConfig,
  auction: Auction,
  ledger: number,
  requests: Request[]
): Promise<Request[] | undefined> {
  const [fill] = requests;
  if (
    auction.type !== AuctionType.Liquidation ||
    fill?.request_type !== RequestType.FillUserLiquidationAuction ||
    fill.address !== auction.user ||
    fill.amount !== 100n
  ) {
    return undefined;
  }

  const [pool, borrower, filler] = await Promise.all([
    helper.loadPool(config.poolAddress),
    helper.loadUser(config.poolAddress, auction.user),
    helper.loadUser(config.poolAddress, APP_CONFIG.fillerKeypair.publicKey()),
  ]);
  const [scaled] = auction.scale(ledger, 100);
  const touched = new Set<string>();
  for (const side of [scaled.data.bid, scaled.data.lot]) {
    for (const [asset, amount] of side) if (amount > 0n) touched.add(asset);
  }
  for (const request of requests.slice(1)) touched.add(request.address.toString());

  const extra = planReserveSupplies(pool, config, borrower.positions, filler.positions, touched);
  if (!extra) return undefined;
  const available = await getFillerAvailableBalances([...extra.keys()], helper);
  const before: Request[] = [];
  const after: Request[] = [];
  for (const [address, amount] of extra) {
    if ((available.get(address) ?? 0n) < amount) return undefined;
    before.push({ request_type: RequestType.Supply, address, amount });
    // V3 caps the withdrawal at the sender's actual minted supply.
    after.push({ request_type: RequestType.Withdraw, address, amount });
  }
  return [...before, ...requests, ...after];
}

export function checkLiquidationTarget(auction: Auction, nextLedger: number, target: number): void {
  // A repayment of a now-empty bid would fail or affect pre-existing debt.
  const zeroAt = auction.data.block + ZERO_BID_AGE;
  if (
    !Number.isSafeInteger(target) ||
    target < nextLedger ||
    (nextLedger < zeroAt && target >= zeroAt)
  )
    throw new RequoteLiquidation();
}

export function liquidationOptions(
  helper: SorobanHelper,
  config: PoolConfig,
  auction: Auction,
  requests: Request[],
  nextLedger: number
): SubmitTransactionOptions {
  return {
    prepareAuthForLedger: (_, target) => checkLiquidationTarget(auction, nextLedger, target),
    retrySimulation: async (error, ledger) => {
      if (error !== ContractErrorType.InternalReserveNotFound) return undefined;
      const revised = await completeLiquidation(helper, config, auction, ledger, requests);
      if (!revised) return undefined;
      const current = await helper.loadAuction(config.poolAddress, auction.user, auction.type);
      if (liquidationState(auction.data, current?.data) !== 'unchanged') {
        throw new RequoteLiquidation();
      }
      const owner = APP_CONFIG.fillerKeypair.publicKey();
      return new PoolContractV2(config.poolAddress).submit({
        from: owner,
        spender: owner,
        to: owner,
        requests: revised,
      });
    },
  };
}

// Compare the stored amounts, never the time-scaled execution quote.
export function liquidationState(previous: AuctionData, current?: AuctionData) {
  if (!current) return 'closed';
  if (current.block !== previous.block) return 'replaced';
  return sameSide(previous.bid, current.bid) && sameSide(previous.lot, current.lot)
    ? 'unchanged'
    : 'partial fill';
}

function sameSide(a: Map<string, bigint>, b: Map<string, bigint>): boolean {
  return a.size === b.size && [...a].every(([asset, amount]) => b.get(asset) === amount);
}

export class RequoteLiquidation extends Error {}

export class MissedLedger extends Error {
  constructor(readonly receipt: rpc.Api.GetMissingTransactionResponse) {
    super('Accepted liquidation expired without inclusion');
  }
}
