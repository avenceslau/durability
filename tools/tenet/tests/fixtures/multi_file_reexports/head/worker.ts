import { DurableObject } from "cloudflare:workers";

// Worker that imports types from index (re-exports)

import { User, Post, UserResult, PostResult } from "./index";

export class MyDurableObject extends DurableObject {
  // Method using re-exported interface
  async getUser(id: string): Promise<UserResult> {
    return {
      success: true,
      data: {
        id,
        createdAt: new Date(),
        updatedAt: new Date(),
        name: "test",
        email: "test@example.com",
        version: 1,
      },
    };
  }

  // Method with re-exported interface as parameter
  // BREAKING: User now requires 'version' from Entity
  async createUser(user: User): Promise<UserResult> {
    return { success: true, data: user };
  }

  // Method using another re-exported interface
  // BREAKING: Post now requires 'version' from Entity
  async createPost(post: Post): Promise<PostResult> {
    return { success: true, data: post };
  }
}
