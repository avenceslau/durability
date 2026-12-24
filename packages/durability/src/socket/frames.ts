import { trace } from '../shared/dev.ts';
import { reportFailure } from '../shared/errors.ts';
import { defaultChannel } from '../scheduler/index.ts';
import { isObject, isString } from '../shared/predicates.ts';
import {
  socketMaxFrameLength,
  socketProtocolVersion,
  type SocketServerFrame,
} from './protocol.ts';

export type Attachment<Metadata> = {
  metadata: Metadata;
  hasMetadata: boolean;
  names: string[];
  channel: string;
};

export const sendFrame = (
  socket: WebSocket,
  frame: SocketServerFrame
): void => {
  trace('socket.send', { frame });
  let text = JSON.stringify(frame);

  if (text.length > socketMaxFrameLength) {
    if (frame.type === 'event') {
      reportFailure(
        'durability.socket.event_too_large',
        { name: frame.name, seq: frame.seq },
        new Error('Outbound event exceeds the frame limit')
      );

      return;
    }

    text = JSON.stringify({
      v: socketProtocolVersion,
      type: 'error',
      id: frame.id,
      error: {
        name: 'SocketFrameTooLargeError',
        message: `Response to "${frame.type}" exceeds ${socketMaxFrameLength} characters`,
      },
    } satisfies SocketServerFrame);
  }

  try {
    socket.send(text);
  } catch (error) {
    reportFailure('durability.socket.send_failed', { type: frame.type }, error);
  }
};

export const readAttachment = (socket: WebSocket): Attachment<unknown> => {
  const stored: unknown = socket.deserializeAttachment();

  if (!isObject(stored)) {
    return {
      metadata: undefined,
      hasMetadata: false,
      names: [],
      channel: defaultChannel,
    };
  }

  const metadata = 'metadata' in stored ? stored.metadata : undefined;
  const names = 'names' in stored ? stored.names : undefined;
  // Connections accepted before channels existed carry no channel.
  const channel = 'channel' in stored ? stored.channel : undefined;

  return {
    metadata,
    // Attachments written before `hasMetadata` existed captured metadata if they hold any.
    hasMetadata:
      'hasMetadata' in stored
        ? stored.hasMetadata === true
        : metadata !== undefined,
    names: Array.isArray(names) ? names.filter(isString) : [],
    channel: isString(channel) ? channel : defaultChannel,
  };
};
