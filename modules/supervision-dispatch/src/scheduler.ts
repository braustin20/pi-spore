import { isDeepStrictEqual } from "node:util";
import type { ServerHost } from "@pi-spore/module-api";
import type { CurrentWork, DispatchPlan, MemberProgress, SupervisionDispatch } from "./contract.js";
import type { planSlots } from "./slots.js";

const kind = "supervision-dispatch.reconcile";
const live = ["running", "waiting"] as const;
type Member = { reference: string; cardId: string };
type Work = { busy: boolean; pending: boolean; failed: boolean };

interface Scheduler extends Pick<SupervisionDispatch, "dispatch" | "reacquire" | "wake"> {
  slots: ReturnType<typeof planSlots>;
  inspect(plan: DispatchPlan, member: Member, current?: () => boolean): Promise<MemberProgress>;
  work(reference: string): Work | undefined;
}

function order(rows: MemberProgress[]) {
  const returns = rows.filter((m) => m.state === "queued");
  returns.sort((a, b) => (a.slot?.ticket ?? Infinity) - (b.slot?.ticket ?? Infinity));
  return [...returns, ...rows.filter((m) => m.state === "ready")];
}

export function scheduler({ store, jobs, onStarted, events }: ServerHost, api: Scheduler) {
  const { slots } = api;
  const topic = "supervision-dispatch:plans:";
  events.onSubscribe(topic, () => []);
  const notify = (projectId: string) => events.publish(topic + projectId, { type: "changed" });
  // Only a change to admission facts should wake an existing lease's held jobs. Their own
  // settle notifications also reconcile capacity, but must not wake them in a loop.
  const refresh = new Set<string>();
  let revision = 0;
  const authorized = () =>
    store
      .all<{ versionId: string; enrolled: number }>(
        `SELECT versionId, max(active OR workspaceId IS NOT NULL) AS enrolled FROM supervision_dispatch_plans
       JOIN supervision_dispatch_members USING (versionId)
       JOIN supervision_dispatch_grants USING (reference)
       LEFT JOIN supervision_dispatch_claims USING (reference, versionId, cardId)
       WHERE state != 'ended' GROUP BY versionId`,
      )
      .filter(
        ({ versionId, enrolled }) =>
          enrolled || jobs.list({ kind, key: versionId, states: live }).length,
      );
  function changed(recheckInput = true) {
    revision++;
    for (const { versionId: key } of authorized()) {
      if (recheckInput) refresh.add(key);
      if (jobs.list({ kind, key, states: live }).length) jobs.wake(kind, key);
      else jobs.start(kind, { versionId: key }, { key });
    }
  }

  function control(versionId: string) {
    if (slots.plan(versionId)?.state !== "ended") return changed();
    refresh.delete(versionId);
    for (const job of jobs.list({ kind, key: versionId, states: live })) jobs.cancel(job.id);
  }

  async function reconcile(plan: DispatchPlan, jobId: string) {
    const { versionId, generation } = plan;
    const current = () =>
      slots.plan(versionId)?.generation === generation &&
      jobs.list({ kind, key: versionId, states: ["running"] }).some((job) => job.id === jobId);
    const recheckInput = refresh.delete(versionId);
    const members = slots.members(versionId);
    const fresh: Member[] = [];
    const returns: Member[] = [];
    for (const member of members) {
      const { reference } = member;
      const slot = slots.slot(reference);
      const work = api.work(reference);
      const snapshot = revision;
      const row = await api.inspect(plan, member, () => current() && snapshot === revision);
      if (!current()) return;
      if (!isDeepStrictEqual(slot, slots.slot(reference))) continue;
      if (!work) {
        if (row.state === "ready") fresh.push(member);
        continue;
      }
      if (slot?.state !== "active" && !work.pending) {
        if (slot) slots.dropReturn(reference);
        continue;
      }
      if (slot?.state === "active" && work.busy && !(work.pending && recheckInput)) continue;
      if (row.state === "returning") {
        if (recheckInput || row.decisionId) api.wake(reference);
        continue;
      }
      if (!isDeepStrictEqual(work, api.work(reference))) continue;
      if (slot?.state === "active" && (work.busy || row.state === "active")) continue;
      store.transaction(() => {
        if (slot?.state === "active") slots.release(reference, slot.ticket, work.pending);
        if (!work.pending) slots.dropReturn(reference);
        else slots.queueReturn(reference, row.state === "queued");
      });
      if (row.state === "queued") returns.push(member);
    }
    if (plan.state !== "active") return;
    returns.sort(
      (a, b) =>
        (slots.slot(a.reference)?.ticket ?? Infinity) -
        (slots.slot(b.reference)?.ticket ?? Infinity),
    );
    const room = () =>
      members.filter((m) => slots.slot(m.reference)?.state === "active").length < plan.activeLimit;
    for (const { reference } of returns) {
      if (!current()) return;
      if (!room()) break;
      if (!api.work(reference)?.pending) {
        slots.dropReturn(reference);
        continue;
      }
      const result = await api.reacquire(reference);
      if (!current()) return;
      if (result.status === "started") api.wake(reference);
      else slots.queueReturn(reference, false);
    }
    for (const { reference } of fresh) {
      if (!current()) return;
      if (room() || slots.slot(reference)?.state === "active") await api.dispatch(reference);
    }
  }

  jobs.define<{ versionId: string }, never>(kind, [
    {
      name: "reconcile",
      async run({ id, subject: { versionId } }) {
        const plan = slots.plan(versionId);
        if (!plan || !authorized().some((p) => p.versionId === versionId)) return { next: null };
        await reconcile(plan, id);
        notify(plan.projectId);
        return { wait: true };
      },
    },
  ]);
  onStarted(changed);

  async function currentWork(versionId: string): Promise<CurrentWork | undefined> {
    const plan = slots.plan(versionId);
    if (!plan) return;
    const members = await Promise.all(slots.members(versionId).map((m) => api.inspect(plan, m)));
    if (slots.plan(versionId)?.generation !== plan.generation) return currentWork(versionId);
    return {
      ...plan,
      members,
      working: members.filter((m) => m.slot?.state === "active").length,
      next: plan.state === "active" ? order(members).map((m) => m.cardId) : [],
    };
  }
  return { changed, control, currentWork, notify };
}
