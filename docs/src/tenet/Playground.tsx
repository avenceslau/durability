import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import { analyze, verdict, type Analysis, type Report } from './report';

const shortShaDigits = 12;

function Revision({ label, side }: { label: string; side: Report['head'] }) {
  const { repository, sha, workers } = side;

  return (
    <section className="min-w-0 space-y-2 rounded-xl border border-border bg-card p-4 text-sm">
      <h3 className="font-semibold">
        {label} · {repository}
      </h3>
      <a
        className="font-mono underline"
        href={`https://github.com/${repository}/commit/${sha}`}
        title={sha}
      >
        {sha.slice(0, shortShaDigits)}
      </a>
      <p className="text-muted-foreground">
        {side.reason.replace(/\b([a-f0-9]{12})[a-f0-9]{28}\b/gi, '$1')}
      </p>
      <p>
        <strong>
          {side.workersAnalyzed}/{side.workersDiscovered}
        </strong>{' '}
        Workers ·{' '}
        <strong>
          {side.methodsAnalyzed}/{side.methodsDiscovered}
        </strong>{' '}
        RPC methods analyzed
      </p>
      <p className="text-muted-foreground">
        Candidate configs: {side.configs.length}
      </p>
      {side.gaps.map((gap, index) => (
        <p key={index}>
          <strong>Coverage gap:</strong> {gap}
        </p>
      ))}
      {workers.map((worker) => (
        <div key={worker.config} className="border-t border-border pt-2">
          <details>
            <summary className="cursor-pointer">
              <code>{worker.config}</code>
            </summary>
            <p>
              Worker: {worker.name ?? 'Unnamed'} · Package root:{' '}
              {worker.packageRoot}
            </p>
            {worker.services.map(({ binding, service }, index) => (
              <p key={index}>
                Service: {binding} → {service}
              </p>
            ))}
            {worker.objects.map((object, index) => (
              <p key={index}>
                Durable Object: {object.name} → {object.class_name}
              </p>
            ))}
          </details>
          {worker.gaps.map((gap, index) => (
            <p key={index}>
              <strong>Coverage gap:</strong> {gap}
            </p>
          ))}
        </div>
      ))}
    </section>
  );
}

function FindingsAndCoverage({ report }: { report: Report }) {
  const { base, head, findings } = report;

  return (
    <div className="space-y-4">
      <p className="text-sm">
        Explicit RPC signatures only. Not checked: {report.excluded.join(', ')}.
      </p>
      {findings.length > 0 && (
        <section className="space-y-3 rounded-xl border border-danger bg-danger-muted p-4">
          <h3 className="font-semibold">
            Breaking changes ({findings.length})
          </h3>
          {findings.map((change, index) => (
            <div key={index} className="space-y-1 text-sm">
              <strong>
                {change.class_name}
                {change.method_name && `.${change.method_name}`}
                {change.param_name && ` (${change.param_name})`}
              </strong>
              <p>
                {change.reason ??
                  change.type.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()}
              </p>
              <a className="font-mono underline" href={change.url}>
                {change.file_path}
                {new URL(change.url).hash}
              </a>
            </div>
          ))}
          <a className="block text-sm underline" href="/tenet/safe-rollouts/">
            How to roll out an RPC change safely
          </a>
        </section>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {base && <Revision label="Base" side={base} />}
        <Revision label="Head" side={head} />
      </div>
      <p className="text-sm text-muted-foreground">
        GitHub: {report.usage.requests} requests · {report.usage.bytes} bytes
        read
      </p>
    </div>
  );
}

const github =
  /^https:\/\/github\.com\/[a-z\d-]+\/[\w.-]+(?:\/pull\/[1-9]\d*)?\/?$/i;

export function Playground() {
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);

  const [{ report, error }, setAnalysis] = useState<Analysis>({});

  const [pending, setPending] = useState(false);

  useEffect(() => () => request.current?.abort(), []);

  function reset() {
    request.current?.abort();
    setPending(false);
    setAnalysis({});
    input.current?.focus();
  }

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const url = input.current?.value.trim() ?? '';

    if (!github.test(url)) {
      setAnalysis({
        error:
          'Paste https://github.com/owner/repo or https://github.com/owner/repo/pull/123 without credentials or query parameters.',
      });
      input.current?.focus();

      return;
    }

    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setAnalysis({});

    const analysis = await analyze(url, controller.signal);

    if (!controller.signal.aborted) {
      setAnalysis(analysis);
      setPending(false);
    }
  }

  return (
    <div className="space-y-4">
      <form className="space-y-2" noValidate onSubmit={submit} onReset={reset}>
        <label className="block font-semibold" htmlFor="github-url">
          Public GitHub repository or pull request URL
        </label>
        <div className="flex flex-wrap gap-2">
          <div className="min-w-0 grow basis-72">
            <Input
              id="github-url"
              ref={input}
              type="url"
              size="lg"
              className="w-full"
              required
              autoComplete="off"
              spellCheck={false}
              placeholder="https://github.com/owner/repo"
              readOnly={pending}
              onChange={() => setAnalysis({})}
            />
          </div>
          <Button type="submit" size="lg" variant="primary" disabled={pending}>
            Analyze
          </Button>
          <Button type="reset" size="lg" variant="secondary">
            Reset
          </Button>
        </div>
      </form>
      <div role="status" aria-atomic="true">
        {pending && 'Reading public files and comparing signatures…'}
        {error && (
          <p>
            <strong>Incomplete analysis:</strong> {error}
          </p>
        )}
        {report && <h2 className="text-xl font-semibold">{verdict(report)}</h2>}
      </div>
      {report && <FindingsAndCoverage report={report} />}
    </div>
  );
}
