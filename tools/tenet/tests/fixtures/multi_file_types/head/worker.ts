import { DurableObject } from "cloudflare:workers";

// Worker that imports types from another file

import { User, UserResponse, AppConfig, UserId } from "./types";

export class MyDurableObject extends DurableObject {
  // Method using imported interface
  async getUser(id: UserId): Promise<User> {
    return {
      id,
      createdAt: new Date(),
      name: "test",
      email: "test@example.com",
      version: 1,
    };
  }

  // Method using imported type alias with nested interface
  async authenticate(credentials: { username: string; password: string }): Promise<UserResponse> {
    return {
      user: {
        id: "123",
        createdAt: new Date(),
        name: "test",
        email: "test@example.com",
        version: 1,
      },
      token: "abc",
    };
  }

  // Method with imported type alias as parameter
  // BREAKING: User now requires 'version' from BaseEntity
  async updateUser(user: User): Promise<void> {
    console.log(user.id, user.name, user.version);
  }

  // Method using imported chained type alias
  // BREAKING: AppConfig -> Config now requires 'region'
  async configure(config: AppConfig): Promise<void> {
    console.log(config.apiUrl, config.timeout, config.debug, config.region);
  }
}
