import {
  Auction,
  AuctionType,
  FixedMath,
  Pool,
  PoolOracle,
  Request,
  RequestType,
} from '@blnt-protocol/blnt-sdk';
import { bufferedInterestBid, valueTierTokenBid, valueTierTokenLot } from './bid_token.js';
import { getFillerAvailableBalances, getFillerProfitPct } from './filler.js';
import { APP_CONFIG, PoolConfig } from './utils/config.js';
import { AuctioneerDatabase } from './utils/db.js';
import { stringify } from './utils/json.js';
import { logger } from './utils/logger.js';
import { SorobanHelper } from './utils/soroban_helper.js';
import { loadAndValidateAuctionFiller, planAtomicBid } from './utils/auction_filler.js';
import { isHelperAuction, PROTOCOL_FEE_AUCTION_TYPE } from './utils/auction_type.js';

const PROTOCOL_FEE_AUCTION = PROTOCOL_FEE_AUCTION_TYPE as AuctionType;
const FILL_PROTOCOL_FEE_AUCTION = 10 as RequestType;

export interface AuctionFill {
  // The block number to fill the auction at
  block: number;
  // The percent of the auction to fill
  percent: number;
  // The expected lot value the filler will receive
  lotValue: number;
  // The expected bid value the filler will pay
  bidValue: number;
  // Upper bound in USDC base units for the larger of simulation and execution.
  atomicMaxUsdcIn?: bigint;
  // The USDC cost quoted for the full, unscaled bid. Only set for interest auctions, where it limits
  // what the filler may spend acquiring the bid token.
  fullBidValue?: number;
  // The requests to fill the auction
  requests: Request[];
}

export interface AuctionValue {
  effectiveCollateral: number;
  effectiveLiabilities: number;
  lotValue: number;
  bidValue: number;
  fullAtomicCost?: bigint;
}

export async function calculateAuctionFill(
  poolConfig: PoolConfig,
  auction: Auction,
  nextLedger: number,
  sorobanHelper: SorobanHelper,
  db: AuctioneerDatabase
): Promise<AuctionFill> {
  try {
    // Owner and Comet validation are independent of reserve reads. Cache
    // these bindings only on this helper, never across signer attempts.
    const [pool] = await Promise.all([
      sorobanHelper.loadPool(poolConfig.poolAddress),
      isHelperAuction(auction.type) && APP_CONFIG.auctionFillerAddress
        ? loadAndValidateAuctionFiller(sorobanHelper)
        : undefined,
    ]);
    const poolOracle = await sorobanHelper.loadPoolOracle(poolConfig.poolAddress);

    const auctionValue = await calculateAuctionValue(auction, pool, poolOracle, sorobanHelper, db);
    return await calculateBlockFillAndPercent(
      poolConfig,
      auction,
      auctionValue,
      pool,
      poolOracle,
      nextLedger,
      sorobanHelper
    );
  } catch (e: any) {
    logger.error(`Error calculating auction fill.`, e);
    throw e;
  }
}

/**
 * Check if bid tokens the filler already holds are spent on the auction. The atomic auction filler
 * always acquires the bid from USDC, so held tokens only count for interest auctions without it.
 */
function usesHeldBidTokens(auction: Auction): boolean {
  return auction.type === AuctionType.Interest && APP_CONFIG.auctionFillerAddress === undefined;
}

/**
 * Calculate the block fill and fill percent for a given auction.
 *
 * @param poolConfig - The pool configuration to calculate the block fill for
 * @param auction - The auction to calculate the fill for
 * @param auctionValue - The calculate value of the base auction
 * @param nextLedger - The next ledger number
 * @param sorobanHelper - The soroban helper to use for the calculation
 */
