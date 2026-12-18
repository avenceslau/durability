import { DurableObject } from "cloudflare:workers";

// Test complex type scenarios

interface UserData {
  id: string;
  name: string;
  metadata?: Record<string, unknown>;
}

type Result<T> = { success: true; data: T } | { success: false; error: string };

export class MyDurableObject extends DurableObject {
  // Generic method with complex return type
  async getResult<T>(key: string): Promise<Result<T>> {
    return { success: true, data: {} as T };
  }

  // Method with tuple return
  async getPair(): Promise<[string, number]> {
    return ["hello", 42];
  }

  // Method with intersection type param
  async merge(a: UserData & { extra: boolean }): Promise<UserData> {
    return { id: a.id, name: a.name };
  }

  // Method with callback parameter
  async withCallback(
    data: string,
    callback: (result: string) => void
  ): Promise<void> {
    callback(data);
  }

  // Conditional type in return
  async conditionalReturn<T extends string | number>(
    input: T
  ): Promise<T extends string ? string[] : number[]> {
    return [] as any;
  }
}
