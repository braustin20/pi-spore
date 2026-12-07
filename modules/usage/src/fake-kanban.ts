import { type Cards, CardsKey } from "@pi-spore/mod-kanban/server";
import type { ServerModule } from "@pi-spore/module-api";
import type { Card } from "@pi-spore/shared";

const THROWS = (): never => {
  throw new Error("not in this test");
};

/** A card as `forWorkspace` gives it: only the fields the usage module reads. */
export type FakeCard = Pick<Card, "id" | "title">;

/**
 * A module with id `kanban` in place of the real one. `setCards` sets what `forWorkspace` returns for a workspace
 * (none by default).
 */
export function fakeKanban(): {
  module: ServerModule;
  setCards: (workspaceId: string, cards: FakeCard[]) => void;
} {
  const cards = new Map<string, Card[]>();
  const implementation: Cards = {
    forWorkspace: (workspaceId) => cards.get(workspaceId) ?? [],
    workChanged: THROWS,
    list: THROWS,
    get: THROWS,
    create: THROWS,
    update: THROWS,
    requestStart: THROWS,
  };
  return {
    module: {
      id: "kanban",
      requires: [],
      core: false,
      setup(host) {
        host.provide(CardsKey, implementation);
      },
    },
    // SAFETY: the usage module reads only `id` and `title` of a card.
    setCards: (workspaceId, fakes) => cards.set(workspaceId, fakes as Card[]),
  };
}
