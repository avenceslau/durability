import { DurableObject } from "cloudflare:workers";
import { User, Config } from "./schema";

export class MyDurableObject extends DurableObject {
  /**
   * Create a new user. The input is typed using a Zod inferred type.
   */
  async createUser(input: User): Promise<string> {
    return input.id;
  }

  /**
   * Update configuration.
   */
  async updateConfig(config: Config): Promise<void> {
    console.log("Config updated:", config);
  }

  /**
   * Get all users.
   */
  async getUsers(): Promise<User[]> {
    return [];
  }
}
