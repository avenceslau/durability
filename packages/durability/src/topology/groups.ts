import * as v from 'valibot';
import { TopologyError } from '../shared/errors.js';
import { isObject, isNonEmptyString } from '../shared/predicates.js';
import { canonical, serialize, type Json } from '../shared/serialization.js';
import {
  memberInputSchema,
  membersSchema,
  type TopologyMember,
  type TopologyMemberInput,
} from './snapshot.js';
import type { TopologyDraft } from './types.js';

export const assertGroup = (group: string): void => {
  if (!isNonEmptyString(group)) {
    throw new TopologyError('Group must be a non-empty string');
  }
};

type ParsedDraft<Meta, States> = {
  members: readonly TopologyMemberInput<Meta>[] | undefined;
  states: Partial<States>;
};

const groupRowSchema = v.object({
  group_id: v.string(),
  version: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
  members: v.string(),
  deleted: v.union([v.literal(0), v.literal(1)]),
});

type GroupRow = v.InferOutput<typeof groupRowSchema>;

const stateRowSchema = v.object({
  channel: v.string(),
  value: v.string(),
});

export const readGroup = (
  sql: SqlStorage,
  ownerChannel: string,
  group: string
): GroupRow | undefined =>
  v.parse(
    v.optional(groupRowSchema),
    sql
      .exec(
        `SELECT group_id, version, members, deleted
           FROM durability_topology_groups
           WHERE owner_channel = ? AND group_id = ?`,
        ownerChannel,
        group
      )
      .toArray()[0]
  );

export const readStates = (
  sql: SqlStorage,
  ownerChannel: string,
  group: string
) =>
  v.parse(
    v.array(stateRowSchema),
    sql
      .exec(
        `SELECT channel, value FROM durability_topology_states
           WHERE owner_channel = ? AND group_id = ?`,
        ownerChannel,
        group
      )
      .toArray()
  );

export const parseMembers = <Meta>(row: GroupRow): TopologyMember<Meta>[] => {
  const members: TopologyMember<Json | undefined>[] = v.parse(
    membersSchema,
    JSON.parse(row.members)
  );

  // SAFETY: `meta` is validated only as JSON; this coordinator wrote it from a `TopologyMemberInput<Meta>`.
  return members as TopologyMember<Meta>[];
};

export function parseDraft<Meta, States>(
  draft: TopologyDraft<Meta, States>
): ParsedDraft<Meta, States> {
  if (!isObject(draft)) {
    throw new TopologyError('update must return a draft object');
  }

  const members = 'members' in draft ? draft.members : undefined;
  const states = ('states' in draft ? draft.states : undefined) ?? {};

  if (members !== undefined && !Array.isArray(members)) {
    throw new TopologyError('Draft members must be an array');
  }

  if (!isObject(states) || Array.isArray(states)) {
    throw new TopologyError('Draft states must be an object');
  }

  return { members, states };
}

export function normalizeMembers<Meta>(
  inputs: readonly TopologyMemberInput<Meta>[],
  before: readonly TopologyMember<Meta>[],
  now: number
): TopologyMember<Meta>[] {
  if (inputs.length === 0) {
    throw new TopologyError(
      'A group needs at least one member; use delete() to remove it'
    );
  }

  const joinedAt = new Map(
    before.map((member) => [member.id, member.joinedAt])
  );

  const seen = new Set<string>();

  const members = inputs.map((input) => {
    const parsed = v.safeParse(memberInputSchema, input);

    if (!parsed.success) {
      throw new TopologyError(`Invalid member: ${v.summarize(parsed.issues)}`);
    }

    const { id, state, locationHint, meta } = parsed.output;

    if (seen.has(id)) {
      throw new TopologyError(`Duplicate member "${id}"`);
    }

    seen.add(id);

    const member: v.InferOutput<typeof memberInputSchema> & {
      joinedAt?: number;
    } = { id, state };

    if (locationHint !== undefined) {
      member.locationHint = locationHint;
    }

    if (meta !== undefined) {
      member.meta = meta;
    }

    member.joinedAt = joinedAt.get(id) ?? now;

    // SAFETY: `meta` is the input's Meta, which passed jsonSchema unchanged.
    return member as TopologyMember<Meta>;
  });

  return members.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Returns the channels whose value changed. Unchanged values are not redelivered. */
export function writeStates<States extends Record<string, unknown>>(
  ownerChannel: string,
  channels: ReadonlyMap<string, unknown>,
  sql: SqlStorage,
  group: string,
  changes: Partial<States>,
  current: v.InferOutput<typeof stateRowSchema>[]
): Set<string> {
  const existing = new Map(current.map((row) => [row.channel, row.value]));
  const changed = new Set<string>();

  for (const [channel, value] of Object.entries(changes)) {
    if (value === undefined) {
      continue;
    }

    if (!channels.has(channel)) {
      throw new TopologyError(`Unknown topology channel "${channel}"`);
    }

    const stored = serialize(value);
    const previous = existing.get(channel);

    if (previous !== undefined && canonical(previous) === canonical(stored)) {
      continue;
    }

    sql.exec(
      `INSERT INTO durability_topology_states
           (owner_channel, group_id, channel, value)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(owner_channel, group_id, channel) DO UPDATE SET
           value = excluded.value`,
      ownerChannel,
      group,
      channel,
      stored
    );
    changed.add(channel);
  }

  return changed;
}
