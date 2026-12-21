declare module "cloudflare:workers" {
  export abstract class DurableObject<Env = unknown> {
    constructor(ctx: DurableObjectState, env: Env);
    protected ctx: DurableObjectState;
    protected env: Env;
  }
}

interface DurableObjectId { toString(): string; }
interface DurableObjectState { id: DurableObjectId; }
// Branded like @cloudflare/workers-types so hovers keep the DurableObjectStub<…> alias,
// exercising the receiver-wrapper branch of resolve_call_via_type, not only method hovers.
type DurableObjectStub<T> = T & { readonly __DURABLE_OBJECT_BRAND?: never };
interface DurableObjectNamespace<T = unknown> {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub<T>;
}
