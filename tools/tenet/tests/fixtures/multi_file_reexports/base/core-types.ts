// Core type definitions

export interface Entity {
  id: string;
}

export interface Timestamped {
  createdAt: Date;
  updatedAt: Date;
}

export type Result<T> =
  | { success: true; data: T }
  | { success: false; error: string };
