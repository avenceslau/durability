import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  uploadFile as uploadR2Multipart,
  type UploadState as R2MultipartStatus,
  type UploadTransport as R2MultipartTransport,
} from './client.ts';

function advanceRetryTimers() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.setTimerTickMode('nextTimerAsync');
}

function uploadFixture() {
  const file = new Blob(['abcdefgh']);

  const plan: R2MultipartStatus = {
    key: 'staging/test',
    size: file.size,
    status: 'uploading',
    expiresAt: Date.now() + 60_000,
    partCount: 4,
    maxConcurrentParts: 3,
    missingParts: Array.from({ length: 4 }, (_, index) => ({
      partNumber: index + 1,
      start: index * 2,
      end: index * 2 + 2,
    })),
    etag: null,
  };

  const parts = new Map<number, string>();
  const result = { key: plan.key, size: file.size, etag: 'complete' };
  const setup = vi.fn<R2MultipartTransport['setup']>(async () => plan);

  const uploadPart = vi.fn<R2MultipartTransport['uploadPart']>(
    async (partNumber, body) => {
      parts.set(partNumber, await new Response(body).text());

      return { partNumber, etag: `part-${partNumber}` };
    }
  );

  const complete = vi.fn<R2MultipartTransport['complete']>(async () => result);

  return {
    file,
    plan,
    parts,
    result,
    transport: { setup, uploadPart, complete },
  };
}