export async function calculateBlockFillAndPercent(
  poolConfig: PoolConfig,
  auction: Auction,
  auctionValue: AuctionValue,
  pool: Pool,
  poolOracle: PoolOracle,
  nextLedger: number,
  sorobanHelper: SorobanHelper
): Promise<AuctionFill> {
  let fillBlockDelay = 0;
  let fillPercent = 100;
  let requests: Request[] = [];

  // get relevant assets for the auction
  const relevant_assets = [];
  switch (auction.type) {
    case AuctionType.Liquidation:
      relevant_assets.push(...Array.from(auction.data.lot.keys()));
      relevant_assets.push(...Array.from(auction.data.bid.keys()));
      relevant_assets.push(poolConfig.primaryAsset);
      break;
    case AuctionType.Interest:
    case PROTOCOL_FEE_AUCTION:
      relevant_assets.push(APP_CONFIG.usdcAddress);
      if (usesHeldBidTokens(auction)) {
        relevant_assets.push(...Array.from(auction.data.bid.keys()));
      }
      break;
    case AuctionType.BadDebt:
      relevant_assets.push(...Array.from(auction.data.bid.keys()));
      relevant_assets.push(poolConfig.primaryAsset);
      break;
  }
  const fillerBalances = await getFillerAvailableBalances(
    [...new Set(relevant_assets)],
    sorobanHelper
  );

  // auction value is the full auction
  let { effectiveCollateral, effectiveLiabilities, lotValue, bidValue } = auctionValue;

  // find the block delay where the auction meets the required profit percentage
  const profitPercent = getFillerProfitPct(poolConfig, auction.data);

  if (lotValue >= bidValue * (1 + profitPercent)) {
    const minLotAmount = bidValue * (1 + profitPercent);
    fillBlockDelay = 200 - (lotValue - minLotAmount) / (lotValue / 200);
  } else {
    const maxBidAmount = lotValue * (1 - profitPercent);
    fillBlockDelay = 200 + (bidValue - maxBidAmount) / (bidValue / 200);
  }
  fillBlockDelay = Math.min(Math.max(Math.ceil(fillBlockDelay), 0), 400);
  // A competitive atomic bid has a single input cap for both simulation and
  // execution. On the declining side price the earlier, larger amount first.
  const coverSimulation = isHelperAuction(auction.type) && !!APP_CONFIG.atomicFees;
  if (coverSimulation && fillBlockDelay > 200) fillBlockDelay = Math.min(400, fillBlockDelay + 1);
  // apply force fill auction boundries to profit calculations
  if (poolConfig.forceFill) {
    fillBlockDelay = Math.min(fillBlockDelay, 350);
  }

  // if calculated fillBlock has already passed, adjust fillBlock to the next ledger
  if (auction.data.block + fillBlockDelay < nextLedger) {
    fillBlockDelay = Math.min(nextLedger - auction.data.block, 400);
  }

  const atomicCap = (delay: number) => {
    if (!coverSimulation) return undefined;
    const [token, full] = auction.data.bid.entries().next().value ?? [];
    if (!token || !full || full < 0n || auctionValue.fullAtomicCost === undefined)
      throw new Error('Missing atomic bid quote');
    const simulation = Math.max(auction.data.block + delay, nextLedger) - 1;
    const amount = auction.scale(simulation, fillPercent)[0].data.bid.get(token)!;
    return FixedMath.mulCeil(auctionValue.fullAtomicCost, amount, full);
  };
  let bidScalar = fillBlockDelay <= 200 ? 1 : 1 - Math.max(0, fillBlockDelay - 200) / 200;
  let lotScalar = fillBlockDelay < 200 ? fillBlockDelay / 200 : 1;

  const [scaledAuction] = auction.scale(auction.data.block + fillBlockDelay, 100);

  // filler waits until they can fully fill the interest auction
  if (auction.type === AuctionType.Interest || auction.type === PROTOCOL_FEE_AUCTION) {
    const usdcBalance = FixedMath.toFloat(fillerBalances.get(APP_CONFIG.usdcAddress) ?? 0n, 7);
    let purchaseScalar = bidScalar;
    if (usesHeldBidTokens(auction)) {
      // A direct USDC bid is already covered by usdcBalance. For other tier tokens,
      // subtract inventory in base units before estimating the cost of the shortfall.
      const [token, fullBid] = auction.data.bid.entries().next().value ?? [];
      if (token && token !== APP_CONFIG.usdcAddress && fullBid > 0n) {
        const required = bufferedInterestBid(auction, fillPercent, scaledAuction.scaleBlock);
        const shortfall = (required.get(token) ?? 0n) - (fillerBalances.get(token) ?? 0n);
        purchaseScalar = shortfall > 0n ? Number(shortfall) / Number(fullBid) : 0;
      }
    }
    const cap = atomicCap(fillBlockDelay);
    // Atomic caps already include the configured route slippage.
    const usdcMaxIn =
      cap === undefined ? auctionValue.bidValue * purchaseScalar * 1.01 : FixedMath.toFloat(cap, 7);
    if (usdcMaxIn > usdcBalance) {
      const additionalUsdcNeeded = usdcMaxIn - usdcBalance;
      const usdcStepSize = auctionValue.bidValue / 200;
      if (additionalUsdcNeeded >= 0 && usdcStepSize > 0) {
        const additionalDelay = Math.ceil(additionalUsdcNeeded / usdcStepSize);
        fillBlockDelay = Math.min(400, fillBlockDelay + additionalDelay);
      }
    }
  } else if (auction.type === AuctionType.Liquidation || auction.type === AuctionType.BadDebt) {
    const { estimate: fillerPositionEstimates, user: filler } =
      await sorobanHelper.loadUserPositionEstimate(pool.id, APP_CONFIG.fillerKeypair.publicKey());
    let canFillWithSafeHF = false;
    let iterations = 0;
    while (!canFillWithSafeHF && iterations < 5) {
      const loopFillerBalances = new Map(fillerBalances);
      requests = [];
      logger.info(
        `Calculating auction fill iteration ${iterations} with delay ${fillBlockDelay} for user ${auction.user} in pool ${pool.id} with percent ${fillPercent}`
      );
      const [loopScaledAuction] = auction.scale(auction.data.block + fillBlockDelay, fillPercent);
      // Simulation sees the last closed ledger. On the declining side its
      // debt can be greater than the next ledger's by more than the dust buffer.
      const repayQuote =
        auction.type === AuctionType.Liquidation && fillBlockDelay > 200 && fillBlockDelay < 400
          ? auction.scale(auction.data.block + fillBlockDelay - 1, fillPercent)[0]
          : loopScaledAuction;
      iterations++;
      // inflate minHealthFactor slightly, to allow for the unwind logic to unwind looped positions safely
      const additionalLiabilities = effectiveLiabilities * bidScalar * (fillPercent / 100);
      const additionalCollateral = effectiveCollateral * lotScalar * (fillPercent / 100);
      const safeHealthFactor = poolConfig.minHealthFactor * 1.1;
      let limitToHF =
        (fillerPositionEstimates.totalEffectiveCollateral + additionalCollateral) /
          safeHealthFactor -
        (fillerPositionEstimates.totalEffectiveLiabilities + additionalLiabilities);
      let liabilitiesRepaid = 0;
      let collateralAdded = 0;

      logger.info(
        `Auction value: ${stringify(auctionValue)}. Bid scalar: ${bidScalar}. Lot scalar: ${lotScalar}. Limit to HF: ${limitToHF}`
      );

      // attempt to repay any liabilities the filler has took on from the bids
      let allBidLiabilitiesRepaid = true;
      for (const [assetId, amount] of loopScaledAuction.data.bid) {
        const balance = loopFillerBalances.get(assetId) ?? 0n;
        if (balance > 0n && amount > 0n) {
          const reserve = pool.reserves.get(assetId);
          const oraclePrice = poolOracle.getPriceFloat(assetId);
          if (reserve !== undefined && oraclePrice !== undefined) {
            // The extra ledger of headroom must be refundable. If the filler already
            // owes this asset, keep the usual execution quote plus the dust buffer.
            const repaymentShares = filler.positions?.liabilities.has(reserve.config.index)
              ? amount
              : (repayQuote.data.bid.get(assetId) ?? amount);
            const amountAsUnderlying = reserve.toAssetFromDToken(repaymentShares) + 100n;
            const repaidLiability = amountAsUnderlying <= balance ? amountAsUnderlying : balance;
            if (amountAsUnderlying > balance) {
              allBidLiabilitiesRepaid = false;
            }
            // Only credit debt taken on at the planned execution ledger.
            const expectedDebt = reserve.toAssetFromDToken(amount);
            const credited = repaidLiability > 100n ? repaidLiability - 100n : 0n;
            const effectiveLiability =
              FixedMath.toFloat(
                credited < expectedDebt ? credited : expectedDebt,
                reserve.config.decimals
              ) *
              reserve.getLiabilityFactor() *
              oraclePrice;
            limitToHF += effectiveLiability;
            liabilitiesRepaid += effectiveLiability;
            loopFillerBalances.set(assetId, balance - repaidLiability);
            requests.push({
              request_type: RequestType.Repay,
              address: assetId,
              amount: repaidLiability,
            });
          } else {
            allBidLiabilitiesRepaid = false;
          }
        } else if (amount > 0n) {
          allBidLiabilitiesRepaid = false;
        }
      }

      // withdraw any collateral that has no CF to reduce position count
      if (auction.type === AuctionType.Liquidation) {
        for (const [assetId] of loopScaledAuction.data.lot) {
          const reserve = pool.reserves.get(assetId);
          if (reserve !== undefined && reserve.getCollateralFactor() === 0) {
            requests.push({
              request_type: RequestType.WithdrawCollateral,
              address: assetId,
              amount: BigInt('9223372036854775807'),
            });
          }
        }
      }

      if (limitToHF < 0 && !allBidLiabilitiesRepaid) {
        // if we still are under the health factor, we need to try and add more of the fillers primary asset as collateral
        const primaryBalance = loopFillerBalances.get(poolConfig.primaryAsset) ?? 0n;
        const primaryReserve = pool.reserves.get(poolConfig.primaryAsset);
        const primaryOraclePrice = poolOracle.getPriceFloat(poolConfig.primaryAsset);
        if (
          pool.metadata.status <= 3 && // don't add collateral if pool is frozen
          primaryReserve !== undefined &&
          primaryOraclePrice !== undefined &&
          primaryBalance > 0n
        ) {
          const primaryCollateralRequired = Math.ceil(
            (Math.abs(limitToHF) / (primaryReserve.getCollateralFactor() * primaryOraclePrice)) *
              safeHealthFactor
          );
          const primaryBalFloat = FixedMath.toFloat(primaryBalance, primaryReserve.config.decimals);
          const primaryDeposit = Math.min(primaryBalFloat, primaryCollateralRequired);
          const collateral =
            primaryDeposit * primaryReserve.getCollateralFactor() * primaryOraclePrice;
          limitToHF += collateral / safeHealthFactor;
          collateralAdded += collateral;
          requests.push({
            request_type: RequestType.SupplyCollateral,
            address: poolConfig.primaryAsset,
            amount: FixedMath.toFixed(primaryDeposit, primaryReserve.config.decimals),
          });
        }

        if (limitToHF < 0) {
          const preBorrowLimit = Math.max(
            (fillerPositionEstimates.totalEffectiveCollateral + collateralAdded) /
              safeHealthFactor -
              (fillerPositionEstimates.totalEffectiveLiabilities - liabilitiesRepaid),
            0
          );
          const incomingLiabilities =
            additionalLiabilities - additionalCollateral / safeHealthFactor;
          const adjustedFillPercent = Math.floor(
            Math.min(1, preBorrowLimit / incomingLiabilities) * fillPercent
          );
          if (adjustedFillPercent < 1) {
            // filler can't take on additional liabilities even with reduced fill percent. Push back fill block until
            // more collateral is received than liabilities taken on, or no liabilities are taken on
            const excessLiabilitiesAtBlock200 =
              fillerPositionEstimates.totalEffectiveLiabilities +
              auctionValue.effectiveLiabilities -
              liabilitiesRepaid -
              (fillerPositionEstimates.totalEffectiveCollateral +
                auctionValue.effectiveCollateral +
                collateralAdded) /
                safeHealthFactor;
            const blockDelay =
              Math.ceil(
                100 * (Math.abs(excessLiabilitiesAtBlock200) / auctionValue.effectiveLiabilities)
              ) / 0.5;
            fillBlockDelay = Math.min(200 + blockDelay, 400);
            logger.info(
              `Unable to fill auction at expected profit due to insufficient health factor. Auction fill at block 200 exceeds HF borrow limit by $${excessLiabilitiesAtBlock200}, adding block delay of ${blockDelay}.`
            );
            canFillWithSafeHF = true;
            continue;
          } else if (adjustedFillPercent < fillPercent) {
            fillPercent = adjustedFillPercent;
            logger.info(
              `Unable to fill auction at 100% due to insufficient health factor. Auction fill exceeds HF borrow limit by $${limitToHF}. Dropping fill percent to ${fillPercent}.`
            );
          } else {
            canFillWithSafeHF = true;
            continue;
          }
        } else {
          canFillWithSafeHF = true;
          continue;
        }
      } else {
        canFillWithSafeHF = true;
        continue;
      }
    }
    if (!canFillWithSafeHF) {
      logger.error(`Unable to determine auction fill with a safe HF.`);
      throw new Error('Unable to determine auction fill with a safe HF.');
    }
  }

  let requestType: RequestType = RequestType.FillUserLiquidationAuction;
  switch (scaledAuction.type) {
    case AuctionType.Liquidation:
      requestType = RequestType.FillUserLiquidationAuction;
      break;
    case AuctionType.Interest:
      requestType = RequestType.FillInterestAuction;
      break;
    case AuctionType.BadDebt:
      requestType = RequestType.FillBadDebtAuction;
      break;
    case PROTOCOL_FEE_AUCTION:
      requestType = FILL_PROTOCOL_FEE_AUCTION;
      break;
  }
  // push the fill request on the front of the list
  requests.unshift({
    request_type: requestType,
    address: auction.user,
    amount: BigInt(fillPercent),
  });

  bidScalar = fillBlockDelay <= 200 ? 1 : 1 - Math.max(0, fillBlockDelay - 200) / 200;
  lotScalar = fillBlockDelay < 200 ? fillBlockDelay / 200 : 1;
  return {
    block: auction.data.block + fillBlockDelay,
    percent: fillPercent,
    requests,
    lotValue: lotValue * lotScalar * (fillPercent / 100),
    bidValue: bidValue * bidScalar * (fillPercent / 100),
    ...(coverSimulation ? { atomicMaxUsdcIn: atomicCap(fillBlockDelay) } : {}),
    ...(auction.type === AuctionType.Interest ? { fullBidValue: bidValue } : {}),
  };
}

