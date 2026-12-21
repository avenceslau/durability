import * as v from 'valibot';
import { traceLifecycle, traceMethods } from '../shared/dev.js';
import { SemaphoreProtocolError } from './errors.js';
import { reportFailure } from '../shared/errors.js';
import { durabilitySemaphoreMigrations } from './migrations.js';
import {
  migrateCapability,
  type DurabilityMigrationResult,
} from '../shared/migrations.js';
import { assertPositiveInteger } from '../shared/policy.js';
import { isFunction, isNumber } from '../shared/predicates.js';
import { grantRoom } from './capacity.js';
import {
  budgets,
  resolveLeasePolicy,
  type LeasePolicy,
  type SemaphoreLeaseOptions,
} from './provisioning.js';
import {
  applyLeaseReports,
  type GroupPolicy,
  type SemaphoreClientIdentity,
} from './leases.js';
import {
  assertChannel,
  defaultChannel,
  engineFor,
  type Engine,
  type SchedulerAttachment,
} from '../scheduler/index.js';
import {
  semaphoreRequestSchema,
  type PermitGrant,
  type PermitSync,
  type PermitSyncResult,
  type SemaphoreRequest,
  type SemaphoreResponse,
} from './protocol.js';
import { HolderStore } from './store.js';
import { applyGrantReports, reclaimGrants } from './grants.js';
import {
  allocate,
  blockedCounts,
  currentUsage,
  type DurabilitySemaphoreEvent,
  type Pending,
  type RoundResult,
  type SemaphoreUsage,
} from './round.js';
import type { DurableTable } from '../shared/storage.js';

const grantsTable: DurableTable = {
  name: 'durability_semaphore_grants',
  key: 'grant_id',
};

export type DurabilitySemaphoreConfig = SchedulerAttachment & {
  /**
   * Stable pool ID. Semaphores on one object share storage, partitioned by
   * channel, and each holds its own limit, grants, and leases. The
   * application routes each request to a pool through its own RPC method.
   * Defaults to `default`.
   */
  channel?: string;
  /** Evaluated once per round. Lowering it never evicts running work. */
  limit: number | (() => number | Promise<number>);
  /**
   * Per-group ceiling; `undefined` means the group only shares the limit.
   * Throwing fails closed for that group with `limit_resolution_error`.
   */
  groupLimit?: (
    group: string
  ) => number | undefined | Promise<number | undefined>;
  /** Entitlement gate; `false` blocks the group with `not_permitted`. */
  canGrant?: (group: string) => boolean | Promise<boolean>;
  /** How long a round waits to coalesce requests. Defaults to 1 second. */
  roundWaitMs?: number;
  /** Minimum time between rounds. Defaults to 2 seconds. */
  roundPeriodMs?: number;
  /** Granted permits a client never claims are reclaimed after this. Defaults to 10 seconds. */
  grantTimeoutMs?: number;
  /** Omit to stop issuing leases. Existing permits stay charged until clients settle them. */
  leases?: SemaphoreLeaseOptions;
  onLifecycleEvent?: (event: DurabilitySemaphoreEvent) => void | Promise<void>;
};

// setTimeout overflows past 2^31 - 1 ms.
const maxDelayMs = 2 ** 31 - 1;

const clientOf = (message: SemaphoreRequest): SemaphoreClientIdentity => ({
  clientId: message.clientId,
  clientChannel: message.clientChannel ?? defaultChannel,
});

/**
 * Echoes the protocol identity so the client can verify which queue was counted.
 * Version 1 retains the response shape older clients expect.
 */
const acknowledgement = (
  message: SemaphoreRequest
): Pick<SemaphoreResponse, 'v' | 'clientChannel'> => {
  const echo: Pick<SemaphoreResponse, 'v' | 'clientChannel'> = {
    v: message.v,
  };

  if (message.clientChannel !== undefined) {
    echo.clientChannel = message.clientChannel;
  }

  return echo;
};

/**
 * The holder half of {@link DurabilitySemaphore}, free of Workers-only imports
 * so it can be tested outside workerd.
 *
 * A composable DO capability holding one concurrency limit for many client
 * Durable Objects. Requests arriving within a round are allocated together in
 * arrival order; clients report claimed and released permits as cumulative
 * counts, so lost or repeated reports can never free capacity twice.
 */
