import { DurableObject } from "cloudflare:workers";

interface TreeNode {
  value: string;
  children: TreeNode[];
}

interface TypeA {
  name: string;
  ref: TypeB;
}

interface TypeB {
  id: number;
  ref: TypeA;
}

type LinkedList<T> = {
  value: T;
  next: LinkedList<T> | null;
};

interface JsonValue {
  type: string;
  data: JsonObject | JsonArray | string | number | boolean | null;
}

interface JsonObject {
  [key: string]: JsonValue;
}

type JsonArray = JsonValue[];

export class MyDurableObject extends DurableObject {
  async getTree(): Promise<TreeNode> {
    return { value: "root", children: [] };
  }

  async processNode(node: TypeA): Promise<string> {
    return node.name;
  }

  async getList(): Promise<LinkedList<string>> {
    return { value: "hello", next: null };
  }

  async getJson(): Promise<JsonValue> {
    return { type: "string", data: "hello" };
  }

  async getDepth(): Promise<number> {
    return 0;
  }
}
