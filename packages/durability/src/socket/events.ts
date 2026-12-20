import { deserialize, serialize } from '../shared/serialization.js';
import {
  socketProtocolVersion,
  type SocketClientFrame,
  type SocketServerFrame,
} from './protocol.js';
import { type Attachment, sendFrame, readAttachment } from './frames.js';

type EventRow = {
  seq: number;
  name: string;
  payload: string;
};

const publishesPerTrim = 100;

export class SocketEvents {
  readonly #context: Pick<DurableObjectState, 'getWebSockets'>;
  readonly #storage: DurableObjectStorage;
  readonly #channel: string;
  readonly #retention: number;
  readonly #outboundNames: ReadonlySet<string>;

  constructor(
    context: Pick<DurableObjectState, 'getWebSockets'>,
    storage: DurableObjectStorage,
    channel: string,
    retention: number,
    outboundNames: ReadonlySet<string>
  ) {
    this.#context = context;
    this.#storage = storage;
    this.#channel = channel;
    this.#retention = retention;
    this.#outboundNames = outboundNames;
  }

  subscribe(
    socket: WebSocket,
    frame: Extract<SocketClientFrame, { type: 'subscribe' }>
  ): void {
    const unknown = frame.names.find((name) => !this.#outboundNames.has(name));

    if (unknown !== undefined) {
      sendFrame(socket, {
        v: socketProtocolVersion,
        type: 'error',
        id: frame.id,
        error: {
          name: 'SocketUnknownEventError',
          message: `Unknown event "${unknown}"`,
        },
      });

      return;
    }

    const attachment = readAttachment(socket);
    socket.serializeAttachment({
      ...attachment,
      names: frame.names,
    } satisfies Attachment<unknown>);

    const head = this.#headSeq();
    const replayed = this.#replay(socket, frame.names, frame.since, head);
    sendFrame(socket, {
      v: socketProtocolVersion,
      type: 'subscribed',
      id: frame.id,
      seq: head,
      replayed,
    });
  }

  /**
   * Replays retained events after `since` and reports whether the client is
   * now caught up. A client ahead of the log or behind the newest `retention`
   * events must rebuild its state from a fresh snapshot instead.
   */
  #replay(
    socket: WebSocket,
    names: string[],
    since: number | undefined,
    head: number
  ): boolean {
    if (since === undefined || since > head) {
      return false;
    }

    if (since === head) {
      return true;
    }

    const oldestStored = this.#storage.sql
      .exec<{ seq: number }>(
        'SELECT MIN(seq) AS seq FROM durability_socket_events WHERE channel = ?',
        this.#channel
      )
      .one().seq;

    const oldest = Math.max(oldestStored, head - this.#retention + 1);

    if (since + 1 < oldest) {
      return false;
    }

    const rows = this.#storage.sql
      .exec<EventRow>(
        'SELECT seq, name, payload FROM durability_socket_events WHERE channel = ? AND seq > ? ORDER BY seq',
        this.#channel,
        since
      )
      .toArray();

    const wanted = new Set(names);

    for (const row of rows) {
      if (!wanted.has(row.name)) {
        continue;
      }

      sendFrame(socket, {
        v: socketProtocolVersion,
        type: 'event',
        seq: row.seq,
        name: row.name,
        payload: deserialize(row.payload),
      });
    }

    return true;
  }

  #headSeq(): number {
    const row = this.#storage.sql
      .exec<{ seq: number | null }>(
        'SELECT MAX(seq) AS seq FROM durability_socket_events WHERE channel = ?',
        this.#channel
      )
      .one();

    return row.seq ?? 0;
  }

  publish(name: string, payload: unknown): void {
    const serialized = serialize(payload);
    const sql = this.#storage.sql;

    // Trimming keeps the newest event of a channel, so its maximum never goes back.
    const { seq } = sql
      .exec<{ seq: number }>(
        `INSERT INTO durability_socket_events (channel, seq, name, payload, created_at)
         SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?
         FROM durability_socket_events WHERE channel = ?
         RETURNING seq`,
        this.#channel,
        name,
        serialized,
        Date.now(),
        this.#channel
      )
      .one();

    // Deleting the oldest event on every publish rewrites the oldest pages
    // each time; deleting a batch at once frees whole pages. Replay reads only
    // the newest `retention` events, so the rows kept meanwhile are unreachable.
    if (seq % Math.min(this.#retention, publishesPerTrim) === 0) {
      sql.exec(
        'DELETE FROM durability_socket_events WHERE channel = ? AND seq <= ?',
        this.#channel,
        seq - this.#retention
      );
    }

    const frame: SocketServerFrame = {
      v: socketProtocolVersion,
      type: 'event',
      seq,
      name,
      payload,
    };

    for (const socket of this.#context.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) {
        continue;
      }

      const attachment = readAttachment(socket);

      if (
        attachment.channel !== this.#channel ||
        !attachment.names.includes(name)
      ) {
        continue;
      }

      sendFrame(socket, frame);
    }
  }
}
