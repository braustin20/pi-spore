import { useApi } from "@pi-spore/module-api";
import { ProviderApply, ProviderApplyList, type ProviderApplyState, parse } from "@pi-spore/shared";
import { Button, Chip, Notice, Panel, PanelHeader, type Tone, useConfirm } from "@pi-spore/ui";
import { useCallback, useEffect, useState } from "react";
import Type from "typebox";
import { time } from "./approval-views.js";

const TONE: Record<ProviderApplyState, Tone> = {
  checking: "run",
  applied: "ok",
  restored: "warn",
  failed: "fail",
  rolled_back: "neutral",
};

/** Only these states have files the apply wrote and did not restore (ADR 0205, decision 8). */
const CAN_ROLL_BACK: ReadonlySet<ProviderApplyState> = new Set(["applied", "failed"]);

const RollbackBody = Type.Object({ apply: ProviderApply });

const messageOf = (caught: unknown) => (caught instanceof Error ? caught.message : String(caught));

/**
 * The Providers section on Settings: every apply, newest first as the server sends them, and Roll back. Rollback is a
 * user action, so it lives here and nowhere an agent can reach (ADR 0205, decision 9).
 */
export function ProvidersSection() {
  const api = useApi();
  const { confirm, dialog } = useConfirm();
  const [applies, setApplies] = useState<ProviderApply[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [answer, setAnswer] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const load = useCallback(
    () =>
      api
        .get("providers/applies")
        .then((body) => setApplies(parse(ProviderApplyList, body, "provider applies").applies))
        .catch((caught: unknown) => setError(messageOf(caught))),
    [api],
  );
  useEffect(() => void load(), [load]);

  const rollBack = async (apply: ProviderApply) => {
    const yes = await confirm({
      title: "Roll back this provider?",
      message: `Put back the files from before ${apply.provider}/${apply.model} was added. A route to it goes too.`,
      confirmLabel: "Roll back",
    });
    if (!yes) return;
    setBusy(true);
    setError(undefined);
    setAnswer(undefined);
    try {
      const body = await api.send(
        "POST",
        `providers/applies/${encodeURIComponent(apply.id)}/rollback`,
      );
      setAnswer(parse(RollbackBody, body, "provider rollback").apply.message);
    } catch (caught) {
      setError(messageOf(caught));
    }
    await load();
    setBusy(false);
  };

  return (
    <Panel>
      {dialog}
      <PanelHeader title="Providers" />
      <div className="flex flex-col gap-2">
        {error && <Notice tone="fail">{error}</Notice>}
        {answer && <Notice>{answer}</Notice>}
        {!applies && !error && <p className="m-0 text-muted">Loading...</p>}
        {applies?.length === 0 && <p className="m-0 text-muted">No provider was applied yet.</p>}
        {applies && applies.length > 0 && (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {applies.map((apply) => (
              <li
                key={apply.id}
                data-apply={apply.id}
                className="flex flex-wrap items-start gap-2 border-b border-line pb-2 text-sm last:border-b-0"
              >
                <Chip tone={TONE[apply.state]}>{apply.state}</Chip>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="font-mono [overflow-wrap:anywhere]">
                    {apply.provider}/{apply.model}
                  </span>
                  <span className="[overflow-wrap:anywhere]">{apply.message}</span>
                  <span className="text-xs text-muted">
                    Added {time(apply.createdAt)}.{" "}
                    {apply.routedAt === undefined
                      ? "Not routed."
                      : `Routed ${time(apply.routedAt)}.`}
                  </span>
                </div>
                {CAN_ROLL_BACK.has(apply.state) && (
                  <Button size="sm" disabled={busy} onClick={() => void rollBack(apply)}>
                    Roll back
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Panel>
  );
}
