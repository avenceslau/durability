/**
 * Experimental: this entry point may change or be removed in a minor
 * release. Pin an exact version of `durability` when depending on it.
 *
 * @packageDocumentation
 */
import {
  createTransformStub,
  type TransformContext,
  type TransformStub,
} from '@durability/transforms';
import {
  resolveNamespace,
  type DurableObjectTarget,
} from '../shared/durable-object-target.js';
import { SemaphoreProtocolError } from '../shared/errors.js';
import { SemaphoreClient, type SemaphoreClientConfig } from './client.js';
import {
  type PermitGrant,
  type PermitRequest,
  type PermitSync,
  type PermitSyncResult,
  type SemaphoreRequest,
  type SemaphoreResponse,
} from './protocol.js';
import { DurabilitySemaphoreServer } from './server.js';

export { SemaphoreProtocolError } from '../shared/errors.js';

export {
  durabilitySemaphoreMigrations,
  durabilitySemaphoreQueueMigrations,
} from './migrations.js';

export type {
  GrantReport,
  GrantResult,
  PermitGrant,
  PermitRequest,
  PermitSync,
  PermitSyncResult,
  SemaphoreBlockedReason,
  SemaphoreRequest,
  SemaphoreResponse,
} from './protocol.js';

export type { SemaphoreAddress, SemaphoreClientConfig } from './client.js';

export { SemaphoreClient } from './client.js';

export type { DurabilitySemaphoreConfig } from './server.js';

export type { DurabilitySemaphoreEvent, SemaphoreUsage } from './round.js';

export type {
  SemaphoreLeaseOptions,
  SemaphoreProvisioning,
} from './provisioning.js';

export {
  DurabilitySemaphoreQueue,
  type AdmittedItem,
  type DurabilitySemaphoreQueueConfig,
  type DurabilitySemaphoreQueueEvent,
  type SemaphoreHolder,
  type SemaphoreInput,
  type SemaphoreItemStatus,
} from './queue/index.js';

export type SemaphoreSession = {
  request(key: string, message: PermitRequest): Promise<PermitGrant>;
  sync(key: string, message: PermitSync): Promise<PermitSyncResult>;
  setContext(context: TransformContext): {
    invoke(
      method: string,
      args: unknown[]
    ): Promise<PermitGrant | PermitSyncResult>;
  };
};

export type DurabilitySemaphoreClientConfig<
  Target extends Rpc.DurableObjectBranded,
> = DurableObjectTarget<Target> & {
  /** Chooses the application RPC method that forwards to `handle`; never hardcoded. */
  invoke(
    stub: DurableObjectStub<Target>,
    message: SemaphoreRequest
  ): Promise<SemaphoreResponse>;
  locationHint?: (key: string) => DurableObjectLocationHint | undefined;
};

/**
 * Inside a DO, holds one concurrency limit for many client Durable Objects.
 * Outside the DO, `client()` routes semaphore messages to the application-owned
 * holder class by key using ordinary @durability/transforms caller transforms.
 */
export class DurabilitySemaphore extends DurabilitySemaphoreServer {
  /**
   * Routes semaphore messages to the application-owned holder class by key.
   * Caller transforms such as `timeout` apply; transform context is not used.
   */
  static client<Target extends Rpc.DurableObjectBranded>(
    config: DurabilitySemaphoreClientConfig<Target>
  ): TransformStub<SemaphoreSession> {
    const clientConfig: SemaphoreClientConfig = {
      invoke: (address, message) => {
        const namespace = resolveNamespace(
          config,
          (text) => new SemaphoreProtocolError(text)
        );

        const stub = namespace.getByName(
          address.key,
          address.locationHint === undefined
            ? undefined
            : { locationHint: address.locationHint }
        );

        return config.invoke(stub, message);
      },
    };

    if (config.locationHint !== undefined) {
      clientConfig.locationHint = config.locationHint;
    }

    const client = new SemaphoreClient(clientConfig);

    const session: SemaphoreSession = {
      request: (key, message) => client.request(key, message),
      sync: (key, message) => client.sync(key, message),
      setContext: () => ({
        invoke: (method, args) => {
          // SAFETY: the transform stub forwards the arguments of a typed
          // SemaphoreSession call, so args are [key, message] for `method`.
          const key = args[0] as string;

          if (method === 'request') {
            // SAFETY: see `key`; `request` takes a PermitRequest.
            return client.request(key, args[1] as PermitRequest);
          }

          if (method === 'sync') {
            // SAFETY: see `key`; `sync` takes a PermitSync.
            return client.sync(key, args[1] as PermitSync);
          }

          throw new SemaphoreProtocolError(
            `Unknown semaphore method "${method}"`
          );
        },
      }),
    };

    return createTransformStub(session);
  }
}
