import { DurableObject } from "cloudflare:workers";
import { User, Config } from "./schema";

export class MyDurableObject extends DurableObject {
  /**
   * Create a new user. The input is typed using a Zod inferred type.
   * BREAKING: User type now requires 'role' field
   */
  async createUser(input: User): Promise<string> {
    return input.id;
  }

  /**
   * Update configuration.
   * BREAKING: Config type now requires 'region' field
   */
  async updateConfig(config: Config): Promise<void> {
    console.log("Config updated:", config);
  }

  /**
   * Get all users.
   * BREAKING: Return type changed - User now has 'role' field
   */
  async getUsers(): Promise<User[]> {
    return [];
  }
}
