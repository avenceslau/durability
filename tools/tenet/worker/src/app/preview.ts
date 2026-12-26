import type { analyze } from '../github/analyze';

type Report = Awaited<ReturnType<typeof analyze>>;
type Inventory = Report['head'];
const maxFindings = 50;

function coverage(side: string, inventory: Inventory) {
  const { workers, workersAnalyzed } = inventory;
  const { methodsAnalyzed, methodsDiscovered } = inventory;
  return [
    `${side} ${inventory.sha}: ${workersAnalyzed}/${workers.length} Workers, ${methodsAnalyzed}/${methodsDiscovered} methods`,
    ...inventory.gaps,
    ...workers.flatMap(({ config, gaps }) =>
      gaps.map((gap) => `${config}: ${gap}`)
    ),
  ];
}

function complete(inventory: Inventory) {
  return (
    !inventory.partial &&
    inventory.workersAnalyzed > 0 &&
    inventory.workersAnalyzed === inventory.workers.length &&
    inventory.methodsAnalyzed === inventory.methodsDiscovered
  );
}

function diagnostic(change: Report['findings'][number]) {
  const target = [change.class_name, change.method_name, change.param_name]
    .filter(Boolean)
    .join('.');
  return [`${change.type}: ${target}`, change.reason]
    .filter(Boolean)
    .join(' — ');
}

export function preview(report: Report) {
  const { base, head, findings } = report;
  const covered = base && complete(base) && complete(head);
  const status = covered ? report.status : 'incomplete';
  const pass = status === 'no_breaking_changes' && !findings.length;
  const summary = [
    `Backward compatibility of explicit RPC signatures only. Excludes ${report.excluded.join(', ')}.`,
    ...(base ? coverage('Base', base) : ['Missing baseline']),
    ...coverage('Head', head),
    `Breaking changes found: ${findings.length}`,
  ];
  const annotations = [];
  for (const change of findings.slice(0, maxFindings)) {
    const message = diagnostic(change);
    summary.push(`${message}: ${change.url}`);
    // The Checks API annotates head files, never a removed class's base location.
    if (!change.location || change.type === 'ClassRemoved') {
      continue;
    }
    const { line, column } = change.location;
    annotations.push({
      path: change.file_path,
      start_line: line,
      end_line: line,
      start_column: column,
      end_column: column,
      annotation_level: 'failure',
      message,
    });
  }
  if (findings.length > maxFindings) {
    summary.push(`Preview limited to the first ${maxFindings} findings.`);
  }

  return {
    status,
    check: {
      name: 'Tenet RPC (dry run)',
      head_sha: head.sha,
      status: 'completed',
      conclusion: pass ? 'success' : 'failure',
      output: {
        title: status === 'incomplete' ? 'Incomplete analysis' : status,
        summary: summary.join('\n\n'),
        annotations,
      },
    },
  };
}
