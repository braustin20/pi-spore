import { ApiError } from "@pi-spore/module-api";
import type { SupervisionDraft } from "@pi-spore/shared";

type Member = SupervisionDraft["members"][number];

export function independentWork(members: Omit<Member, "independentOf">[]): Member[] {
  const graph = new Map<string, string[]>();
  for (const { cardId, after, facts } of members) {
    const board = facts.blockers.filter((b) => b.kind === "card" && b.member).map((b) => b.id);
    graph.set(cardId, [...board, ...after.map((edge) => edge.cardId)]);
  }

  const visiting = new Set<string>();
  const resolved = new Map<string, Set<string>>();
  function ancestors(id: string): Set<string> {
    const known = resolved.get(id);
    if (known) return known;
    const direct = graph.get(id);
    if (!direct) throw new ApiError(422, "unknown_member", `No member ${id} in this proposal`);
    if (visiting.has(id))
      throw new ApiError(422, "dependency_cycle", `Ordering would make ${id} depend on itself`);
    visiting.add(id);
    const all = new Set(direct);
    for (const parent of direct) {
      for (const ancestor of ancestors(parent)) all.add(ancestor);
    }
    visiting.delete(id);
    resolved.set(id, all);
    return all;
  }

  const ids = [...graph.keys()];
  return members.map((member) => {
    const before = ancestors(member.cardId);
    const independentOf = ids.filter(
      (id) => id !== member.cardId && !before.has(id) && !ancestors(id).has(member.cardId),
    );
    return { ...member, independentOf };
  });
}
