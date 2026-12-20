import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';
import { envelopeBytes, maxBytes, nonceBytes, readBody } from './protocol.ts';
import { status } from './report.ts';

const timeoutMs = 1500;

export function configuration() {
  const {
    TENET_CACHE_URL: origin,
    TENET_CACHE_REPO: repository,
    TENET_CACHE_CLIENT_ID: clientId,
    TENET_CACHE_CLIENT_SECRET: clientSecret,
    TENET_CACHE_ENCRYPTION_KEY: secret,
  } = process.env;

  if (
    !origin ||
    !/^https:\/\/[\w.-]+(:\d+)?$/.test(origin) ||
    !repository ||
    !clientId ||
    !clientSecret ||
    !secret ||
    !/^[a-f0-9]{64}$/.test(secret) ||
    secret === clientSecret
  ) {
    return null;
  }

  return {
    origin,
    repository,
    headers: {
      'CF-Access-Client-Id': clientId,
      'CF-Access-Client-Secret': clientSecret,
    },
    secret,
    publish: process.env.TENET_CACHE_PUBLISH === '1',
  };
}

type Config = NonNullable<ReturnType<typeof configuration>>;

function encryptionKey(secret: string, key: string) {
  return createHmac('sha256', Buffer.from(secret, 'hex'))
    .update('tenet-v1:' + key)
    .digest();
}

export async function lookup(config: Config, key: string) {
  try {
    const response = await fetch(`${config.origin}/v1/results/${key}`, {
      headers: config.headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status !== 200) {
      await response.body?.cancel();

      return response.status === 404 ? 'miss' : null;
    }

    const bytes = await readBody(response);

    if (!bytes || bytes.length <= envelopeBytes) {
      return null;
    }

    const decipher = createDecipheriv(
      'aes-256-gcm',
      encryptionKey(config.secret, key),
      bytes.subarray(0, nonceBytes)
    );

    decipher.setAuthTag(bytes.subarray(nonceBytes, envelopeBytes));

    const output = Buffer.concat([
      decipher.update(bytes.subarray(envelopeBytes)),
      decipher.final(),
    ]);

    const code = status(output);

    return code === null ? null : { output, code };
  } catch {
    return null;
  }
}

export async function publish(
  config: Config,
  key: string,
  output: Buffer,
  code: number
) {
  if (!config.publish || output.length + envelopeBytes > maxBytes) {
    return;
  }

  try {
    if (status(output) !== code) {
      return;
    }

    const nonce = randomBytes(nonceBytes);

    const cipher = createCipheriv(
      'aes-256-gcm',
      encryptionKey(config.secret, key),
      nonce
    );

    const ciphertext = Buffer.concat([cipher.update(output), cipher.final()]);

    const response = await fetch(`${config.origin}/v1/publish/${key}`, {
      method: 'PUT',
      headers: config.headers,
      body: Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });

    await response.body?.cancel();
  } catch {
    // Publishing is best-effort; Tenet's local result is authoritative.
  }
}
