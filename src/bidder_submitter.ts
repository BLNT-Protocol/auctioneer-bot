import { Asset, type rpc } from '@stellar/stellar-sdk';
import { Auction, ContractError, PoolContractV2, ScaledAuction } from '@blnt-protocol/blnt-sdk';
import {
  checkAuctionTarget,
  liquidationFeeBalance,
  liquidationOptions,
  MissedLedger,
  RequoteAuction,
  auctionState,
  STALE_LIQUIDATION_AGE,
  ZERO_BID_AGE,
} from './liquidation_settlement.js';
import { FeeLimitError, auctionBudget } from './auction_fees.js';
import { AuctionFill, calculateAuctionFill } from './auction.js';
import { prepareInterestBid } from './bid_token.js';
import { canFillerBid, getFillerAvailableBalances, managePositions } from './filler.js';
import { APP_CONFIG, PoolConfig } from './utils/config.js';
import {
  AuctioneerDatabase,
  AuctionEntry,
  AuctionType,
  PendingClaimEntry,
  PendingFill,
  auctionKey,
} from './utils/db.js';
import { auctionTypeName, isHelperAuction } from './utils/auction_type.js';
import { serializeError, stringify } from './utils/json.js';
import { setInterestAuctionDonateAuth } from './utils/ledger_auth.js';
import {
  assertAtomicBidPlanWithinApprovedCost,
  AuctionFillerContract,
  loadAndValidateAuctionFiller,
  planAtomicBid,
} from './utils/auction_filler.js';
import { logger } from './utils/logger.js';
import {
  getNotificationLevelForAuction,
  sendNotification,
  NotificationLevel,
} from './utils/notifier.js';
import { SorobanHelper, SubmitTransactionOptions } from './utils/soroban_helper.js';
import { SubmissionQueue } from './utils/submission_queue.js';

// ledgers the planned fill block can move earlier before the bid needs a new approval
const APPROVAL_LEAD_LEDGERS = 2;

export type BidderSubmission = AuctionBid | FillerUnwind | InterestBidPrep;

export enum BidderSubmissionType {
  BID = 'bid',
  UNWIND = 'unwind',
  PREPARE = 'prepare',
}

export interface BaseBidderSubmission {
  type: BidderSubmissionType;
}

export interface AuctionBid extends BaseBidderSubmission {
  type: BidderSubmissionType.BID;
  auctionEntry: AuctionEntry;
  reconcileOnly?: boolean;
  expiredLedger?: number;
}

/**
 * Acquire the bid token and approve the backstop for an interest auction ahead of its fill block,
 * so the fill transaction is not delayed by preparation transactions. Only used for the non-atomic
 * interest auction path (no auctionFillerAddress).
 */
export interface InterestBidPrep extends BaseBidderSubmission {
  type: BidderSubmissionType.PREPARE;
  auctionEntry: AuctionEntry;
  // The ledger the bot plans to fill the auction at
  fillBlock: number;
  // The percent of the auction the bot plans to fill
  percent: number;
  // The USDC cost quoted for the full, unscaled bid when the preparation was queued
  fullBidValue: number;
}

export interface FillerUnwind extends BaseBidderSubmission {
  type: BidderSubmissionType.UNWIND;
  poolId: string;
  filledAuction: ScaledAuction;
  claimAuctionFiller?: boolean;
  auctionFillerAddress?: string;
  pendingClaimId?: string;
  claimAssets?: string[];
}

function auctionValueModifier(startLedger: number, ledger: number, side: 'bid' | 'lot'): number {
  const delta = Math.max(0, ledger - startLedger);
  if (side === 'lot') {
    return Math.min(delta, 200) / 200;
  }
  if (delta <= 200) {
    return 1;
  }
  return Math.max(0, 400 - delta) / 200;
}

function valueAtExecutionLedger(
  plannedValue: number,
  startLedger: number,
  plannedLedger: number,
  executionLedger: number,
  side: 'bid' | 'lot'
): number {
  const plannedModifier = auctionValueModifier(startLedger, plannedLedger, side);
  const executionModifier = auctionValueModifier(startLedger, executionLedger, side);
  if (plannedModifier === 0) {
    return 0;
  }
  return (plannedValue * executionModifier) / plannedModifier;
}

// The helper spends USDC even when the bid token is XLM. Leave the usual
// 50 XLM floor plus room for the separate owner claim.
async function atomicFeeBalance(
  helper: SorobanHelper,
  maxUsdcIn: bigint,
  claimReserve: number
): Promise<number> {
  const xlm = Asset.native().contractId(APP_CONFIG.networkPassphrase);
  const usdc = APP_CONFIG.usdcAddress;
  const balances = await getFillerAvailableBalances([xlm, usdc], helper);
  if ((balances.get(usdc) ?? 0n) < maxUsdcIn)
    throw new FeeLimitError('Insufficient USDC for the atomic bid');
  const spendable = (balances.get(xlm) ?? 0n) - BigInt(claimReserve);
  return spendable <= 0n ? 0 : Number(spendable > 0xffffffffn ? 0xffffffffn : spendable);
}

export class BidderSubmitter extends SubmissionQueue<BidderSubmission> {
  db: AuctioneerDatabase;

  private readonly deferred = new Map<string, number>();

