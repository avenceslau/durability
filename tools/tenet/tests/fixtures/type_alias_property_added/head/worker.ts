import { DurableObject } from "cloudflare:workers";

// Type alias with a new required property - BREAKING for params
type Task = {
  id: string;
  new_required: boolean;  // This is breaking - existing callers won't provide this
};

export class MyDurableObject extends DurableObject {
  async processTask(task: Task): Promise<string> {
    return task.id;
  }
}
