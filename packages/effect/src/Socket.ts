import type { StandardSchemaV1 } from '@standard-schema/spec';
import type {
  socketMessageMaps,
  SocketMessageMaps,
  SocketOutboundPayload,
} from 'durability/client';
import {
  DurabilitySocket,
  event,
  type DurabilitySocketContext,
  type SocketCall,
  type SocketOutboundEvent,
  type SocketOutboundMap,
} from 'durability/socket';
import { Effect, Schema } from 'effect';
import type { Context, Scope, Tracer } from 'effect';
import { AttemptRunner, type AttemptRunnerService } from './AttemptRunner.js';
import type { DurabilityError } from './DurabilityError.js';
import {
  assertAllowedNames,
  executeAttempt,
  stripTransientContext,
  tryDurabilityPromise,
  tryDurabilitySync,
  type AnyEffect,
  type AttemptServices,
} from './internal/bridge.js';

const reservedSocketOutboundNames = new Set([
  'fetch',
  'webSocketMessage',
  'webSocketClose',
]);

export { event };

export type {
  DurabilitySocketContext,
  SocketCall,
  SocketOutboundEvent,
  SocketOutboundMap,
};

/** Inbound input schema: an Effect `Schema` or any Standard Schema such as Zod. */
export type SocketInputSchema =
  | StandardSchemaV1
  | Schema.ConstraintDecoder<unknown>;

/** Decoded value an inbound handler receives for an input schema. */
export type InferSocketInputOutput<S> = S extends StandardSchemaV1
  ? StandardSchemaV1.InferOutput<S>
  : S extends Schema.ConstraintDecoder<unknown>
    ? S['Type']
    : never;

/** Standard Schema exposed to `durability/client` for an input schema. */
export type ToStandardSocketSchema<S> = S extends StandardSchemaV1
  ? S
  : S extends Schema.ConstraintDecoder<unknown>
    ? StandardSchemaV1<S['Encoded'], S['Type']>
    : never;

const isStandardSchema = (
  input: SocketInputSchema
): input is StandardSchemaV1 => '~standard' in input;

const toStandardSchema = (input: SocketInputSchema): StandardSchemaV1 =>
  isStandardSchema(input) ? input : Schema.toStandardSchemaV1(input);

/** Constraint for a map of Effect inbound WebSocket RPC handlers. */
export type EffectSocketInboundMap = Record<
  string,
  {
    readonly input: SocketInputSchema;
    readonly handle: (...args: never[]) => AnyEffect;
  }
>;

/** Extracts the input schema of each inbound handler. */
export type EffectSocketInboundSchemas<Inbound extends EffectSocketInboundMap> =
  {
    [Name in keyof Inbound]: Inbound[Name]['input'];
  };

/** Requires each inbound handler to accept its input schema's decoded output. */
export type EffectSocketValidatedInbound<
  Inbound extends EffectSocketInboundMap,
  Schemas extends Record<keyof Inbound, SocketInputSchema>,
> = {
  [Name in keyof Schemas]: {
    readonly input: Schemas[Name];
    readonly handle: (
      input: InferSocketInputOutput<Schemas[Name]>,
      call: SocketCall<never>
    ) => AnyEffect;
  };
};

type HandlerMetadata<Handler> = Handler extends {
  handle: (input: never, call: SocketCall<infer Metadata>) => AnyEffect;
}
  ? [Metadata] extends [never]
    ? unknown
    : Metadata
  : unknown;

type MetadataSinks<Inbound> = {
  [Name in Exclude<keyof Inbound, symbol>]: (
    metadata: HandlerMetadata<Inbound[Name]>
  ) => void;
}[Exclude<keyof Inbound, symbol>];

/** Intersection of every inbound handler's declared `SocketCall<Metadata>` type. */
export type EffectSocketInboundMetadata<Inbound> = [
  MetadataSinks<Inbound>,
] extends [(metadata: infer Metadata) => void]
  ? Metadata
  : unknown;

type SocketInboundHandlerServices<Handler> = Handler extends {
  readonly handle: (
    ...args: never[]
  ) => Effect.Effect<infer _A, infer _E, infer R>;
}
  ? R
  : never;

