import { readFileSync, writeFileSync } from 'node:fs';
import npm from './package.json' with { type: 'json' };

if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(npm.version)) {
  throw new Error(`Invalid Tenet version: ${npm.version}`);
}

function updateVersion(file: string, header: RegExp) {
  const path = new URL(`../${file}`, import.meta.url);
  const original = readFileSync(path, 'utf8');
  const sections = original.split(/(?=^\[)/mu);
  const targets = sections.filter(
    (section) => header.test(section) && /^name = "tenet"$/mu.test(section)
  );
  if (targets.length !== 1) {
    throw new Error(`Expected one tenet package in ${file}`);
  }

  const [target] = targets;
  const version = /^version = "[^"\r\n]+"$/gmu;
  if (
    target.match(/^name = /gmu)?.length !== 1 ||
    target.match(version)?.length !== 1
  ) {
    throw new Error(`Expected one tenet name and version in ${file}`);
  }

  sections[sections.indexOf(target)] = target.replace(
    version,
    `version = "${npm.version}"`
  );
  return {
    path,
    original,
    updated: sections.join(''),
  };
}

const files = [
  updateVersion('Cargo.toml', /^\[package\]\s/u),
  updateVersion('Cargo.lock', /^\[\[package\]\]\s/u),
];
for (const { path, original, updated } of files) {
  if (updated !== original) {
    writeFileSync(path, updated);
  }
}
