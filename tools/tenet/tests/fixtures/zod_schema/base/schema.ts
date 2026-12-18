import { z } from "zod";

// User schema - base version
export const UserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
});

// Infer the User type from the schema
export type User = z.infer<typeof UserSchema>;

// Config schema
export const ConfigSchema = z.object({
  apiKey: z.string(),
  debug: z.boolean(),
});

export type Config = z.infer<typeof ConfigSchema>;
