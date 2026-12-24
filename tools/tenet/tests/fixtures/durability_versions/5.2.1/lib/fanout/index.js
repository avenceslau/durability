import { DurabilityScheduler } from '../scheduler.js';
import { durabilityFanoutMigrations } from './migrations.js';
export class DurabilityFanout {
  constructor() {
    new DurabilityScheduler().migrateSchema('fanout', durabilityFanoutMigrations);
  }
}
