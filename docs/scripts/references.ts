const packages = [
  ['storage', 'Storage'],
  ['transforms', 'RPC transforms'],
  ['lint', 'Lint rules'],
  ['tanstack-db', 'TanStack DB'],
] as const;

export const references = packages.map(([name, title]) => ({
  name,
  title,
  output: `src/content/docs/reference/${name}.md`,
}));
