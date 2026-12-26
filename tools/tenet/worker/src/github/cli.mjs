import { workerd } from '../../workerd.mjs';

const breakingExitCode = 1;
const incompleteExitCode = 2;
const [, , url, base, head] = process.argv;
const worker = workerd();
try {
  await worker.ready;
  const start = performance.now();
  const response = await worker.dispatchFetch('http://localhost/github', {
    method: 'POST',
    body: JSON.stringify({ url, base, head }),
  });
  const report = await response.json();
  console.log(JSON.stringify(report, null, 2));
  console.error(
    `${response.status} in ${Math.round(performance.now() - start)} ms`
  );
  if (report.status !== 'no_breaking_changes') {
    process.exitCode =
      report.status === 'breaking' ? breakingExitCode : incompleteExitCode;
  }
} finally {
  await worker.dispose();
}
