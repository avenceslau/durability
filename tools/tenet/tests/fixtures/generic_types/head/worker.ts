import { DurableObject } from "cloudflare:workers";

// Custom generic interface - BREAKING: added required field to Container
interface Container<T> {
  value: T;
  metadata: string;
  version: number;  // BREAKING: new required field
}

// Custom generic type alias
type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

// Generic wrapper - BREAKING: added required field
interface Wrapper<T> {
  data: T;
  timestamp: number;
  source: string;  // BREAKING: new required field
}

export class MyDurableObject extends DurableObject {
  /**
   * Process a container with a string value.
   * BREAKING: Container now requires 'version' field
   */
  async processContainer(container: Container<string>): Promise<void> {
    console.log(container.value);
  }

  /**
   * Get a result with user data.
   * BREAKING: Result's success value now has 'email' field
   */
  async getResult(): Promise<Result<{ id: string; name: string; email: string }, string>> {
    return { ok: true, value: { id: "1", name: "test", email: "test@example.com" } };
  }

  /**
   * Process wrapped data.
   * BREAKING: Wrapper now requires 'source' field
   */
  async processWrapped(wrapped: Wrapper<{ id: string }>): Promise<void> {
    console.log(wrapped.data.id);
  }

  /**
   * Process a Map (built-in generic).
   * No change - Map is a built-in type.
   */
  async processMap(data: Map<string, number>): Promise<void> {
    console.log(data);
  }
}
