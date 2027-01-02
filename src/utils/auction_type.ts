import { AuctionType } from '@blnt-protocol/blnt-sdk';

export const PROTOCOL_FEE_AUCTION_TYPE = AuctionType.ProtocolFee;

export function isHelperAuction(type: number): boolean {
  return type === AuctionType.Interest || type === AuctionType.ProtocolFee;
}

export function auctionTypeName(type: number): string {
  return AuctionType[type] ?? `Unknown(${type})`;
}
