import { useApi } from "@pi-spore/module-api";
import type { SaveSettingRequest, SettingEntry } from "@pi-spore/shared";
import {
  Button,
  Chip,
  HelpTip,
  Notice,
  Table,
  TableCell,
  TableHead,
  Textarea,
  useConfirm,
} from "@pi-spore/ui";
import { type ReactNode, useState } from "react";
import { finishDraft, formShapeError } from "./draft.js";
import { hasUnsupportedThinking, modelRefs, useModels, useUnavailableModel } from "./models.js";
import { descriptionOf, isSchema, titleOf } from "./schema.js";
import { valueEditor } from "./setting-editors.js";
import { SettingValue } from "./setting-value.js";

export const errorText = (caught: unknown) =>
  caught instanceof Error ? caught.message : String(caught);

const pretty = (value: unknown) => JSON.stringify(value, null, 2) ?? "";

// JSON.parse reads 1e999 as Infinity, which JSON.stringify sends as null and so clears the setting.
const parseJson = (text: string): unknown =>
  JSON.parse(text, (_, value) => {
    if (typeof value === "number" && !Number.isFinite(value))
      throw new Error("A number in the JSON is too large.");
    return value;
  });

/** Sends one change, then loads the panel again. False when the user said no. */
export type SaveSetting = (body: SaveSettingRequest) => Promise<boolean>;

const remoteAccessKeys = new Set(["server.allowedHosts", "server.allowedLogins"]);

export function useSaveSetting(
  path: string,
  reload: () => Promise<void>,
): { save: SaveSetting; dialog: ReactNode } {
  const api = useApi();
  const { confirm, dialog } = useConfirm();
  const save: SaveSetting = async (body) => {
    if (
      remoteAccessKeys.has(body.key) &&
      !(await confirm({
        title: "Change remote access?",
        message: "A wrong value can lock you out of remote access.",
        confirmLabel: "Change",
        tone: "danger",
      }))
    ) {
      return false;
    }
    await api.send("PUT", path, body);
    // The server resolves the value and its source; the page never guesses them.
    await reload().catch((caught: unknown) => {
      throw new Error(`Saved, but the new value did not load: ${errorText(caught)}`);
    });
    return true;
  };
  return { save, dialog };
}

/**
 * One setting. With `save`, it gets Edit and Reset. `stale` means the panel's last load failed, so the shown
 * value may be old: Edit and Reset wait for a load that works.
 */
