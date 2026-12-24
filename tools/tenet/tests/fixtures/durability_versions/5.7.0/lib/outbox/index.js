import { DurabilityScheduler } from '../scheduler.js';
import { durabilityOutboxMigrations } from './migrations.js';
export class DurabilityOutbox {
  constructor() {
    new DurabilityScheduler().migrateSchema('outbox', durabilityOutboxMigrations);
  }
}
