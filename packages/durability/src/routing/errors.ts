/** Error thrown when a sharding function returns an invalid shard key. */
export class RoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoutingError';
  }
}
