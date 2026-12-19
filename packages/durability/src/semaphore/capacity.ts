export type PermitBudget = {
  grants: number;
  leases: number;
  shared: boolean;
};

// After a limit change either side can still hold more than its new share.
// Only that excess consumes the other share. Strict mode reserves no separate share.
export function grantRoom(
  budget: PermitBudget,
  granted: number,
  leased: number
) {
  const reserved = budget.shared ? 0 : budget.leases;
  const excess = Math.max(0, leased - reserved);

  return Math.max(0, budget.grants - granted - excess);
}

/** Gross capacity: the lease allocator subtracts existing leases itself. */
export function leaseCapacity(budget: PermitBudget, granted: number) {
  const reserved = budget.shared ? 0 : budget.grants;
  const excess = Math.max(0, granted - reserved);

  return Math.max(0, budget.leases - excess);
}
