import { DurableObject } from "cloudflare:workers";

type OriginalMessage = {
  lines: string[];
};
type OriginalChangedMessage = {
  lines: string[];
};

export class Inbox extends DurableObject {
  async renameOnly(message: OriginalMessage): Promise<void> {}
  async renameOnlyInUnion(message: OriginalMessage | string[]): Promise<void> {}
  async renameAndAdd(message: OriginalChangedMessage): Promise<void> {}
  async renameAndAddInUnion(message: OriginalChangedMessage | string[]): Promise<void> {}
}
