// UserService Durable Object with getByName RPC method
// HEAD version: added required parameter (breaking change)
import { DurableObject } from "cloudflare:workers";

interface User {
    id: string;
    name: string;
}

export class UserService extends DurableObject {
    // Breaking change: added required parameter 'includeDeleted'
    getByName(name: string, includeDeleted: boolean): User {
        return { id: "123", name };
    }

    fetchAll(): User[] {
        return [];
    }
}
