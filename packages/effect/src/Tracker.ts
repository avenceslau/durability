import {
  DurabilityTracker,
  type TrackedEntry,
  type TrackedHandle,
  type TrackedItem,
  type TrackedPage,
  type TrackedQuery,
  type TrackedRecord,
  type TrackedResult,
  type TrackedResults,
  type TrackedSource,
  type TrackedState,
  type TrackedStatus,
  type TrackedWaitOptions,
  type TrackerHandle,
  type TrackerQuery,
  type TrackerRecord,
  type TrackerRecordPage,
} from 'durability/experimental';
import { Effect, Option, Predicate, Stream } from 'effect';
import type { Context, Duration, Scope, Tracer } from 'effect';
import { AttemptRunner, type AttemptRunnerService } from './AttemptRunner.js';
import type { DurabilityError } from './DurabilityError.js';
import {
  executeAttempt,
  rawHandleBrand,
  registerRawHandle,
  stripTransientContext,
  toDelayMillis,
  tryDurabilityPromise,
  unwrapRawHandle,
  type AttemptServices,
} from './internal/bridge.js';

export type {
  TrackedEntry,
  TrackedHandle,
  TrackedItem,
  TrackedPage,
  TrackedQuery,
  TrackedRecord,
  TrackedResult,
  TrackedResults,
  TrackedSource,
  TrackedState,
  TrackedStatus,
  TrackedWaitOptions,
  TrackerQuery,
  TrackerRecord,
  TrackerRecordPage,
};

const effectTrackedSourceBrand: unique symbol = Symbol(
  '@durability/effect/Tracker/EffectTrackedSource'
);

/** Custom Effectful source created with `Tracker.source(...)`. */
export interface EffectTrackedSource<
  Results extends TrackedResults,
  E = never,
  R = never,
> {
  readonly [effectTrackedSourceBrand]: true;
  readonly get: (
    id: string
  ) => Effect.Effect<TrackedRecord<Results> | undefined, E, R>;
  readonly list: (
    query: TrackedQuery<Results>
  ) => Effect.Effect<TrackedPage<Results>, E, R>;
  /**
   * Synchronous watcher registration: calls `listener` when a record may have
   * settled and returns an unsubscribe function.
   */
  readonly watch?:
    | ((
        id: string,
        listener: (settled?: TrackedRecord<Results>) => void
      ) => () => void)
    | undefined;
}

/** Phantom type marker allowing `Tracker.source` to fix `Results` while inferring services. */
export interface TrackedResultsMarker<Results extends TrackedResults> {
  readonly _results?: Results;
}

/** Declares the result map for `Tracker.source` without disabling service inference. */
export const results = <
  Results extends TrackedResults,
>(): TrackedResultsMarker<Results> => ({});

/** Input accepted by `Tracker.source`. */
export interface EffectTrackedSourceInput<
  Results extends TrackedResults,
  E = never,
  R = never,
> {
  /** Optional phantom result map marker created with `Tracker.results<...>()`. */
  readonly results?: TrackedResultsMarker<Results> | undefined;
  readonly get: (
    id: string
  ) => Effect.Effect<TrackedRecord<Results> | undefined, E, R>;
  readonly list: (
    query: TrackedQuery<Results>
  ) => Effect.Effect<TrackedPage<Results>, E, R>;
  readonly watch?:
    | ((
        id: string,
        listener: (settled?: TrackedRecord<Results>) => void
      ) => () => void)
    | undefined;
}

/** Marks a custom Effect-returning source for `Tracker.make`. */
export const source = <Results extends TrackedResults, E = never, R = never>(
  input: EffectTrackedSourceInput<Results, E, R>
): EffectTrackedSource<Results, E, R> => {
  const watch = input.watch;

  return {
    [effectTrackedSourceBrand]: true,
    get: (id) => input.get(id),
    list: (query) => input.list(query),
    watch:
      watch === undefined
        ? undefined
        : (id, listener) => watch.call(input, id, listener),
  };
};

type UpstreamTrackerSource = ConstructorParameters<
  typeof DurabilityTracker
>[0]['sources'][string];

