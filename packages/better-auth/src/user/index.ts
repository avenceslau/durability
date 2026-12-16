import { DurableObject } from 'cloudflare:workers';
import { kyselyAdapter } from '@better-auth/kysely-adapter';
import { betterAuth } from 'better-auth/minimal';
import { emailOTP, type EmailOTPOptions } from 'better-auth/plugins/email-otp';
import { migrate } from 'durability';
import { Kysely } from 'kysely';
import { DurableObjectSqliteDialect } from 'kysely-durable-objects';
import { schema } from './schema.js';

export const otpSeconds = 300;
export const minimumSecretLength = 32;

type Delivery = Parameters<EmailOTPOptions['sendVerificationOTP']>[0];

export interface AuthOptions<Env> {
  origin: string;
  password?: boolean;
  secret: (env: Env) => string;
  routingSecret: (env: Env) => string;
  sendVerificationOTP: (message: Delivery, env: Env) => Promise<void>;
}

export function createDatabase(storage: DurableObjectStorage) {
  migrate(storage, [
    {
      name: 'better_auth_01',
      up: schema,
      down: 'DROP TABLE verification; DROP TABLE session; DROP TABLE account; DROP TABLE user;',
    },
  ]);

  const database = new Kysely({
    dialect: new DurableObjectSqliteDialect(storage.sql),
  });

  const factory = kyselyAdapter(database, {
    type: 'sqlite',
    transaction: false,
  });

  return (options: Parameters<typeof factory>[0]) => {
    const adapter = factory(options);
    // The dialect cannot issue BEGIN on DO SQLite. Keep all awaited adapter writes in the storage transaction.
    adapter.transaction = (callback) =>
      storage.transaction(() => callback(adapter));

    return adapter;
  };
}

export class UserDatabase<Env> extends DurableObject<Env> {
  readonly #options: AuthOptions<Env>;
  #handler: ((request: Request) => Promise<Response>) | undefined;

  constructor(ctx: DurableObjectState, env: Env, options: AuthOptions<Env>) {
    super(ctx, env);
    this.#options = options;
  }

  #initialize() {
    const id = this.ctx.id.name;

    if (!id) {
      throw new Error('Expected a named user object');
    }

    const options = this.#options;
    const secret = options.secret(this.env);

    if (!secret || secret.length < minimumSecretLength) {
      throw new Error(
        `Provide a Better Auth secret of at least ${minimumSecretLength} characters`
      );
    }

    const auth = betterAuth({
      baseURL: options.origin,
      secret,
      database: createDatabase(this.ctx.storage),
      emailAndPassword: {
        enabled: options.password === true,
        disableSignUp: true,
        requireEmailVerification: true,
        revokeSessionsOnPasswordReset: true,
      },
      advanced: {
        database: {
          generateId: ({ model }) =>
            model === 'user' ? id : crypto.randomUUID(),
        },
      },
      plugins: [
        emailOTP({
          expiresIn: otpSeconds,
          storeOTP: 'hashed',
          sendVerificationOTP: (message) =>
            options.sendVerificationOTP(message, this.env),
        }),
      ],
    });

    return auth.handler;
  }

  handleAuthRequest(request: Request, pendingUntil?: number) {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (this.ctx.storage.kv.get('deleted')) {
        return new Response(null, { status: 401 });
      }

      if (pendingUntil !== undefined && Date.now() >= pendingUntil) {
        return new Response(null, { status: 401 });
      }

      this.#handler ??= this.#initialize();

      return this.#handler(request);
    });
  }

  reconcile(shouldDeleteUser: boolean) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.ctx.storage;

      if (storage.kv.get('deleted')) {
        return false;
      }

      const initialized = !storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE name='user'")
        .next().done;

      const registered =
        initialized && !storage.sql.exec('SELECT 1 FROM user').next().done;

      if (registered && !shouldDeleteUser) {
        return true;
      }

      this.#handler = undefined;

      if (!shouldDeleteUser) {
        await storage.deleteAll();

        return false;
      }

      // A delayed session or signup RPC must not reopen a deleted account.
      storage.transactionSync(() => {
        storage.kv.put('deleted', true);

        if (initialized) {
          storage.sql.exec(
            'DELETE FROM session; DELETE FROM verification; DELETE FROM account; DELETE FROM user;'
          );
        }
      });

      return false;
    });
  }
}
