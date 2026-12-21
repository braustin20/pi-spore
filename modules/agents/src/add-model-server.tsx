import { parse, TrustedModelServer } from "@pi-spore/shared";
import { Button, Checkbox, Field, Input, Notice, Select } from "@pi-spore/ui";
import { type SubmitEvent, useState } from "react";
import { Check } from "typebox/value";
import { errorText } from "./model-server-api.js";

const rates = {
  input: "Input",
  output: "Output",
  cacheRead: "Cache read",
  cacheWrite: "Cache write",
};

function readServer(data: FormData): TrustedModelServer {
  const text = (key: string) => String(data.get(key) ?? "").trim();
  const number = (key: string) => Number.parseFloat(text(key));
  const name = text("name");
  const endpoint = text("endpoint");
  const key = text("key");
  const fields = TrustedModelServer.properties;
  if (!Check(fields.name, name)) {
    throw new Error(
      "Use a new name of up to 63 lowercase letters, digits or hyphens. Start with a letter or digit.",
    );
  }
  if (!Check(fields.endpoint, endpoint)) {
    throw new Error("Enter an HTTP or HTTPS API base URL without credentials, query or fragment.");
  }
  if (key && !Check(fields.name, key)) {
    throw new Error(
      "Enter only the desktop key file name without .key. Use lowercase letters, digits or hyphens, not a key value.",
    );
  }
  const confirmed = data.has("confirmed");
  return parse(
    TrustedModelServer,
    {
      name,
      endpoint,
      ...(key && { secretRef: `file:~/.pi-spore/providers/${key}.key` }),
      profile: {
        streamingText: confirmed,
        tools: confirmed,
        contextWindow: number("contextWindow"),
        maxOutput: number("maxOutput"),
        cost:
          text("pricing") === "rates"
            ? Object.fromEntries(Object.keys(rates).map((field) => [field, number(field)]))
            : text("pricing"),
      },
    },
    "model server",
  );
}

export function AddModelServer({
  busy,
  cancel,
  trust,
}: {
  busy: boolean;
  cancel: () => void;
  trust: (config: TrustedModelServer) => Promise<void>;
}) {
  const [paid, setPaid] = useState(false);
  const [error, setError] = useState<string>();

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(undefined);
    try {
      await trust(readServer(new FormData(event.currentTarget)));
    } catch (caught) {
      setError(errorText(caught));
    }
  }

  return (
    <form onSubmit={submit} autoComplete="off">
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
        <h3 className="m-0 text-sm font-semibold">Add a trusted OpenAI-compatible server</h3>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <Field label="Server name">
            <Input name="name" required placeholder="lab" />
            Use a new Pi provider name.
          </Field>
          <Field label="API base URL">
            <Input name="endpoint" type="url" required placeholder="https://lab.example/v1" />
          </Field>
          <Field label="Key reference (optional)">
            <Input name="key" placeholder="lab-key" />
            Desktop file name only, without .key. Never paste a key.
          </Field>
        </div>
        <h3 className="m-0 text-sm font-semibold">Limits safe for every model</h3>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
          <Field label="Context tokens">
            <Input type="number" name="contextWindow" min={2} required />
          </Field>
          <Field label="Max output tokens">
            <Input type="number" name="maxOutput" min={1} required />
          </Field>
          <Field label="Pricing" className="col-span-2 md:col-span-1">
            <Select
              name="pricing"
              required
              onChange={(event) => setPaid(event.target.value === "rates")}
            >
              <option value="">Choose pricing…</option>
              <option value="free">Free</option>
              <option value="rates">Common rates</option>
            </Select>
          </Field>
        </div>
        {paid && (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <h3 className="col-span-full m-0 text-sm font-semibold">
              USD per million tokens for every model
            </h3>
            {Object.entries(rates).map(([field, label]) => (
              <Field key={field} label={label}>
                <Input name={field} type="number" min={0} step="any" required />
              </Field>
            ))}
          </div>
        )}
        <div>
          <Checkbox
            name="confirmed"
            required
            className="text-fg max-md:min-h-11 [&>input]:shrink-0"
            label="All current and future models here support streaming text chat and tools."
          />
          <p className="m-0 text-sm text-muted">
            New models appear automatically. Only models you choose get chat data. Text only.
          </p>
        </div>
        {error && <Notice tone="fail">{error}</Notice>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={cancel}>Cancel</Button>
          <Button type="submit" variant="primary">
            {busy ? "Checking…" : "Trust and refresh"}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
