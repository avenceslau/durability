// Same as base, but both the outer message type and the nested status type
// have been renamed (typo fix). Their STRUCTURE is identical to base.

export type ShipmentStatus = {
  state: string;
  count: number;
};

export interface ShipmentUpdateMessage {
  shipmentId: string;
  shipmentStatus: ShipmentStatus;
}