function SettingRow({
  entry,
  save,
  stale = false,
}: {
  entry: SettingEntry;
  save?: SaveSetting | undefined;
  stale?: boolean | undefined;
}) {
  const { key, value, source, schema, default: defaultValue } = entry;
  // `json` holds the text while the row edits JSON; the form edits `value` itself.
  const [draft, setDraft] = useState<{ value: unknown; json?: string } | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [saved, setSaved] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const title = titleOf(schema) ?? key;
  const description = descriptionOf(schema);
  // A list or object editor shows the same items as the read-only value, so an open row hides it.
  const structured = Array.isArray(value) || isSchema(value);
  const form =
    draft &&
    valueEditor({
      name: key,
      schema,
      value: draft.value,
      // The model picker's list opens outside the disabled fieldset, so a pick during a save must be dropped here.
      onChange: (next) => {
        if (!busy) setDraft({ value: next });
      },
      label: key,
      defaultValue,
    });
  const jsonText = draft && (draft.json ?? (form ? undefined : pretty(draft.value)));
  const models = useModels();
  const unavailable = useUnavailableModel();
  const routerList =
    key === "router.ladders" || key === "router.localTargets" || key === "router.stageRoles";
  const needsCatalog =
    routerList &&
    !models &&
    (jsonText === undefined
      ? modelRefs(schema, draft?.value ?? value).length > 0
      : key === "router.localTargets");
  const invalidThinking =
    routerList && models && jsonText === undefined && hasUnsupportedThinking(models, draft?.value);

  const run = async (body: () => SaveSettingRequest) => {
    if (!save) return;
    setError(undefined);
    setBusy(true);
    try {
      if (!(await save(body()))) return;
      setDraft(undefined);
      setSaved(/^(agents|server)\./.test(key) ? "Saved. Restart pi-spore to apply." : "Saved.");
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  };
  const edit = () => {
    setError(undefined);
    setSaved(undefined);
    setDraft({ value });
  };
  const toJson = () => {
    if (!draft) return;
    try {
      const finished = finishDraft(draft.value);
      setDraft({ value: finished, json: pretty(finished) });
      setError(undefined);
    } catch (caught) {
      setError(errorText(caught));
    }
  };
  const toForm = () => {
    if (jsonText === undefined) return;
    try {
      const parsed = parseJson(jsonText);
      const wrong = formShapeError(schema, parsed);
      if (wrong) throw new Error(wrong);
      setDraft({ value: parsed });
      setError(undefined);
    } catch (caught) {
      setError(errorText(caught));
    }
  };
  const saveDraft = () => {
    if (!draft) return;
    // Broken JSON or an unfinished form throws inside `run`, so the row shows why and nothing is sent.
    void run(() => {
      const next = jsonText === undefined ? finishDraft(draft.value) : parseJson(jsonText);
      const existing = new Set(modelRefs(schema, value));
      for (const ref of modelRefs(schema, next)) {
        if (!existing.has(ref) && unavailable?.(ref))
          throw new Error(`${ref} is unavailable. Refresh models or choose another model.`);
      }
      return { key, value: next };
    });
  };

  return (
    // Below md the row is a stacked block: key, value, then chip and buttons on a wrapping line.
    <tr className="max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-2 max-md:border-b max-md:border-line max-md:py-2">
      <TableHead className="text-sm font-medium tracking-normal text-fg normal-case md:w-72 md:align-top max-md:block max-md:w-full max-md:border-0 max-md:p-0">
        <span className="flex items-center gap-1">
          <span className="[overflow-wrap:anywhere]">{title}</span>
          <HelpTip label={title}>
            {description ?? <span className="text-muted">No description yet</span>}
          </HelpTip>
        </span>
        <code className="block text-xs font-normal text-muted [overflow-wrap:anywhere]">{key}</code>
      </TableHead>
      <TableCell className="max-md:block max-md:w-full max-md:border-0 max-md:p-0">
        <div className="flex min-w-0 flex-col gap-2">
          {draft && structured ? null : (
            <SettingValue name={key} schema={schema} value={value} defaultValue={defaultValue} />
          )}
          {draft && (
            <div className="flex flex-col items-start gap-1">
              <div className="flex w-full flex-wrap items-start gap-2">
                {/* Frozen while saving: a change made then would miss the request and be lost. */}
                <fieldset disabled={busy} className="contents">
                  {jsonText === undefined ? (
                    form
                  ) : (
                    <Textarea
                      value={jsonText}
                      onChange={(event) =>
                        setDraft({ value: draft.value, json: event.target.value })
                      }
                      rows={Math.min(12, Math.max(3, jsonText.split("\n").length))}
                      aria-label={key}
                      className="min-w-64 flex-1 font-mono"
                    />
                  )}
                </fieldset>
                <Button
                  variant="primary"
                  disabled={busy || needsCatalog || invalidThinking}
                  onClick={saveDraft}
                >
                  Save
                </Button>
                <Button disabled={busy} onClick={() => setDraft(undefined)}>
                  Cancel
                </Button>
              </div>
              {needsCatalog && (
                <p className="m-0 text-sm text-muted">
                  Save is disabled until Pi's model list loads.
                </p>
              )}
              {form && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={jsonText === undefined ? toJson : toForm}
                >
                  {jsonText === undefined ? "Edit as JSON" : "Use the form"}
                </Button>
              )}
            </div>
          )}
          {error && <Notice tone="fail">{error}</Notice>}
          {saved && <p className="m-0 text-sm text-muted">{saved}</p>}
        </div>
      </TableCell>
      <TableCell className="md:w-32 md:text-right max-md:block max-md:border-0 max-md:p-0">
        <Chip>{source}</Chip>
      </TableCell>
      {save && (
        <TableCell className="md:w-40 md:text-right whitespace-nowrap max-md:block max-md:border-0 max-md:p-0">
          {!draft && (
            <span className="inline-flex gap-1">
              <Button disabled={busy || stale} onClick={edit}>
                Edit
              </Button>
              <Button
                disabled={busy || stale || (routerList && !models && key !== "router.stageRoles")}
                onClick={() => void run(() => ({ key, unset: true }))}
              >
                Reset
              </Button>
            </span>
          )}
        </TableCell>
      )}
    </tr>
  );
}

export function SettingsTable({
  entries,
  save,
  stale,
}: {
  entries: SettingEntry[];
  save?: SaveSetting | undefined;
  stale?: boolean | undefined;
}) {
  return (
    <Table>
      <tbody>
        {entries.map((entry) => (
          <SettingRow key={entry.key} entry={entry} save={save} stale={stale} />
        ))}
      </tbody>
    </Table>
  );
}
