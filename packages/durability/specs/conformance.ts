import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { check, compile } from 'tla';

export type RecordedStep = {
  action?: string;
  state: Record<string, boolean | number | string>;
};

type Mistake = { replace: string; with: string };

async function load(model: string, mistake?: Mistake) {
  const fileName = fileURLToPath(new URL(model, import.meta.url));
  const source = await readFile(fileName, 'utf8');

  if (mistake === undefined) {
    return compile({ source, fileName });
  }

  if (!source.includes(mistake.replace)) {
    throw new Error(`${model} does not contain ${mistake.replace}`);
  }

  return compile({
    source: source.replace(mistake.replace, mistake.with),
    fileName,
  });
}

const silent = { onPrint: () => {} };

export async function compareWithModel(
  model: string,
  recordings: RecordedStep[][],
  mistake?: Mistake
) {
  const spec = await load(model, mistake);

  const results = await Promise.all(
    recordings.map((trace) => check({ ...spec, ...silent, trace }))
  );

  return {
    accepted: results.filter(({ status }) => status === 'success').length,
    mismatched: results.filter(({ status }) => status === 'trace-mismatch')
      .length,
    brokenRules: results.flatMap(({ violation }) => violation?.name ?? []),
  };
}

export function randomFrom(seed: number): () => number {
  let state = seed;

  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;

    return state / 2 ** 32;
  };
}
