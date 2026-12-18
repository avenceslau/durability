import { DurableObject } from "cloudflare:workers";

// Type alias with property removed
type Task = {
  id: string;
  // to_remove has been removed - this should NOT be breaking for params
  // since the new type accepts objects that don't have 'to_remove'
};

export class MyDurableObject extends DurableObject {
  async processTask(task: Task): Promise<string> {
    return task.id;
  }
}
