// Shared type definitions

export type UserId = string;

export interface BaseEntity {
  id: UserId;
  createdAt: Date;
}

export interface User extends BaseEntity {
  name: string;
  email: string;
}

export type UserResponse = {
  user: User;
  token: string;
};

// Type alias chain
export type Config = {
  apiUrl: string;
  timeout: number;
};

export type AppConfig = Config & {
  debug: boolean;
};
