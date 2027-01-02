# Auctioneer Bot

The auctioneer bot monitors BLNT V3 pools, creates and fills user liquidation, bad debt and interest auctions, and can fill protocol-fee auctions with the [atomic auction filler](#using-the-atomic-auction-filler).

The BLNT v3 contracts are derived from Blend v2. For background on pools and auctions, see [the Blend docs](https://docs.blend.capital/tech-docs/core-contracts/lending-pool) and the [BLNT v3 contract specification](https://github.com/BLNT-Protocol/blnt-contracts-v3/blob/main/docs/V3_SYSTEM_SPEC.md).

## Safety

This software is made available under the MIT License, which disclaims all warranties in relation to the project and which limits the liability of those that contribute and maintain the project, including Script3. You acknowledge that you are solely responsible for any use of this software and you assume all risks associated with any such use.

## Getting Started

It is recommended to run the auctioneer bot as a docker container. Build the image with:

```bash
npm ci
npm run build
docker build -t auctioneer-bot:blnt-v3 .
```

Prebuilt images (amd64 and arm64) are published to `ghcr.io/blnt-protocol/auctioneer-bot` by the Publish Docker workflow: `:dev` tracks `main`, and version tags `vX.Y.Z` publish `:X.Y.Z`, `:X.Y` and `:latest`.

To run the container, you will need to mount a directory from the host to `/app/data` on the container. The directory must contain a config file named `config.json` at its root. Please see [Configuration](#configuration) for details on the configuration file.

The container will create a sqlite3 database that tracks bot activity and log files in the mounted directory.

Use the following command to run the container:

```bash
docker run --restart always -d -v /path/on/host:/app/data auctioneer-bot:blnt-v3
```

The auctioneer bot requires access to a Soroban RPC server, and is fairly chatty. We recommend running an Soroban RPC server on the same host to avoid issues with rate limiting / usage. Please see the Stellar documentation for running a [Soroban RPC](https://developers.stellar.org/docs/data/rpc). We recommend running the [Soroban RPC as a docker container](https://developers.stellar.org/docs/data/rpc/admin-guide#docker-image). The Auctioneer bot itself is not very resource intensive, and should work fine alongside an RPC with the suggested hardware requirements for the Soroban RPC server.

The auctioneer bot also (optionally) uses Horizon to fetch prices from the DEX. If you use this, the bot keeps usage low (up to 1 request a minute per asset), so using a public Horizon endpoint should be OK. However, it is recommended to use a Horizon hosting solution to ensure uptime (e.g. Blockdaemon or Quicknode).

Auctions filled by the bot will have an entry populated in the `filled_auctions` table of the DB, with the bots estimated profit on the trade included.

## Important Info

This bot does not automatically unwind all positions it bids on. It is recommended to manually adjust your positions as necessary as auctions get filled.

Certain auctions cause your filler to take on liabilities, and if these assets are not cleared in a timely manner, could result in the filler also getting liquidated.

### Using the atomic auction filler

The [blnt-interest-auction-filler contract](https://github.com/BLNT-Protocol/blnt-interest-auction-filler) lets an operator fund interest (type 2) and protocol-fee (type 3) bids from USDC. The bot calls `fill_interest` or `fill_protocol_fee` for you. Liquidation and bad debt fills go directly to the pool.

1. Follow the [v1.0.0 deployment guide](https://github.com/BLNT-Protocol/blnt-interest-auction-filler/blob/v1.0.0/docs/DEPLOYMENT.md) in the contract repository. Use the **public** Stellar address of the bot's `fillerKeypair` as `BLNT_FILLER_OWNER`. Each operator deploys an instance from the shared WASM or verifies an existing one with `make mainnet-verify`. Keep the deployment record and signing secrets private.
2. In the contract repository, set `BLNT_FILLER_CONTRACT` to the verified instance ID (`C...`) and run the command below. Merge the five fields into the top level of the bot's `data/config.json`. Keep the existing configuration and confirm that `backstopAddress` and `usdcAddress` match the record's `backstop` and `usdc` bindings.

   ```sh
   jq '.contract | {
     auctionFillerAddress: .id,
     auctionFillerBlntAddress: .constructor_bindings.blnt,
     auctionFillerXlmAddress: .constructor_bindings.xlm,
     auctionFillerBlntUsdcAddress: .constructor_bindings.blnt_usdc,
     auctionFillerBlntXlmAddress: .constructor_bindings.blnt_xlm
   }' "deployments/mainnet-${BLNT_FILLER_CONTRACT}.json"
   ```

3. For each pool, include the desired tier tokens in `supportedBid` for interest auctions and the canonical BLNT address for protocol-fee auctions. Include the reserve assets you can receive in `supportedLot`. The owner needs a USDC balance, trustlines for classic assets it receives, and enough XLM for fees above the 50 XLM floor.
4. Restart the bot with the same data directory. Startup checks the owner, pool backstop and both Comet token pairs. The contract does not expose all constructor bindings, so keep the deployment record for verification.

#### Verify a fill and claim

Find the fill transaction hash in the bidder's `Successful bid on auction` log or the `filled_auctions` table. Check the successful helper invocation and reserve transfers to your instance in a Stellar explorer. Then find `Claimed atomic auction lot` in the bidder log. Verify that the second transaction calls `claim` on that instance and transfers the assets to the owner. One claim may collect the balance of several fills. Check the actual transfers, since a claim can also succeed with an empty balance.

With [competitive atomic fees](#competitive-atomic-fees), the claim ID ends in the original fill hash. The bot saves the claim with the signed attempt, then moves it to `pending_claims` when the fill is confirmed. An uncertain receipt keeps the attempt pending for lookup by hash. Keep the SQLite database across restarts so the bot can resume both steps.

### Backstop Tiers

Each pool has up to three backstop tiers, and interest auctions rotate between them. The bid for an interest auction is the token of the selected tier: USDC, XLM, or the canonical BLNT:USDC or BLNT:XLM Comet LP.

When `auctionFillerAddress` is configured, the filler account only needs USDC inventory for bids. The helper acquires the exact execution-ledger bid amount through the canonical Comet V1.1 pools and fills the auction in the same transaction:

- **USDC** - used directly.
- **BLNT:USDC LP** - minted with an exact-output, single-sided USDC deposit.
- **XLM** - acquired through exact-output USDC-to-BLNT and BLNT-to-XLM swaps.
- **BLNT:XLM LP** - acquired through an exact-output USDC-to-BLNT swap followed by a single-sided BLNT deposit.
- **Protocol-fee BLNT** - acquired through an exact-output USDC-to-BLNT swap.

The helper caps USDC and intermediate BLNT input, returns unused input, and atomically rolls back every transfer, swap, LP mint, and fill if any step fails. Successful auction lots remain in the helper until its owner claims them. The bot automatically queues that claim.

Without `auctionFillerAddress`, interest auctions use the legacy non-atomic fallback: the bot may acquire XLM through the Stellar DEX, mint the required tier token, approve the backstop, and fill in separate transactions. Assets acquired by a failed or superseded fallback fill remain in the filler account for later use. Protocol-fee auctions require the atomic helper and are ignored when it is not configured. The filler keeps 50 XLM in reserve for fees and needs a trustline to the USDC asset.

### Auctions

- **Interest auctions** are created with an empty bid, letting the pool select the tier. The bot simulates the auction first, as the pool only includes the selected tier's share of the backstop credit in the lot. Lots can include up to 4 assets, and the backstop credit must be over `minInterestValue`.
- **Bad debt auctions** are created with an empty bid and lot, letting the pool select the debt and tier. Lots are the selected tier's token, and are valued as the USDC received by selling it.
- **User liquidation auctions** prefer the complete supported collateral lot when it fits the position limit. On a declining bid the bot budgets for the simulation ledger's higher debt when the filler has no existing debt in that asset. It waits through the transition to a zero bid and then omits repayments.
- **Protocol fee auctions** (auction type 3) are valued and filled when `auctionFillerAddress` is configured.

The tier tokens must be included in `supportedBid` to bid on interest auctions, and in `supportedLot` to bid on bad debt auctions. The bot logs each pool's tier tokens on startup. When the atomic filler is configured, all four canonical interest-tier assets and protocol-fee BLNT bids are acquired from USDC in the same transaction as the fill.

#### V3 liquidation settlement

The bot simulates the ordinary fill first. If a full liquidation returns `InternalReserveNotFound`, it can simulate one revised submission with temporary, non-collateral supplies and matching withdrawals. Each additional reserve must be enabled, supported on both sides, have at least six decimals and enough cap and wallet balance, and have no existing ordinary filler supply. The bot uses at most two base units per reserve and preserves the 50 XLM balance floor. Rounding can cost one base unit per reserve. All requests settle together.

The bot delays repeated contract errors for five ledgers, resuming earlier at the zero bid (age 400) or stale threshold (age 500). At age 500 it checks that the tracked liquidation still matches on chain and requests deletion. The deletion event schedules a fresh borrower health check.

#### Liquidation monitoring and recovery

The bidder samples open liquidations every five ledgers once the quoted fill is due. A high-priority alert fires after 20 ledgers without a change in the stored bid or lot. Partial fills restart this timer. Repricing and time-based scaling do not. Independent alerts fire when an auction is still open at ages 350, 400 and 500, even without a quote. Alerts include the pool, borrower and ledger boundaries. Monitoring continues while a job is queued or deferred. Alert history is local to the bidder process and resets on restart.

The bidder saves the transaction hash, target ledger and quote in SQLite before broadcasting a single-ledger liquidation fill. After an uncertain response it checks the hash on subsequent ledgers and on startup, even if the auction has closed. A confirmed success records the fill and queues the normal unwind. A failed transaction or a missing hash within the RPC server's history after the target ledger closes releases the attempt for fresh pricing. Logs distinguish submission and execution outcomes from the observed auction state. A closed auction alone does not establish who filled it.

Normal startup runs `db/setup_db.sh` and adds the `pending_liquidations` and `liquidation_fees` tables to existing databases. Keep the same database across restarts. If an alert reports that a transaction cannot be reconciled, check the transaction hash and target ledger against a provider with coverage and verify the configured network, pool and filler. The bot retains unresolved attempts and suppresses replacement bids for those auction instances. Recovery uses the original quote for value estimates. Unwind jobs still use the existing in-memory queue.

#### Ledger gaps and RPC failover

The collector checks the network passphrase when it first connects to each provider. It probes the latest ledger on all configured providers in parallel and chooses the highest eligible observation, preferring `rpcURL` on ties. A probe times out after 1.5 seconds. Most other RPC calls have a five-second timeout. Keep the host clock synchronized. The collector rejects heads more than 30 seconds from local time and heads behind the last confirmed ledger. If no head qualifies during operation, the collector alerts and pauses polling for events until a provider recovers.

With at least one URL in `fallbackRpcURLs`, **startup requires fresh responses from at least two providers** on the configured network. A single-provider configuration still needs only its primary. A backup can lead the higher of the last confirmed ledger and the second-highest fresh head by at most eight ledgers. Elapsed time never extends that limit for a backup. The trusted primary can also progress at one ledger per three elapsed seconds plus the eight-ledger margin when peers lag or go offline.

The bidder receives only ledgers reached by the primary or at least two providers. A lone backup cannot advance that position. A returning primary or two agreeing providers can resume below a provisional observation without waiting for the chain to catch up to it.

**Signing always uses `rpcURL`.** Use a primary you trust, such as a local node or an authenticated HTTPS endpoint. Startup also requires the primary to pass network and pool validation. The worker uses the primary for planning. Before bidding, the submitter reloads the auction, checks the auction instance and supported assets, and recalculates the fill on the primary. Account reads, fee estimates, simulation, submission and receipt checks stay on that endpoint. If the primary is unavailable, observation can continue but signing waits for the primary. Keep enough history on the primary to reconcile pending fills.

Use independent providers for the same network in `fallbackRpcURLs`. They can corroborate ledgers and supply liquidation monitoring data. The collector temporarily deprioritizes a provider for ten seconds after a reported bidder RPC failure. The bidder loads auction, pool and oracle data for scheduling on the primary. If primary pricing fails, it retains the stored schedule and retries on subsequent eligible ledgers. An unreliable backup may still cause misleading monitoring alerts.

**Pool events always come from `rpcURL`.** A new database requires a fresh primary ledger at startup and begins with that ledger or the confirmed ledger, whichever is earlier. The bidder receives the confirmed ledger before event collection. The collector processes events only through the ledger covered by both the confirmed head and the primary. With backups configured, if the primary goes offline or lacks the requested history, the collector keeps its checkpoint and retries the missing range. Keep enough history on the primary to cover outages. New auction discovery waits for the primary to catch up.

A ledger gap that crosses a known liquidation target triggers a high-priority alert. The bidder processes the current ledger while the collector catches up on events. An accepted transaction missing from a closed ledger with verified history may indicate inclusion contention. A competing partial fill, a failed simulation, an execution failure and an RPC behind the target ledger are logged separately. A missing hash alone cannot establish the reason for a missed bid.

After confirmed non-inclusion, the bidder immediately queues a fresh calculation if the same auction is still tracked and open. It checks the remaining amounts, account state and current price before signing again. Unconfirmed, pruned or mismatched receipts keep the original pending record.

#### Transaction fee limits

The top-level `maxTransactionFee` defaults to **1,000,000 stroops (0.1 XLM)**. It caps the assembled fee for both signing accounts across every transaction type, including classic payments, auction creation, fills, claims, cleanup and unwinds. A Soroban attempt shares one budget across automatic restoration, revised simulation and the final operation. Raising the global limit exposes other operations to higher fees too.

Omit `liquidationFees` to keep percentile pricing under the global cap. To bid against a known rate for BLNT V3 user liquidation fills, configure the optional policy in `data/config.json`. The example uses a 25,001 stroop minimum to exceed a competing bid of 25,000 stroops per operation.

```json
{
  "maxTransactionFee": 1000000,
  "liquidationFees": {
    "profitBps": 8500,
    "slippageBps": 100,
    "unwindFeeReserve": 1000000,
    "minInclusionFee": 25001,
    "maxInclusionFee": 50000,
    "maxTransactionFee": 200000,
    "maxAuctionFee": 300000
  }
}
```

The bot offers the highest affordable inclusion fee. [Historical p90](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getFeeStats), `baseFee` and `highBaseFee` have no effect on this policy. **The bot defers a fill if it cannot afford `minInclusionFee`** (default 100 stroops). Setting the minimum equal to the maximum requires that exact bid.

1. Price the planned fill percentage and ledger in XLM. Use the lower lot value and higher debt between the quote and the scaled token amounts. Round the lot down and debt up to stroops.
2. Subtract the debt, a slippage allowance on the lot, the estimated unwind fee, prior auction spending, automatic restoration and simulated fill resources.
3. Multiply the remaining margin by `profitBps / 10000` and round down. The example allows up to 85%. Cap the result at `maxInclusionFee` and the room left after resources under the global, transaction, auction and wallet limits.
4. Before signing, verify the same auction amounts on the primary at the simulation ledger and recheck prices and spendable XLM. Leave 50 XLM plus planned native transfers and two stroops for temporary supply. Requote changed auctions. Missing, future or nonpositive prices, and prices older than `maxPriceAge`, prevent signing.

All settings are integers. Required fields are `profitBps` (1–10,000), `maxInclusionFee` (at least 100) and `maxTransactionFee` (at least the inclusion maximum). A previous fixed-bid configuration with `profitBps: 0` now requires a positive limit. Optional `slippageBps` defaults to 100 (1% of the lot) and `unwindFeeReserve` to 1,000,000 stroops. Both can be set to zero. The slippage allowance is independent of the swap setting `slippage`.

Optional `maxPriceAge` sets the oldest price the fee calculation accepts, in seconds (1–3,600). It defaults to 300. Assets without a working entry in `priceSources` use the pool oracle's timestamp. If the oracle publishes every five minutes, its price can pass 300 seconds shortly before each update, and the bot defers fills until the new price arrives. A larger value such as 600 avoids that gap, but fees may then be based on an older price.

`maxAuctionFee` defaults to the liquidation `maxTransactionFee`. It limits cumulative fill and restore fees for the same network, pool, borrower and auction start across retries, partial fills and restarts using the same SQLite database. The bot reserves the signed fill fee before broadcast. A verified miss releases it. A confirmed success or failure counts the reported charge. An uncertain receipt, invalid charge or separate restore retains the full reserved amount. A replacement auction gets a new budget. Separate databases do not share a limit.

**A profitable estimate can still lose money.** A competing fill in the execution ledger can shrink the lot or invalidate the transaction. [Stellar charges fees on a failed execution](https://developers.stellar.org/docs/learn/fundamentals/fees-resource-limits-metering#when-a-transaction-fails). A higher bid cannot guarantee inclusion or execution order. Unwind costs and slippage are estimates. Actual unwind and cleanup transactions have their own global fee limits. The auction limit does not cover these separate operations or asset losses.

#### Competitive atomic fees

To enable profit-based inclusion bids for helper fills, add `atomicFees` alongside the five [helper settings](#using-the-atomic-auction-filler). It accepts the same limits in stroops as [`liquidationFees`](#transaction-fee-limits). Each policy is optional and independent. Omitting `atomicFees` keeps percentile pricing for helper fills. Omit all five helper settings and `atomicFees` to use the separate acquisition and approval flow for interest auctions.

```json
{
  "atomicFees": {
    "profitBps": 8500,
    "slippageBps": 100,
    "unwindFeeReserve": 1000000,
    "minInclusionFee": 25001,
    "maxInclusionFee": 50000,
    "maxTransactionFee": 200000,
    "maxAuctionFee": 300000
  }
}
```

The bot values the scaled reserve assets, subtracts the higher of the bid estimate and the helper's maximum USDC input, and reserves `unwindFeeReserve` for the later claim. On a declining bid, the input cap must also cover the larger amount at simulation. The helper refunds unused input. The fee calculation deducts slippage on the lot, prior spending, restoration and simulated resources before applying `profitBps`. The global cap still applies. A fill that cannot afford the minimum waits for fresh pricing, even with `forceFill`.

Before signing, the bot checks the auction at the simulation ledger, available USDC, and XLM above the balance floor and claim reserve. It requires fresh prices for the lot assets, USDC and XLM no older than the `maxPriceAge` in `atomicFees` (300 seconds by default). The cost estimate values USDC at the higher of par and its quoted price. Each signed fill is valid for one ledger. The cumulative budget is separate for each network, pool, auction type, backstop and start ledger. Claims use ordinary transaction pricing and the global cap. The claim reserve is an estimate, and a failed fill can still cost fees.

### Configuration

For an example config file configured to monitor the BLNT V3 mainnet Fixed and
YieldBlent pools, please see [example.config.json](./example.config.json).

#### General Settings

| Field                          | Description                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                         | A descriptive name for your bot instance.                                                                                                                                                                                                                                                                                                                                                                        |
| `rpcURL`                       | Trusted primary Soroban RPC endpoint for signing and reconciliation. |
| `fallbackRpcURLs`              | Optional array of additional observation endpoints on the same network. |
| `maxTransactionFee`            | Total fee ceiling for each submission attempt, from 100 to 4,294,967,295 stroops. Defaults to 1,000,000. |
| `liquidationFees`              | Optional profit and cumulative fee limits for user liquidation fills. See [Transaction fee limits](#transaction-fee-limits). |
| `atomicFees`                   | Optional profit and cumulative fee limits for atomic interest and protocol-fee fills. See [Competitive atomic fees](#competitive-atomic-fees). |
| `networkPassphrase`            | The network passphrase identifying the Stellar network.                                                                                                                                                                                                                                                                                                                                                          |
| `backstopAddress`              | The address of the BLNT v3 backstop contract.                                                                                                                                                                                                                                                                                                                                                                    |
| `usdcAddress`                  | The address of the USDC token contract.                                                                                                                                                                                                                                                                                                                                                                          |
| `auctionFillerAddress`         | (Optional) The operator-owned BLNT V3 atomic auction-filler contract instance. Enables atomic interest fills and protocol-fee auction support. The four deployment bindings below are required with it.                                                                                                                                                                                                          |
| `auctionFillerBlntAddress`     | Canonical BLNT token bound to the configured filler deployment.                                                                                                                                                                                                                                                                                                                                                  |
| `auctionFillerXlmAddress`      | Canonical native XLM token contract bound to the configured filler deployment.                                                                                                                                                                                                                                                                                                                                   |
| `auctionFillerBlntUsdcAddress` | Canonical BLNT:USDC Comet V1.1 contract bound to the configured filler deployment.                                                                                                                                                                                                                                                                                                                               |
| `auctionFillerBlntXlmAddress`  | Canonical BLNT:XLM Comet V1.1 contract bound to the configured filler deployment.                                                                                                                                                                                                                                                                                                                                |
| `usdcAsset`                    | The classic Stellar asset for `usdcAddress`, formatted as `code:issuer`. Used to buy XLM on the DEX.                                                                                                                                                                                                                                                                                                             |
| `workerKeypair`                | The secret key for the bot's auction creating account. This should be different from the filler as auction creation and auction bidding can happen simultaneously. **Keep this secret and secure!**                                                                                                                                                                                                              |
| `fillerKeypair`                | The secret key for the bot's auction filler account. This should be different from the worker as auction creation and auction bidding can happen simultaneously. **Keep this secret and secure!**                                                                                                                                                                                                                |
| `pools`                        | A list of pool configs that dictates what pools are monitored                                                                                                                                                                                                                                                                                                                                                    |
| `slippage`                     | (Default - `0.01`) The max slippage allowed when buying XLM or minting LP tokens, as a decimal. Also used to discount XLM based bid and lot valuations.                                                                                                                                                                                                                                                          |
| `minInterestValue`             | (Default - `20`) The minimum backstop credit value (in oracle units) required to attempt to create an interest auction. The pool requires the selected tier's share to be at least 20 USDC.                                                                                                                                                                                                                      |
| `notificationLevel`            | (Default - `med`) The severity level where notifications are sent to either the console or a webhook, if present. Can be one of `low`, `med`, or `high`. High notifications includes dropped actions, bad debt auctions, critical errors and liquidation auction fills. Med adds interest auction fills, liquidation auctions, and retried errors. Low adds additional info notifications and interest auctions. |
| `baseFee`                      | (Default - `5000`) The minimum inclusion fee that will be specified for a normal transaction, otherwise feeStats p70.                                                                                                                                                                                                                                                                                            |
| `highBaseFee`                  | (Default - `10000`) The minimum inclusion fee that will be specified for a high priority transaction, otherwise feeStats p90. This is considered any auction fill where the estimated profit is over 10 oracle units (almost always $10).                                                                                                                                                                        |
| `horizonURL`                   | (Optional) The URL of a Horizon server, used for DEX price sources.                                                                                                                                                                                                                                                                                                                                              |
| `priceSources`                 | (Optional) A list of assets that will have prices sourced from exchanges instead of the pool oracle. A price source for XLM is recommended, as it is used when buying XLM.                                                                                                                                                                                                                                       |
| `profits`                      | (Optional) A list of auction profits to define different profit percentages used for matching auctions.                                                                                                                                                                                                                                                                                                          |
| `slackWebhook`                 | (Optional) A slack webhook URL to post updates to (https://hooks.slack.com/services/). Leave undefined if no webhooks are required.                                                                                                                                                                                                                                                                              |
| `discordWebhook`               | (Optional) A Discord webhook URL to post updates to. Leave undefined if no webhooks are required.                                                                                                                                                                                                                                                                                                                |

#### Pool Config

The `pools` array contains configurations for individual pools to monitor. Each pool configuration has the following properties:

| Field                  | Description                                                                                                                                                                                                                                                                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `poolAddress`          | The address of the pool to monitor.                                                                                                                                                                                                                                                                                                                  |
| `minPrimaryCollateral` | The minimum amount of the primary asset that is maintained as collateral in the pool.                                                                                                                                                                                                                                                                |
| `primaryAsset`         | The primary asset the bot will use as collateral in the pool.                                                                                                                                                                                                                                                                                        |
| `minHealthFactor`      | The minimum health factor the bot will take on during liquidation and bad debt auctions, as calculated by `collateral / liabilities`.                                                                                                                                                                                                                |
| `defaultProfitPct`     | The default profit percentage required to bid on an auction, as a decimal. (e.g. 0.08 = 8%)                                                                                                                                                                                                                                                          |
| `forceFill`            | Boolean flag to indicate if the bot should force fill auctions even if profit expectations aren't met to ensure pool health.                                                                                                                                                                                                                         |
| `supportedBid`         | An array of asset addresses that the bot is allowed to bid with. Bids are taken as additional liabilities (dTokens) for liquidation and bad debt auctions, and tier tokens for interest auctions. Must include the pool's tier tokens to bid on interest auctions.                                                                                   |
| `supportedLot`         | An array of asset addresses that the bot is allowed to receive. Lots are given as collateral (bTokens) for liquidation auctions, reserve tokens for interest auctions, and tier tokens for bad debt auctions. The bot should have trustlines to all assets that are Stellar assets. Must include the pool's tier tokens to bid on bad debt auctions. |

#### Price Sources

The `priceSources` array defines the additional sources for price data. If an asset has a price source, the oracle prices will not be used when calculating profit, and instead the price fetched from the price source will be.

##### Exchange Price Sources

Prices are fetched from the following endpoints:

- Coinbase: https://api.coinbase.com/api/v3/brokerage/market/products?product_ids=SYMBOL
- Binance: https://api.binance.com/api/v3/ticker/price?symbols=[SYMBOL]

Each exchange price source has the following fields:

| Field     | Description                                                         |
| --------- | ------------------------------------------------------------------- |
| `assetId` | The address of the asset for which this price source provides data. |
| `type`    | The type of price source (e.g., "coinbase", "binance").             |
| `symbol`  | The trading symbol used by the price source for this asset.         |

##### DEX Prices Sources

DEX prices sources are calculated via Horizon's "find strict receive payment path" endpoint. The specified `destAmount` will be received via the `sourceAsset` asset, and the price will be computed such that `sourceAmount / destAmount`, or the average price for the full path payment operation on that block. This can be useful to fetch prices for assets that are not on centralized exchanges.

Each DEX price source has the following fields:

| Field         | Description                                                                                                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assetId`     | The address of the asset for which this price source provides data.                                                                                                          |
| `type`        | The type of price source (e.g., "dex").                                                                                                                                      |
| `sourceAsset` | The Stellar Asset being used as the source asset. Should align with the contract address in `assetId`. The string is formatted as `code:issuer` or `XLM:native`.             |
| `destAsset`   | The Stellar Asset being used as the destination asset. This should be what the oracle is reporting in (e.g. USDC). The string is formatted as `code:issuer` or `XLM:native`. |
| `destAmount`  | The amount of `destAsset` that must be received to calculate the final price of `sourceAsset`                                                                                |

#### Profits

The `profits` list defines target profit percentages based on the assets that make up the bid and lot of a given auction. This allows fillers to have flexibility in the profit they target. The profit percentage chosen will be the first entry in the `profits` list that supports all bid and lot assets in the auction. If no profit entry is found, the `defaultProfitPct` value defined by the filler will be used.

Each profit entry has the following fields:

| Field          | Description                                                                                                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `profitPct`    | The profit percentage required to bid for the auction, as a decimal. (e.g. 0.08 = 8%)                                                                                              |
| `supportedBid` | An array of asset addresses that the auction bid can contain for this `profitPct` to be used. If any auction bid asset exists outside this list, the `profitPct` will not be used. |
| `supportedLot` | An array of asset addresses that the auction lot can contain for this `profitPct` to be used. If any auction lot asset exists outside this list, the `profitPct` will not be used. |

## Build

To build a docker image for a specific platform, run:

```bash
npm run build:docker-{arm, x86}
```

You can then follow the instructions in [Getting Started](#getting-started), but instead use `auctioneer-bot-v{version}-{arm, x86}` as the docker image.

The bot can also be run locally with node, but you will need to invoke `start.sh` to initialize a database at `./data` and a location to place logs at `./data/logs`.
