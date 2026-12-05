import { PoolOracle, PriceData } from '@blnt-protocol/blnt-sdk';

export interface PriceChanges {
  up: string[];
  down: string[];
}

export class OracleHistory {
  /**
   * The minimum price change required to be considered significant, such that "0.05" indicates a 5% change.
   */
  priceDelta: number;
  /**
   * A map of (oracle IDs + asset IDs) to the last stored price data.
   */
  priceHistory: Map<string, PriceData>;

  constructor(priceDelta: number) {
    this.priceDelta = priceDelta;
    this.priceHistory = new Map();
  }

  /**
   * Fetch any significant price changes over the last day, or since the last significant change, whichever is more recent.
   * @param current - The current pool oracle state
   * @returns An object containing the asset IDs of assets with significant price changes
   */
  public getSignificantPriceChanges(current: PoolOracle): PriceChanges {
    let up: string[] = [];
    let down: string[] = [];

    for (let [assetId, priceData] of current.prices) {
      let priceHistory = this.getPrice(current.oracleId, assetId);

      if (priceHistory === undefined) {
        this.setPrice(current.oracleId, assetId, priceData);
        continue;
      }

      let delta = Math.abs(
        Number(priceData.price - priceHistory.price) / Number(priceHistory.price)
      );
      if (delta >= this.priceDelta) {
        // price has changed significantly
        if (priceData.price > priceHistory.price) {
          up.push(assetId);
        } else {
          down.push(assetId);
        }
        // set the new price as the last viewed price
        this.setPrice(current.oracleId, assetId, priceData);
      }
      // TODO: Do we want this? Or would it be better to just wait for a significant change?
      else if (priceData.timestamp > priceHistory.timestamp + 24 * 60 * 60) {
        // update the last viewed price after a day has passed without a significant change
        this.setPrice(current.oracleId, assetId, priceData);
      }
    }

    return { up, down };
  }

  private getPrice(oracleId: string, assetId: string): PriceData | undefined {
    return this.priceHistory.get(oracleId + assetId);
  }

  private setPrice(oracleId: string, assetId: string, priceData: PriceData): void {
    this.priceHistory.set(oracleId + assetId, priceData);
  }
}
