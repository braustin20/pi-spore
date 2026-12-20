import { useApi } from "@pi-spore/module-api";
import {
  MODEL_TIERS,
  ModelChoices,
  parse,
  type RoleModel,
  RoleModelsResponse,
  type SetRoleModelRequest,
  ThinkingLevel,
} from "@pi-spore/shared";
import { Button, Field, ModelPicker, Notice, Panel, PanelHeader, Select } from "@pi-spore/ui";
import { useEffect, useRef, useState } from "react";

const errorText = (caught: unknown) => (caught instanceof Error ? caught.message : String(caught));

const GROUPS = [
  { kind: "role", title: "pi-spore agents" },
  { kind: "subagent", title: "Subagents" },
] as const;

const LEVELS = ThinkingLevel.anyOf.map((level) => level.const);

export function RoleModelsSection() {
  const api = useApi();
  const [roles, setRoles] = useState<RoleModel[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [choices, setChoices] = useState<ModelChoices>({ models: [] });
  const [modelsError, setModelsError] = useState<string | undefined>();

  useEffect(() => {
    api
      .get("agents/role-models")
      .then((body) => setRoles(parse(RoleModelsResponse, body, "role models").roles))
      .catch((caught: unknown) => setError(errorText(caught)));
    api
      .get("agents/models")
      .then((body) => setChoices(parse(ModelChoices, body, "models")))
      .catch((caught: unknown) => setModelsError(errorText(caught)));
  }, [api]);

  const queue = useRef<Promise<unknown>>(Promise.resolve());
  // The PUT answers the whole new list, so a save needs no second load. The server may finish two writes in either
  // order, so one save waits for the answer of the one before: the last answer then holds every change.
  const save = (name: string, body: SetRoleModelRequest) => {
    const run = queue.current
      .then(() => api.send("PUT", `agents/role-models/${encodeURIComponent(name)}`, body))
      .then((answer) => setRoles(parse(RoleModelsResponse, answer, "role models").roles));
    queue.current = run.catch(() => undefined);
    return run;
  };

  return (
    <Panel>
      <PanelHeader title="Role models" />
      <div className="flex flex-col gap-3">
        <p className="m-0 text-sm text-muted">
          Changes save immediately and apply only to new sessions. Routed workers may use the
          router's thinking level instead. Planner and coordinator inherit both settings from the
          orchestrator until you set either one. Set only thinking to use Pi's default model, or
          only the model to use Pi's default thinking.
        </p>
        {error && <Notice tone="fail">{error}</Notice>}
        {modelsError && <Notice tone="warn">Could not load the model list: {modelsError}.</Notice>}
        {!roles && !error && <p className="text-muted">Loading...</p>}
        {roles &&
          GROUPS.map(({ kind, title }) => (
            <section key={kind} aria-label={title} className="flex flex-col gap-2">
              <h3 className="m-0 text-sm font-semibold">{title}</h3>
              <ul className="m-0 flex list-none flex-col gap-3 p-0">
                {roles
                  .filter((role) => role.kind === kind)
                  .map((role) => (
                    <RoleRow key={role.name} role={role} choices={choices} save={save} />
                  ))}
              </ul>
            </section>
          ))}
        <p className="m-0 text-sm text-muted">
          Saves to <code>~/.pi/agent/settings.json</code> (<code>subagents.agentOverrides</code>).
          Choose Default to clear only thinking.
        </p>
      </div>
    </Panel>
  );
}

function RoleRow({
  role,
  choices,
  save,
}: {
  role: RoleModel;
  choices: ModelChoices;
  save: (name: string, body: SetRoleModelRequest) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const value = role.model?.trim() ? role.model : "";
  const { thinking } = role;
  const defaultLabel =
    role.fallback === "orchestrator" && !(typeof thinking === "string" && thinking.trim())
      ? "Same as orchestrator"
      : "Pi default";
  const listed = choices.models.find((model) => `${model.provider}/${model.id}` === value);
  const label = value === "" ? defaultLabel : (listed?.name ?? value);
  const levels = listed?.thinkingLevels ?? LEVELS;
  const saved = levels.find((level) => level === thinking);
  const unavailable = thinking !== undefined && !saved;

  const run = (body: SetRoleModelRequest) => {
    setError(undefined);
    setBusy(true);
    save(role.name, body)
      .catch((caught: unknown) => setError(errorText(caught)))
      .finally(() => setBusy(false));
  };

  return (
    <li className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 lg:flex-row lg:items-start">
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <code>{role.name}</code>
          {role.description && <p className="m-0 text-sm text-muted">{role.description}</p>}
          {!listed?.thinkingLevels && (
            <p className="m-0 text-xs text-muted">Thinking support unverified</p>
          )}
        </div>
        <ModelPicker
          value={value}
          label={label}
          models={choices.models}
          tiers={MODEL_TIERS}
          onChange={(model) => run(model === "" ? { unset: true } : { model })}
          defaultLabel={defaultLabel}
          tierError={choices.tierError}
          disabled={busy}
          // A raw model id can be long with no spaces; the trigger grows and wraps it rather than cutting it off.
          className="h-auto min-h-8 w-full py-1 lg:w-64 lg:shrink-0 [&>span]:whitespace-normal [&>span]:[overflow-wrap:anywhere]"
          aria-label={`Model for ${role.name}`}
        />
        <Button
          aria-label={`Reset model for ${role.name}`}
          disabled={busy || role.model === undefined}
          onClick={() => run({ unset: true })}
        >
          Reset model
        </Button>
        <Field label="Thinking" className="flex-row items-center gap-2 text-sm">
          <Select
            aria-label={`Thinking for ${role.name}`}
            className="min-w-0 flex-1 lg:w-36 lg:flex-none"
            disabled={busy}
            value={unavailable ? "saved" : (saved ?? "")}
            onChange={(event) => run({ thinking: (event.target.value as ThinkingLevel) || null })}
          >
            <option value="">Default</option>
            {unavailable && (
              <option value="saved" disabled>
                {thinking === false ? "false (legacy)" : thinking.trim() || "Blank (saved)"}
              </option>
            )}
            {levels.map((level) => (
              <option key={level} value={level}>
                {level}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {unavailable && thinking !== false && (
        <Notice tone="warn">
          Saved thinking level {JSON.stringify(thinking)} is not available
          {listed?.thinkingLevels ? ` for ${value}` : ""}.
        </Notice>
      )}
      {error && <Notice tone="fail">{error}</Notice>}
    </li>
  );
}