/** Union of Effect services required by every inbound handler in a map. */
export type EffectSocketInboundServices<
  Inbound extends EffectSocketInboundMap,
> = {
  [Name in Exclude<keyof Inbound, symbol>]: SocketInboundHandlerServices<
    Inbound[Name]
  >;
}[Exclude<keyof Inbound, symbol>];

/** Promise-returning inbound map passed to upstream `DurabilitySocket`. */
export type SocketPromiseInbound<Inbound extends EffectSocketInboundMap> = {
  [Name in Exclude<keyof Inbound, symbol>]: {
    input: ToStandardSocketSchema<Inbound[Name]['input']>;
    handle: (
      input: InferSocketInputOutput<Inbound[Name]['input']>,
      call: SocketCall<HandlerMetadata<Inbound[Name]>>
    ) => Promise<Effect.Success<ReturnType<Inbound[Name]['handle']>>>;
  };
};

/** Outbound event map with symbol keys excluded to match runtime registration. */
export type SocketProtocolOutbound<Outbound extends SocketOutboundMap> = {
  readonly [Name in Exclude<keyof Outbound, symbol>]: Outbound[Name];
};

type EffectSocketMetadataConfig<Metadata, ME, MR> = {
  readonly metadata: (request: Request) => Effect.Effect<Metadata, ME, MR>;
};

type EffectSocketMetadataOption<Metadata, ME, MR> = undefined extends Metadata
  ? Partial<EffectSocketMetadataConfig<Metadata, ME, MR>>
  : EffectSocketMetadataConfig<Metadata, ME, MR>;

/** Configuration for `Socket.make`. */
export type SocketConfig<
  Inbound extends EffectSocketInboundMap,
  Outbound extends SocketOutboundMap,
  Metadata extends EffectSocketInboundMetadata<Inbound>,
  Schemas extends Record<keyof Inbound, SocketInputSchema> =
    EffectSocketInboundSchemas<Inbound>,
  ME = never,
  MR = never,
> = {
  /** Inbound RPC handlers validated with an Effect `Schema` or any Standard Schema. */
  readonly inbound: Inbound & EffectSocketValidatedInbound<Inbound, Schemas>;
  /** Events the object may push, declared with `event<Payload>()`. */
  readonly outbound: Outbound;
  /** Outbound events kept for replay to reconnecting clients. Defaults to 1000. */
  readonly retention?: number | undefined;
  /** Partitions the object's sockets. Defaults to `default`. */
  readonly channel?: string | undefined;
} & EffectSocketMetadataOption<Metadata, ME, MR>;

type EffectSocketOutboundMethods<Outbound extends SocketOutboundMap> = {
  readonly [Name in Exclude<keyof Outbound, symbol>]: (
    payload: SocketOutboundPayload<Outbound[Name]>
  ) => Effect.Effect<void, DurabilityError>;
};

/** Core methods available on every `EffectSocket` handle. */
export interface EffectSocketCore<
  Inbound extends EffectSocketInboundMap,
  Outbound extends SocketOutboundMap,
> {
  /** Phantom protocol surface compatible with `durability/client` and `@durability/tanstack-db`. */
  readonly [socketMessageMaps]: SocketMessageMaps<
    SocketPromiseInbound<Inbound>,
    SocketProtocolOutbound<Outbound>
  >;
  /** Underlying `DurabilitySocket` instance for Promise delegation in DO methods. */
  readonly raw: DurabilitySocket<
    SocketPromiseInbound<Inbound>,
    SocketProtocolOutbound<Outbound>
  >;
  readonly fetch: (
    request: Request
  ) => Effect.Effect<Response, DurabilityError>;
  readonly webSocketMessage: (
    ws: WebSocket,
    message: string | ArrayBuffer
  ) => Effect.Effect<void, DurabilityError>;
  readonly webSocketClose: (ws: WebSocket) => Effect.Effect<void>;
}

/** Effect facade over `DurabilitySocket` compatible with `durability/client`. */
export type EffectSocket<
  Inbound extends EffectSocketInboundMap,
  Outbound extends SocketOutboundMap,
