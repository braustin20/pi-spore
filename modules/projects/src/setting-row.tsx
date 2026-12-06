import { useApi } from "@pi-spore/module-api";
import type { SaveSettingRequest, SettingEntry } from "@pi-spore/shared";
import {
  Button,
  Chip,
  HelpTip,
  Input,
  Notice,
  Select,
  Table,
  TableCell,
  TableHead,
  Textarea,
  useConfirm,
} from "@pi-spore/ui";
import { type ReactNode, useState } from "react";
import { descriptionOf, titleOf } from "./schema.js";
import { SettingValue } from "./setting-value.js";

export const errorText = (caught: unknown) =>
  caught instanceof Error ? caught.message : String(caught);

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
 * One setting. With `save`, it gets Edit and Reset (ADR 0170). `stale` means the panel's last load failed, so the shown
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
  const { key, value, source, schema } = entry;
  const [text, setText] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [restart, setRestart] = useState(false);
  const [busy, setBusy] = useState(false);
  const multiline = typeof value === "object" && value !== null;
  // A boolean is a choice between two values, so the row offers them instead of a text field someone could mistype.
  const boolean = typeof value === "boolean";
  const title = titleOf(schema) ?? key;
  const description = descriptionOf(schema);

  const run = async (body: () => SaveSettingRequest) => {
    if (!save) return;
    setError(undefined);
    setBusy(true);
    try {
      if (!(await save(body()))) return;
      setText(undefined);
      setRestart(/^(agents|server)\./.test(key));
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  };
  const edit = () => {
    setError(undefined);
    setText(
      typeof value === "string" ? value : (JSON.stringify(value, null, multiline ? 2 : 0) ?? ""),
    );
  };
  // Broken JSON throws inside `run`, so the row shows the parse error and nothing is sent.
  const saveText = (draft: string) =>
    run(() => ({
      key,
      value: typeof value === "string" ? draft : JSON.parse(draft),
    }));

  return (
    // Below md the row is a stacked block: key, value, then chip and buttons on a wrapping line (ADR 0159).
    <tr className="max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-2 max-md:border-b max-md:border-line max-md:py-2">
      <TableHead className="text-sm font-medium tracking-normal text-fg normal-case md:w-72 max-md:block max-md:w-full max-md:border-0 max-md:p-0">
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
          <SettingValue name={key} schema={schema} value={value} />
          {text !== undefined && (
            <div className="flex flex-wrap items-start gap-2">
              {boolean ? (
                <Select
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  aria-label={key}
                  className="min-w-48 flex-1 font-mono"
                >
                  <option value="true">true</option>
                  <option value="false">false</option>
                </Select>
              ) : multiline ? (
                <Textarea
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  rows={6}
                  aria-label={key}
                  className="min-w-64 flex-1 font-mono"
                />
              ) : (
                <Input
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  aria-label={key}
                  className="min-w-48 flex-1 font-mono"
                />
              )}
              <Button variant="primary" disabled={busy} onClick={() => void saveText(text)}>
                Save
              </Button>
              <Button disabled={busy} onClick={() => setText(undefined)}>
                Cancel
              </Button>
            </div>
          )}
          {error && <Notice tone="fail">{error}</Notice>}
          {restart && <p className="m-0 text-sm text-muted">Restart pi-spore to apply.</p>}
        </div>
      </TableCell>
      <TableCell className="md:w-32 md:text-right max-md:block max-md:border-0 max-md:p-0">
        <Chip>{source}</Chip>
      </TableCell>
      {save && (
        <TableCell className="md:w-40 md:text-right whitespace-nowrap max-md:block max-md:border-0 max-md:p-0">
          {text === undefined && (
            <span className="inline-flex gap-1">
              <Button disabled={busy || stale} onClick={edit}>
                Edit
              </Button>
              <Button
                disabled={busy || stale}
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
