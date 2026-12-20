export const maxBytes = 256 * 1024;
export const nonceBytes = 12;
export const envelopeBytes = nonceBytes + 16;

export function canonicalRepository(value: string) {
  const [host, owner, project, extra] = value.split('/');

  if (
    !host ||
    host.length > 253 ||
    !host.includes('.') ||
    !owner ||
    !project ||
    extra !== undefined ||
    /\.git$/i.test(project)
  ) {
    return null;
  }

  const label = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
  const segment = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

  if (
    !host.split('.').every((part) => label.test(part)) ||
    !/[A-Za-z]$/.test(host) ||
    ![owner, project].every(
      (part) =>
        segment.test(part) && !part.includes('..') && !part.endsWith('.')
    )
  ) {
    return null;
  }

  // Only DNS labels are universally case insensitive across forges.
  return `${host.toLowerCase()}/${owner}/${project}`;
}

export async function readBody(message: Request | Response) {
  const body = message.body;

  if (!body) {
    return null;
  }

  const bytes = new Uint8Array(maxBytes);
  let length = 0;

  for await (const chunk of body) {
    if (length + chunk.length > maxBytes) {
      return null;
    }

    bytes.set(chunk, length);
    length += chunk.length;
  }

  return bytes.slice(0, length);
}