  private readonly reconciliationAlerts = new Set<string>();

  private deferAuction(entry: AuctionEntry, ledger: number): void {
    // Release the signer while waiting, but re-evaluate when the bid
    // disappears or the auction becomes eligible for cleanup.
    const zero = entry.start_block + ZERO_BID_AGE;
    const stale = entry.start_block + STALE_LIQUIDATION_AGE;
    const nextBoundary = ledger < zero ? zero : ledger < stale ? stale : Infinity;
    this.deferred.set(auctionKey(entry), Math.min(ledger + 5, nextBoundary));
  }

  isDeferred(entry: AuctionEntry, ledger: number): boolean {
    for (const [key, until] of this.deferred) {
      if (ledger >= until) this.deferred.delete(key);
    }
    return this.deferred.has(auctionKey(entry));
  }

  constructor(db: AuctioneerDatabase) {
    super();
    this.db = db;
  }

  /**
   * Returns true if the auction entry is already in the submission queue
   * @param auctionEntry - The auction entry to check
   */
  containsAuction(auctionEntry: AuctionEntry): boolean {
    return this.submissions.some((submission) => {
      if (submission.submission.type === BidderSubmissionType.BID) {
        return (
          submission.submission.auctionEntry.pool_id === auctionEntry.pool_id &&
          submission.submission.auctionEntry.auction_type === auctionEntry.auction_type &&
          submission.submission.auctionEntry.user_id === auctionEntry.user_id &&
          submission.submission.auctionEntry.start_block === auctionEntry.start_block
        );
      }
      return false;
    });
  }

  /**
   * Returns true if a bid preparation for the auction entry is already in the submission queue
   * @param auctionEntry - The auction entry to check
   */
  containsPrepare(auctionEntry: AuctionEntry): boolean {
    const key = auctionKey(auctionEntry);
    return this.submissions.some(
      ({ submission }) =>
        submission.type === BidderSubmissionType.PREPARE &&
        auctionKey(submission.auctionEntry) === key
    );
  }

  private containsPendingClaim(id: string): boolean {
    return this.submissions.some(
      ({ submission }) =>
        submission.type === BidderSubmissionType.UNWIND && submission.pendingClaimId === id
    );
  }

  private queuePendingClaim(claim: PendingClaimEntry): void {
    if (this.containsPendingClaim(claim.id)) {
      return;
    }
    this.addSubmission(
      {
        type: BidderSubmissionType.UNWIND,
        poolId: claim.pool_id,
        claimAuctionFiller: true,
        auctionFillerAddress: claim.filler_address,
        pendingClaimId: claim.id,
        claimAssets: claim.assets,
        filledAuction: {
          type: claim.auction_type,
          user: APP_CONFIG.fillerKeypair.publicKey(),
          data: {
            bid: new Map(),
            lot: new Map(claim.assets.map((asset) => [asset, 0n])),
            block: 0,
          },
          scaleBlock: 0,
          filled: true,
          fillHash: undefined,
        } as ScaledAuction,
      },
      2
    );
  }

  /** Reload durable helper claims after startup or a prior retry cycle. */
  recoverPendingClaims(): void {
    for (const claim of this.db.getAllPendingClaimEntries()) {
      this.queuePendingClaim(claim);
    }
  }

  // Recovery must also run when a fill event has already removed the live auction.
  recoverPendingFills(): void {
    for (const entry of this.db.pendingFillEntries()) {
      if (!this.containsAuction(entry)) {
        this.addSubmission(
          { type: BidderSubmissionType.BID, auctionEntry: entry, reconcileOnly: true },
          0
        );
      }
    }
  }

  private async recordFill(
    entry: AuctionEntry,
    auction: Auction,
    fill: PendingFill['fill'],
    result: rpc.Api.GetSuccessfulTransactionResponse,
    pendingClaim?: PendingClaimEntry,
    attempt?: PendingFill
  ): Promise<void> {
    const [scaledAuction] = auction.scale(result.ledger, fill.percent);
    const bidTotal = valueAtExecutionLedger(
      fill.bidValue,
      auction.data.block,
      fill.block,
      result.ledger,
      'bid'
    );
    const lotTotal = valueAtExecutionLedger(
      fill.lotValue,
      auction.data.block,
      fill.block,
      result.ledger,
      'lot'
    );
    const record = {
      tx_hash: result.txHash,
      pool_id: entry.pool_id,
      filler: entry.filler,
      user_id: entry.user_id,
      auction_type: entry.auction_type,
      bid: scaledAuction.data.bid,
      bid_total: bidTotal,
      lot: scaledAuction.data.lot,
      lot_total: lotTotal,
      est_profit: lotTotal - bidTotal,
      fill_block: result.ledger,
      timestamp: attempt ? result.createdAt : result.latestLedgerCloseTime,
    };
    if (attempt) {
      if (result.ledger !== attempt.ledger || result.txHash !== attempt.hash)
        throw new Error('Fill receipt does not match the signed transaction');
      if (!this.db.resolveFill(attempt.hash, result.resultXdr?.feeCharged, record)) return;
    } else {
      this.db.setFilledAuctionEntry(record);
    }
    // Atomic helper fills retain their lot in the helper until the owner claims it.
    if (pendingClaim !== undefined) {
      this.queuePendingClaim(pendingClaim);
    } else if (entry.auction_type !== AuctionType.Interest) {
      this.addSubmission(
        {
          type: BidderSubmissionType.UNWIND,
          poolId: entry.pool_id,
          filledAuction: scaledAuction,
        },
        2
      );
    }
    const logMessage =
      `Successful bid on auction\n` +
      `Type: ${auctionTypeName(entry.auction_type)}\n` +
      `Pool: ${entry.pool_id}\n` +
      `User: ${entry.user_id}\n` +
      `Filler: ${APP_CONFIG.fillerKeypair.publicKey()}\n` +
      `Fill Percent ${fill.percent}\n` +
      `Ledger Fill Delta ${result.ledger - entry.start_block}\n` +
      `Hash ${result.txHash}\n`;
    await sendNotification(logMessage, getNotificationLevelForAuction(entry.auction_type, true));
    logger.info(logMessage);
  }

