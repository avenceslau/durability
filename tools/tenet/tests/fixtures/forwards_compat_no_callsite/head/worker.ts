import { DurableObject } from "cloudflare:workers";

export class MyDurableObject extends DurableObject {
    async existingMethod(): Promise<string> {
        return "existing";
    }

    async anotherExistingMethod(input: string): Promise<void> {
        console.log(input);
    }

    // New method - should be detected by --no-callsite-analysis
    async newMethod(): Promise<number> {
        return 42;
    }

    // Another new method
    async brandNewFeature(data: { key: string }): Promise<boolean> {
        return data.key.length > 0;
    }
}
