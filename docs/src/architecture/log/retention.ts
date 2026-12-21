import retention from '../../../../packages/durability/src/log/retention.ts?raw';
import { sourceExcerpt } from '../../lib/architecture.ts';

const retentionFile = 'packages/durability/src/log/retention.ts';

export const trim = sourceExcerpt(
  retention,
  retentionFile,
  'trim',
  'Select the oldest records for removal',
  '  #expiring(',
  '        (this.#cutoff !== undefined && row.appended_at < this.#cutoff)\n      );\n    });\n  }'
);

export const flush = sourceExcerpt(
  retention,
  retentionFile,
  'flush',
  'Flush the oldest records to cold storage',
  '  async flushExpired<Body>(',
  '    return flush;\n  }'
);
