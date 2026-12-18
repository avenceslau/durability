import { DurableObject } from "cloudflare:workers";

// Test interfaces that extend other interfaces and reference type aliases

// Base interface
interface BaseEntity {
  id: string;
  createdAt: Date;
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
  async getUser(id: string): Promise<User> {
    return { id, createdAt: new Date(), name: "test", email: "test@example.com" };
  }

  // Method using interface that extends multiple interfaces
  async getAuditableUser(id: string): Promise<AuditableUser> {
    return {
      id,
      createdAt: new Date(),
      name: "test",
      email: "test@example.com",
      updatedAt: new Date(),
      lastLogin: new Date(),
    };
  }

  // Method with parameter using extended interface
  async updateUser(user: User): Promise<void> {
    console.log(user.id, user.name);
  }

  // Method using interface that contains another interface
  async processContainer(container: UserContainer): Promise<string> {
    return container.user.id;
  }

  // Method using interface that references a type alias
  async processWrapper(wrapper: UserWrapper): Promise<boolean> {
    return wrapper.active;
  }

  // Method using type alias that references an interface
  async processRecord(record: UserRecord): Promise<string> {
    return record.name;
  }
}
