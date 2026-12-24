import type { SerializedError } from '../shared/errors.ts';

/** Rejection for calls still waiting when `close()` was called. */
export class SocketClosedError extends Error {
  constructor() {
    super('Socket connection was closed');
    this.name = 'SocketClosedError';
  }
}

/**
 * Rejection for calls that were sent but unanswered when the connection
 * dropped. They are never replayed: the server may or may not have run them.
 */
export class SocketConnectionLostError extends Error {
  constructor(method: string) {
    super(`Connection lost while "${method}" was in flight`);
    this.name = 'SocketConnectionLostError';
  }
}

/** Rejection for calls unanswered within the configured timeout. */
export class SocketTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`"${method}" timed out after ${timeoutMs}ms`);
    this.name = 'SocketTimeoutError';
  }
}

/** The server sent a frame this client cannot interpret; the connection is abandoned. */
export class SocketProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SocketProtocolError';
  }
}

/** A handler on the server threw; `name` and `message` are the server's. */
export class SocketRemoteError extends Error {
  constructor(error: SerializedError) {
    super(error.message);
    this.name = error.name;
  }
}
