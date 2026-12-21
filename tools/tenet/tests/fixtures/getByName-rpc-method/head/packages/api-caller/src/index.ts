// API Caller that uses both namespace getByName and RPC getByName
import { WorkerEntrypoint } from "cloudflare:workers";

interface Env {
    USER_SERVICE: DurableObjectNamespace;
}

export default class ApiCaller extends WorkerEntrypoint<Env> {
    async handleRequest(userId: string, userName: string) {
        // This calls getByName on the namespace (to get stub) and then
        // getByName on the stub (RPC method)
        // Only the second getByName should be detected as an RPC call
        const namespace = { a: this.env.USER_SERVICE }
        const user = await namespace.a.getByName(userId).getByName(userName);

        return user;
    }
}