export class DurabilitySemaphoreServer {
  readonly #engine: Engine;
  readonly #store: HolderStore;
  readonly #limit: () => number | Promise<number>;
  readonly #groupLimit: NonNullable<
    DurabilitySemaphoreConfig['groupLimit']
  > | null;
  readonly #canGrant: NonNullable<DurabilitySemaphoreConfig['canGrant']> | null;
  readonly #roundWaitMs: number;
  readonly #roundPeriodMs: number;
  readonly #grantTimeoutMs: number;
  readonly #leases: LeasePolicy | null;
  readonly #emit: (event: DurabilitySemaphoreEvent) => void;
  #pending: Pending[] = [];
  #roundScheduled = false;
  #round: Promise<void> | undefined;
  #lastRoundAt = -Infinity;
  // From the last round; tells clients in later syncs to return idle lease headroom.
  #contended = false;
  // Non-leasing holders never insert leases; once committed storage is empty, skip scanning it.
  #noStoredLeases = false;

  constructor(config: DurabilitySemaphoreConfig) {
    const channel = assertChannel(
      'Semaphore',
      config.channel ?? defaultChannel
    );

    const limit = config.limit;
    this.#limit = isFunction(limit) ? limit : () => limit;

    if (isNumber(limit) && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new RangeError('limit must be a non-negative safe integer');
    }

    this.#groupLimit = config.groupLimit ?? null;
    this.#canGrant = config.canGrant ?? null;
    this.#roundWaitMs = config.roundWaitMs ?? 1_000;
    this.#roundPeriodMs = config.roundPeriodMs ?? 2_000;
    this.#grantTimeoutMs = config.grantTimeoutMs ?? 10_000;
    this.#leases =
      config.leases === undefined ? null : resolveLeasePolicy(config.leases);

    if (this.#leases !== null && isNumber(limit)) {
      budgets(this.#leases, limit);
    }

    for (const [name, value] of [
      ['roundWaitMs', this.#roundWaitMs],
      ['roundPeriodMs', this.#roundPeriodMs],
      ['grantTimeoutMs', this.#grantTimeoutMs],
    ] as const) {
      assertPositiveInteger(name, value);

      if (value > maxDelayMs) {
        throw new RangeError(`${name} must be at most ${maxDelayMs}`);
      }
    }

    this.#engine = engineFor(config);
    this.#emit = traceLifecycle(
      this.#engine.emitter<DurabilitySemaphoreEvent>(
        config.onLifecycleEvent ?? null
      )
    );
    this.#engine.migrateSchema('semaphore', durabilitySemaphoreMigrations);
    this.#store = new HolderStore(this.#engine.sql, channel);
    this.#engine.registerChannel({
      table: grantsTable,
      channelTables: ['durability_semaphore_leases'],
      channel,
      helper: 'A semaphore',
      runDue: () => this.#reclaimExpired(),
      nextPendingAt: () => this.#store.nextPendingAt(),
    });
  }

  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ): DurabilityMigrationResult {
    return migrateCapability(
      context.storage,
      'semaphore',
      durabilitySemaphoreMigrations,
      target
    );
  }

  alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#engine.alarm(info);
  }

  /**
   * The single entry point the application exposes over RPC. A `request` is
   * answered when its round runs; the caller must keep awaiting it. Pending
   * requests live in memory only: if the object is evicted first, the call
   * fails and the client asks again.
   */
  handle(message: SemaphoreRequest): Promise<SemaphoreResponse> {
    const parsed = v.safeParse(semaphoreRequestSchema, message);

    if (!parsed.success) {
      return Promise.reject(
        new SemaphoreProtocolError('Malformed semaphore message')
      );
    }

    if (parsed.output.type === 'sync') {
      return this.#sync(parsed.output);
    }

    const request = parsed.output;

    return new Promise<PermitGrant>((resolve, reject) => {
      this.#pending.push({
        request,
        client: clientOf(request),
        resolve,
        reject,
      });
      this.#scheduleRound();
    });
  }

  async usage(): Promise<SemaphoreUsage> {
    const now = Date.now();
    const limit = await this.#resolveLimit();

    const { granted, leased, groups } = currentUsage(
      this.#store.list(),
      this.#storedLeases(),
      now
    );

    await Promise.all(
      [...groups.entries()].map(async ([name, group]) => {
        const policy = await this.#groupPolicy(name);

        if (policy.limit !== undefined) {
          group.limit = policy.limit;
        }
      })
    );

    return {
      limit,
      granted,
      leased,
      available: grantRoom(budgets(this.#leases, limit), granted, leased),
      groups,
    };
  }

  // Rounds never overlap: a request arriving mid-round joins the next one,
  // which is scheduled once the current round settles.
  #scheduleRound(): void {
    if (this.#roundScheduled || this.#round !== undefined) {
      return;
    }

    const earliest = this.#lastRoundAt + this.#roundPeriodMs;
    const delay = Math.max(this.#roundWaitMs, earliest - Date.now());
    this.#roundScheduled = true;
    this.#engine.timer.schedule(() => {
      this.#roundScheduled = false;

      const onError = (cause: unknown) =>
        reportFailure('durability.semaphore.round_failed', {}, cause);

      this.#round = this.#runRound()
        .catch(onError)
        .finally(() => {
          this.#round = undefined;

          if (this.#pending.length > 0) {
            this.#scheduleRound();
          }
        });
      this.#engine.waitUntil(this.#round, onError);
    }, delay);
  }

  async #runRound(): Promise<void> {
    const pending = this.#pending;
    this.#pending = [];
    const now = Date.now();
    this.#lastRoundAt = now;

    let round: RoundResult;

    try {
      const limit = await this.#resolveLimit();

      // Held leases are re-checked every round, not only when their group is
      // requested, so a group that became limited or blocked is retired.
      const leaseGroups =
        this.#leases !== null
          ? this.#store.listLeases().map((lease) => lease.grp)
          : [];

      const groups = new Set([
        ...pending.flatMap(({ request }) => request.demand.map((d) => d.group)),
        ...leaseGroups,
      ]);

      const policies = new Map(
        await Promise.all(
          [...groups].map(
            async (group) => [group, await this.#groupPolicy(group)] as const
          )
        )
      );

      round = await this.#engine.transaction(() =>
        allocate(this.#store, pending, {
          leasePolicy: this.#leases,
          storedLeases: () => this.#storedLeases(),
          grantTimeoutMs: this.#grantTimeoutMs,
          limit,
          policies,
          now,
        })
      );
    } catch (error) {
      for (const entry of pending) {
        entry.reject(error);
      }

      throw error;
    }

    const nextRequestAt = now + this.#roundPeriodMs;
    this.#contended = round.contended;
    this.#noStoredLeases ||= round.leasingDisabledAndStorageEmpty;

    for (const [entry, allocation] of round.allocations) {
      const { leases, ...rest } = allocation;

      const grant: PermitGrant = {
        type: 'grant',
        ...acknowledgement(entry.request),
        ...rest,
        nextRequestAt,
      };

      if (entry.request.leases !== undefined) {
        grant.leases = leases;

        if (round.contended) {
          grant.contended = true;
        }
      }

      entry.resolve(grant);
    }

    for (const event of [...round.reclaimed, ...round.leaseEvents]) {
      this.#emit(event);
    }

    this.#emit({
      entityKind: 'semaphore',
      type: 'round',
      timestamp: Date.now(),
      requested: round.requested,
      granted: round.granted,
      usage: round.usage,
    });

    for (const [group, reason, count] of blockedCounts(round.allocations)) {
      this.#emit({
        entityKind: 'semaphore',
        type: 'blocked',
        timestamp: Date.now(),
        group,
        reason,
        count,
      });
    }
  }

  #storedLeases() {
    return this.#leases !== null || !this.#noStoredLeases
      ? this.#store.listLeases()
      : [];
  }

  async #sync(message: PermitSync): Promise<PermitSyncResult> {
    const now = Date.now();
    const client = clientOf(message);

    const result = await this.#engine.transaction(() => {
      const store = this.#store;

      const grantResults = applyGrantReports(
        store,
        client,
        message.grants,
        now
      );

      const leaseOutcome =
        message.leases && (this.#leases !== null || message.leases.length > 0)
          ? applyLeaseReports(store, this.#leases, client, message.leases, now)
          : undefined;

      return { grantResults, leaseEchoes: leaseOutcome?.echoes };
    });

    const synced: PermitSyncResult = {
      type: 'synced',
      ...acknowledgement(message),
      grantResults: result.grantResults,
    };

    if (result.leaseEchoes !== undefined) {
      synced.leases = result.leaseEchoes;

      if (this.#contended) {
        synced.contended = true;
      }
    }

    return synced;
  }

  async #reclaimExpired(): Promise<void> {
    const events = await this.#engine.transaction(
      () => reclaimGrants(this.#store, Date.now()).events
    );

    for (const event of events) {
      this.#emit(event);
    }
  }

  async #resolveLimit(): Promise<number> {
    const limit = await this.#limit();

    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError('limit must resolve to a non-negative safe integer');
    }

    return limit;
  }

  // Resolution failures block the group rather than granting unlimited permits.
  async #groupPolicy(group: string): Promise<GroupPolicy> {
    try {
      if (this.#canGrant !== null && !(await this.#canGrant(group))) {
        return { blocked: 'not_permitted' };
      }

      if (this.#groupLimit === null) {
        return {};
      }

      const limit = await this.#groupLimit(group);

      if (limit === undefined) {
        return {};
      }

      if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new RangeError(
          `groupLimit for "${group}" must be a non-negative safe integer`
        );
      }

      return { limit };
    } catch (error) {
      reportFailure(
        'durability.semaphore.limit_resolution_failed',
        { group },
        error
      );

      return { blocked: 'limit_resolution_error' };
    }
  }
}

traceMethods(DurabilitySemaphoreServer.prototype, 'DurabilitySemaphore');
