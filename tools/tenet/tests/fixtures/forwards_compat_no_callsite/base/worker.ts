import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
    async existingMethod(): Promise<string> {
        return "existing";
    }

    async anotherExistingMethod(input: string): Promise<void> {
        console.log(input);
    }
}
