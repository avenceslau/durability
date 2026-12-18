// Types used via path alias - with breaking change
export interface RequestData {
  id: string;
  payload: string;
  timestamp: number;
  // BREAKING: Added required property
  priority: number;
}

export interface ResponseData {
  success: boolean;
  message: string;
}
