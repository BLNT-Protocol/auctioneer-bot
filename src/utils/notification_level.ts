/**
 * Notification levels indicating the severity of the message. Intended to filter notifications sent
 * to external services like Slack or Discord.
 *
 * - HIGH: Important notifications that may require immediate attention. Includes things like
 *         dropping auction fill events, bad debt auctions, or critical system errors.
 * - MED: Notifications of moderate importance that normally don't require attention. Includes
 *        successful auction fills, system warnings, and liquidation auctions.
 * - LOW: Informational messages that do not require immediate action. Includes interest auctions
 *        and debug information.
 */
export enum NotificationLevel {
  HIGH = 'high',
  MED = 'med',
  LOW = 'low',
}
