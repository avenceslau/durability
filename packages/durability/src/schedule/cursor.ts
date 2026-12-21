export const nextTick = (
  nextOccurrence: (expression: string, after: number) => number | undefined,
  expression: string,
  now: number,
  jitterMs: number,
  startAfter = now
): number | undefined => {
  const after = Math.max(startAfter, now - jitterMs);
  const next = nextOccurrence(expression, after);

  if (next === undefined) {
    return undefined;
  }

  if (
    !Number.isSafeInteger(next) ||
    next <= after ||
    !Number.isSafeInteger(next + jitterMs)
  ) {
    throw new RangeError(
      `nextOccurrence must return undefined or a safe integer after ${after} with a safe jittered deadline, got ${String(next)}`
    );
  }

  return next;
};
