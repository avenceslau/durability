import { DurableObject } from "cloudflare:workers";

// Test complex type scenarios - with breaking changes

interface UserData {
  id: string;
  name: string;
  metadata?: Record<string, unknown>;
}

type Result<T> = { success: true; data: T } | { success: false; error: string };

export class MyDurableObject extends DurableObject {
  // Generic method with complex return type - unchanged
  async getResult<T>(key: string): Promise<Result<T>> {
    return { success: true, data: {} as T };
  }

  // BREAKING: Tuple element type changed
  async getPair(): Promise<[string, string]> {
    return ["hello", "world"];
  }

  // BREAKING: Intersection type parameter changed - removed extra property
  async merge(a: UserData): Promise<UserData> {
    return { id: a.id, name: a.name };
  }

  // BREAKING: Callback parameter type changed
  async withCallback(
    data: string,
    callback: (result: string, status: number) => void
  ): Promise<void> {
    callback(data, 200);
  }

  // Conditional type - unchanged (structural comparison)
  async conditionalReturn<T extends string | number>(
    input: T
  ): Promise<T extends string ? string[] : number[]> {
    return [] as any;
  }
}