describe('browser multipart client', () => {
  it('resumes missing parts and reports acknowledged-byte progress', async () => {
    const { file, plan, parts, result, transport } = uploadFixture();
    plan.missingParts.shift();
    const progress: number[] = [];

    expect(
      await uploadR2Multipart(file, transport, {
        onProgress: ({ uploadedBytes }) => progress.push(uploadedBytes),
      })
    ).toEqual(result);
    expect(transport.uploadPart).toHaveBeenCalledTimes(3);
    expect([...parts.entries()].sort()).toEqual([
      [2, 'cd'],
      [3, 'ef'],
      [4, 'gh'],
    ]);
    expect(progress).toEqual([2, 4, 6, 8]);
    expect(transport.complete).toHaveBeenCalledOnce();
  });

  it.each([
    { requested: undefined, serverLimit: 3, expected: 3 },
    { requested: 1, serverLimit: 3, expected: 1 },
    { requested: 2, serverLimit: 3, expected: 2 },
    { requested: 10, serverLimit: 3, expected: 3 },
    { requested: undefined, serverLimit: 1, expected: 1 },
    { requested: 3, serverLimit: 2, expected: 2 },
  ])(
    'caps requested concurrency $requested by server limit $serverLimit',
    async ({ requested, serverLimit, expected }) => {
      const { file, plan, transport } = uploadFixture();
      plan.maxConcurrentParts = serverLimit;
      const send = transport.uploadPart.getMockImplementation()!;
      let inFlight = 0;
      let peak = 0;
      transport.uploadPart.mockImplementation(async (...args) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const receipt = await send(...args);
        inFlight -= 1;

        return receipt;
      });

      const options = requested === undefined ? {} : { concurrency: requested };
      await uploadR2Multipart(file, transport, options);
      expect(transport.uploadPart).toHaveBeenCalledTimes(4);
      expect(peak).toBe(expected);
    }
  );

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid client concurrency %s before setup',
    async (concurrency) => {
      const { file, transport } = uploadFixture();

      await expect(
        uploadR2Multipart(file, transport, { concurrency })
      ).rejects.toThrow('Concurrency');
      expect(transport.setup).not.toHaveBeenCalled();
    }
  );

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid server concurrency %s before uploading',
    async (limit) => {
      const { file, plan, transport } = uploadFixture();
      plan.maxConcurrentParts = limit;

      await expect(uploadR2Multipart(file, transport)).rejects.toThrow(
        'server concurrency'
      );
      expect(transport.uploadPart).not.toHaveBeenCalled();
      expect(transport.complete).not.toHaveBeenCalled();
    }
  );

  it('retries setup before reading any file parts', async () => {
    const { file, transport } = uploadFixture();
    advanceRetryTimers();
    transport.setup.mockRejectedValueOnce(new Error('Setup response lost'));

    await uploadR2Multipart(file, transport);
    expect(transport.setup).toHaveBeenCalledTimes(2);
    expect(transport.uploadPart).toHaveBeenCalledTimes(4);
  });

  it('recreates a consumed stream on retry and retries an uncertain completion', async () => {
    const { file, plan, transport } = uploadFixture();
    advanceRetryTimers();
    plan.missingParts = [plan.missingParts[0]!];
    const attempts: string[] = [];
    transport.uploadPart.mockImplementation(async (partNumber, body) => {
      attempts.push(await new Response(body).text());

      if (attempts.length === 1) {
        throw new Error('Acknowledgement lost');
      }

      return { partNumber, etag: 'part' };
    });
    transport.complete.mockRejectedValueOnce(
      new Error('Completion reply lost')
    );

    await uploadR2Multipart(file, transport);
    expect(attempts).toEqual(['ab', 'ab']);
    expect(transport.complete).toHaveBeenCalledTimes(2);
  });

  it.each(['completing', 'completed'] as const)(
    'reconciles %s through complete, not an empty missing list',
    async (status) => {
      const { file, plan, transport, result } = uploadFixture();
      plan.status = status;
      plan.missingParts = [];

      expect(await uploadR2Multipart(file, transport)).toEqual(result);
      expect(transport.uploadPart).not.toHaveBeenCalled();
      expect(transport.complete).toHaveBeenCalledOnce();
    }
  );

  it('never reports success when all parts are sent but completion keeps failing', async () => {
    const { file, plan, transport } = uploadFixture();
    plan.missingParts = [];
    advanceRetryTimers();
    const start = Date.now();
    transport.complete.mockRejectedValue(new Error('R2 unavailable'));

    await expect(uploadR2Multipart(file, transport)).rejects.toThrow(
      'R2 unavailable'
    );
    expect(transport.complete).toHaveBeenCalledTimes(3);
    expect(Date.now() - start).toBe(750);
  });

  it.each(['aborted', 'aborting', 'creating'] as const)(
    'does not upload in %s state',
    async (status) => {
      const { file, plan, transport } = uploadFixture();
      plan.status = status;

      await expect(uploadR2Multipart(file, transport)).rejects.toThrow(
        /aborted|not ready/u
      );
      expect(transport.uploadPart).not.toHaveBeenCalled();
      expect(transport.complete).not.toHaveBeenCalled();
    }
  );

  it('rejects mismatched sizes and invalid or overlapping ranges before sending bytes', async () => {
    const { file, plan, transport } = uploadFixture();
    plan.size += 1;
    await expect(uploadR2Multipart(file, transport)).rejects.toThrow(
      'source file'
    );
    plan.size = file.size;
    plan.missingParts[1]!.start = 1;
    await expect(uploadR2Multipart(file, transport)).rejects.toThrow(
      'byte ranges'
    );
    expect(transport.uploadPart).not.toHaveBeenCalled();
  });

  it('cancels retries without completing or destroying server state', async () => {
    const { file, transport } = uploadFixture();
    const controller = new AbortController();
    const cancelled = new Error('Pause upload');
    transport.uploadPart.mockImplementation(async (_number, body, signal) => {
      await new Response(body).arrayBuffer();
      controller.abort(cancelled);
      signal.throwIfAborted();
      throw new Error('Expected cancellation');
    });

    await expect(
      uploadR2Multipart(file, transport, { signal: controller.signal })
    ).rejects.toBe(cancelled);
    expect(transport.complete).not.toHaveBeenCalled();
    expect(transport.uploadPart.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('cancels a backoff wait without issuing another request', async () => {
    const { file, transport } = uploadFixture();
    const controller = new AbortController();
    transport.setup.mockRejectedValue(new Error('Offline'));
    setTimeout(() => controller.abort(new Error('Paused')), 10);

    await expect(
      uploadR2Multipart(file, transport, {
        signal: controller.signal,
      })
    ).rejects.toThrow('Paused');
    expect(transport.setup).toHaveBeenCalledOnce();
    expect(transport.uploadPart).not.toHaveBeenCalled();
  });

  it('honors an already aborted signal without contacting the server', async () => {
    const { file, transport } = uploadFixture();
    const controller = new AbortController();
    controller.abort(new Error('Cancelled'));

    await expect(
      uploadR2Multipart(file, transport, { signal: controller.signal })
    ).rejects.toThrow('Cancelled');
    expect(transport.setup).not.toHaveBeenCalled();
  });

  it('stops sibling senders and does not complete after exhausted part retries', async () => {
    const { file, transport } = uploadFixture();
    advanceRetryTimers();
    transport.uploadPart.mockRejectedValue(new Error('Part rejected'));

    await expect(uploadR2Multipart(file, transport)).rejects.toThrow(
      'Part rejected'
    );
    expect(transport.complete).not.toHaveBeenCalled();
    expect(transport.uploadPart.mock.calls.every(([part]) => part <= 3)).toBe(
      true
    );
  });

  it('rejects a completion receipt for another upload', async () => {
    const { file, transport, result } = uploadFixture();
    transport.complete.mockResolvedValue({ ...result, key: 'another/key' });

    await expect(uploadR2Multipart(file, transport)).rejects.toThrow(
      'completion'
    );
  });

  it('preserves the options object as receiver for onProgress', async () => {
    const { file, transport } = uploadFixture();
    const reported: number[] = [];

    const options = {
      reported,
      onProgress(progress: { uploadedBytes: number }) {
        this.reported.push(progress.uploadedBytes);
      },
    };

    await uploadR2Multipart(file, transport, options);
    expect(options.reported[0]).toBe(0);
    expect(options.reported[options.reported.length - 1]).toBe(file.size);
  });
});