type RawUntypedSource = {
  get(id: string): Promise<TrackedEntry<string, unknown> | undefined>;
  list(query: {
    limit: number;
    cursor?: string | undefined;
    status?: TrackedStatus | undefined;
    name?: string | undefined;
  }): Promise<{ records: TrackedEntry<string, unknown>[]; cursor?: string }>;
  watch?(
    id: string,
    listener: (settled?: TrackedEntry<string, unknown>) => void
  ): () => void;
};

type AnyTrackerSourceInput =
  | UpstreamTrackerSource
  | { readonly [rawHandleBrand]: UpstreamTrackerSource }
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  | EffectTrackedSource<any, any, any>;

/** Map of sources accepted by `Tracker.make`. */
export type EffectTrackerSources = Record<string, AnyTrackerSourceInput>;

/** Maps each Effect source entry to the raw upstream source type `DurabilityTracker` tracks. */
export type RawTrackerSource<Source> = Source extends {
  readonly [rawHandleBrand]: infer Raw extends UpstreamTrackerSource;
}
  ? Raw
  : Source extends EffectTrackedSource<infer Results, infer _E, infer _R>
    ? TrackedSource<Results>
    : Source extends UpstreamTrackerSource
      ? Source
      : never;

/** Raw upstream source map corresponding to an `EffectTrackerSources` map. */
export type RawTrackerSources<Sources extends EffectTrackerSources> = {
  [Name in Exclude<keyof Sources, symbol> as `${Name}`]: RawTrackerSource<
    Sources[Name]
  >;
};

type SingleSourceServices<Source> =
  Source extends EffectTrackedSource<infer _Results, infer _E, infer R>
    ? R
    : never;

/** Union of Effect services required by every custom Effect source in a map. */
export type EffectTrackerServices<Sources extends EffectTrackerSources> = {
  [Name in Exclude<keyof Sources, symbol>]: SingleSourceServices<Sources[Name]>;
}[Exclude<keyof Sources, symbol>];

/** Converts one raw `TrackerHandle` union member to Effect `get` and `wait`. */
export type EffectTrackerHandle<Handle> = Handle extends {
  get: () => Promise<infer Result>;
  wait: (options: TrackedWaitOptions) => Promise<infer Result>;
}
  ? Omit<Handle, 'get' | 'wait'> & {
      /** Reads the latest state of this generation. */
      readonly get: Effect.Effect<Result, DurabilityError>;
      /**
       * Resolves on settlement, or returns the latest state after `timeout`.
       *
       * Interrupting the Effect detaches the calling fiber; upstream's
       * underlying watcher/timer settles once the record finishes or `timeout`
       * elapses.
       */
      readonly wait: (
        timeout: Duration.Input
      ) => Effect.Effect<Result, DurabilityError>;
    }
  : never;

/** Page of Effect tracker handles returned by `EffectTracker.list`. */
export interface EffectTrackerPage<
  Sources extends EffectTrackerSources,
  Key extends Extract<keyof RawTrackerSources<Sources>, string> = Extract<
    keyof RawTrackerSources<Sources>,
    string
  >,
> {
  readonly items: EffectTrackerHandle<
    TrackerHandle<RawTrackerSources<Sources>, Key>
  >[];
  readonly cursor?: string | undefined;
}

/** Configuration for `Tracker.make`. */
export interface TrackerConfig<Sources extends EffectTrackerSources> {
  /** Keys name each source and become each record's `source` discriminator. */
  readonly sources: Sources;
}

