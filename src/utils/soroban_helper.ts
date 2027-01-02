import {
  Auction,
  AuctionData,
  AuctionType,
  ContractErrorType,
  Network,
  parseError,
  Pool,
  PoolContract,
  PoolContractV2,
  PoolOracle,
  PoolUser,
  PositionsEstimate,
} from '@blnt-protocol/blnt-sdk';
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  nativeToScVal,
  Operation,
  rpc,
  scValToNative,
  Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { Buffer } from 'node:buffer';
import { FeeBudget, FeeLimitError, inclusionBid } from '../auction_fees.js';
import { MissedLedger, RequoteAuction } from '../liquidation_settlement.js';
import { APP_CONFIG } from './config.js';
import { bindTransactionToNextLedger, PrepareAuthForLedger } from './ledger_auth.js';
import { logger } from './logger.js';
import {
  activeRpcURL,
  readLedgerEntries,
  reportRpcFailure,
  rpcOptions,
  trackRpcRequest,
} from './rpc_source.js';
import { loadPoolUserV3, loadPoolV3 } from './pool_v3.js';

export interface PoolUserEst {
  estimate: PositionsEstimate;
  user: PoolUser;
}

export interface ErrorTimeout {
  timeout: number;
  error: any;
}

export interface SubmitTransactionOptions {
  feeBudget?: FeeBudget;
  prepareAuthForLedger?: PrepareAuthForLedger;
  // Persist a single-ledger attempt before it can reach the network.
  beforeSend?: (hash: string, ledger: number, fee: number) => void;
  // Refresh the auction and return the spendable fee balance in stroops.
  revalidate?: (simulationLedger: number) => Promise<number>;
  beforeRestore?: (fee: number) => void;
  // Replan once, and only after an unsuccessful simulation (before signing).
  retrySimulation?: (error: ContractErrorType, ledger: number) => Promise<string | undefined>;
}

const I128_MAX = 2n ** 127n - 1n;

export class SorobanHelper {
  readonly network: Readonly<Network>;
  feeLevel: 'high' | 'medium';
  // An observation must never populate a signing helper's caches.
  private readonly tierTokenCache = new Map<string, string[]>();
  private readonly cometTokenCache = new Map<string, string[]>();
  private pool_cache: Map<string, Pool>;
  // cache for pool users keyed by 'poolId + userId'
  private user_cache: Map<string, PoolUser>;
  private oracle_cache: Map<string, PoolOracle>;

  // Only explicitly read-only helpers follow the collector's RPC selection.
  static forObservation(): SorobanHelper {
    return new SorobanHelper('medium', 'observation');
  }

  constructor(
    feeLevel: 'high' | 'medium' = 'medium',
    private readonly role: 'primary' | 'observation' = 'primary'
  ) {
    this.network = {
      rpc: role === 'primary' ? APP_CONFIG.rpcURL : activeRpcURL(),
      passphrase: APP_CONFIG.networkPassphrase,
      opts: rpcOptions,
    };
    this.feeLevel = feeLevel;
    this.pool_cache = new Map();
    this.user_cache = new Map();
    this.oracle_cache = new Map();
  }

  setFeeLevel(feeLevel: 'high' | 'medium') {
    this.feeLevel = feeLevel;
  }

  private requirePrimary(): void {
    if (
      this.role !== 'primary' ||
      this.network.rpc !== APP_CONFIG.rpcURL ||
      this.network.passphrase !== APP_CONFIG.networkPassphrase
    ) {
      throw new Error('Signing and receipt checks require the configured primary RPC');
    }
  }

  private signingServer(): rpc.Server {
    this.requirePrimary();
    return new rpc.Server(APP_CONFIG.rpcURL, rpcOptions);
  }

  async verifySigningNetwork(): Promise<void> {
    const network = await this.signingServer().getNetwork();
    if (network.passphrase !== APP_CONFIG.networkPassphrase)
      throw new Error('Primary signing RPC network mismatch');
  }

