import type {
  R2MultipartClientOptions,
  R2MultipartResult,
  R2MultipartStatus,
  R2MultipartTransport,
} from './types.ts';

export type {
  R2MultipartTransport as UploadTransport,
  R2MultipartStatus as UploadState,
  R2MultipartResult as UploadReceipt,
  R2MultipartClientOptions as UploadOptions,
  R2MultipartProgress as UploadProgress,
  R2MultipartPart as UploadPart,
  R2MultipartPartReceipt as UploadPartReceipt,
  R2MultipartSetup as UploadSetup,
} from './types.ts';

const maxAttempts = 3;
const retryDelayMs = 250;

async function retry<Result>(
  send: () => Promise<Result>,
  signal: AbortSignal
): Promise<Result> {
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();

    try {
      const response = await send();
      signal.throwIfAborted();

      return response;
    } catch (error) {
      signal.throwIfAborted();

      if (attempt === maxAttempts) {
        throw error;
      }
    }

    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };

      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel);
        resolve();
      }, retryDelayMs * attempt);

      signal.addEventListener('abort', cancel, { once: true });
    });
  }
}

function missingBytes(plan: R2MultipartStatus, size: number) {
  if (
    plan.size !== size ||
    !Number.isSafeInteger(plan.partCount) ||
    plan.partCount < 1
  ) {
    throw new Error('Multipart setup does not match the source file');
  }

  const partNumbers = new Set<number>();
  let previousEnd = 0;
  let remainingBytes = 0;

  for (const part of [...plan.missingParts].sort(
    (left, right) => left.start - right.start
  )) {
    if (
      !Number.isSafeInteger(part.partNumber) ||
      part.partNumber < 1 ||
      part.partNumber > plan.partCount ||
      partNumbers.has(part.partNumber) ||
      !Number.isSafeInteger(part.start) ||
      !Number.isSafeInteger(part.end) ||
      part.start < previousEnd ||
      part.start < 0 ||
      part.end <= part.start ||
      part.end > size
    ) {
      throw new Error('Invalid multipart byte ranges');
    }

    partNumbers.add(part.partNumber);
    previousEnd = part.end;
    remainingBytes += part.end - part.start;
  }

  return remainingBytes;
}

/** Resumes one upload from the same immutable Blob and waits for durable completion. */
export async function uploadFile(
  file: Blob,
  transport: R2MultipartTransport,
  options: R2MultipartClientOptions = {}
): Promise<R2MultipartResult> {
  if (!Number.isSafeInteger(file.size) || file.size < 1) {
    throw new RangeError('Multipart uploads require a non-empty Blob');
  }

  const requestedConcurrency = options.concurrency ?? null;

  if (
    requestedConcurrency !== null &&
    (!Number.isSafeInteger(requestedConcurrency) || requestedConcurrency < 1)
  ) {
    throw new RangeError('Concurrency must be a positive safe integer');
  }

  const inputSignal = options.signal ?? null;

  const onProgress =
    options.onProgress === undefined
      ? () => undefined
      : options.onProgress.bind(options);

  const controller = new AbortController();

  const cancel = () =>
    controller.abort(inputSignal === null ? undefined : inputSignal.reason);

  if (inputSignal !== null) {
    inputSignal.throwIfAborted();
    inputSignal.addEventListener('abort', cancel, { once: true });
  }

  const { signal } = controller;

  try {
    const plan = await retry(() => transport.setup(file.size, signal), signal);

    if (
      !Number.isSafeInteger(plan.maxConcurrentParts) ||
      plan.maxConcurrentParts < 1
    ) {
      throw new Error('Invalid server concurrency limit');
    }

    const concurrentParts = Math.min(
      requestedConcurrency ?? plan.maxConcurrentParts,
      plan.maxConcurrentParts
    );

    let uploadedBytes = file.size - missingBytes(plan, file.size);

    switch (plan.status) {
      case 'aborting':
      case 'aborted':
        throw new Error('Multipart upload was aborted; use a new upload ID');
      case 'creating':
        throw new Error('Multipart upload setup is not ready');
      case 'uploading':
      case 'completing':
      case 'completed':
        break;
      default:
        throw new Error('Unknown multipart upload status');
    }

    onProgress({ uploadedBytes, totalBytes: file.size });

    if (plan.status === 'uploading') {
      let nextPart = 0;

      const sendParts = async () => {
        try {
          while (nextPart < plan.missingParts.length) {
            signal.throwIfAborted();
            const part = plan.missingParts[nextPart++]!;

            const receipt = await retry(
              () =>
                transport.uploadPart(
                  part.partNumber,
                  file.slice(part.start, part.end).stream(),
                  signal
                ),
              signal
            );

            if (receipt.partNumber !== part.partNumber || !receipt.etag) {
              throw new Error('Invalid multipart part acknowledgement');
            }

            uploadedBytes += part.end - part.start;
            onProgress({ uploadedBytes, totalBytes: file.size });
          }
        } catch (error) {
          controller.abort(error);
          throw error;
        }
      };

      const outcomes = await Promise.allSettled(
        Array.from(
          { length: Math.min(concurrentParts, plan.missingParts.length) },
          sendParts
        )
      );

      const failed = outcomes.find((outcome) => outcome.status === 'rejected');

      if (failed?.status === 'rejected') {
        throw failed.reason;
      }
    }

    const completed = await retry(() => transport.complete(signal), signal);

    if (
      completed.key !== plan.key ||
      completed.size !== file.size ||
      !completed.etag
    ) {
      throw new Error('Multipart completion does not match the source file');
    }

    return completed;
  } finally {
    if (inputSignal !== null) {
      inputSignal.removeEventListener('abort', cancel);
    }
  }
}
