import type { StandardSchemaV1 } from '@standard-schema/spec';

/** Thrown to the caller when an inbound payload fails its schema. */
export class SocketInputError extends Error {
  readonly issues: readonly StandardSchemaV1.Issue[];

  constructor(method: string, issues: readonly StandardSchemaV1.Issue[]) {
    super(
      `Invalid input for "${method}": ${issues.map((issue) => issue.message).join('; ')}`
    );
    this.name = 'SocketInputError';
    this.issues = issues;
  }
}