/** Effect facade over `DurabilityTracker`. */
export interface EffectTracker<Sources extends EffectTrackerSources> {
  /** Underlying `DurabilityTracker` instance (useful when returning handles over DO RPC). */
  readonly raw: DurabilityTracker<RawTrackerSources<Sources>>;
  /** Returns one page of Effect handles; pass `cursor` back with the same query. */
  readonly list: <
    Key extends Extract<keyof RawTrackerSources<Sources>, string> = Extract<
      keyof RawTrackerSources<Sources>,
      string
    >,
  >(
    query?: TrackerQuery<RawTrackerSources<Sources>, Key>
  ) => Effect.Effect<EffectTrackerPage<Sources, Key>, DurabilityError>;
  /** Returns one page of plain JSON-serializable records. */
  readonly records: <
    Key extends Extract<keyof RawTrackerSources<Sources>, string> = Extract<
      keyof RawTrackerSources<Sources>,
      string
    >,
  >(
    query?: TrackerQuery<RawTrackerSources<Sources>, Key>
  ) => Effect.Effect<
    TrackerRecordPage<RawTrackerSources<Sources>, Key>,
    DurabilityError
  >;
  /** Streams Effect handles across every page, following each page's cursor. */
  readonly stream: <
    Key extends Extract<keyof RawTrackerSources<Sources>, string> = Extract<
      keyof RawTrackerSources<Sources>,
      string
    >,
  >(
    query?: Omit<TrackerQuery<RawTrackerSources<Sources>, Key>, 'cursor'>
  ) => Stream.Stream<
    EffectTrackerHandle<TrackerHandle<RawTrackerSources<Sources>, Key>>,
    DurabilityError
  >;
  /** Streams plain records across every page, following each page's cursor. */
  readonly streamRecords: <
    Key extends Extract<keyof RawTrackerSources<Sources>, string> = Extract<
      keyof RawTrackerSources<Sources>,
      string
    >,
  >(
    query?: Omit<TrackerQuery<RawTrackerSources<Sources>, Key>, 'cursor'>
  ) => Stream.Stream<
    TrackerRecord<RawTrackerSources<Sources>, Key>,
    DurabilityError
  >;
  /** Reacquires one Effect handle by source key and record ID. */
  readonly get: <Key extends Extract<keyof RawTrackerSources<Sources>, string>>(
    source: Key,
    id: string
  ) => Effect.Effect<
    Option.Option<
      EffectTrackerHandle<TrackerHandle<RawTrackerSources<Sources>, Key>>
    >,
    DurabilityError
  >;
}

interface BoundEffectSource<R> {
  readonly [effectTrackedSourceBrand]: true;
  readonly get: (
    id: string
  ) => Effect.Effect<
    TrackedEntry<string, unknown> | undefined,
    never,
    R | Scope.Scope | Tracer.ParentSpan
  >;
  readonly list: (query: {
    limit: number;
    cursor?: string | undefined;
    status?: TrackedStatus | undefined;
    name?: string | undefined;
  }) => Effect.Effect<
    { records: TrackedEntry<string, unknown>[]; cursor?: string },
    never,
    R | Scope.Scope | Tracer.ParentSpan
  >;
  readonly watch?:
    | ((
        id: string,
        listener: (settled?: TrackedEntry<string, unknown>) => void
      ) => () => void)
    | undefined;
}

const isEffectTrackedSource = <R>(
  value: unknown
): value is BoundEffectSource<R> =>
  Predicate.isObject(value) && effectTrackedSourceBrand in value;

const adaptEffectSource = <R>(
  name: string,
  effectSource: BoundEffectSource<R>,
  runner: AttemptRunnerService,
  captured: Context.Context<R>
): RawUntypedSource => {
  const adapted: RawUntypedSource = {
    get: (id) =>
      executeAttempt(
        runner,
        captured,
        { kind: 'tracker', name, id },
        {
          'durability.entity': 'tracker_source',
          'durability.name': name,
          'durability.id': id,
        },
        Effect.suspend(() => effectSource.get(id))
      ),
    list: (query) =>
      executeAttempt(
        runner,
        captured,
        { kind: 'tracker', name },
        {
          'durability.entity': 'tracker_source',
          'durability.name': name,
        },
        Effect.suspend(() => effectSource.list(query))
      ),
  };

  if (effectSource.watch !== undefined) {
    const watch = effectSource.watch;

    adapted.watch = (id, listener) => watch.call(effectSource, id, listener);
  }

  return adapted;
};

interface RawHandleLike {
  readonly source: string;
  readonly id: string;
  readonly name: string;
  readonly generation: string;
  readonly createdAt: number;
  readonly state: TrackedState<unknown>;
  get(): Promise<TrackedResult<unknown>>;
  wait(options: TrackedWaitOptions): Promise<TrackedResult<unknown>>;
}

