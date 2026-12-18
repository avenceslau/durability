import { DurableObject } from "cloudflare:workers";

// Test type aliases that reference other type aliases (chained/nested aliases)
// HEAD version with BREAKING CHANGE: BaseConfig has a new required property

// Base type
type UserId = string;

// Type alias referencing another type alias
type UserIdentifier = UserId;

// More complex chain: BaseConfig -> ExtendedConfig -> FinalConfig
// BREAKING: Added required 'version' property to BaseConfig
// This should propagate through ExtendedConfig and FinalConfig
type BaseConfig = {
  id: UserIdentifier;
  name: string;
  version: number;  // NEW REQUIRED PROPERTY - Breaking change
};

type ExtendedConfig = BaseConfig & {
  enabled: boolean;
};

type FinalConfig = ExtendedConfig;

// Type alias referencing multiple other type aliases
type CompositeType = {
  user: UserIdentifier;
  config: FinalConfig;
};

export class MyDurableObject extends DurableObject {
  // Method using simple chained type alias
  async getUser(userId: UserIdentifier): Promise<string> {
    return userId;
  }

  // Method using deeply nested type alias chain
  // BREAKING: FinalConfig now requires 'version' property
  async configure(config: FinalConfig): Promise<void> {
    console.log(config.id, config.name, config.enabled, config.version);
  }

  // Method using composite type with multiple alias references
  // BREAKING: CompositeType.config now requires 'version' property
  async processComposite(data: CompositeType): Promise<string> {
    return data.user;
  }

  // Return type using chained alias
  async getConfig(): Promise<FinalConfig> {
    return { id: "123", name: "test", enabled: true, version: 1 };
  }
}
