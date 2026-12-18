import { DurableObject } from "cloudflare:workers";

// Type alias with a property that will be removed
type Task = {
  id: string;
  to_remove: boolean;
};

export class MyDurableObject extends DurableObject {
  async processTask(task: Task): Promise<string> {
    return task.id;
  }
}
