export const maxBytes = 256 * 1024;
export const nonceBytes = 12;
export const envelopeBytes = nonceBytes + 16;
export const tokenPattern = /^[a-f0-9]{64}$/;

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