  // Check the actual envelope fee, including Soroban resources, at the only
  // signing site. Callers may impose a lower limit but cannot raise the cap.
  private signWithinLimit(
    tx: Transaction,
    keypair: Keypair,
    remaining = APP_CONFIG.maxTransactionFee
  ): void {
    this.requirePrimary();
    const limit = Math.min(remaining, APP_CONFIG.maxTransactionFee);
    const fee = Number(tx.fee);
    if (
      !Number.isSafeInteger(limit) ||
      !Number.isSafeInteger(fee) ||
      fee < Number(BASE_FEE) ||
      fee > limit
    ) {
      throw new FeeLimitError(
        `Transaction fee ${tx.fee} outside signing limit of ${limit} stroops`
      );
    }
    tx.sign(keypair);
  }

  private rpcRequest<T>(request: Promise<T>): Promise<T> {
    return trackRpcRequest(this.network.rpc, request);
  }

  async loadLatestLedger(): Promise<number> {
    try {
      let stellarRpc = new rpc.Server(this.network.rpc, this.network.opts);
      let ledger = await this.rpcRequest(stellarRpc.getLatestLedger());
      return ledger.sequence;
    } catch (e) {
      logger.error(`Error loading latest ledger: ${e}`);
      throw e;
    }
  }

  async loadPool(poolId: string): Promise<Pool> {
    let cachedPool = this.pool_cache.get(poolId);
    try {
      if (cachedPool) {
        return cachedPool;
      }
      let pool: Pool = await loadPoolV3(this.network, poolId);
      this.pool_cache.set(poolId, pool);
      return pool;
    } catch (e: any) {
      logger.error(`Error loading ${poolId} pool:  ${e}`);
      throw e;
    }
  }

  async loadUser(poolId: string, userId: string): Promise<PoolUser> {
    let cachedUser = this.user_cache.get(poolId + userId);
    try {
      if (cachedUser) {
        return cachedUser;
      }
      const user = await loadPoolUserV3(this.network, poolId, userId);

      this.user_cache.set(poolId + userId, user);
      return user;
    } catch (e: any) {
      logger.error(`Error loading user: ${userId} in pool: ${poolId} Error: ${e}`);
      throw e;
    }
  }

  async loadPoolOracle(poolId: string): Promise<PoolOracle> {
    let cachedOracle = this.oracle_cache.get(poolId);
    try {
      if (cachedOracle) {
        return cachedOracle;
      }
      const pool = await this.loadPool(poolId);
      const oracle = await this.rpcRequest(pool.loadOracle());
      this.oracle_cache.set(poolId, oracle);
      return oracle;
    } catch (e: any) {
      logger.error(`Error loading pool oracle for pool: ${poolId} Error: ${e}`);
      throw e;
    }
  }

  async loadUserPositionEstimate(poolId: string, userId: string): Promise<PoolUserEst> {
    try {
      const pool = await this.loadPool(poolId);
      const user = await this.loadUser(poolId, userId);
      const poolOracle = await this.loadPoolOracle(poolId);
      return { estimate: PositionsEstimate.build(pool, poolOracle, user.positions), user };
    } catch (e) {
      logger.error(
        `Error loading user position estimate for user: ${userId} in pool: ${poolId} Error: ${e}`
      );
      throw e;
    }
  }

  async loadAuction(
    poolId: string,
    userId: string,
    auctionType: number,
    simulationLedger?: number
  ): Promise<Auction | undefined> {
    return (await this.loadAuctionSnapshot(poolId, userId, auctionType, simulationLedger)).auction;
  }

