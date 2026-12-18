// UserService Durable Object with getByName RPC method
import { DurableObject } from "cloudflare:workers";

interface User {
    id: string;
    name: string;
}

export class UserService extends DurableObject {
    // This is an RPC method named getByName (same as the namespace method)
    getByName(name: string): User {
        return { id: "123", name };
    }

    fetchAll(): User[] {
        return [];
    }
}