  private async reconcile(
    helper: SorobanHelper,
    attempt: PendingFill,
    missed?: rpc.Api.GetMissingTransactionResponse
  ): Promise<void> {
    const { entry, hash, ledger } = attempt;
    if (
      entry.filler !== APP_CONFIG.fillerKeypair.publicKey() ||
      attempt.network !== APP_CONFIG.networkPassphrase ||
      // An already signed helper fill can still leave assets in custody
      // after the operator stops bidding on this pool.
      (!attempt.claim && !APP_CONFIG.pools.some((p) => p.poolAddress === entry.pool_id))
    ) {
      throw new Error('Fill network, filler or pool configuration changed');
    }
    const result = missed ?? (await helper.lookupTransaction(hash, ledger));
    if (result.txHash !== hash) throw new Error('Mismatched fill receipt');
    if (result.status === 'SUCCESS') {
      await this.recordFill(
        entry,
        new Auction(entry.user_id, entry.auction_type, attempt.data),
        attempt.fill,
        result,
        attempt.claim,
        attempt
      );
    } else {
      if (result.status === 'NOT_FOUND') {
        if (
          !Number.isSafeInteger(result.latestLedger) ||
          !Number.isSafeInteger(result.oldestLedger) ||
          result.oldestLedger < 1 ||
          result.oldestLedger > result.latestLedger
        )
          throw new Error('Invalid RPC history bounds');
        if (result.latestLedger < ledger) {
          logger.info(
            `${auctionTypeName(entry.auction_type)} awaiting RPC ledger ${ledger}, provider at ${result.latestLedger}: ${hash}`
          );
          return;
        }
        if (result.oldestLedger > ledger) throw new Error('Target ledger outside RPC history');
      } else if (result.status !== 'FAILED' || result.ledger !== ledger) {
        throw new Error('Unexpected fill receipt');
      }
      const current = await helper.loadAuction(entry.pool_id, entry.user_id, entry.auction_type);
      const state = auctionState(attempt.data, current?.data);
      const outcome = result.status === 'FAILED' ? 'execution failed' : 'expired without inclusion';
      const charged = result.status === 'FAILED' ? result.resultXdr?.feeCharged : 'not-included';
      if (this.db.resolveFill(hash, charged)) {
        if (result.status === 'FAILED' && state === 'unchanged') {
          this.deferAuction(entry, ledger);
        }
        logger.warn(
          `${auctionTypeName(entry.auction_type)} ${outcome}, auction ${state}: ${hash} (target ${ledger}, pool ${entry.pool_id}, user ${entry.user_id})`
        );
        if (result.status === 'NOT_FOUND' && (state === 'unchanged' || state === 'partial fill')) {
          const reason =
            state === 'partial fill'
              ? 'competing fill observed'
              : missed
                ? 'possible inclusion contention after RPC acceptance'
                : 'inclusion cause unknown';
          logger.info(`${auctionTypeName(entry.auction_type)} ${auctionKey(entry)}: ${reason}`);
          // Go through the serialized signer queue with fresh balances, fees and
          // auction state. Never reuse the signed envelope or revive a removed job.
          const live = this.db.getAuctionEntry(entry.pool_id, entry.user_id, entry.auction_type);
          if (live?.start_block === entry.start_block && live.filler === entry.filler) {
            this.addSubmission(
              { type: BidderSubmissionType.BID, auctionEntry: live, expiredLedger: ledger },
              0
            );
          }
        }
      }
    }
    this.reconciliationAlerts.delete(hash);
  }