  /** Return the auction and the primary ledger that supplied it in a single read. */
  async loadAuctionSnapshot(
    poolId: string,
    userId: string,
    auctionType: number,
    simulationLedger?: number
  ): Promise<{ ledger: number; auction?: Auction }> {
    const checkLedger = (ledger: number) => {
      if (!Number.isSafeInteger(ledger) || ledger <= 0 || ledger >= 0xffffffff)
        throw new Error('Invalid auction ledger');
      if (simulationLedger !== undefined && ledger !== simulationLedger) throw new RequoteAuction();
    };
    try {
      // Protocol-fee auctions use the same public Auction key as liquidations.
      // A missing type-3 key traps in get_auction instead of returning BadRequest.
      if (auctionType === AuctionType.Liquidation || auctionType === AuctionType.ProtocolFee) {
        const key = AuctionData.ledgerKey(poolId, { auct_type: auctionType, user: userId });
        const { latestLedger: ledger, entries } = await readLedgerEntries(this.network, key);
        checkLedger(ledger);
        if (entries.length === 0) return { ledger };
        const data = AuctionData.fromLedgerEntryData(entries[0].val);
        return { ledger, auction: new Auction(userId, auctionType, data) };
      }

      // Interest and bad-debt auctions are stored under private tier keys.
      const result = await this.simCall(poolId, 'get_auction', [
        nativeToScVal(auctionType, { type: 'u32' }),
        nativeToScVal(userId, { type: 'address' }),
      ]);
      const ledger = result.latestLedger;
      checkLedger(ledger);
      if (rpc.Api.isSimulationSuccess(result) && result.result?.retval) {
        const data = PoolContract.parsers.getAuction(result.result.retval.toXDR('base64'));
        return { ledger, auction: new Auction(userId, auctionType, data) };
      }
      if (rpc.Api.isSimulationError(result)) {
        const error = parseError(result);
        if (error.type === ContractErrorType.PoolBadRequest) return { ledger };
        throw error;
      }
      throw new Error('Unknown simulation result for get_auction');
    } catch (e) {
      if (e instanceof RequoteAuction) throw e;
      logger.error(`Error loading auction for user: ${userId} in pool: ${poolId} Error: ${e}`);
      throw e;
    }
  }

