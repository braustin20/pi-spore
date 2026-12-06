# 0209. Settings entries carry their schema, default, and help

- Status: Accepted
- Date: 2026-12-06
- Requirements: R17.1

## Context

The Settings page showed every value as one line of JSON and edited it as text. It knew nothing about a setting
but its key and its value, so it could not pick a control, show a friendly name, or explain the setting. A list of
keys in the web module would go stale with each new setting.

## Decision

- Each `SettingEntry` the API sends (`GET /api/projects/settings`, `GET /api/workspaces/:id/settings`, the project
  config route, and a save's answer) carries `schema`, the JSON Schema of the value, and `default`, the built-in value.
- The help lives on the schema where the setting is declared: `title` is the friendly name and `description` the
  plain-language help, for the setting and for each field inside an object setting. A new setting brings its own
  control and help.
- A string that names a model (`provider/id`) has `format: "model"`. TypeBox treats an unknown format as valid, so
  it is an annotation only; the pattern still checks the value.
- A classifier model id has `format: "classifier"` and edits as text, because no route lists classifier models.
- The page picks a control from the schema: boolean, number, enum, string, model, list, object, record, and the tiers
  editor for a record of model to tier. "Edit as JSON" stays as an escape hatch. The server checks every save, as
  before.

## Consequences

- A new setting with no `title` or `description` shows "No description yet", and a test lists it.
- Help text must say what the code does. A change of behavior changes its description in the same commit.
- The page has no key list, except the existing rules for keys that need a restart and keys that need a confirm.