  private async trackedSubmission(
    helper: SorobanHelper,
    config: PoolConfig,
    entry: AuctionEntry,
    auction: Auction,
    fill: AuctionFill,
    nextLedger: number,
    onPending: (attempt: PendingFill) => void,
    atomic?: { claim: PendingClaimEntry; maxUsdcIn: bigint }
  ): Promise<SubmitTransactionOptions> {
    const { networkPassphrase: network } = APP_CONFIG;
    const policy = atomic ? APP_CONFIG.atomicFees : APP_CONFIG.liquidationFees;
    const options: SubmitTransactionOptions = atomic
      ? { prepareAuthForLedger: (_, target) => checkAuctionTarget(auction, nextLedger, target) }
      : liquidationOptions(helper, config, auction, fill.requests, nextLedger);
    let spent = 0;
    if (policy) {
      const pool = await helper.loadPool(entry.pool_id);
      const oracle = await helper.loadPoolOracle(entry.pool_id);
      const prior = this.db.auctionSpent(entry, network);
      spent = prior;
      const quote = () =>
        auctionBudget(
          policy,
          fill,
          auction,
          pool,
          oracle,
          this.db,
          network,
          prior,
          atomic && { usdc: APP_CONFIG.usdcAddress, maxUsdcIn: atomic.maxUsdcIn }
        );
      const budget = quote();
      options.feeBudget = budget;
      options.revalidate = async (ledger) => {
        // Restores also spend fees, before the final authorization check.
        checkAuctionTarget(auction, nextLedger, ledger + 1);
        const [current, balance] = await Promise.all([
          helper.loadAuction(entry.pool_id, entry.user_id, entry.auction_type, ledger),
          atomic
            ? atomicFeeBalance(helper, atomic.maxUsdcIn, policy.unwindFeeReserve ?? 1_000_000)
            : liquidationFeeBalance(helper, fill.requests),
        ]);
        if (auctionState(auction.data, current?.data) !== 'unchanged') throw new RequoteAuction();
        // Recheck freshness and any price updates after the last RPC call.
        // The helper accounts for restores since the initial quote separately.
        if (quote().profit.available < budget.profit.available) throw new RequoteAuction();
        return balance;
      };
      options.beforeRestore = (fee) => {
        // A restore is a separate transaction without a single-ledger expiry.
        // Keep its entire signed fee charged even if the response is lost.
        this.db.reserveAuctionFee(entry, network, spent, fee);
        spent += fee;
      };
    }
    options.beforeSend = (hash, ledger, fee) => {
      const { percent, block, bidValue, lotValue } = fill;
      const attempt = {
        entry,
        claim: atomic && { ...atomic.claim, id: `${atomic.claim.id}:${hash}` },
        hash,
        ledger,
        network,
        data: auction.data,
        fill: { percent, block, bidValue, lotValue },
        reservedFee: policy ? fee : undefined,
      };
      this.db.savePendingFill(attempt, spent);
      onPending(attempt);
    };
    return options;
  }

  // @dev: Return true to acknowledge the submission, or false to retry
  async submit(submission: BidderSubmission): Promise<boolean> {
    // Reprice from the primary, independent of the RPC that suggested the bid.
    const sorobanHelper = new SorobanHelper();

    switch (submission.type) {
      case BidderSubmissionType.BID:
        return this.submitBid(sorobanHelper, submission);
      case BidderSubmissionType.UNWIND:
        return this.submitUnwind(sorobanHelper, submission);
      case BidderSubmissionType.PREPARE:
        return this.submitPrepare(sorobanHelper, submission);
      default:
        logger.error(`Invalid submission type: ${stringify(submission)}`);
        // consume the submission
        return true;
    }
  }

  private async loadQueuedAuction(sorobanHelper: SorobanHelper, entry: AuctionEntry) {
    const auction = await sorobanHelper.loadAuction(
      entry.pool_id,
      entry.user_id,
      entry.auction_type
    );
    // An interest tier can rotate while a preparation or fill waits in the queue.
    // Only the original auction may use this quote, and both sides must still be supported.
    if (
      entry.auction_type === AuctionType.Interest &&
      (!auction ||
        auction.data.block !== entry.start_block ||
        !canFillerBid(entry.pool_id, auction.data))
    ) {
      return undefined;
    }
    return auction;
  }

