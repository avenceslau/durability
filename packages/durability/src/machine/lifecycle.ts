import { defaultKey } from './persistence/instances.js';
import type {
  DurabilityMachineEvent,
  MachineEventBase,
  MachineEventDetail,
} from './types.js';

export type EmitEvent = (key: string, detail: MachineEventDetail) => void;

export const lifecycleEmitter =
  (emit: (event: DurabilityMachineEvent) => void): EmitEvent =>
  (key, detail) => {
    const base: MachineEventBase = {
      entityKind: 'machine',
      timestamp: Date.now(),
    };

    if (key !== defaultKey) {
      base.key = key;
    }

    emit({ ...base, ...detail });
  };
