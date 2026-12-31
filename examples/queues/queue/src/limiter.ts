import { DurableObject } from 'cloudflare:workers';
import { DurabilityScheduler, RoutingLoad } from 'durability';
import type { TopologyStateUpdate } from 'durability/experimental';
import {
  DurabilitySemaphore,
  type SemaphoreRequest,
} from 'durability/experimental/semaphore';
import type { LimiterSample, Shares } from './model';

type Share = Shares['limiters'][string];

const noShare: Share = { permits: 0, targets: {} };
const blockedMaxAgeMs = 5_000;

// Recover a missed wake before the partition's five-second RPC timeout.
const recheckMs = 1_000;

/**
 * Holds one share of a queue's concurrency limit. Partitions ask it for a
 * permit before delivering a batch; the orchestrator decides how large the
 * share is and how many limiters a queue has.
 */
export class Limiter extends DurableObject<Cloudflare.Env> {
  private readonly scheduler = new DurabilityScheduler({
    context: this.ctx,
    alarmMinDelayMs: 1_000,
  });
  private readonly requests = new RoutingLoad();
  private blocked = 0;
  private lastRoundAt = 0;
  private full = false;
  private readonly waiting = new Set<() => void>();
  private cancelRecheck: (() => void) | null = null;

  private readonly semaphore = new DurabilitySemaphore({
    scheduler: this.scheduler,
    limit: () => this.share().permits,
    groupLimit: (target) => this.share().targets[target],
    roundWaitMs: 2,
    roundPeriodMs: 5,
    onLifecycleEvent: (event) => {
      if (event.type === 'round') {
        this.blocked = 0;
        this.lastRoundAt = event.timestamp;

        if (event.usage.available === 0) {
          this.full = true;
        } else {
          this.wake();
        }
      }

      if (event.type === 'grant_reclaimed') {
        this.wake();
      }

      if (event.type === 'blocked') {
        this.blocked += event.count;
      }
    },
  });

  private share(): Share {
    const name = this.ctx.storage.kv.get<string>('name');
    const shares = this.ctx.storage.kv.get<Shares>('shares');

    return (name === undefined ? undefined : shares?.limiters[name]) ?? noShare;
  }

  private wake(): void {
    this.full = false;
    this.cancelRecheck?.();
    this.cancelRecheck = null;

    for (const resume of this.waiting) {
      resume();
    }

    this.waiting.clear();
  }

  private waitForCapacity(): Promise<void> {
    this.cancelRecheck ??= this.scheduler.setTimeout(() => this.wake(), recheckMs);

    return new Promise<void>((resolve) => this.waiting.add(resolve));
  }

  private async waitForGrant(message: SemaphoreRequest) {
    const deadline = Date.now() + recheckMs;

    for (;;) {
      if (this.full) {
        await this.waitForCapacity();
      }

      const reply = await this.semaphore.handle(message);

      if (
        reply.type !== 'grant' ||
        reply.grants.length ||
        reply.leases?.length ||
        !this.full ||
        Date.now() >= deadline ||
        !reply.blocked.some((block) => block.reason === 'limit')
      ) {
        return reply;
      }
    }
  }

  async permits(message: SemaphoreRequest) {
    const finish = this.requests.begin('inbound');

    try {
      // Only a request without reports can safely join another round in the same RPC.
      if (
        message.type === 'request' &&
        !message.grants.length &&
        !message.leases?.length
      ) {
        return await this.waitForGrant(message);
      }

      // Let older requests compete in the round that processes a piggybacked return.
      const returning = message.grants.some((report) => report.released > 0);

      if (returning && message.type === 'request') {
        this.wake();
      }

      const reply = await this.semaphore.handle(message);

      if (returning && message.type === 'sync') {
        this.wake();
      }

      return reply;
    } finally {
      finish();
    }
  }

  /** Pushed by the orchestrator; a late delivery of older shares is ignored. */
  applyShares(name: string, update: TopologyStateUpdate<Shares>): void {
    this.ctx.storage.transactionSync(() => {
      const applied = this.ctx.storage.kv.get<number>('shares:version') ?? 0;

      if (update.version <= applied) {
        return;
      }

      this.ctx.storage.kv.put('name', name);
      this.ctx.storage.kv.put('shares', update.value);
      this.ctx.storage.kv.put('shares:version', update.version);
      this.wake();
    });
  }

  async sample(name: string): Promise<LimiterSample> {
    const usage = await this.semaphore.usage();
    const load = this.requests.snapshot(0);
    const now = Date.now();

    return {
      limiter: name,
      at: now,
      revision: this.ctx.storage.kv.get<Shares>('shares')?.revision ?? 0,
      requestsPerSecond: load.inbound.completed / (load.windowMs / 1_000),
      limit: usage.limit,
      granted: usage.granted,
      // Rounds only run while partitions ask, so an old count says nothing.
      blocked: Math.max(
        this.waiting.size,
        now - this.lastRoundAt < blockedMaxAgeMs ? this.blocked : 0
      ),
    };
  }

  override alarm(info?: AlarmInvocationInfo) {
    return this.scheduler.alarm(info);
  }
}

export const limiterClient = DurabilitySemaphore.client({
  target: Limiter,
  exportName: 'Limiter',
  invoke: (stub, message) => stub.permits(message),
});