  async submitBid(sorobanHelper: SorobanHelper, auctionBid: AuctionBid): Promise<boolean> {
    const entry = auctionBid.auctionEntry;
    let ledger = 0;
    let signed: PendingFill | undefined;
    let quoted: Auction | undefined;
    let stage = 'auction lookup';
    try {
      // Reconcile signed attempts even if an operator disabled the policy after a restart.
      if (entry.auction_type === AuctionType.Liquidation || isHelperAuction(entry.auction_type)) {
        stage = 'pending transaction lookup';
        const pending = this.db.getPendingFill(entry);
        if (pending) {
          try {
            await this.reconcile(sorobanHelper, pending);
          } catch (error) {
            const message = `Unable to reconcile ${auctionTypeName(entry.auction_type)} fill ${pending.hash} for ${entry.pool_id} / ${entry.user_id} at ledger ${pending.ledger}`;
            logger.error(message, error);
            if (!this.reconciliationAlerts.has(pending.hash)) {
              this.reconciliationAlerts.add(pending.hash);
              await sendNotification(message, NotificationLevel.HIGH);
            }
          }
          return true;
        }
      }
      if (auctionBid.reconcileOnly) return true;
      const usesAuctionFiller =
        APP_CONFIG.auctionFillerAddress !== undefined && isHelperAuction(entry.auction_type);
      if (entry.auction_type === AuctionType.ProtocolFee && !usesAuctionFiller) return true;
      stage = 'auction lookup';
      logger.info(`Submitting bid for auction ${stringify(auctionBid.auctionEntry, 2)}`);
      // The auction read includes the ledger, saving a separate full ledger request.
      const snapshot = usesAuctionFiller
        ? await sorobanHelper.loadAuctionSnapshot(entry.pool_id, entry.user_id, entry.auction_type)
        : undefined;
      ledger = snapshot ? snapshot.ledger : await sorobanHelper.loadLatestLedger();
      if (auctionBid.expiredLedger !== undefined && ledger < auctionBid.expiredLedger) {
        logger.warn(
          `Lagging RPC at ${ledger} cannot reprice past target ${auctionBid.expiredLedger}`
        );
        return true;
      }
      if (this.isDeferred(entry, ledger)) return true;
      const nextLedger = ledger + 1;
      // Wait for the primary to cover creation before treating a missing
      // auction as deleted, including after a primary restart.
      if (entry.start_block > nextLedger) return true;
      if (
        usesAuctionFiller &&
        APP_CONFIG.atomicFees &&
        nextLedger === entry.start_block + ZERO_BID_AGE
      )
        return true; // Simulation still requires a positive bid. Wait for the zero-bid ledger.

      const auction = snapshot
        ? snapshot.auction
        : await this.loadQueuedAuction(sorobanHelper, entry);

      if (auction?.data.block !== entry.start_block) {
        // Discard only the queued instance. A replacement may already be tracked.
        this.db.deleteAuctionEntry(
          entry.pool_id,
          entry.user_id,
          entry.auction_type,
          entry.start_block
        );
        return true;
      }
      if (
        entry.filler !== APP_CONFIG.fillerKeypair.publicKey() ||
        !canFillerBid(entry.pool_id, auction.data)
      ) {
        logger.warn(`Skipping unapproved auction for ${entry.pool_id} / ${entry.user_id}`);
        return true;
      }

      const poolConfig = APP_CONFIG.pools.find(
        (p) => p.poolAddress === auctionBid.auctionEntry.pool_id
      );
      if (!poolConfig) {
        // allow bidder handler to re-process the auction entry
        return true;
      }

      if (entry.auction_type === AuctionType.Liquidation) {
        const age = ledger - auction.data.block;
        if (age >= STALE_LIQUIDATION_AGE) {
          const op = new PoolContractV2(entry.pool_id).delAuction(
            AuctionType.Liquidation,
            entry.user_id
          );
          stage = 'stale cleanup';
          await sorobanHelper.submitTransaction(op, APP_CONFIG.fillerKeypair);
          this.db.deleteAuctionEntry(
            entry.pool_id,
            entry.user_id,
            entry.auction_type,
            entry.start_block
          );
          logger.info(`Deleted stale liquidation in ${entry.pool_id} for ${entry.user_id}`);
          return true;
        }
        // Wait for both simulation and execution to agree on an empty bid.
        if (age === ZERO_BID_AGE - 1) return true;
      }

      stage = 'pricing';
      const fill = await calculateAuctionFill(
        poolConfig,
        auction,
        nextLedger,
        sorobanHelper,
        this.db
      );

      if (nextLedger >= fill.block) {
        const pool = new PoolContractV2(auctionBid.auctionEntry.pool_id);
        // Pick the percentile before any direct token purchases or approvals.
        const policy =
          entry.auction_type === AuctionType.Liquidation
            ? APP_CONFIG.liquidationFees
            : usesAuctionFiller
              ? APP_CONFIG.atomicFees
              : undefined;
        if (!policy && fill.lotValue - fill.bidValue > 10) sorobanHelper.setFeeLevel('high');
        if (auctionBid.auctionEntry.auction_type === AuctionType.Interest && !usesAuctionFiller) {
          // acquire the bid token and approve the backstop to spend it
          await prepareInterestBid(
            auctionBid.auctionEntry.pool_id,
            auction,
            fill.percent,
            nextLedger,
            fill.fullBidValue ?? 0,
            sorobanHelper,
            this.db
          );
        }
        let operation: string;
        let pendingClaim: PendingClaimEntry | undefined;
        let atomic: { claim: PendingClaimEntry; maxUsdcIn: bigint } | undefined;
        if (usesAuctionFiller) {
          const config = await loadAndValidateAuctionFiller(sorobanHelper);
          // The helper also acquires the bid during simulation. Its input cap
          // must cover that ledger's larger bid on the declining curve.
          const [plannedAuction] = auction.scale(
            APP_CONFIG.atomicFees ? ledger : nextLedger,
            fill.percent
          );
          const [bidToken, bidAmount] = Array.from(plannedAuction.data.bid.entries())[0] ?? [];
          if (
            plannedAuction.data.bid.size !== 1 ||
            bidToken === undefined ||
            bidAmount === undefined
          ) {
            throw new Error('Auction filler requires exactly one bid token');
          }
          const plan = await planAtomicBid(bidToken, bidAmount, config, sorobanHelper);
          if (APP_CONFIG.atomicFees) {
            if (fill.atomicMaxUsdcIn === undefined || plan.maxUsdcIn > fill.atomicMaxUsdcIn)
              throw new FeeLimitError('Atomic bid exceeds the approved simulation cost');
          } else {
            assertAtomicBidPlanWithinApprovedCost(plan, fill.bidValue);
          }
          const filler = new AuctionFillerContract(APP_CONFIG.auctionFillerAddress!);
          pendingClaim = {
            id: auctionKey(entry),
            filler_address: APP_CONFIG.auctionFillerAddress!,
            pool_id: auctionBid.auctionEntry.pool_id,
            auction_type: Number(auctionBid.auctionEntry.auction_type),
            assets: Array.from(plannedAuction.data.lot.keys()),
          };
          if (APP_CONFIG.atomicFees) atomic = { claim: pendingClaim, maxUsdcIn: plan.maxUsdcIn };
          operation =
            auctionBid.auctionEntry.auction_type === AuctionType.Interest
              ? filler.fillInterest(
                  auctionBid.auctionEntry.filler,
                  auctionBid.auctionEntry.pool_id,
                  fill.percent,
                  plan.maxUsdcIn,
                  plan.maxBlntIn,
                  auction.data.block,
                  bidToken
                )
              : filler.fillProtocolFee(
                  auctionBid.auctionEntry.filler,
                  auctionBid.auctionEntry.pool_id,
                  fill.percent,
                  plan.maxUsdcIn,
                  auction.data.block
                );
        } else {
          operation = pool.submit({
            from: auctionBid.auctionEntry.filler,
            spender: auctionBid.auctionEntry.filler,
            to: auctionBid.auctionEntry.filler,
            requests: fill.requests,
          });
        }
        const tracked =
          entry.auction_type === AuctionType.Liquidation || atomic
            ? await this.trackedSubmission(
                sorobanHelper,
                poolConfig,
                entry,
                auction,
                fill,
                nextLedger,
                (attempt) => {
                  signed = attempt;
                },
                atomic
              )
            : undefined;
        // For tracked fills the signed attempt stores the claim until the
        // receipt is confirmed. Preserve recovery for ordinary percentile bids.
        if (pendingClaim && !tracked) {
          this.db.setPendingClaimEntry(pendingClaim);
        }
        stage = 'simulation';
        if (entry.auction_type === AuctionType.Liquidation) quoted = auction;
        const result = await sorobanHelper.submitTransaction(
          operation,
          APP_CONFIG.fillerKeypair,
          auctionBid.auctionEntry.auction_type === AuctionType.Interest && !usesAuctionFiller
            ? {
                prepareAuthForLedger: (authEntries, targetLedger) => {
                  const [scaledAuction] = auction.scale(targetLedger, fill.percent);
                  const bidAmount = scaledAuction.data.bid.values().next().value;
                  if (bidAmount === undefined) {
                    throw new Error('Interest auction has no bid amount');
                  }
                  setInterestAuctionDonateAuth(
                    authEntries,
                    auctionBid.auctionEntry.user_id,
                    bidAmount
                  );
                },
              }
            : tracked
        );
        await this.recordFill(entry, auction, fill, result, signed?.claim ?? pendingClaim, signed);
        return true;
      } else {
        if (usesAuctionFiller && entry.fill_block !== fill.block) {
          this.db.updateAuctionQuote({ ...entry, fill_block: fill.block, updated: ledger });
        }
        logger.info(
          `Fill ledger not reached for auction bid\n` +
            `Type: ${auctionBid.auctionEntry.auction_type}\n` +
            `Pool: ${auctionBid.auctionEntry.pool_id}\n` +
            `User: ${auctionBid.auctionEntry.user_id}\n` +
            `Fill Ledger: ${fill.block} Next Ledger: ${nextLedger}`
        );
      }
      // allow bidder handler to re-process the auction entry
      return true;
    } catch (e: any) {
      if (signed) {
        if (e instanceof MissedLedger) {
          try {
            await this.reconcile(sorobanHelper, signed, e.receipt);
            return true;
          } catch (error) {
            logger.warn(`Could not verify fill expiry for ${signed.hash}`, serializeError(error));
          }
        }
        // A failed send or poll does not establish whether this fill executed.
        logger.warn(
          `${auctionTypeName(entry.auction_type)} awaiting reconciliation: ${signed.hash} at ledger ${signed.ledger}`,
          serializeError(e)
        );
        return true;
      }
      if (e instanceof RequoteAuction) return true;
      if (
        e instanceof FeeLimitError &&
        (entry.auction_type === AuctionType.Liquidation ||
          (isHelperAuction(entry.auction_type) && APP_CONFIG.atomicFees))
      ) {
        logger.warn(
          `${auctionTypeName(entry.auction_type)} fee cap reached for ${auctionKey(entry)}: ${e.message}`
        );
        // Interest and protocol-fee margins can improve every ledger.
        if (entry.auction_type === AuctionType.Liquidation) this.deferAuction(entry, ledger);
        return true;
      }
      if (quoted && e instanceof ContractError) {
        // A concurrent fill can invalidate the simulation. Reprice the remainder
        // on the next ledger instead of deferring the new amounts.
        try {
          const current = await sorobanHelper.loadAuction(
            entry.pool_id,
            entry.user_id,
            entry.auction_type
          );
          const state = auctionState(quoted.data, current?.data);
          if (state !== 'unchanged') {
            logger.info(
              `Liquidation simulation failed, auction ${state}: ${auctionKey(entry)}`,
              serializeError(e)
            );
            return true;
          }
        } catch (lookupError) {
          logger.warn('Could not recheck liquidation after simulation failure', lookupError);
        }
      }
      const deterministic =
        entry.auction_type === AuctionType.Liquidation &&
        ledger > 0 &&
        e instanceof ContractError &&
        e.type > 0;
      if (deterministic) this.deferAuction(entry, ledger);
      const logMessage =
        `Error submitting fill for auction\n` +
        (entry.auction_type === AuctionType.Liquidation
          ? `Stage: ${stage} (${e instanceof ContractError ? 'contract error' : 'RPC or local error'})\n`
          : '') +
        `Type: ${auctionTypeName(auctionBid.auctionEntry.auction_type)}\n` +
        `Pool: ${auctionBid.auctionEntry.pool_id}\n` +
        `User: ${auctionBid.auctionEntry.user_id}\n` +
        `Filler: ${APP_CONFIG.fillerKeypair.publicKey()}\n` +
        `Error: ${stringify(serializeError(e))}`;
      await sendNotification(
        logMessage,
        getNotificationLevelForAuction(auctionBid.auctionEntry.auction_type, false)
      );
      logger.error(logMessage, e);
      return deterministic;
    }
  }

