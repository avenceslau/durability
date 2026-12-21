import { DurableObject } from "@cloudflare/workers-types";
import {
    BookRecord,
    LoanStatus,
    BranchInfo,
    Edition,
} from "library-types";

// This fixture tests asymmetric type resolution:
// - Base has node_modules so types resolve to Named { resolved: ... }
// - Head has the SAME code but NO node_modules, so types stay as TypeReference
// There should be ZERO breaking changes.

export class Library extends DurableObject {
    async getBranchInfo(): Promise<BranchInfo | undefined> {
        return undefined;
    }

    async setStatus(status: LoanStatus): Promise<void> {
        // no-op
    }

    async getEdition(): Promise<Edition | undefined> {
        return undefined;
    }

    async addBook(record: BookRecord): Promise<string> {
        return record.isbn;
    }

    async listBooks(): Promise<BookRecord[]> {
        return [];
    }
}