  /**
   * Simulate creating an auction
   * @returns The auction data that would be created, or undefined if the pool would reject the auction
   */
  async simNewAuction(
    poolId: string,
    auctionType: number,
    user: string,
    bid: string[],
    lot: string[],
    percent: number
  ): Promise<AuctionData | undefined> {
    const op = new PoolContractV2(poolId).newAuction({
      user,
      auction_type: auctionType,
      percent,
      bid,
      lot,
    });
    const result = await this.simOperation(xdr.Operation.fromXDR(op, 'base64'));
    if (rpc.Api.isSimulationSuccess(result) && result.result?.retval) {
      return PoolContract.parsers.getAuction(result.result.retval.toXDR('base64'));
    } else if (rpc.Api.isSimulationError(result)) {
      // log the raw contract error, as the sdk does not know v3 error codes
      const contractError = result.error.match(/Error\(Contract, #\d+\)/)?.[0];
      logger.info(
        `Simulated new auction failed for pool ${poolId}, type ${auctionType}: ${contractError ?? ContractErrorType[parseError(result).type]}`
      );
    }
    return undefined;
  }

  /**
   * Load the token for each backstop tier of a pool, in waterfall order. A pool's tiers are immutable,
   * so results are cached.
   */
  async loadBackstopTierTokens(poolId: string): Promise<string[]> {
    const cached = this.tierTokenCache.get(poolId);
    if (cached !== undefined) {
      return cached;
    }
    const result = await this.simCall(APP_CONFIG.backstopAddress, 'pool_data', [
      nativeToScVal(poolId, { type: 'address' }),
    ]);
    if (rpc.Api.isSimulationSuccess(result) && result.result?.retval) {
      const poolData = scValToNative(result.result.retval);
      const tokens: string[] = poolData.tiers.map((tier: { token: string }) => tier.token);
      this.tierTokenCache.set(poolId, tokens);
      return tokens;
    }
    throw new Error(`Failed to load backstop tiers for pool: ${poolId}`);
  }

  /**
   * Load the underlying tokens of a Comet LP. Results are cached.
   */
  async loadCometTokens(cometId: string): Promise<string[]> {
    const cached = this.cometTokenCache.get(cometId);
    if (cached !== undefined) {
      return cached;
    }
    const result = await this.simCall(cometId, 'get_tokens', []);
    if (rpc.Api.isSimulationSuccess(result) && result.result?.retval) {
      const tokens: string[] = scValToNative(result.result.retval);
      this.cometTokenCache.set(cometId, tokens);
      return tokens;
    }
    throw new Error(`Failed to load comet tokens for: ${cometId}`);
  }

  /**
   * Fetch the amount of "tokenIn" required to mint "lpTokens" from a Comet LP via a single sided deposit
   * @returns The amount of "tokenIn" required, or undefined if the simulation failed
   */
  async simCometDepositTokenIn(
    cometId: string,
    tokenIn: string,
    lpTokens: bigint
  ): Promise<bigint | undefined> {
    // the comet itself holds the underlying tokens, so it can be used as the depositor
    return this.simCometCall(cometId, 'dep_lp_tokn_amt_out_get_tokn_in', [
      nativeToScVal(tokenIn, { type: 'address' }),
      nativeToScVal(lpTokens, { type: 'i128' }),
      nativeToScVal(I128_MAX, { type: 'i128' }),
      nativeToScVal(cometId, { type: 'address' }),
    ]);
  }

  /** Fetch the exact amount of tokenIn required for an exact-output Comet swap. */
  async simCometSwapTokenIn(
    cometId: string,
    tokenIn: string,
    tokenOut: string,
    tokenAmountOut: bigint
  ): Promise<bigint | undefined> {
    try {
      const result = await this.simCall(cometId, 'swap_exact_amount_out', [
        nativeToScVal(tokenIn, { type: 'address' }),
        nativeToScVal(I128_MAX, { type: 'i128' }),
        nativeToScVal(tokenOut, { type: 'address' }),
        nativeToScVal(tokenAmountOut, { type: 'i128' }),
        nativeToScVal(I128_MAX, { type: 'i128' }),
        nativeToScVal(cometId, { type: 'address' }),
      ]);
      if (rpc.Api.isSimulationSuccess(result) && result.result?.retval) {
        const value = scValToNative(result.result.retval);
        return Array.isArray(value) ? value[0] : undefined;
      }
      if (rpc.Api.isSimulationError(result)) {
        logger.error(`Simulation failed for Comet exact-output swap ${cometId}`, result.error);
      }
      return undefined;
    } catch (e) {
      logger.error(`Error simulating Comet exact-output swap ${cometId}: ${e}`);
      return undefined;
    }
  }

  /**
   * Fetch the amount of "tokenOut" received by burning "lpTokens" of a Comet LP via a single sided withdrawal
   * @param holder - An address that holds at least "lpTokens", used for the simulation
   * @returns The amount of "tokenOut" received, or undefined if the simulation failed
   */
  async simCometWithdrawTokenOut(
    cometId: string,
    tokenOut: string,
    lpTokens: bigint,
    holder: string
  ): Promise<bigint | undefined> {
    return this.simCometCall(cometId, 'wdr_tokn_amt_in_get_lp_tokns_out', [
      nativeToScVal(tokenOut, { type: 'address' }),
      nativeToScVal(lpTokens, { type: 'i128' }),
      nativeToScVal(0, { type: 'i128' }),
      nativeToScVal(holder, { type: 'address' }),
    ]);
  }

  private async simCometCall(
    cometId: string,
    method: string,
    args: xdr.ScVal[]
  ): Promise<bigint | undefined> {
    try {
      const result = await this.simCall(cometId, method, args);
      if (rpc.Api.isSimulationSuccess(result) && result.result?.retval) {
        return scValToNative(result.result.retval);
      } else if (rpc.Api.isSimulationError(result)) {
        logger.error(`Simulation failed for comet ${cometId} ${method}`, result?.error);
      }
      return undefined;
    } catch (e) {
      logger.error(`Error simulating comet ${cometId} ${method}: ${e}`);
      return undefined;
    }
  }

  private async simCall(
    contractId: string,
    method: string,
    args: xdr.ScVal[]
  ): Promise<rpc.Api.SimulateTransactionResponse> {
    return this.simOperation(new Contract(contractId).call(method, ...args));
  }

  /** Simulate a read-only contract call and return its value. */
  async simContractCall(
    contractId: string,
    method: string,
    args: xdr.ScVal[]
  ): Promise<xdr.ScVal | undefined> {
    const result = await this.simCall(contractId, method, args);
    if (rpc.Api.isSimulationSuccess(result) && result.result?.retval) {
      return result.result.retval;
    }
    return undefined;
  }

  private async simOperation(op: xdr.Operation): Promise<rpc.Api.SimulateTransactionResponse> {
    let account = new Account(Keypair.random().publicKey(), '123');
    let tx = new TransactionBuilder(account, {
      networkPassphrase: this.network.passphrase,
      fee: BASE_FEE,
      timebounds: { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 5 * 60 * 1000 },
    })
      .addOperation(op)
      .build();
    let stellarRpc = new rpc.Server(this.network.rpc, this.network.opts);
    return this.rpcRequest(stellarRpc.simulateTransaction(tx));
  }

  /**
   * @dev WARNING: If loading balances for the filler, use `getFillerAvailableBalances` instead.
   */
  async loadBalances(userId: string, tokens: string[]): Promise<Map<string, bigint>> {
    try {
      let balances = new Map<string, bigint>();

      // break tokens array into chunks of at most 5 tokens
      let concurrency_limit = 5;
      let promise_chunks: string[][] = [];
      for (let i = 0; i < tokens.length; i += concurrency_limit) {
        promise_chunks.push(tokens.slice(i, i + concurrency_limit));
      }

      // fetch each chunk of token balances concurrently
      for (const chunk of promise_chunks) {
        const chunkResults = await Promise.all(
          chunk.map((token) => this.simBalance(token, userId))
        );
        chunk.forEach((token, index) => {
          balances.set(token, chunkResults[index]);
        });
      }
      return balances;
    } catch (e) {
      logger.error(`Error loading balances: ${e}`);
      throw e;
    }
  }

  async loadAllowance(
    tokenId: string,
    from: string,
    spender: string
  ): Promise<{ expiration_ledger: number; amount: bigint }> {
    try {
      const res: xdr.ScVal[] = [
        xdr.ScVal.scvSymbol('Allowance'),
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('from'),
            val: Address.fromString(from).toScVal(),
          }),
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('spender'),
            val: Address.fromString(spender).toScVal(),
          }),
        ]),
      ];
      const ledgerKey = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: Address.fromString(tokenId).toScAddress(),
          key: xdr.ScVal.scvVec(res),
          durability: xdr.ContractDataDurability.temporary,
        })
      );
      const ledgerData = await readLedgerEntries(this.network, ledgerKey);

      if (ledgerData.entries.length !== 1) {
        return {
          expiration_ledger: 0,
          amount: 0n,
        };
      }
      let allowance = scValToNative(
        xdr.expectUnionVariant(ledgerData.entries[0].val, 'contractData').contractData.val
      );

      // Stellar asset contracts (e.g. USDC, XLM) store the expiration as `live_until_ledger`, while
      // some token contracts use `expiration_ledger`
      const expirationLedger = allowance?.live_until_ledger ?? allowance?.expiration_ledger;
      if (expirationLedger === undefined || allowance.amount === undefined) {
        throw new Error('Invalid allowance data');
      }

      return { expiration_ledger: expirationLedger, amount: allowance.amount };
    } catch (e) {
      logger.error(
        `Error loading allowance expiration for tokenId: ${tokenId}\n` +
          `from: ${from}\n` +
          `spender: ${spender}\n` +
          `Error: ${e}`
      );
      throw e;
    }
  }

  async simBalance(tokenId: string, userId: string): Promise<bigint> {
    try {
      let contract = new Contract(tokenId);
      let op = contract.call('balance', ...[nativeToScVal(userId, { type: 'address' })]);
      let account = new Account(Keypair.random().publicKey(), '123');
      let tx = new TransactionBuilder(account, {
        networkPassphrase: this.network.passphrase,
        fee: BASE_FEE,
        timebounds: { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 5 * 60 * 1000 },
      })
        .addOperation(op)
        .build();
      let stellarRpc = new rpc.Server(this.network.rpc, this.network.opts);

      let result = await this.rpcRequest(stellarRpc.simulateTransaction(tx));
      if (rpc.Api.isSimulationSuccess(result) && result.result?.retval) {
        return scValToNative(result.result.retval);
      } else {
        return 0n;
      }
    } catch (e) {
      logger.error(`Error fetching balance: ${e}`);
      return 0n;
    }
  }

  async submitTransaction<T>(
    operation: string,
    keypair: Keypair,
    options?: SubmitTransactionOptions
  ): Promise<rpc.Api.GetSuccessfulTransactionResponse & { txHash: string }> {
    const stellarRpc = this.signingServer();
    const cap = APP_CONFIG.maxTransactionFee;
    let budget = options?.feeBudget;
    if (!budget) {
      const { sorobanInclusionFee } = await this.rpcRequest(stellarRpc.getFeeStats());
      const inclusion =
        this.feeLevel === 'high'
          ? Math.max(Number(sorobanInclusionFee.p90), APP_CONFIG.highBaseFee ?? 10000)
          : Math.max(Number(sorobanInclusionFee.p70), APP_CONFIG.baseFee ?? 5000);
      if (inclusion > cap) throw new FeeLimitError('RPC inclusion fee exceeds transaction cap');
      budget = { inclusion, remaining: cap };
    }
    budget = { ...budget, remaining: Math.min(cap, budget.remaining) };
    const minimum = budget.minInclusionFee ?? Number(BASE_FEE);
    if (
      !Number.isSafeInteger(budget.inclusion) ||
      !Number.isSafeInteger(minimum) ||
      minimum < Number(BASE_FEE) ||
      !Number.isSafeInteger(budget.remaining)
    ) {
      throw new FeeLimitError('Invalid inclusion fee or remaining transaction budget');
    }
    const inclusion = inclusionBid(budget, 0);
    let account = await this.rpcRequest(stellarRpc.getAccount(keypair.publicKey()));

    let tx = new TransactionBuilder(account, {
      networkPassphrase: this.network.passphrase,
      fee: inclusion.toString(),
      timebounds: { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 5 * 60 * 1000 },
    })
      .addOperation(xdr.Operation.fromXDR(operation, 'base64'))
      .build();

    logger.info(
      `Attempting to simulate and submit transaction ${Buffer.from(tx.hash()).toString('hex')}: ${tx.toXDR()}`
    );
    let simResult = await this.rpcRequest(stellarRpc.simulateTransaction(tx));

    if (rpc.Api.isSimulationRestore(simResult)) {
      logger.info('Simulation ran into expired entries. Attempting to restore.');
      account = await this.rpcRequest(stellarRpc.getAccount(keypair.publicKey()));
      // TransactionBuilder adds the resource fee from the preamble itself.
      const restoreFee = Math.min(inclusion, 1000);
      const restore_tx = new TransactionBuilder(account, { fee: restoreFee.toString() })
        .setNetworkPassphrase(this.network.passphrase)
        .setTimeout(0)
        .setSorobanData(simResult.restorePreamble.transactionData.build())
        .addOperation(Operation.restoreFootprint({}))
        .build();
      if (options?.revalidate)
        budget.remaining = Math.min(
          budget.remaining,
          await options.revalidate(simResult.latestLedger)
        );
      const cost = Number(restore_tx.fee);
      const afterRestore = {
        ...budget,
        remaining: budget.remaining - cost,
        profit: budget.profit && { ...budget.profit, available: budget.profit.available - cost },
      };
      // The restore simulation already estimates resources for the fill. Check
      // that both fit before spending anything on the separate restore.
      inclusionBid(afterRestore, Number(simResult.transactionData.build().resourceFee));
      this.signWithinLimit(restore_tx, keypair, budget.remaining - minimum);
      options?.beforeRestore?.(cost);
      budget = afterRestore;
      let restore_result = await this.sendTransaction(restore_tx);
      logger.info(`Successfully restored. Tx Hash: ${restore_result.txHash}`);
      account = await this.rpcRequest(stellarRpc.getAccount(keypair.publicKey()));
      tx = new TransactionBuilder(account, {
        networkPassphrase: this.network.passphrase,
        fee: inclusionBid(budget, 0).toString(),
        timebounds: { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 5 * 60 * 1000 },
      })
        .addOperation(xdr.Operation.fromXDR(operation, 'base64'))
        .build();
      simResult = await this.rpcRequest(stellarRpc.simulateTransaction(tx));
      // The SDK also classifies a restore preamble as a successful simulation.
      // Never sign a fill that still depends on a second restoration.
      if (rpc.Api.isSimulationRestore(simResult))
        throw new FeeLimitError('Simulation still requires restoration after the budgeted restore');
    }

    if (rpc.Api.isSimulationSuccess(simResult)) {
      if (options?.revalidate)
        budget.remaining = Math.min(
          budget.remaining,
          await options.revalidate(simResult.latestLedger)
        );
      const resource = Number(simResult.transactionData.build().resourceFee);
      const bid = inclusionBid(budget, resource);
      if (bid.toString() !== tx.fee)
        tx = TransactionBuilder.cloneFrom(tx, { fee: bid.toString() }).build();
      logger.info(
        `Transaction fee in stroops: inclusion ${bid}, resources ${resource}, remaining cap ${budget.remaining}`
      );
      if (options?.prepareAuthForLedger) {
        tx = bindTransactionToNextLedger(
          tx,
          simResult.latestLedger,
          simResult.result?.auth ?? [],
          options.prepareAuthForLedger
        );
      }
      const assembledTx = rpc.assembleTransaction(tx, simResult).build();
      if (Number(assembledTx.fee) !== bid + resource)
        throw new FeeLimitError('Assembled transaction fee differs from simulation');
      this.signWithinLimit(assembledTx, keypair, budget.remaining);
      if (options?.beforeSend) {
        const bounds = assembledTx.ledgerBounds;
        if (
          !bounds ||
          bounds.minLedger !== simResult.latestLedger + 1 ||
          bounds.maxLedger !== bounds.minLedger + 1
        ) {
          throw new Error('Expected single-ledger fill bounds');
        }
        options.beforeSend(
          Buffer.from(assembledTx.hash()).toString('hex'),
          bounds.minLedger,
          Number(assembledTx.fee)
        );
      }
      return await this.sendTransaction(assembledTx, !!options?.beforeSend);
    } else {
      const error = parseError(simResult);
      const replacement = await options?.retrySimulation?.(error.type, simResult.latestLedger);
      if (replacement) {
        return this.submitTransaction(replacement, keypair, {
          ...options,
          feeBudget: budget,
          retrySimulation: undefined,
        });
      }
      logger.error(`Tx failed to simulate: ${ContractErrorType[error.type]}`);
      throw error;
    }
  }

  /**
   * Submit a classic (non-Soroban) operation, such as a path payment
   * @param operation - The operation to submit
   * @param keypair - The keypair of the source account
   */
  async submitClassicTransaction(
    operation: xdr.Operation,
    keypair: Keypair
  ): Promise<rpc.Api.GetSuccessfulTransactionResponse & { txHash: string }> {
    const stellarRpc = this.signingServer();
    const fee =
      this.feeLevel === 'high'
        ? (APP_CONFIG.highBaseFee ?? 10000).toString()
        : (APP_CONFIG.baseFee ?? 5000).toString();
    const account = await this.rpcRequest(stellarRpc.getAccount(keypair.publicKey()));
    const tx = new TransactionBuilder(account, {
      networkPassphrase: this.network.passphrase,
      fee: fee,
      timebounds: { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 5 * 60 },
    })
      .addOperation(operation)
      .build();
    this.signWithinLimit(tx, keypair);
    logger.info(
      `Submitting classic transaction ${Buffer.from(tx.hash()).toString('hex')}: ${tx.toXDR()}`
    );
    return await this.sendTransaction(tx);
  }

  async lookupTransaction(hash: string, target: number): Promise<rpc.Api.GetTransactionResponse> {
    const result = await this.rpcRequest(this.signingServer().getTransaction(hash));
    if (result.status === 'NOT_FOUND' && result.oldestLedger > target)
      reportRpcFailure(this.network.rpc);
    return result;
  }

  private async sendTransaction(
    transaction: Transaction,
    tracked = false
  ): Promise<rpc.Api.GetSuccessfulTransactionResponse & { txHash: string }> {
    logger.info(`Submitting transaction: ${Buffer.from(transaction.hash()).toString('hex')}`);
    const stellarRpc = this.signingServer();
    let txResponse = await this.rpcRequest(stellarRpc.sendTransaction(transaction));
    if (!tracked && txResponse.status === 'TRY_AGAIN_LATER') {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      txResponse = await this.rpcRequest(stellarRpc.sendTransaction(transaction));
    }
    let submitStartTime = Date.now();

    const hash = Buffer.from(transaction.hash()).toString('hex');
    if (tracked && txResponse.hash !== hash)
      throw new Error('RPC returned a different transaction hash');
    if (txResponse.status !== 'PENDING' && !(tracked && txResponse.status === 'DUPLICATE')) {
      if (tracked) logger.warn(`Fill submission status ${txResponse.status}: ${hash}`);
      const error = parseError(txResponse);
      logger.error(
        `Transaction failed to send: Tx Hash: ${txResponse.hash} Error Result XDR: ${txResponse.errorResult?.toXDR('base64')} Parsed Error: ${ContractErrorType[error.type]}`
      );
      throw error;
    }
    let get_tx_response = await this.rpcRequest(stellarRpc.getTransaction(txResponse.hash));
    while (get_tx_response.status === 'NOT_FOUND' && Date.now() - submitStartTime < 12000) {
      if (tracked && get_tx_response.latestLedger >= transaction.ledgerBounds!.minLedger) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
      get_tx_response = await this.rpcRequest(stellarRpc.getTransaction(txResponse.hash));
    }

    if (tracked && get_tx_response.txHash !== hash)
      throw new Error('RPC returned a different receipt');
    if (get_tx_response.status === 'NOT_FOUND') {
      if (tracked && get_tx_response.latestLedger >= transaction.ledgerBounds!.minLedger)
        throw new MissedLedger(get_tx_response);
      logger.error(`Transaction not found: ${txResponse.hash}`);
      throw new Error('Transaction not found');
    }

    if (get_tx_response.status !== 'SUCCESS') {
      const error = parseError(get_tx_response);
      logger.error(
        `Tx Failed: ${ContractErrorType[error.type]}, Error Result XDR: ${get_tx_response.resultXdr.toXDR('base64')}`
      );

      throw error;
    }
    logger.info(
      'Transaction successfully submitted: ' +
        `Ledger: ${get_tx_response.ledger}\n` +
        `Transaction Result XDR: ${get_tx_response.resultXdr.toXDR('base64')}\n` +
        `Tx Hash: ${txResponse.hash}`
    );
    return { ...get_tx_response, txHash: txResponse.hash };
  }
}
