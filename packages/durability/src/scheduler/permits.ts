export function createPermitPool(limit: number) {
  let availablePermits = limit;
  const permitWaiters: Array<(release: () => void) => void> = [];

  function resize(nextLimit: number) {
    // Permits already handed out stay out; raising the limit frees more now.
    availablePermits += nextLimit - limit;
    limit = nextLimit;

    while (availablePermits > 0 && permitWaiters.length > 0) {
      const waiter = permitWaiters.shift()!;
      availablePermits -= 1;
      waiter(createRelease());
    }
  }

  function tryAcquirePermit(): (() => void) | undefined {
    if (availablePermits <= 0) {
      return undefined;
    }

    availablePermits -= 1;

    return createRelease();
  }

  function acquirePermit(): Promise<() => void> {
    const release = tryAcquirePermit();

    if (release) {
      return Promise.resolve(release);
    }

    return new Promise((resolve) => {
      permitWaiters.push(resolve);
    });
  }

  function createRelease(): () => void {
    let released = false;

    return () => {
      if (released) {
        return;
      }

      released = true;
      availablePermits += 1;

      if (availablePermits <= 0) {
        return;
      }

      const waiter = permitWaiters.shift();

      if (waiter) {
        availablePermits -= 1;
        waiter(createRelease());
      }
    };
  }

  async function runConcurrent<Item>(
    items: Item[],
    worker: (item: Item) => Promise<void>
  ): Promise<void> {
    let nextIndex = 0;
    await Promise.all(
      Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (nextIndex < items.length) {
          const item = items[nextIndex++];

          if (item !== undefined) {
            // eslint-disable-next-line no-await-in-loop
            await worker(item);
          }
        }
      })
    );
  }

  return { resize, tryAcquirePermit, acquirePermit, runConcurrent };
}
