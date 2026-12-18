// Model definitions that build on core types

import { Entity, Timestamped, Result } from "./core-types";

// User and Post inherit the new 'version' property from Entity
export interface User extends Entity, Timestamped {
  name: string;
  email: string;
}

export interface Post extends Entity, Timestamped {
  title: string;
  content: string;
  authorId: string;
}

export type UserResult = Result<User>;
export type PostResult = Result<Post>;
