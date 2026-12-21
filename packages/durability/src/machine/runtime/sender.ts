import type { AnyActor } from 'xstate';

type Sender = Pick<AnyActor, 'address' | 'id'>;

// A callback can still sendBack before its deferred stop. Re-entry reuses
// both the execution and the child id, but not the actor.
export function isCurrentSender(
  source: Sender | undefined,
  rootAddress: string,
  children: Record<string, Sender | undefined>
): boolean {
  return (
    source === undefined ||
    source.address === rootAddress ||
    children[source.id] === source
  );
}
