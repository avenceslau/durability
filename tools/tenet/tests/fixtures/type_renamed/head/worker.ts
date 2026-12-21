import { DurableObject } from "cloudflare:workers";

type RenamedMessage = {
  lines: string[];
};
type RenamedChangedMessage = {
  sequence: number;
  lines: string[];
};

export class Inbox extends DurableObject {
  async renameOnly(message: RenamedMessage): Promise<void> {}
  async renameOnlyInUnion(message: RenamedMessage | string[]): Promise<void> {}
  async renameAndAdd(message: RenamedChangedMessage): Promise<void> {}
  async renameAndAddInUnion(message: RenamedChangedMessage | string[]): Promise<void> {}
}
