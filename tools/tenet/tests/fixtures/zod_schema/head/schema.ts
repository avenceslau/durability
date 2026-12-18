import { z } from "zod";

// User schema - HEAD VERSION (BREAKING: added required 'role' field)
export const UserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.union([z.literal("admin"), z.literal("user")]),  // BREAKING: new required field
});

// Infer the User type from the schema
export type User = z.infer<typeof UserSchema>;

// Config schema - BREAKING: added required 'region' field
export const ConfigSchema = z.object({
  apiKey: z.string(),
  debug: z.boolean(),
  region: z.string(),  // BREAKING: new required field
});

export type Config = z.infer<typeof ConfigSchema>;