> = EffectSocketCore<Inbound, Outbound> & EffectSocketOutboundMethods<Outbound>;

interface RawSocketConfig<
  Inbound extends EffectSocketInboundMap,
  Outbound extends SocketOutboundMap,
  Metadata,
> {
  context: DurabilitySocketContext;
  inbound: SocketPromiseInbound<Inbound>;
  outbound: SocketProtocolOutbound<Outbound>;
  retention?: number;
  channel?: string;
  metadata?: (request: Request) => Promise<Metadata>;
}

interface BoundInboundEntry<Input, Metadata, A, E, R> {
  readonly input: SocketInputSchema;
  readonly handle: (
    input: Input,
    call: SocketCall<Metadata>
  ) => Effect.Effect<A, E, R | Scope.Scope | Tracer.ParentSpan>;
}

const wrapInboundHandler =
  <Input, Metadata, A, E, R>(
    name: string,
    entry: BoundInboundEntry<Input, Metadata, A, E, R>,
    runner: AttemptRunnerService,
    captured: Context.Context<R>
  ) =>
  (input: Input, call: SocketCall<Metadata>): Promise<A> =>
    executeAttempt(
      runner,
      captured,
      { kind: 'socket', name },
      {
        'durability.entity': 'socket_inbound',
        'durability.name': name,
      },
      Effect.suspend(() => entry.handle(input, call))
    );

/**
 * Creates an Effect-wrapped `DurabilitySocket` for a Durable Object.
 *
 * Inbound handlers and `metadata` run as Effects with the services captured at
 * construction time, under a fresh `Scope` and root tracing span per call.
 * Return JSON-shaped values from inbound handlers so client types match wire
 * values.
 */
export const make = <
  const Inbound extends EffectSocketInboundMap,
  const Outbound extends SocketOutboundMap,
  Metadata extends EffectSocketInboundMetadata<Inbound> =
    EffectSocketInboundMetadata<Inbound>,
  Schemas extends Record<keyof Inbound, SocketInputSchema> =
    EffectSocketInboundSchemas<Inbound>,
  ME = never,
  MR = never,
>(
  context: DurabilitySocketContext,
  config: SocketConfig<Inbound, Outbound, Metadata, Schemas, ME, MR>
): Effect.Effect<
  EffectSocket<Inbound, Outbound>,
  never,
  AttemptServices<EffectSocketInboundServices<Inbound> | MR>
