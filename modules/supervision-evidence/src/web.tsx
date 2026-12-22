import { ArtifactsWebKey } from "@pi-spore/mod-artifacts/web";
import { type ApprovalViewProps, AttentionWebKey } from "@pi-spore/mod-attention/web";
import type { WebModule } from "@pi-spore/module-api";
import { NON_CODE_APPROVAL, NonCodeSubject, parse } from "@pi-spore/shared";
import { Button, ContentDialog, Textarea } from "@pi-spore/ui";
import { useState } from "react";

export const supervisionEvidenceWeb: WebModule = {
  id: "supervision-evidence",
  core: false,
  requires: ["artifacts", "attention"],
  setup(host) {
    const { ArtifactView } = host.use(ArtifactsWebKey);
    function ResultView({ approval, busy, approve, decline }: ApprovalViewProps) {
      const { fileName, version } = parse(NonCodeSubject, approval.subject, "non-code result");
      const [open, setOpen] = useState(false);
      const [note, setNote] = useState("");
      return (
        <div className="flex min-w-0 flex-col gap-2.5 text-sm [overflow-wrap:anywhere]">
          <p className="m-0 font-medium">{approval.title}</p>
          <div>
            <button
              type="button"
              className="max-w-full cursor-pointer border-0 bg-transparent p-0 text-left text-accent-strong underline"
              onClick={() => setOpen(true)}
            >
              Read {fileName}
            </button>
            <span className="text-muted"> · Version {version}</span>
          </div>
          <ContentDialog
            open={open}
            onOpenChange={setOpen}
            title={`${fileName} · Version ${version}`}
          >
            <ArtifactView
              source={`supervision-evidence/results/${approval.id}`}
              name={/\.(md|markdown)$/i.test(fileName) ? fileName : "result.txt"}
            />
          </ContentDialog>
          <p className="m-0">{approval.reason}</p>
          <Textarea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Return note (optional)"
            aria-label="Return note (optional)"
            rows={2}
          />
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" disabled={busy} onClick={() => approve()}>
              Accept result
            </Button>
            <Button disabled={busy} onClick={() => decline(note.trim() || undefined)}>
              Return
            </Button>
          </div>
        </div>
      );
    }
    host.use(AttentionWebKey).addApprovalView(NON_CODE_APPROVAL, ResultView);
  },
};
