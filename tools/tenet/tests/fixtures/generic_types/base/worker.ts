import { DurableObject } from "cloudflare:workers";

// Custom generic interface
interface Container<T> {
  value: T;
  metadata: string;
}

// Custom generic type alias
type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

// Generic wrapper
interface Wrapper<T> {
  data: T;
  timestamp: number;
}

export class MyDurableObject extends DurableObject {
  /**
   * Process a container with a string value.
   */
  async processContainer(container: Container<string>): Promise<void> {
    console.log(container.value);
  }

  /**
   * Get a result with user data.
   */
  async getResult(): Promise<Result<{ id: string; name: string }, string>> {
    return { ok: true, value: { id: "1", name: "test" } };
  }

  /**
   * Process wrapped data.
   */
  async processWrapped(wrapped: Wrapper<{ id: string }>): Promise<void> {
    console.log(wrapped.data.id);
  }

  /**
   * Process a Map (built-in generic).
   */
  async processMap(data: Map<string, number>): Promise<void> {
    console.log(data);
  }
}
