import type { AuctionData, AuctionType } from '@blnt-protocol/blnt-sdk';
export { AuctionType } from '@blnt-protocol/blnt-sdk';
import type { AuctionFill } from '../auction.js';
import { FeeLimitError } from '../auction_fees.js';
import Database, { RunResult } from 'better-sqlite3';
import { parse, stringify } from './json.js';
import { logger } from './logger.js';

export interface StatusEntry {
  // The name of the status entry
  name: string;
  // The latest ledger number
  latest_ledger: number;
}

export interface UserEntry {
  // The pool id the user belongs to
  pool_id: string;
  // The user's address
  user_id: string;
  // The user's health factor
  health_factor: number;
  // The user's collateral
  collateral: Map<string, bigint>;
  // The user's liabilities
  liabilities: Map<string, bigint>;
  // The ledger this entry was last updated
  updated: number;
}

export interface AuctionEntry {
  // The auction's pool id
  pool_id: string;
  // The auction's source address
  user_id: string;
  // The auction's type
  auction_type: AuctionType;
  // The address for the filler of the auction
  filler: string;
  // The block the auction started
  start_block: number;
  // The estimated block the auction will be filled
  fill_block: number;
  // The ledger this entry was last updated
  updated: number;
}

export interface PriceEntry {
  // The asset's id
  asset_id: string;
  // The asset's price
  price: number;
  // The timestamp (in ms since epoch) this price was last updated
  timestamp: number;
}

export interface FilledAuctionEntry {
  // The transaction hash
  tx_hash: string;
  // The auction's pool id
  pool_id: string;
  // The address that filled the auction
  filler: string;
  // The auction's source address
  user_id: string;
  // The auction's type
  auction_type: AuctionType;
  // The bid amounts
  bid: Map<string, bigint>;
  // The total bid amount
  bid_total: number;
  // The lot amounts
  lot: Map<string, bigint>;
  // The total lot amount
  lot_total: number;
  // The estimated profit
  est_profit: number;
  // The block the auction was filled
  fill_block: number;
  // The timestamp (in s since epoch) the auction was filled
  timestamp: number;
}

export interface PendingFill {
  hash: string;
  // Only release a tracked helper claim for processing after confirmed inclusion.
  claim?: PendingClaimEntry;
  reservedFee?: number;
  ledger: number;
  network: string;
  entry: AuctionEntry;
  data: AuctionData;
  fill: Omit<AuctionFill, 'requests'>;
}

export function auctionKey(entry: AuctionEntry): string {
  return [entry.pool_id, entry.user_id, entry.auction_type, entry.start_block].join(':');
}

export interface PendingClaimEntry {
  // Tracked claims include the signed fill hash so each receipt is independently recoverable.
  id: string;
  filler_address: string;
  pool_id: string;
  auction_type: number;
  assets: string[];
}

