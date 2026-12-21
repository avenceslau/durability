export function status(output: Buffer) {
  const report = JSON.parse(output.toString());
  const summary = report.summary;
  const coverage = report.coverage;
  const { forwards_compat_impacts: forward = [] } = report;
  const { forwards_compat_impacts_count: count = 0 } = summary;

  if (!Array.isArray(forward) || forward.length !== count) {
    return null;
  }

  const { incomplete = false, unresolved_callers: unresolved = [] } =
    coverage ?? {};

  if (
    incomplete !== false ||
    !Array.isArray(unresolved) ||
    unresolved.length > 0
  ) {
    return null;
  }

  if (!('packages' in report)) {
    if (
      'service_binding_impacts' in report ||
      'service_binding_impacts_count' in summary ||
      'packages_analyzed' in summary ||
      !Array.isArray(report.breaking_changes) ||
      report.breaking_changes.length !== summary.breaking_changes_count ||
      !Number.isSafeInteger(summary.classes_checked) ||
      summary.classes_checked < 1
    ) {
      return null;
    }

    return report.breaking_changes.length + forward.length > 0 ? 1 : 0;
  }

  const skipped = coverage?.skipped_packages;

  if (
    !['callsites', 'conservative'].includes(coverage?.forward) ||
    !(skipped instanceof Object) ||
    Array.isArray(skipped) ||
    Object.keys(skipped).length > 0
  ) {
    return null;
  }

  if (
    'breaking_changes' in report ||
    !('forwards_compat_impacts_count' in summary) ||
    !Array.isArray(report.packages) ||
    !report.packages.length ||
    report.packages.length !== summary.packages_analyzed ||
    !Array.isArray(report.service_binding_impacts) ||
    report.service_binding_impacts.length !==
      summary.service_binding_impacts_count
  ) {
    return null;
  }

  let changes = 0;
  let classes = 0;

  for (const pkg of report.packages) {
    if (
      !pkg.package_name ||
      !pkg.package_path ||
      !Number.isSafeInteger(pkg.classes_checked) ||
      pkg.classes_checked < 0 ||
      !Array.isArray(pkg.breaking_changes)
    ) {
      return null;
    }

    changes += pkg.breaking_changes.length;
    classes += pkg.classes_checked;
  }

  if (!classes || changes !== summary.breaking_changes_count) {
    return null;
  }

  return changes + report.service_binding_impacts.length + forward.length > 0
    ? 1
    : 0;
}
