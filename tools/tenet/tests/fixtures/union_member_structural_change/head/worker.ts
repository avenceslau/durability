import { DurableObject } from "cloudflare:workers";

type FeedEvent = { type: string };
type FeedNotification = {
  sequence: number;
  events: FeedEvent[];
};
type OptionalFeedNotification = {
  sequence?: number;
  events: FeedEvent[];
};
type FeedHistory = {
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