  async submitPrepare(sorobanHelper: SorobanHelper, prep: InterestBidPrep): Promise<boolean> {
    try {
      if (
        prep.auctionEntry.auction_type !== AuctionType.Interest ||
        APP_CONFIG.auctionFillerAddress !== undefined
      ) {
        return true;
      }
      const currLedger = await sorobanHelper.loadLatestLedger();
      if (currLedger + 1 >= prep.fillBlock) {
        // too late to prepare ahead of the fill - the bid submission prepares itself
        return true;
      }
      const auction = await this.loadQueuedAuction(sorobanHelper, prep.auctionEntry);
      const poolConfig = APP_CONFIG.pools.find((p) => p.poolAddress === prep.auctionEntry.pool_id);
      if (auction === undefined || poolConfig === undefined) {
        return true;
      }
      // Acquiring the bid token can't be undone, so reprice the auction first. If it got worse since
      // it was queued, leave it for the bidder handler to quote again.
      const fill = await calculateAuctionFill(
        poolConfig,
        auction,
        currLedger + 1,
        sorobanHelper,
        this.db
      );
      const fullBidValue = fill.fullBidValue ?? 0;
      if (
        fill.block > prep.fillBlock ||
        fullBidValue > prep.fullBidValue * (1 + APP_CONFIG.slippage)
      ) {
        logger.warn(
          `Skipping interest auction bid preparation, the quote is worse than when it was queued\n` +
            `Pool: ${prep.auctionEntry.pool_id}\n` +
            `User: ${prep.auctionEntry.user_id}\n` +
            `Fill block: ${prep.fillBlock} -> ${fill.block}\n` +
            `Full bid value: ${prep.fullBidValue} -> ${fullBidValue}`
        );
        return true;
      }
      if (currLedger + 1 >= fill.block) {
        // the fill moved earlier and is now due - the bid submission prepares itself
        return true;
      }
      logger.info(
        `Preparing interest auction bid ahead of fill block ${fill.block} (current ledger ${currLedger})\n` +
          `Pool: ${prep.auctionEntry.pool_id}\n` +
          `User: ${prep.auctionEntry.user_id}`
      );
      // The bid amount does not increase over time, so preparing for the planned fill block
      // covers any later fill. The approval lead also covers small moves to an earlier block.
      await prepareInterestBid(
        prep.auctionEntry.pool_id,
        auction,
        fill.percent,
        fill.block,
        // never accept a higher cost than the one the preparation was queued with
        Math.min(prep.fullBidValue, fullBidValue),
        sorobanHelper,
        this.db,
        APPROVAL_LEAD_LEDGERS
      );
      return true;
    } catch (e: any) {
      logger.error(
        `Error preparing interest auction bid\n` +
          `Pool: ${prep.auctionEntry.pool_id}\n` +
          `User: ${prep.auctionEntry.user_id}\n` +
          `Error: ${stringify(serializeError(e))}`,
        e
      );
      return false;
    }
  }

