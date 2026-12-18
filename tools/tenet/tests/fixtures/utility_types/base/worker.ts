import { DurableObject } from "cloudflare:workers";
import { Canvas } from "mock-canvas";

export interface CanvasOptions {
  shapes?: Parameters<Canvas["addShape"]>[0][];
  size?: Parameters<Canvas["resize"]>[0];
  loadOptions?: Parameters<Canvas["load"]>[1];
}

export class CanvasDO extends DurableObject {
  configure(options: CanvasOptions): void {}
}
