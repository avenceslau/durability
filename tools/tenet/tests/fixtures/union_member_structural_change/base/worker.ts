import { DurableObject } from "cloudflare:workers";

type FeedEvent = { type: string };
type FeedNotification = {
  events: FeedEvent[];
};
type OptionalFeedNotification = {
  events: FeedEvent[];
};
type FeedHistory = {
  sequence: number;
  events: FeedEvent[];
};

export class Feed extends DurableObject {
  async notify(notification: FeedNotification | FeedEvent[]): Promise<void> {}
  async notifyOptional(
    notification: OptionalFeedNotification | FeedEvent[],
  ): Promise<void> {}
  async fetchHistory(): Promise<FeedHistory | undefined> {
    return undefined;
  }
}
