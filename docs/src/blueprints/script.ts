import { stripTypeScriptTypes } from 'node:module';
import { minifySync } from 'vite-plus';

// Sandboxed drawings use classic inline scripts, outside Astro's client bundle.
export function blueprintScript(source: string): string {
  const script = stripTypeScriptTypes(source);

  if (import.meta.env.DEV) {
    return script;
  }

  const { code, errors } = minifySync('blueprint.js', script, {
    module: false,
  });

  if (errors.length) {
    throw new Error(errors.map((error) => error.message).join('\n'));
  }

  return code;
}
