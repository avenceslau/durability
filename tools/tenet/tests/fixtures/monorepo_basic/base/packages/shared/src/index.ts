// Shared types used across workers
export type ClientId = `${'web-app' | 'mobile-app'} ${string}`;

export interface UserData {
  id: string;
  name: string;
  email: string;
}

export interface OrderData {
  orderId: string;
  userId: string;
  items: string[];
  total: number;
}
