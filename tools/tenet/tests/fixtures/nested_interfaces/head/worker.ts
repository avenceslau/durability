import { DurableObject } from "cloudflare:workers";

// Test interfaces that extend other interfaces and reference type aliases
// HEAD version with BREAKING CHANGE: BaseEntity has a new required property

// Base interface - BREAKING: Added required 'version' property
// This should propagate through User, AuditableUser, UserRecord, UserContainer, UserWrapper
interface BaseEntity {
  id: string;
  createdAt: Date;
  version: number;  // NEW REQUIRED PROPERTY - Breaking change
}

// Interface extending another interface
interface User extends BaseEntity {
  name: string;
  email: string;
}

// Interface extending multiple interfaces
interface Timestamped {
  updatedAt: Date;
}

interface AuditableUser extends User, Timestamped {
  lastLogin: Date;
}

// Type alias referencing an interface
type UserRecord = User;

// Interface with property that references another interface
interface UserContainer {
  user: User;
  metadata: Record<string, unknown>;
}

// Interface with property that references a type alias
interface UserWrapper {
  record: UserRecord;
  active: boolean;
}

export class MyDurableObject extends DurableObject {
  // Method using interface that extends another
  // NOT breaking for return type (narrowing - more specific)
  async getUser(id: string): Promise<User> {
    return { id, createdAt: new Date(), name: "test", email: "test@example.com", version: 1 };
  }

  // Method using interface that extends multiple interfaces
  // NOT breaking for return type (narrowing - more specific)
  async getAuditableUser(id: string): Promise<AuditableUser> {
    return {
      id,
      createdAt: new Date(),
      name: "test",
      email: "test@example.com",
      updatedAt: new Date(),
      lastLogin: new Date(),
      version: 1,
    };
  }

  // Method with parameter using extended interface
  // BREAKING: User now requires 'version' from BaseEntity
  async updateUser(user: User): Promise<void> {
    console.log(user.id, user.name, user.version);
  }

  // Method using interface that contains another interface
  // BREAKING: UserContainer.user now requires 'version'
  async processContainer(container: UserContainer): Promise<string> {
    return container.user.id;
  }

  // Method using interface that references a type alias
  // BREAKING: UserWrapper.record (UserRecord -> User) now requires 'version'
  async processWrapper(wrapper: UserWrapper): Promise<boolean> {
    return wrapper.active;
  }

  // Method using type alias that references an interface
  // BREAKING: UserRecord -> User now requires 'version'
  async processRecord(record: UserRecord): Promise<string> {
    return record.name;
  }
}