> =>
  Effect.gen(function* () {
    type CapturedServices = AttemptServices<
      EffectSocketInboundServices<Inbound> | MR
    >;

    const runner = yield* AttemptRunner;

    const captured = stripTransientContext(
      yield* Effect.context<CapturedServices>()
    );

    const outboundNames = Object.keys(config.outbound);

    assertAllowedNames('Socket', outboundNames, reservedSocketOutboundNames);

    const inboundMap: Inbound = config.inbound;

    // SAFETY: null-prototype map avoids prototype collisions (e.g. `__proto__`).
    const rawInbound = Object.create(null) as Partial<
      SocketPromiseInbound<Inbound>
    >;

    const attachInbound = <Name extends Exclude<keyof Inbound, symbol>>(
      name: Name
    ): void => {
      type Input = InferSocketInputOutput<Inbound[Name]['input']>;

      type Output = Effect.Success<ReturnType<Inbound[Name]['handle']>>;

      type HandlerMeta = HandlerMetadata<Inbound[Name]>;

      const entry = inboundMap[name];

      if (entry === undefined) {
        return;
      }

      // SAFETY: `entry.handle` accepts `Input` and `SocketCall<HandlerMeta>`
      // and its services are included in `CapturedServices` (aside from
      // per-attempt `Scope` and `ParentSpan`). Passing `entry` preserves `this`.
      const boundEntry = entry as BoundInboundEntry<
        Input,
        HandlerMeta,
        Output,
        never,
        CapturedServices
      >;

      // SAFETY: `toStandardSchema` returns the entry's own Standard Schema, or
      // `Schema.toStandardSchemaV1` of its Effect Schema, which validates
      // `Encoded` into `Type` as `ToStandardSocketSchema` describes.
      const input = toStandardSchema(entry.input) as ToStandardSocketSchema<
        Inbound[Name]['input']
      >;

      rawInbound[name] = {
        input,
        handle: wrapInboundHandler(`${name}`, boundEntry, runner, captured),
      };
    };

    for (const name of Object.keys(config.inbound)) {
      // SAFETY: `Object.keys(config.inbound)` yields non-symbol keys of `Inbound`.
      attachInbound(name as Exclude<keyof Inbound, symbol>);
    }

    // SAFETY: null-prototype snapshot preserves the exact validated `outboundNames`
    // without invoking getters on `config.outbound` or re-enumerating later.
    const rawOutbound = Object.create(null) as SocketProtocolOutbound<Outbound>;

    for (const name of outboundNames) {
      Object.defineProperty(rawOutbound, name, {
        value: {},
        enumerable: true,
      });
    }

    const baseConfig: RawSocketConfig<Inbound, Outbound, Metadata> = {
      context,
      // SAFETY: `attachInbound` populated every non-symbol key of `Inbound`.
      inbound: rawInbound as SocketPromiseInbound<Inbound>,
      outbound: rawOutbound,
    };

    if (config.retention !== undefined) {
      baseConfig.retention = config.retention;
    }

    if (config.channel !== undefined) {
      baseConfig.channel = config.channel;
    }

    // SAFETY: `SocketConfig` includes optional or required `metadata` depending
    // on whether `Metadata` permits `undefined`.
    const metadataFn = (
      config as Partial<EffectSocketMetadataConfig<Metadata, ME, MR>>
    ).metadata;

    if (metadataFn !== undefined) {
      baseConfig.metadata = (request) =>
        executeAttempt(
          runner,
          captured,
          { kind: 'socket_metadata', name: 'metadata' },
          {
            'durability.entity': 'socket_metadata',
            'durability.name': 'metadata',
          },
          Effect.suspend(() => metadataFn(request))
        );
    }

    // SAFETY: `baseConfig` satisfies `DurabilitySocket`'s constructor config,
    // including `metadata` whenever `Metadata` excludes `undefined`.
    const raw = new DurabilitySocket<
      SocketPromiseInbound<Inbound>,
      SocketProtocolOutbound<Outbound>
    >(
      baseConfig as ConstructorParameters<
        typeof DurabilitySocket<
          SocketPromiseInbound<Inbound>,
          SocketProtocolOutbound<Outbound>
        >
      >[0]
    );

    const core = {
      raw,
      fetch: (request: Request) =>
        tryDurabilityPromise('socket.fetch', () => raw.fetch(request)),
      webSocketMessage: (ws: WebSocket, message: string | ArrayBuffer) =>
        tryDurabilityPromise('socket.webSocketMessage', () =>
          raw.webSocketMessage(ws, message)
        ),
      webSocketClose: (ws: WebSocket) =>
        Effect.sync(() => {
          raw.webSocketClose(ws);
        }),
    };

    const attachOutbound = <
      Name extends Extract<keyof SocketProtocolOutbound<Outbound>, string>,
    >(
      name: Name
    ): void => {
      const publish = raw[name];

      const method = (
        payload: SocketOutboundPayload<SocketProtocolOutbound<Outbound>[Name]>
      ) =>
        tryDurabilitySync(`socket.${name}`, () => {
          publish(payload);
        });

      Object.defineProperty(core, name, {
        value: method,
        enumerable: true,
      });
    };

    for (const name of outboundNames) {
      // SAFETY: `outboundNames` comes from `Object.keys(config.outbound)` and
      // holds every runtime string key (including stringified numeric keys).
      attachOutbound(
        name as Extract<keyof SocketProtocolOutbound<Outbound>, string>
      );
    }

    // SAFETY: `core` defines `EffectSocketCore` plus one Effect publisher
    // method for every key in `Outbound`; `[socketMessageMaps]` is type-only.
    return core as EffectSocket<Inbound, Outbound>;
  });
