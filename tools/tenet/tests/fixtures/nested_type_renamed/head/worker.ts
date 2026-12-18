import { DurableObject } from "cloudflare:workers";

// Outer message type renamed; structure unchanged.
import { ShipmentUpdateMessage } from "./types";

export class Depot extends DurableObject {
  async receiveShipmentUpdate(message: ShipmentUpdateMessage): Promise<void> {
    console.log(message.shipmentId);
  }
}
