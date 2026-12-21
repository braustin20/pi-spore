import type { Lane } from "@pi-spore/shared";

export interface LaneNode {
  lane: Lane;
  parents: Lane[];
}

/** Only direct prerequisites count: A → B → C is still a chain when C also names A. */
export function parallelLanes(lanes: Lane[]) {
  const remaining = lanes.filter((lane) => lane.state !== "declined");
  const prerequisites = new Map(
    remaining.map((lane) => [
      lane,
      // A later addition to a lower wave cannot block a lane that already has its workspace.
      remaining.filter(
        (other) =>
          lane.dependsOn.includes(other.id) ||
          (other.wave < lane.wave &&
            (lane.state === "waiting" || !lane.workspaceId || other.state === "merged")),
      ),
    ]),
  );
  const ancestors = new Map<Lane, Set<Lane>>();
  const rows: LaneNode[][] = [];
  const used = new Set<Lane>();
  let parallel = false;
  while (prerequisites.size) {
    const ready = [...prerequisites].filter(([, parents]) =>
      parents.every((p) => ancestors.has(p)),
    );
    if (!ready.length) return null;
    rows.push(
      ready.map(([lane, all]) => {
        prerequisites.delete(lane);
        const indirect = new Set(all.flatMap((parent) => [...(ancestors.get(parent) ?? [])]));
        const parents = all.filter((parent) => !indirect.has(parent));
        ancestors.set(lane, new Set([...all, ...indirect]));
        if (parents.length > 1) parallel = true;
        for (const parent of parents) {
          if (used.has(parent)) parallel = true;
          used.add(parent);
        }
        return { lane, parents };
      }),
    );
  }
  return parallel ? rows : null;
}