  async submitUnwind(sorobanHelper: SorobanHelper, fillerUnwind: FillerUnwind): Promise<boolean> {
    logger.info(
      `Submitting unwind for filler ${APP_CONFIG.fillerKeypair.publicKey()} for auction type ${auctionTypeName(fillerUnwind.filledAuction.type)} in pool ${fillerUnwind.poolId}`
    );

    switch (Number(fillerUnwind.filledAuction.type)) {
      case AuctionType.Interest:
      case AuctionType.ProtocolFee: {
        const auctionFillerAddress =
          fillerUnwind.auctionFillerAddress ?? APP_CONFIG.auctionFillerAddress;
        if (!fillerUnwind.claimAuctionFiller || !auctionFillerAddress) {
          return true;
        }
        const lotTokens =
          fillerUnwind.claimAssets ?? Array.from(fillerUnwind.filledAuction.data.lot.keys());
        const operation = new AuctionFillerContract(auctionFillerAddress).claim(
          APP_CONFIG.fillerKeypair.publicKey(),
          lotTokens
        );
        const result = await sorobanHelper.submitTransaction(operation, APP_CONFIG.fillerKeypair);
        logger.info(
          `Claimed atomic auction lot for pool ${fillerUnwind.poolId}. Claim ID: ${fillerUnwind.pendingClaimId}. Hash: ${result.txHash}`
        );
        if (fillerUnwind.pendingClaimId !== undefined) {
          this.db.deletePendingClaimEntry(fillerUnwind.pendingClaimId);
        }
        break;
      }
      case AuctionType.Liquidation:
      case AuctionType.BadDebt: {
        const filler_pubkey = APP_CONFIG.fillerKeypair.publicKey();
        const poolConfig = APP_CONFIG.pools.find(
          (pool) => pool.poolAddress === fillerUnwind.poolId
        );
        if (!poolConfig) {
          logger.error(
            `Filler ${APP_CONFIG.fillerKeypair.publicKey()} does not support pool: ${fillerUnwind.poolId}`
          );
          return false;
        }
        const pool = await sorobanHelper.loadPool(fillerUnwind.poolId);
        const poolOracle = await sorobanHelper.loadPoolOracle(fillerUnwind.poolId);
        const filler_user = await sorobanHelper.loadUser(fillerUnwind.poolId, filler_pubkey);
        const filler_tokens = [...new Set([poolConfig.primaryAsset, ...pool.metadata.reserveList])];
        const filler_balances = await getFillerAvailableBalances(filler_tokens, sorobanHelper);

        // Unwind the filler one step at a time. If the filler is not unwound, place another `FillerUnwind` event on the submission queue.
        // To unwind the filler, the following actions will be taken in order:
        // 1. Unwind the filler's pool position by paying off all liabilities with current balances and withdrawing all possible collateral,
        //    down to either the min_collateral or min_health_factor.
        // TODO: Add trading functionality for 2, 3
        // 2. If no positions can be modified, and the filler still has outstanding liabilities, attempt to purchase the liability tokens
        //    with USDC.
        // 3. If there are no liabilities, attempt to sell un-needed tokens for USDC
        // 4. If this case is reached, stop sending unwind events for the filler.

        // 1
        let requests = managePositions(
          poolConfig,
          pool,
          poolOracle,
          filler_user.positions,
          filler_balances
        );
        if (requests.length > 0) {
          logger.info('Unwind found positions to manage', requests);
          // some positions to manage - submit the transaction
          const pool = new PoolContractV2(fillerUnwind.poolId);
          const result = await sorobanHelper.submitTransaction(
            pool.submit({
              from: filler_pubkey,
              spender: filler_pubkey,
              to: filler_pubkey,
              requests: requests,
            }),
            APP_CONFIG.fillerKeypair
          );
          logger.info(
            `Successful unwind for filler: ${APP_CONFIG.fillerKeypair.publicKey()}\n` +
              `Pool: ${fillerUnwind.poolId}\n` +
              `Ledger: ${result.ledger}\n` +
              `Hash: ${result.txHash}`
          );
          this.addSubmission(
            {
              type: BidderSubmissionType.UNWIND,
              poolId: fillerUnwind.poolId,
              filledAuction: fillerUnwind.filledAuction,
            },
            2
          );
          return true;
        }

        // notify slack if the filler has any remaining liabilities
        if (filler_user.positions.liabilities.size > 0) {
          const logMessage =
            `Filler has liabilities that cannot be removed\n` +
            `Filler: ${APP_CONFIG.fillerKeypair.publicKey()}\n` +
            `Pool: ${fillerUnwind.poolId}\n` +
            `Positions: ${stringify(filler_user.positions, 2)}`;
          logger.info(logMessage);
          await sendNotification(logMessage, NotificationLevel.HIGH);
          return true;
        }

        logger.info(`Filler has no positions to manage, stopping unwind events.`);
        break;
      }
      default:
        logger.error(`Invalid auction for unwind: ${stringify(fillerUnwind.filledAuction)}`);
        return true;
    }
    return true;
  }

