import { WorkerEntrypoint } from "cloudflare:workers";
import { UserData, ClientId } from "@myorg/shared";

export class ApiWorker extends WorkerEntrypoint {
  async getUser(id: string): Promise<UserData> {
    return { id, name: "Test User", email: "test@example.com" };
  }

  async createUser(data: UserData, clientId: ClientId): Promise<string> {
    return data.id;
  }
}
