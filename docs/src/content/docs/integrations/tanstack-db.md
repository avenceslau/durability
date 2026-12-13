---
title: TanStack DB
description: Sync TanStack DB collections with a DurabilitySocket and forward optimistic mutations over typed RPC.
---

Install `@durability/tanstack-db` with `@tanstack/db` (a peer dependency, currently its `0.13` minor) and `durability`. The complete API is in the [TanStack DB reference](/reference/tanstack-db/).

```sh
npm install @durability/tanstack-db @tanstack/db durability
```

## When should you use it?

Use `@durability/tanstack-db` when a browser UI keeps a local TanStack DB collection of rows owned by a Durable Object, such as todos, jobs, or documents, and you want live queries, optimistic edits, and automatic recovery after disconnects without hand-writing the sync loop.

Choose it when:

- The Durable Object already exposes, or can expose, a [`DurabilitySocket`](/primitives/socket/) with a snapshot method and outbound row events.
- The UI edits rows optimistically and the server confirms them through RPC calls or events.

Choose something simpler when:

- **The UI only reacts to events** and does not query a local collection: use [`DurabilitySocketClient`](/primitives/client/) handlers directly.
- **The data does not change while the page is open:** fetch it once over HTTP.

## Example

This collection loads the `TodoList` object's rows from `list()`, keeps them current from `created` and `updated` events, and forwards optimistic inserts and toggles to the object. `TodoList` is the Durable Object from the [socket guide](/primitives/socket/):

```ts
import { createCollection } from '@tanstack/db';
import { socketCollectionOptions } from '@durability/tanstack-db';
import { DurabilitySocketClient } from 'durability/client';
import type { Todo, TodoList } from './worker';

const client = new DurabilitySocketClient<TodoList['socket']>({
  url: (listId) => `wss://todos.example.com/lists/${listId}/ws`,
});

export const todosFor = (listId: string) =>
  createCollection(
    socketCollectionOptions<TodoList['socket'], Todo, string>({
      id: `todos:${listId}`,
      connection: client.connect(listId),
      getKey: (todo) => todo.id,
      snapshot: (rpc) => rpc.list(),
      on: {
        created: (todo) => ({ type: 'insert', value: todo }),
        updated: (todo) => ({ type: 'update', value: todo }),
      },
      // createTodo is a durable operation: its response is only acceptance,
      // so wait for the created event before dropping the optimistic row.
      onInsert: async ({ transaction, rpc, awaitSynced }) => {
        for (const { modified } of transaction.mutations) {
          await rpc.createTodo({ id: modified.id, payload: modified });
        }

        await awaitSynced();
      },
      onUpdate: async ({ transaction, rpc }) => {
        for (const { key } of transaction.mutations) {
          await rpc.toggle(key);
        }
      },
    })
  );

const todos = todosFor('personal');
todos.insert({ id: crypto.randomUUID(), title: 'Ship it', done: false });
```

**Expected behavior:**

- The first subscription runs `snapshot` and fills the collection; live queries over `todos` update as `created` and `updated` events arrive.
- `todos.insert(...)` shows the row at once, calls `createTodo`, and keeps the optimistic row until the `created` event for that key has been applied. If the call rejects, the insert is rolled back.
- After a disconnect the socket replays missed events; when it cannot, `snapshot` runs again and replaces every synced row, with pending optimistic rows applied on top.

The complete, typechecked version lives in [`examples/realtime-todos`](https://github.com/avenceslau/durability/blob/main/examples/realtime-todos).

## Why does it exist?

TanStack DB needs a sync function that loads initial rows, applies live changes, and confirms optimistic mutations. Writing one over a raw socket means deciding when to reload a snapshot, dropping events already reflected in that snapshot, keeping optimistic rows visible until the server's confirming event arrives, and rolling them back on failure.

**What it guarantees:**

- **Snapshots on resync:** the snapshot runs on the first subscription and whenever the socket reports an unreplayable gap, and events received while it is in flight are dropped because the snapshot already reflects them.
- **Idempotent event inserts:** inserts from events are applied as full-row upserts, so a repeated event is harmless.
- **Typed mutations:** `onInsert`, `onUpdate`, and `onDelete` receive the connection's typed `rpc` and `awaitSynced({ timeoutMs })`.

**Where those guarantees stop:**

- **Keys are never remapped:** generate row IDs on the client so the optimistic row and the server's row share a key.
- **Durable operations confirm later:** their RPC response is only acceptance, so call `awaitSynced()` before returning or the optimistic row disappears early. `awaitSynced` resolves after its timeout (30 seconds by default) even without a confirming write.
- **No mutation replay:** a call lost mid-flight rejects with `SocketConnectionLostError` and is not retried; route retried mutations through `Durability` with a stable ID.
- **Snapshot handlers must stay synchronous with storage:** awaiting anything other than storage in the object's snapshot method breaks the in-order assumption that lets in-flight events be dropped.
- **The adapter does not own the connection:** it subscribes and unsubscribes but never closes it.

## Related

See [live job dashboards](/compositions/job-dashboard/) for a socket-backed read model, and the [TanStack DB reference](/reference/tanstack-db/) for `collection.utils.write`, `onDelete`, and lifecycle details.
