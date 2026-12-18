import { WorkerEntrypoint } from "cloudflare:workers";
import { UserData, ClientId } from "@myorg/shared";

export class ApiWorker extends WorkerEntrypoint {
  // Return type changed because UserData no longer has email
  async getUser(id: string): Promise<UserData> {
    return { id, name: "Test User" };
  }

  async createUser(data: UserData, clientId: ClientId): Promise<string> {
    return data.id;
  }

  // BREAKING: Method removed
  // async deleteUser was here but is now gone
}