/**
 * Calculate the effective collateral, lot value, effective liabilities, and bid value for an auction.
 *
 * @param auction - The auction to calculate the values for
 * @param pool - The pool to use for fetching reserve data
 * @param poolOracle - The pool oracle to use for fetching asset prices
 * @param sorobanHelper - A helper to use for loading ledger data
 * @param db - The database to use for fetching asset prices
 * @returns The calculated values, or 0 for all values if it is unable to calculate them
 */
export async function calculateAuctionValue(
  auction: Auction,
  pool: Pool,
  poolOracle: PoolOracle,
  sorobanHelper: SorobanHelper,
  db: AuctioneerDatabase
): Promise<AuctionValue> {
  let effectiveCollateral = 0;
  let lotValue = 0;
  let effectiveLiabilities = 0;
  let bidValue = 0;
  let fullAtomicCost: bigint | undefined;
  const reserves = pool.reserves;
  for (const [assetId, amount] of auction.data.lot) {
    if (
      auction.type === AuctionType.Liquidation ||
      auction.type === AuctionType.Interest ||
      auction.type === PROTOCOL_FEE_AUCTION
    ) {
      const reserve = reserves.get(assetId);
      if (reserve === undefined) {
        throw new Error(`Unexpected auction. Lot contains asset that is not a reserve: ${assetId}`);
      }
      const oraclePrice = poolOracle.getPriceFloat(assetId);
      const dbPrice = db.getPriceEntry(assetId)?.price;
      if (oraclePrice === undefined) {
        throw new Error(`Failed to get oracle price for asset: ${assetId}`);
      }
      if (auction.type === AuctionType.Liquidation) {
        // liquidation auction lots are in bTokens
        effectiveCollateral += reserve.toEffectiveAssetFromBTokenFloat(amount) * oraclePrice;
        lotValue += reserve.toAssetFromBTokenFloat(amount) * (dbPrice ?? oraclePrice);
      } else {
        lotValue += FixedMath.toFloat(amount, reserve.config.decimals) * (dbPrice ?? oraclePrice);
      }
    } else if (auction.type === AuctionType.BadDebt) {
      // bad debt auction lots are the selected backstop tier's token
      lotValue += await valueTierTokenLot(assetId, amount, poolOracle, db, sorobanHelper);
    } else {
      throw new Error(`Failed to value lot asset: ${assetId}`);
    }
  }

  for (const [assetId, amount] of auction.data.bid) {
    if (auction.type === AuctionType.Liquidation || auction.type === AuctionType.BadDebt) {
      const reserve = reserves.get(assetId);
      if (reserve === undefined) {
        throw new Error(`Unexpected auction. Bid contains asset that is not a reserve: ${assetId}`);
      }
      const dbPrice = db.getPriceEntry(assetId)?.price;
      const oraclePrice = poolOracle.getPriceFloat(assetId);
      if (oraclePrice === undefined) {
        throw new Error(`Failed to get oracle price for asset: ${assetId}`);
      }
      effectiveLiabilities += reserve.toEffectiveAssetFromDTokenFloat(amount) * oraclePrice;
      bidValue += reserve.toAssetFromDTokenFloat(amount) * (dbPrice ?? oraclePrice);
    } else if (usesHeldBidTokens(auction)) {
      bidValue += await valueTierTokenBid(assetId, amount, poolOracle, db, sorobanHelper);
    } else if (isHelperAuction(auction.type)) {
      if (auction.data.bid.size !== 1) throw new Error('Expected a single atomic bid token');
      const config = await loadAndValidateAuctionFiller(sorobanHelper);
      const plan = await planAtomicBid(assetId, amount, config, sorobanHelper);
      fullAtomicCost = plan.maxUsdcIn;
      bidValue += FixedMath.toFloat(plan.maxUsdcIn, 7);
    } else {
      throw new Error(`Failed to value bid asset: ${assetId}`);
    }
  }

  return { effectiveCollateral, effectiveLiabilities, lotValue, bidValue, fullAtomicCost };
}
