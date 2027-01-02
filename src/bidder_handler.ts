import { LiquidationMonitor } from './liquidation_monitor.js';
import { STALE_LIQUIDATION_AGE } from './liquidation_settlement.js';
import { calculateAuctionFill } from './auction.js';
import { AuctionBid, BidderSubmissionType, BidderSubmitter } from './bidder_submitter.js';
import { AppEvent, EventType } from './events.js';
import { APP_CONFIG } from './utils/config.js';
import { AuctioneerDatabase, AuctionType } from './utils/db.js';
import { auctionTypeName } from './utils/auction_type.js';
import { stringify } from './utils/json.js';
import { logger } from './utils/logger.js';
import { getNotificationLevelForAuction, sendNotification } from './utils/notifier.js';
import { SorobanHelper } from './utils/soroban_helper.js';

export class BidderHandler {
  constructor(
    private readonly db: AuctioneerDatabase,
    private readonly submissionQueue: BidderSubmitter,
    private readonly monitor = new LiquidationMonitor()
  ) {}

  // @dev: No retry / deadletter is implemented here as the only events processed
  // by the bidder do not need to be retried.

  async processEvent(appEvent: AppEvent) {
    switch (appEvent.type) {
      case EventType.LEDGER:
        try {
          const nextLedger = appEvent.ledger + 1;
          this.submissionQueue.recoverPendingLiquidations();
          const auctions = this.db.getAllAuctionEntries();
          // Check queued and deferred jobs too. Monitoring never delays a bid.
          this.monitor.observe(auctions, appEvent.ledger, SorobanHelper.forObservation());

          // A quote decides whether the signer ever sees this auction. Keep
          // all scheduling inputs and their per-ledger caches on the primary.
          const pricing = new SorobanHelper();
          for (let auctionEntry of auctions) {
            try {
              if (
                this.submissionQueue.containsAuction(auctionEntry) ||
                this.submissionQueue.isDeferred(auctionEntry, appEvent.ledger)
              ) {
                // auction already being bid on
                continue;
              }

              const poolConfig = APP_CONFIG.pools.find(
                (p) => p.poolAddress === auctionEntry.pool_id
              );
              if (!poolConfig) {
                logger.error(
                  `Pool config not found for auction entry: ${stringify(auctionEntry)}. Deleting auction: ${stringify(auctionEntry)}`
                );
                this.db.deleteAuctionEntry(
                  auctionEntry.pool_id,
                  auctionEntry.user_id,
                  auctionEntry.auction_type
                );
                continue;
              }

              if (
                auctionEntry.auction_type === AuctionType.Liquidation &&
                appEvent.ledger >= auctionEntry.start_block + STALE_LIQUIDATION_AGE
              ) {
                // Revalidate on-chain in the signer queue, even if pricing is unavailable.
                this.submissionQueue.addSubmission(
                  { type: BidderSubmissionType.BID, auctionEntry },
                  0
                );
                continue;
              }

              const ledgersToFill = auctionEntry.fill_block - nextLedger;
              if (auctionEntry.fill_block === 0 || ledgersToFill <= 5 || ledgersToFill % 10 === 0) {
                // recalculate the auction
                const auction = await pricing.loadAuction(
                  auctionEntry.pool_id,
                  auctionEntry.user_id,
                  auctionEntry.auction_type
                );
                if (auction === undefined) {
                  // The submitter checks that the primary has caught up to
                  // creation before removing a missing auction instance.
                  this.submissionQueue.addSubmission(
                    { type: BidderSubmissionType.BID, auctionEntry },
                    0
                  );
                  continue;
                }
                const fill = await calculateAuctionFill(
                  poolConfig,
                  auction,
                  nextLedger,
                  pricing,
                  this.db
                );
                const logMessage =
                  `Auction Calculation\n` +
                  `Filler: ${APP_CONFIG.fillerKeypair.publicKey()}\n` +
                  `Type: ${auctionTypeName(auction.type)}\n` +
                  `Pool: ${auctionEntry.pool_id}\n` +
                  `User: ${auction.user}\n` +
                  `Fill: ${stringify(fill, 2)}\n` +
                  `Ledgers To Fill In: ${fill.block - nextLedger}\n`;
                if (auctionEntry.fill_block === 0) {
                  await sendNotification(
                    logMessage,
                    getNotificationLevelForAuction(auction.type, false)
                  );
                }
                logger.info(logMessage);
                auctionEntry.fill_block = fill.block;
                auctionEntry.updated = appEvent.ledger;
                if (this.db.updateAuctionQuote(auctionEntry).changes === 0) continue;
              }
              if (auctionEntry.fill_block <= nextLedger) {
                let submission: AuctionBid = {
                  type: BidderSubmissionType.BID,
                  auctionEntry: auctionEntry,
                };
                this.submissionQueue.addSubmission(submission, 10);
              }
            } catch (e: any) {
              logger.error(`Error processing block for auction: ${stringify(auctionEntry)}`, e);
            }
          }
        } catch (err) {
          logger.error(`Unexpected error in bidder for ${appEvent}`, err);
        }
        break;
      default:
        logger.error(`Unsupported bidder event type: ${appEvent.type}`);
    }
  }
}
