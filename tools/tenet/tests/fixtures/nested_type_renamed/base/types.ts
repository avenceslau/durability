// Shared RPC contract types defined in a separate file.
// The worker imports only the outer message type, NOT the nested status type.

export type ShipmnetStatus = {
  state: string;
  count: number;
};

export interface ShipmnetUpdateMessage {
  shipmentId: string;
  shipmentStatus: ShipmnetStatus;
}
