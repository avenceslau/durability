import { DurableObject } from "cloudflare:workers";

// Only the outer message type is imported; the nested `ShipmnetStatus`
// reference lives in ./types and is NOT imported here.
import { ShipmnetUpdateMessage } from "./types";

export class Depot extends DurableObject {
  async receiveShipmentUpdate(message: ShipmnetUpdateMessage): Promise<void> {
    console.log(message.shipmentId);
  }
}
