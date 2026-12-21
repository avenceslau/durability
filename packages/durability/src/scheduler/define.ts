import type { DurableMigrations } from '@durability/storage';
import {
  isFunction,
  isNonEmptyString,
  isThenable,
} from '../shared/predicates.js';
import {
  assertChannel,
  defaultChannel,
  engineFor,
  type DurabilityScheduler,
} from './index.js';

type PrimitiveContext<Options> = {
  sql: SqlStorage;
  channel: string;
  now: number;
  options: Readonly<Options>;
};

type Methods<Options> = Record<
  string,
  (context: PrimitiveContext<Options>, ...args: never[]) => unknown
>;

type PublicMethods<Group> = {
  [Name in keyof Group]: Group[Name] extends (
    context: never,
    ...args: infer Args
  ) => infer Result
    ? (...args: Args) => Result
    : never;
};

type SynchronousMethods<Group> = {
  [Name in keyof Group]: Group[Name] extends (
    ...args: never[]
  ) => PromiseLike<unknown>
    ? never
    : Group[Name];
};

export type PrimitiveSchema = {
  /** Stable identity shared by every channel of this primitive. */
  name: string;
  /** Applied once per object instance, with a history table per primitive. */
  migrations?: DurableMigrations;
};

type Definition<Options, Queries, Mutations> = PrimitiveSchema & {
  /** Constructor overrides are merged with these defaults for each instance. */
  defaults?: Options;
  queries?: Queries & Methods<Options> & SynchronousMethods<Queries>;
  mutations?: Mutations & Methods<Options> & SynchronousMethods<Mutations>;
  schedule?: {
    /** Read the earliest Unix timestamp in milliseconds, or null/undefined when idle. */
    next(context: PrimitiveContext<Options>): number | null | undefined;
    /** Advance due rows synchronously in one commit. */
    run(context: PrimitiveContext<Options>): undefined;
  };
};

export type SourceSchedule = {
  nextAt(sql: SqlStorage): number | null;
  runDue(sql: SqlStorage, now: number): void;
};

function synchronous<T>(value: T, callback: string): T {
  if (isThenable(value)) {
    Promise.resolve(value).catch(() => undefined);
    throw new TypeError(`Scheduler primitive ${callback} must be synchronous`);
  }

  return value;
}

function methodEntries<Options>(methods: Methods<Options>) {
  const entries = Object.entries(methods);

  for (const [name, method] of entries) {
    if (name === 'constructor' || name === 'then' || name === '__proto__') {
      throw new TypeError(`Reserved scheduler primitive method "${name}"`);
    }

    if (!isFunction(method)) {
      throw new TypeError(`Expected a function for "${name}"`);
    }
  }

  return entries;
}

export function definePrimitive<
  Options extends object = Record<never, never>,
  Queries extends Methods<Options> = Record<never, never>,
  Mutations extends Methods<Options> = Record<never, never>,
>(definition: Definition<Options, Queries, Mutations>) {
  const { name, migrations, defaults, schedule } = definition;

  if (!isNonEmptyString(name) || !/^[a-z][a-z0-9_]*$/u.test(name)) {
    throw new TypeError(
      'Primitive name must start with a lowercase letter and contain only lowercase letters, digits and underscores'
    );
  }

  if (defaults && ('channel' in defaults || 'scheduler' in defaults)) {
    throw new TypeError('Defaults cannot override scheduler or channel');
  }

  if (
    schedule !== undefined &&
    (!isFunction(schedule?.next) || !isFunction(schedule?.run))
  ) {
    throw new TypeError('A schedule requires next and run functions');
  }

  const queries = methodEntries<Options>(definition.queries ?? {});
  const mutations = methodEntries<Options>(definition.mutations ?? {});

  const mutationNames = new Set(mutations.map(([key]) => key));

  for (const [key] of queries) {
    if (mutationNames.has(key)) {
      throw new TypeError(`Duplicate scheduler primitive method "${key}"`);
    }
  }

  const schema: PrimitiveSchema = { name };

  if (migrations) {
    schema.migrations = migrations;
  }

  type Config = {
    scheduler: DurabilityScheduler;
    channel?: string;
  } & Partial<Options>;

  class Primitive {
    constructor(config: Config) {
      const { scheduler, channel = defaultChannel, ...overrides } = config;
      assertChannel(name, channel);
      const engine = engineFor({ scheduler });

      // SAFETY: every configurable option has a default; callers override only a subset.
      const options = Object.freeze({
        ...defaults,
        ...overrides,
      }) as Readonly<Options>;

      const context = (sql: SqlStorage, now = Date.now()) => ({
        sql,
        now,
        channel,
        options,
      });

      const timing: SourceSchedule | null = schedule
        ? {
            nextAt(sql) {
              const due = synchronous(
                schedule.next(context(sql)),
                'schedule.next'
              );

              if (due === null || due === undefined) {
                return null;
              }

              if (!Number.isSafeInteger(due) || due < 0) {
                throw new RangeError(`Invalid deadline for "${name}"`);
              }

              return due;
            },
            runDue(sql, now) {
              synchronous(schedule.run(context(sql, now)), 'schedule.run');
            },
          }
        : null;

      engine.registerSource(schema, channel, timing);

      for (const [key, method] of [...queries, ...mutations]) {
        Object.defineProperty(this, key, {
          value: (...args: never[]) => {
            engine.assertAcceptingWork();

            const invoke = (sql: SqlStorage) =>
              synchronous(method(context(sql), ...args), key);

            return mutationNames.has(key)
              ? engine.commit(invoke)
              : invoke(engine.sql);
          },
        });
      }
    }
  }

  // SAFETY: construction binds each declared method and supplies its first argument.
  return Primitive as new (
    config: Config
  ) => PublicMethods<Queries & Mutations>;
}
