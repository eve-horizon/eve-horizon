import { BYTES_PER_GB, managedDbServerStorageGb } from './storage.js';

// ---------------------------------------------------------------------------
// Placement — select the best instance for a new tenant
// ---------------------------------------------------------------------------

export interface PlacementResult {
  instanceId: string;
  score: number;
  tenantCount: number;
}

export interface PlacementInput {
  dbClass: string;
  instances: Array<{
    id: string;
    status: string;
    instance_class: string;
    capacity_json: Record<string, unknown> | null;
    /** What the databases on its server take already, in bytes. */
    storage_committed_bytes?: string | number;
  }>;
  tenantCounts: Map<string, number>;
  /** The declared size in GB, if any. */
  storageGb?: number | null;
}

/** Room left on an instance's server, in bytes; null when its operator has not said what it has to give. */
export function managedDbFreeStorage(
  instance: Pick<PlacementInput['instances'][number], 'capacity_json' | 'storage_committed_bytes'>,
): number | null {
  const givenGb = managedDbServerStorageGb(instance.capacity_json);
  if (givenGb === null) return null;
  return Math.max(0, givenGb * BYTES_PER_GB - Number(instance.storage_committed_bytes ?? 0));
}

/**
 * Select the best (least-loaded) instance for tenant placement.
 *
 * Scoring:
 *   - Each instance is scored by its current active tenant count (lower is better).
 *   - Instances at capacity (determined by `capacity_json.max_tenants`) are excluded.
 *   - An instance whose server has less storage free than a declared size is
 *     excluded, when its operator has said what the server has to give.
 *   - Only instances with status `available` and matching `instance_class` are considered.
 *   - Ties are broken deterministically by instance ID (lexicographic ascending).
 *
 * Returns `null` when no eligible instance exists.
 */
export function selectBestInstance(input: PlacementInput): PlacementResult | null {
  const { dbClass, instances, tenantCounts } = input;

  const candidates: PlacementResult[] = [];

  for (const inst of instances) {
    // Only consider available instances of the requested class
    if (inst.status !== 'available' || inst.instance_class !== dbClass) {
      continue;
    }

    const tenantCount = tenantCounts.get(inst.id) ?? 0;

    // Check capacity limit from capacity_json if present
    const maxTenants =
      inst.capacity_json &&
      typeof inst.capacity_json.max_tenants === 'number'
        ? inst.capacity_json.max_tenants
        : null;

    if (maxTenants !== null && tenantCount >= maxTenants) {
      continue; // Instance is at capacity
    }

    const free = managedDbFreeStorage(inst);
    if (input.storageGb && free !== null && input.storageGb * BYTES_PER_GB > free) {
      continue; // No room for the declared size
    }

    candidates.push({
      instanceId: inst.id,
      score: tenantCount,
      tenantCount,
    });
  }

  if (candidates.length === 0) {
    return null;
  }

  // Sort by score (ascending), then by instance ID for deterministic tie-breaking
  candidates.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    return a.instanceId.localeCompare(b.instanceId);
  });

  return candidates[0];
}

/**
 * The instance a tenant moves to when its class changes, or why there is
 * none. Eve changes the class in place, so the class must be offered on the
 * server the database is already on: moving its data to another is not
 * something a scale does.
 */
export function selectInstanceForScale(input: {
  dbClass: string;
  current: { id: string; provider: string; host: string; port: number };
  instances: Array<PlacementInput['instances'][number] & {
    provider: string;
    host: string;
    port: number;
    tenant_count: number;
  }>;
}): { instanceId: string } | { refused: string } {
  const { dbClass, current, instances } = input;
  const offering = instances.filter((instance) => instance.instance_class === dbClass);
  const here = offering.filter((instance) =>
    instance.provider === current.provider && instance.host === current.host && instance.port === current.port);
  const placement = selectBestInstance({
    dbClass,
    instances: here,
    tenantCounts: new Map(here.map((instance) => [instance.id, instance.tenant_count])),
  });
  if (placement) return { instanceId: placement.instanceId };

  if (here.length > 0) {
    return { refused: `the instance that offers class "${dbClass}" has all the databases it takes` };
  }
  if (offering.length > 0) {
    return {
      refused: `class "${dbClass}" is offered on another server only, and a scale does not move a database: ` +
        'deploy a new environment with that class and restore a snapshot into it',
    };
  }
  const offered = [...new Set(instances.map((instance) => instance.instance_class))].sort();
  return {
    refused: `no managed DB instance offers class "${dbClass}" ` +
      `(offered: ${offered.length > 0 ? offered.join(', ') : 'none'})`,
  };
}
