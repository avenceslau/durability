// Shared types used across workers
// BREAKING CHANGE: email field removed from UserData

export interface UserData {
  id: string;
  name: string;
  // email field was removed - this is a breaking change!
}

export interface OrderData {
  orderId: string;
  userId: string;
  items: string[];
  total: number;
  // Added optional field - not breaking
  discount?: number;
}

export type ClientId = `${'web-app' | 'mobile-app'} ${string}`;
