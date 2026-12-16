import { WorkerEntrypoint } from 'cloudflare:workers';
import { betterAuth } from 'better-auth/minimal';
import { defineAuth, type AuthBindings } from '@durability/better-auth';
import { createDatabase } from '../src/user/index.js';

const messages = new Map<string, string>();

export class TestMailbox extends WorkerEntrypoint {
  send(email: string, otp: string) {
    messages.set(email, otp);
  }

  take(email: string) {
    const code = messages.get(email);
    messages.delete(email);

    return code;
  }
}

interface Env extends AuthBindings {
  SECRET: string;
  ROUTING: string;
  MAIL: Service<TestMailbox>;
}

const auth = defineAuth<Env>({
  origin: 'http://localhost:8787',
  password: true,
  secret: (env) => env.SECRET,
  routingSecret: (env) => env.ROUTING,
  sendVerificationOTP: ({ email, otp }, env) => env.MAIL.send(email, otp),
});

export default class TestWorker extends WorkerEntrypoint<Env> {
  override fetch(request: Request) {
    return auth.app.fetch(request, this.env, this.ctx);
  }

  removeUser(email: string, expectedUserId: string) {
    return auth.removeUser(this.env, email, expectedUserId);
  }
}

export class IdentityDO extends auth.IdentityDO {
  override route(
    ...args: Parameters<InstanceType<typeof auth.IdentityDO>['route']>
  ) {
    this.ctx.storage.kv.put('routes', this.routes() + 1);

    return super.route(...args);
  }

  routes() {
    return this.ctx.storage.kv.get<number>('routes') ?? 0;
  }

  claim() {
    return this.ctx.storage.kv.get<{
      owner: string;
      state: string;
      expiresAt?: number;
    }>('claim');
  }

  async interrupt(state: 'pending' | 'deleting') {
    const claim = this.claim();

    if (!claim) {
      throw new Error('Missing claim');
    }

    this.ctx.storage.kv.put('claim', {
      owner: claim.owner,
      state,
      expiresAt: 0,
    });
    await this.ctx.storage.setAlarm(
      Date.now() + (state === 'pending' ? 1 : 60_000)
    );
  }

  async recover() {
    await this.alarm();
  }

  cleanupTime() {
    return this.ctx.storage.getAlarm();
  }
}

export class UserDO extends auth.UserDO {
  counts() {
    const { sql } = this.ctx.storage;

    if (sql.exec("SELECT 1 FROM sqlite_master WHERE name='user'").next().done) {
      return null;
    }

    return sql
      .exec(`SELECT (SELECT count(*) FROM user) users,
      (SELECT count(*) FROM account) accounts,
      (SELECT count(*) FROM session) sessions,
      (SELECT count(*) FROM verification) codes`)
      .one();
  }

  async rollback() {
    const probe = betterAuth({
      baseURL: 'http://localhost:8787',
      secret: this.env.SECRET,
      database: createDatabase(this.ctx.storage),
    });

    const { adapter } = await probe.$context;
    const failure = new Error('after both writes');

    try {
      await adapter.transaction(async (transaction) => {
        const now = new Date();

        const user = await transaction.create<{ id: string }>({
          model: 'user',
          data: {
            name: 'probe',
            email: 'probe@example.test',
            emailVerified: false,
            createdAt: now,
            updatedAt: now,
          },
        });

        await transaction.create({
          model: 'account',
          data: {
            accountId: user.id,
            providerId: 'credential',
            userId: user.id,
            createdAt: now,
            updatedAt: now,
          },
        });
        const counts = this.counts();

        if (counts?.users !== 1 || counts.accounts !== 1) {
          throw new Error('Missing inserts');
        }

        throw failure;
      });
    } catch (error) {
      if (error !== failure) {
        throw error;
      }

      return this.counts();
    }

    throw new Error('Expected rollback');
  }
}
