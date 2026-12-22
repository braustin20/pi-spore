import { AgentsWebKey } from "@pi-spore/mod-agents/web";
import { AttentionWebKey } from "@pi-spore/mod-attention/web";
import { SettingsPageKey } from "@pi-spore/mod-projects/web";
import { WorkspaceViewKey } from "@pi-spore/mod-workspaces/web";
import { useApi, type WebModule } from "@pi-spore/module-api";
import { type HomeNotice, LOCAL_ASSISTANT_ID, type MessagingAction } from "@pi-spore/shared";
import { Button, Textarea } from "@pi-spore/ui";
import { useState } from "react";
import { externalAgents } from "./agent-thread.js";
import { ExternalAgentsPage } from "./external-agents-page.js";

function MessageActions({ item }: { item: HomeNotice }) {
  const api = useApi();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!item.messaging) return null;
  const { assistantId, projectId, grantId, requestId, assistant, project, state, kind } =
    item.messaging;
  const destination =
    assistantId === LOCAL_ASSISTANT_ID ? (
      "Local (shared with all local clients)"
    ) : (
      <>
        remote assistant <bdi>{assistant}</bdi>
      </>
    );
  const waiting = state === "waiting";
  const send = (action: MessagingAction["action"]) => {
    setBusy(true);
    setFailed(false);
    const target = { grantId, requestId, attempt: item.id };
    const body: MessagingAction =
      action === "answer" ? { ...target, action, text } : { ...target, action };
    api
      .send("POST", `messaging/assistants/${assistantId}/projects/${projectId}/home`, body)
      .catch(() => {
        setBusy(false);
        setFailed(true);
      });
  };
  return (
    <div className="flex flex-col gap-2.5 text-sm [overflow-wrap:anywhere]">
      <div>
        <strong>{project}</strong> · From {destination}
      </div>
      <p
        className="m-0 max-h-48 overflow-auto rounded-lg bg-raised p-2 whitespace-pre-wrap"
        dir="auto"
      >
        {kind === "model_change" && "Server alias: "}
        {item.messaging.text}
      </p>
      {waiting ? (
        <label htmlFor={`reply-${item.id}`} className="flex flex-col gap-1">
          <span>Reply to {destination}</span>
          <Textarea
            id={`reply-${item.id}`}
            rows={2}
            value={text}
            disabled={busy}
            maxLength={8000}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
      ) : (
        <p className="m-0 text-muted">
          {state === "interrupted" ? "Interrupted. Retrying may repeat a call. " : ""}
          {kind === "question"
            ? "Retry asks the Project Agent again."
            : "Retry checks the model server again."}
        </p>
      )}
      {failed && (
        <p className="m-0" role="alert">
          Could not apply this action. Refresh Home and try again.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={busy || (waiting && !text.trim())}
          onClick={() => send(waiting ? "answer" : "retry")}
        >
          {waiting ? "Send answer" : "Retry"}
        </Button>
        <Button disabled={busy} onClick={() => send(waiting ? "decline" : "dismiss")}>
          {waiting ? "Decline" : "Dismiss"}
        </Button>
      </div>
    </div>
  );
}

export const messagingWeb: WebModule = {
  id: "messaging",
  requires: ["projects", "agents", "memory", "workspaces", "attention"],
  core: false,
  setup(host) {
    const { ModelServersSection } = host.use(AgentsWebKey);
    host
      .use(SettingsPageKey)
      .addExternalAgentsPage(({ children }) => (
        <ExternalAgentsPage Servers={ModelServersSection}>{children}</ExternalAgentsPage>
      ));
    host.use(WorkspaceViewKey).setExternalAgents(externalAgents);
    host.use(AttentionWebKey).addNoticeView("messaging", MessageActions);
  },
};
