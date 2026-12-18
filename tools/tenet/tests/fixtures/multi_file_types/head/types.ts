// Shared type definitions
// HEAD version with BREAKING CHANGE: BaseEntity has new required 'version' property

export type UserId = string;

// BREAKING: Added required 'version' property
// This propagates to User, UserResponse
export interface BaseEntity {
  id: UserId;
  createdAt: Date;
  version: number;  // NEW REQUIRED PROPERTY
}

export interface User extends BaseEntity {
  name: string;
  email: string;
}

export type UserResponse = {
  user: User;
  token: string;
};

// Type alias chain - BREAKING: Added required 'region' property
export type Config = {
  apiUrl: string;
  timeout: number;
  region: string;  // NEW REQUIRED PROPERTY
};

export type AppConfig = Config & {
  debug: boolean;
};