const wrapHandle = <Handle extends RawHandleLike>(
  handle: Handle
): EffectTrackerHandle<Handle> => {
  const wrapped = {
    source: handle.source,
    id: handle.id,
    name: handle.name,
    generation: handle.generation,
    createdAt: handle.createdAt,
    state: handle.state,
    get: tryDurabilityPromise(`tracker.${handle.source}.get`, () =>
      handle.get()
    ),
    wait: (timeout: Duration.Input) =>
      tryDurabilityPromise(`tracker.${handle.source}.wait`, () =>
        handle.wait({ timeoutMs: toDelayMillis(timeout) })
      ),
  };

  // SAFETY: `wrapped` copies every data field from `handle` and lifts `get`
  // and `wait` to `Effect` while preserving the exact narrowed result type.
  return wrapped as EffectTrackerHandle<Handle>;
};

/**
 * Creates an Effect-wrapped `DurabilityTracker` over `Operations`, `Alarms`,
 * raw `Durability` / `DurabilityAlarms`, raw `TrackedSource`, and branded
 * `Tracker.source(...)` Effect sources.
 *
 * Source key order is preserved because tracker pagination cursors encode
 * source positions.
 */
export const make = <const Sources extends EffectTrackerSources>(
  config: TrackerConfig<Sources>
): Effect.Effect<
  EffectTracker<Sources>,
  never,
  AttemptServices<EffectTrackerServices<Sources>>
> =>
  Effect.gen(function* () {
    type CapturedServices = AttemptServices<EffectTrackerServices<Sources>>;

    const runner = yield* AttemptRunner;

    const captured = stripTransientContext(
      yield* Effect.context<CapturedServices>()
    );

    // SAFETY: null-prototype map preserves `Object.keys` order and avoids
    // prototype collisions while every key is populated below.
    const rawSources = Object.create(null) as RawTrackerSources<Sources>;

    for (const key of Object.keys(config.sources)) {
      const entry = config.sources[key];

      if (entry === undefined) {
        continue;
      }

      const resolved = isEffectTrackedSource<CapturedServices>(entry)
        ? adaptEffectSource(key, entry, runner, captured)
        : (unwrapRawHandle(entry) ?? entry);

      Object.defineProperty(rawSources, key, {
        value: resolved,
        enumerable: true,
      });
    }

    const raw = new DurabilityTracker<RawTrackerSources<Sources>>({
      sources: rawSources,
    });

    const list: EffectTracker<Sources>['list'] = (query) =>
      tryDurabilityPromise('tracker.list', () => raw.list(query)).pipe(
        Effect.map((page) => {
          const items = page.items.map((item) => wrapHandle(item));

          return page.cursor === undefined
            ? { items }
            : { items, cursor: page.cursor };
        })
      );

    const records: EffectTracker<Sources>['records'] = (query) =>
      tryDurabilityPromise('tracker.records', () => raw.records(query));

    const handle: EffectTracker<Sources> = {
      raw,
      list,
      records,
      stream: (query) =>
        Stream.paginate(undefined, (cursor: string | undefined) =>
          list(cursor === undefined ? query : { ...query, cursor }).pipe(
            Effect.map(
              (page) =>
                [page.items, Option.fromUndefinedOr(page.cursor)] as const
            )
          )
        ),
      streamRecords: (query) =>
        Stream.paginate(undefined, (cursor: string | undefined) =>
          records(cursor === undefined ? query : { ...query, cursor }).pipe(
            Effect.map(
              (page) =>
                [page.records, Option.fromUndefinedOr(page.cursor)] as const
            )
          )
        ),
      get: (sourceKey, id) =>
        tryDurabilityPromise('tracker.get', () => raw.get(sourceKey, id)).pipe(
          Effect.map((found) =>
            Option.map(Option.fromUndefinedOr(found), (item) =>
              wrapHandle(item)
            )
          )
        ),
    };

    registerRawHandle(handle, raw);

    return handle;
  });
