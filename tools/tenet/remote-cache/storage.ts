export const lifetimeMs = 604800 * 1000;

export function objectKey(namespace: string, digest: string) {
  return `${namespace}/v1/${digest}`;
}