  async onDrop(submission: BidderSubmission): Promise<void> {
    let logMessage: string = '';
    switch (submission.type) {
      case BidderSubmissionType.BID:
        logMessage =
          `Dropped auction bid\n` +
          `Type: ${auctionTypeName(submission.auctionEntry.auction_type)}\n` +
          `Pool: ${submission.auctionEntry.pool_id}\n` +
          `User: ${submission.auctionEntry.user_id}\n` +
          `Start Block: ${submission.auctionEntry.start_block}\n` +
          `Fill Block: ${submission.auctionEntry.fill_block}\n` +
          `Filler: ${APP_CONFIG.fillerKeypair.publicKey()}\n`;
        break;
      case BidderSubmissionType.UNWIND:
        logMessage =
          `Dropped filler unwind\n` +
          `Filler: ${APP_CONFIG.fillerKeypair.publicKey()}\n` +
          `Pool: ${submission.poolId}`;
        break;
      case BidderSubmissionType.PREPARE:
        // the bid submission retries preparation at fill time
        logger.warn(
          `Dropped interest auction bid preparation\n` +
            `Pool: ${submission.auctionEntry.pool_id}\n` +
            `User: ${submission.auctionEntry.user_id}\n` +
            `Fill Block: ${submission.fillBlock}`
        );
        return;
    }
    logger.error(logMessage);
    await sendNotification(logMessage, NotificationLevel.HIGH);
  }
}
