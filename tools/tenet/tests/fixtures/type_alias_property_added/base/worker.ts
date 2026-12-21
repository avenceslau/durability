import { DurableObject } from "cloudflare:workers";

// Type alias without a required property
type Task = {
  id: string;
};

export class MyDurableObject extends DurableObject {
  async processTask(task: Task): Promise<string> {
    return task.id;
  }
}