export class AuctioneerDatabase {
  db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  static connect(): AuctioneerDatabase {
    try {
      let db = new Database('./data/auctioneer.sqlite', { fileMustExist: true });
      return new AuctioneerDatabase(db);
    } catch (error) {
      logger.error(`Error connecting to database: ${error}`);
      throw error;
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch (error) {
      logger.error(`Error closing database: ${error}`);
      throw error;
    }
  }

  //********** Status Table **********//

  /**
   * Set the status entry for the given name. If the entry already exists, it will be replaced.
   * @param entry - The status entry to set
   * @returns The result of the sql operation
   */
  setStatusEntry(entry: StatusEntry): RunResult {
    try {
      return this.db
        .prepare('INSERT OR REPLACE INTO status (name, latest_ledger) VALUES (?, ?)')
        .run(entry.name, entry.latest_ledger);
    } catch (error: any) {
      logger.error(`Error setting status entry: ${error}`);
      throw error;
    }
  }

  /**
   * Get the status entry for the given name.
   * @param name - The name of the status entry
   * @returns The status entry or undefined if it does not exist
   */
  getStatusEntry(name: string): StatusEntry | undefined {
    try {
      return this.db.prepare('SELECT * FROM status WHERE name = ?').get(name) as
        | StatusEntry
        | undefined;
    } catch (error: any) {
      logger.error(`Error getting status entry: ${error}`);
      throw error;
    }
  }

  //********** Prices Table **********//

  /**
   * Set multiple price entries in the database in a single transaction.
   * If a price entry already exists, it will be replaced.
   * @param entries - An array of PriceEntry objects to set
   * @returns The result of the sql operation
   */
  setPriceEntries(entries: PriceEntry[]) {
    try {
      const insertStatement = this.db.prepare(
        'INSERT OR REPLACE INTO prices (asset_id, price, timestamp) VALUES (?, ?, ?)'
      );

      const priceEntryTx = this.db.transaction((priceEntries: PriceEntry[]) => {
        for (const entry of priceEntries) {
          insertStatement.run(entry.asset_id, entry.price, entry.timestamp);
        }
      });

      priceEntryTx(entries);
    } catch (error: any) {
      logger.error(`Error setting price entries: ${error}`);
      throw error;
    }
  }

  /**
   * Get a price entry in the database.
   * @param assetId - The address of the asset to get the price for
   * @returns The result of the sql operation
   */
  getPriceEntry(assetId: string): PriceEntry | undefined {
    try {
      return this.db.prepare('SELECT * FROM prices WHERE asset_id = ?').get(assetId) as
        | PriceEntry
        | undefined;
    } catch (error: any) {
      logger.error(`Error getting price entry: ${error}`);
      throw error;
    }
  }

  //********** User Table **********//

  /**
   * Set a user in the database. If the user already exists, it will be replaced.
   * @param entry - The user entry to set
   * @returns The result of the sql operation
   */
  setUserEntry(entry: UserEntry): RunResult {
    try {
      return this.db
        .prepare(
          'INSERT OR REPLACE INTO users (pool_id, user_id, health_factor, collateral, liabilities, updated) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(
          entry.pool_id,
          entry.user_id,
          entry.health_factor,
          stringify(entry.collateral),
          stringify(entry.liabilities),
          entry.updated
        );
    } catch (error: any) {
      logger.error(`Error setting user entry: ${error}`);
      throw error;
    }
  }

  /**
   * Delete a user from the database.
   * @param pool_id - The pool id the user belongs to
   * @param user_id - The user's address
   * @returns The result of the sql operation
   */
  deleteUserEntry(pool_id: string, user_id: string): RunResult {
    try {
      return this.db
        .prepare('DELETE FROM users WHERE pool_id = ? AND user_id = ?')
        .run(pool_id, user_id);
    } catch (error: any) {
      logger.error(`Error deleting user entry: ${error}`);
      throw error;
    }
  }

  /**
   * Get a user from the database.
   * @param pool_id - The pool id the user belongs to
   * @param user_id - The user's address
   * @returns The user entry or undefined if it does not exist
   */
  getUserEntry(pool_id: string, user_id: string): UserEntry | undefined {
    try {
      let entry: any = this.db
        .prepare('SELECT * FROM users WHERE pool_id = ? AND user_id = ?')
        .get(pool_id, user_id);
      if (entry) {
        return {
          pool_id: entry.pool_id,
          user_id: entry.user_id,
          health_factor: entry.health_factor,
          collateral: parse<Map<string, bigint>>(entry.collateral),
          liabilities: parse<Map<string, bigint>>(entry.liabilities),
          updated: entry.updated,
        } as UserEntry;
      }
      return undefined;
    } catch (error: any) {
      logger.error(`Error getting user entry: ${error}`);
      throw error;
    }
  }

  /**
   * Get all users in the database with a health factor under a certain value.
   * @param health_factor - The health factor to filter by
   * @returns An array user entries, or an empty array if none are found
   */
  getUserEntriesUnderHealthFactor(health_factor: number): UserEntry[] {
    try {
      let entries: any[] = this.db
        .prepare('SELECT * FROM users WHERE health_factor < ?')
        .all(health_factor);
      return entries.map((entry) => {
        return {
          pool_id: entry.pool_id,
          user_id: entry.user_id,
          health_factor: entry.health_factor,
          collateral: parse<Map<string, bigint>>(entry.collateral),
          liabilities: parse<Map<string, bigint>>(entry.liabilities),
          updated: entry.updated,
        } as UserEntry;
      });
    } catch (error: any) {
      logger.error(`Error getting user entries under health factor: ${error}`);
      throw error;
    }
  }

  /**
   * Get all users in the database with a liability position for the given asset.
   * @param poolId - The pool id the user belongs to
   * @param assetId - The asset to filter by
   * @returns An array user entries, or an empty array if none are found
   */
  getUserEntriesWithLiability(poolId: string, assetId: string): UserEntry[] {
    try {
      let entries: any[] = this.db
        .prepare(
          'SELECT * FROM users WHERE pool_id = ? AND json_extract(liabilities, ?) IS NOT NULL '
        )
        .all(poolId, `$.value.${assetId}`);
      return entries.map((entry) => {
        return {
          pool_id: entry.pool_id,
          user_id: entry.user_id,
          health_factor: entry.health_factor,
          collateral: parse<Map<string, bigint>>(entry.collateral),
          liabilities: parse<Map<string, bigint>>(entry.liabilities),
          updated: entry.updated,
        } as UserEntry;
      });
    } catch (error: any) {
      logger.error(`Error getting user entries with liability ${assetId}: ${error}`);
      throw error;
    }
  }

  /**
   * Get all users from `pool_id` in the database with a collateral position for the given asset.
   * @param poolId - The pool id the user belongs to
   * @param assetId - The asset to filter by
   * @returns An array user entries, or an empty array if none are found
   */
  getUserEntriesWithCollateral(poolId: string, assetId: string): UserEntry[] {
    try {
      let entries: any[] = this.db
        .prepare(
          'SELECT * FROM users WHERE pool_id = ? AND json_extract(collateral, ?) IS NOT NULL '
        )
        .all(poolId, `$.value.${assetId}`);
      return entries.map((entry) => {
        return {
          pool_id: entry.pool_id,
          user_id: entry.user_id,
          health_factor: entry.health_factor,
          collateral: parse<Map<string, bigint>>(entry.collateral),
          liabilities: parse<Map<string, bigint>>(entry.liabilities),
          updated: entry.updated,
        } as UserEntry;
      });
    } catch (error: any) {
      logger.error(`Error getting user entries with collateral ${assetId}: ${error}`);
      throw error;
    }
  }

  /**
   * Get all users from `pool_id` in the database with an entry updated before the given ledger.
   * @param ledger - The ledger to filter by
   * @returns An array user entries, or an empty array if none are found
   */
  getUserEntriesUpdatedBefore(poolId: string, ledger: number, limit: number = 20): UserEntry[] {
    try {
      let entries: any[] = this.db
        .prepare('SELECT * FROM users WHERE pool_id = ? AND updated < ? LIMIT ?')
        .all(poolId, ledger, limit);
      return entries.map((entry) => {
        return {
          pool_id: entry.pool_id,
          user_id: entry.user_id,
          health_factor: entry.health_factor,
          collateral: parse<Map<string, bigint>>(entry.collateral),
          liabilities: parse<Map<string, bigint>>(entry.liabilities),
          updated: entry.updated,
        } as UserEntry;
      });
    } catch (error: any) {
      logger.error(`Error getting user entries updated before ${ledger}: ${error}`);
      throw error;
    }
  }

  //********** Auction Table **********//

  /**
   * Set an auction in the database.
   * @param entry - The auction entry to set
   * @returns The result of the sql operation
   */
  setAuctionEntry(entry: AuctionEntry): RunResult {
    try {
      return this.db
        .prepare(
          `INSERT OR REPLACE INTO auctions (pool_id, user_id, auction_type, filler, start_block, fill_block, updated) VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          entry.pool_id,
          entry.user_id,
          entry.auction_type,
          entry.filler,
          entry.start_block,
          entry.fill_block,
          entry.updated
        );
    } catch (error: any) {
      logger.error(`Error setting auction entry: ${error}`);
      throw error;
    }
  }

  // Pricing crosses asynchronous RPC reads. Only update the original auction
  // if it still exists, never resurrect it or overwrite its successor.
  updateAuctionQuote(entry: AuctionEntry): RunResult {
    return this.db
      .prepare(
        `UPDATE auctions SET fill_block = ?, updated = ?
         WHERE pool_id = ? AND user_id = ? AND auction_type = ? AND start_block = ?`
      )
      .run(
        entry.fill_block,
        entry.updated,
        entry.pool_id,
        entry.user_id,
        entry.auction_type,
        entry.start_block
      );
  }

  /**
   * Delete an auction from the database.
   *
   * Supply a start block for asynchronous work that targets a particular instance.
   *
   * @param user_id - The auction's source address
   * @param auction_type - The auction's type
   * @returns The result of the sql operation
   */
  deleteAuctionEntry(
    pool_id: string,
    user_id: string,
    auction_type: AuctionType,
    start_block?: number
  ): RunResult {
    try {
      return this.db
        .prepare(
          'DELETE FROM auctions WHERE pool_id = ? AND user_id = ? AND auction_type = ? AND (? IS NULL OR start_block = ?)'
        )
        .run(pool_id, user_id, auction_type, start_block ?? null, start_block ?? null);
    } catch (error: any) {
      logger.error(`Error deleting auction entry: ${error}`);
      throw error;
    }
  }

  /**
   * Get an ongoing auction from the database.
   * @param pool_id - The pool id of the auction
   * @param user_id - The auction's source address
   * @param auction_type - The auction's type
   * @returns The result of the sql operation
   */
  getAuctionEntry(
    pool_id: string,
    user_id: string,
    auction_type: AuctionType
  ): AuctionEntry | undefined {
    try {
      return this.db
        .prepare('SELECT * FROM auctions WHERE pool_id = ? AND user_id = ? AND auction_type = ?')
        .get(pool_id, user_id, auction_type) as AuctionEntry | undefined;
    } catch (error: any) {
      logger.error(
        `Error getting auction entry. pool_id=${pool_id} user_id=${user_id} type=${auction_type} : ${error}`
      );
      throw error;
    }
  }

  /**
   * Get all ongoing auctions from the database
   * @returns The result of the sql operation
   */
  getAllAuctionEntries(): AuctionEntry[] {
    try {
      let entries: any[] = this.db.prepare('SELECT * FROM auctions').all();
      return entries.map((entry) => {
        return {
          pool_id: entry.pool_id,
          user_id: entry.user_id,
          auction_type: entry.auction_type,
          filler: entry.filler,
          start_block: entry.start_block,
          fill_block: entry.fill_block,
          updated: entry.updated,
        } as AuctionEntry;
      });
    } catch (error: any) {
      logger.error(`Error getting all auction entries: ${error}`);
      throw error;
    }
  }

  //********** Filled Auction Table **********//

  /**
   * Set a filled auction in the database.
   * @param entry - The filled auction entry to set
   * @returns The result of the sql operation
   */
  setFilledAuctionEntry(entry: FilledAuctionEntry): RunResult {
    try {
      return this.db
        .prepare(
          'INSERT INTO filled_auctions (tx_hash, pool_id, filler, user_id, auction_type, bid, bid_total, lot, lot_total, est_profit, fill_block, timestamp) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          entry.tx_hash,
          entry.pool_id,
          entry.filler,
          entry.user_id,
          entry.auction_type,
          stringify(entry.bid),
          entry.bid_total,
          stringify(entry.lot),
          entry.lot_total,
          entry.est_profit,
          entry.fill_block,
          entry.timestamp
        );
    } catch (error: any) {
      logger.error(`Error setting filled auction entry: ${error}`);
      throw error;
    }
  }

  // Keep the existing table names and type-qualified keys across upgrades.
  auctionSpent(entry: AuctionEntry, network: string): number {
    const row = this.db
      .prepare('SELECT spent FROM liquidation_fees WHERE id = ?')
      .get(network + ':' + auctionKey(entry)) as { spent: number } | undefined;
    return row?.spent ?? 0;
  }

  // Serialize the comparison and debit across processes sharing the database.
  reserveAuctionFee(entry: AuctionEntry, network: string, expected: number, fee: number): void {
    this.db
      .transaction(() => {
        if (
          !Number.isSafeInteger(fee) ||
          fee < 100 ||
          !Number.isSafeInteger(expected + fee) ||
          this.auctionSpent(entry, network) !== expected
        )
          throw new FeeLimitError('Invalid or outdated auction fee reservation');
        this.db
          .prepare('INSERT OR REPLACE INTO liquidation_fees (id, spent) VALUES (?, ?)')
          .run(network + ':' + auctionKey(entry), expected + fee);
      })
      .immediate();
  }

  savePendingFill(attempt: PendingFill, expectedSpent?: number): void {
    this.db
      .transaction(() => {
        if (attempt.reservedFee !== undefined) {
          if (expectedSpent === undefined) throw new FeeLimitError('Missing auction fee budget');
          this.reserveAuctionFee(
            attempt.entry,
            attempt.network,
            expectedSpent,
            attempt.reservedFee
          );
        }
        // Roll back the debit too if another signed attempt is already pending.
        this.db
          .prepare('INSERT INTO pending_liquidations (id, tx_hash, payload) VALUES (?, ?, ?)')
          .run(auctionKey(attempt.entry), attempt.hash, stringify(attempt));
      })
      .immediate();
  }

  getPendingFill(entry: AuctionEntry): PendingFill | undefined {
    const row = this.db
      .prepare('SELECT payload FROM pending_liquidations WHERE id = ?')
      .get(auctionKey(entry)) as { payload: string } | undefined;
    return row && parse<PendingFill>(row.payload);
  }

  pendingFillEntries(): AuctionEntry[] {
    const rows = this.db.prepare('SELECT payload FROM pending_liquidations').all() as {
      payload: string;
    }[];
    return rows.map((row) => parse<PendingFill>(row.payload).entry);
  }

  resolveFill(
    hash: string,
    charged: bigint | 'not-included' | undefined,
    fill?: FilledAuctionEntry
  ): boolean {
    return this.db.transaction(() => {
      const row = this.db
        .prepare('DELETE FROM pending_liquidations WHERE tx_hash = ? RETURNING payload')
        .get(hash) as { payload: string } | undefined;
      if (!row) return false;
      const { reservedFee, network, entry, claim } = parse<PendingFill>(row.payload);
      // An included failure also pays fees. Keep the full reservation on malformed
      // or missing fee data. Only a verified miss frees the entire reservation.
      if (reservedFee !== undefined) {
        const actual =
          charged === 'not-included'
            ? 0
            : typeof charged === 'bigint' && charged >= 100n && charged <= BigInt(reservedFee)
              ? Number(charged)
              : reservedFee;
        this.db
          .prepare('UPDATE liquidation_fees SET spent = spent - ? WHERE id = ?')
          .run(reservedFee - actual, network + ':' + auctionKey(entry));
      }
      if (fill) {
        this.setFilledAuctionEntry(fill);
        if (claim) this.setPendingClaimEntry(claim);
      }
      return true;
    })();
  }

  //********** Pending Atomic Claim Table **********//

  setPendingClaimEntry(entry: PendingClaimEntry): RunResult {
    try {
      return this.db
        .prepare(
          'INSERT OR REPLACE INTO pending_claims (id, filler_address, pool_id, auction_type, assets) VALUES (?, ?, ?, ?, ?)'
        )
        .run(
          entry.id,
          entry.filler_address,
          entry.pool_id,
          entry.auction_type,
          stringify(entry.assets)
        );
    } catch (error: any) {
      logger.error(`Error setting pending claim entry: ${error}`);
      throw error;
    }
  }

  deletePendingClaimEntry(id: string): RunResult {
    try {
      return this.db.prepare('DELETE FROM pending_claims WHERE id = ?').run(id);
    } catch (error: any) {
      logger.error(`Error deleting pending claim entry: ${error}`);
      throw error;
    }
  }

  getAllPendingClaimEntries(): PendingClaimEntry[] {
    try {
      const entries = this.db.prepare('SELECT * FROM pending_claims').all() as Array<{
        id: string;
        filler_address: string;
        pool_id: string;
        auction_type: number;
        assets: string;
      }>;
      return entries.map((entry) => ({
        id: entry.id,
        filler_address: entry.filler_address,
        pool_id: entry.pool_id,
        auction_type: entry.auction_type,
        assets: parse<string[]>(entry.assets),
      }));
    } catch (error: any) {
      logger.error(`Error getting pending claim entries: ${error}`);
      throw error;
    }
  }
}
