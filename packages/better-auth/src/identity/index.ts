import { DurableObject } from 'cloudflare:workers';
import { otpSeconds, type UserDatabase } from '../user/index.js';

const deletionRetryDelayMs = 30_000;

export interface AuthBindings {
  USERS: DurableObjectNamespace<UserDatabase<AuthBindings>>;
  IDENTITIES: DurableObjectNamespace<IdentityDO>;
}

type Claim =
  | { owner: string; state: 'pending'; expiresAt: number }
  | { owner: string; state: 'active' }
  | { owner: string; state: 'deleting' };

export class IdentityDO extends DurableObject<AuthBindings> {
  async #recover(claim: Claim) {
    const user = this.env.USERS.getByName(claim.owner);
    const registered = await user.reconcile(claim.state === 'deleting');
    const claims = this.ctx.storage.kv;

    if (registered) {
      claims.put('claim', { owner: claim.owner, state: 'active' });
    } else {
      claims.delete('claim');
    }
  }

  override alarm() {
    return this.ctx.blockConcurrencyWhile(async () => {
      await this.#currentClaim();
    });
  }

  removeUser(expectedUserId: string) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.ctx.storage;
      const claim = storage.kv.get<Claim>('claim');

      if (!claim || claim.owner !== expectedUserId) {
        return false;
      }

      const deleting: Claim = { owner: claim.owner, state: 'deleting' };
      await storage.transaction(async (transaction) => {
        await transaction.setAlarm(Date.now() + deletionRetryDelayMs);
        storage.kv.put('claim', deleting);
      });
      await this.#recover(deleting);

      return true;
    });
  }

  async #currentClaim() {
    const claims = this.ctx.storage.kv;
    const claim = claims.get<Claim>('claim');

    if (!claim || claim.state === 'active') {
      return claim;
    }

    if (claim.state === 'pending' && claim.expiresAt > Date.now()) {
      return claim;
    }

    await this.#recover(claim);

    return claims.get<Claim>('claim');
  }

  async #startChallenge(owner: string = crypto.randomUUID()) {
    const storage = this.ctx.storage;

    const pending: Claim = {
      owner,
      state: 'pending',
      expiresAt: Date.now() + (otpSeconds + 30) * 1000,
    };

    await storage.transaction(async (transaction) => {
      await transaction.setAlarm(pending.expiresAt);
      storage.kv.put('claim', pending);
    });

    return pending;
  }

  route(request: Request, operation: 'challenge' | 'verify' | 'password') {
    return this.ctx.blockConcurrencyWhile(async () => {
      let claim = await this.#currentClaim();

      if (operation === 'challenge' && claim?.state !== 'active') {
        claim = await this.#startChallenge(claim?.owner);
      }

      if (
        !claim ||
        claim.state === 'deleting' ||
        (claim.state === 'pending' && operation === 'password')
      ) {
        return { response: new Response(null, { status: 401 }), owner: null };
      }

      const user = this.env.USERS.getByName(claim.owner);
      const deadline = claim.state === 'pending' ? claim.expiresAt : undefined;
      const response = await user.handleAuthRequest(request, deadline);

      if (response.ok && operation === 'verify' && claim.state === 'pending') {
        this.ctx.storage.kv.put('claim', {
          owner: claim.owner,
          state: 'active',
        });
      }

      return { response, owner: claim.owner };
    });
  }
}
