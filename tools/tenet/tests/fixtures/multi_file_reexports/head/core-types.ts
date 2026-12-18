// Core type definitions
// HEAD version with BREAKING CHANGE: Entity has new required 'version' property

export interface Entity {
  id: string;
  version: number;  // NEW REQUIRED PROPERTY - Breaking change
}

export interface Timestamped {
  createdAt: Date;
  updatedAt: Date;
}

export type Result<T> =
  | { success: true; data: T }
  | { success: false; error: string };
