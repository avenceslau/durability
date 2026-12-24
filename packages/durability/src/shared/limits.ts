/** The most keys one operation, alarm occurrence, or fanout delivery may memoize. */
export const maxMemosPerRecord = 1_000;

/** The largest serialized memoized result, in UTF-8 bytes. */
export const maxMemoBytes = 1_048_576;

/**
 * A single object holds a hot window, not an unbounded log, so the byte
 * budget is capped well below the platform's per-object limit.
 */
export const maxLogBytes = 1_073_741_824;
