import { AgentsWebKey } from "@pi-spore/mod-agents/web";
import { AttentionWebKey } from "@pi-spore/mod-attention/web";
import { WorkspaceViewKey } from "@pi-spore/mod-workspaces/web";
import { useApi, type WebModule } from "@pi-spore/module-api";
import {
  type ArtifactInfo,
  ArtifactsEvent,
  ArtifactsLocal,
  type LinkedArtifact,
  parse,
  type Workspace,
} from "@pi-spore/shared";
import { Button, ContentDialog, EmptyState, ListRow, Notice, SectionLabel } from "@pi-spore/ui";
import { ChevronRight, FileCode, FileText } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { ArtifactDialog, ArtifactThumbnail, ArtifactView, formatBytes, kindOf } from "./viewer.js";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const fileUrl = (artifact: Pick<ArtifactInfo, "scope" | "ownerId" | "path">) =>
  `artifacts/${artifact.scope === "workspace" ? "workspaces" : "projects"}/${encodeURIComponent(artifact.ownerId)}/file?path=${encodeURIComponent(artifact.path)}`;

function ArtifactRow({
  artifact,
  selected,
  onSelect,
  onPromote,
  onOpenFolder,
}: {
  artifact: ArtifactInfo;
  selected: boolean;
  onSelect: () => void;
  /** Only workspace rows can be promoted. */
  onPromote?: () => void;
  /** Set only when the server says the request is local. */
  onOpenFolder?: () => void;
}) {
  return (
    <li className="flex items-center gap-2">
      <ListRow
        href="#"
        selected={selected}
        onClick={(event) => {
          event.preventDefault();
          onSelect();
        }}
        className="min-w-0 flex-1"
      >
        <span className="block truncate font-mono text-xs" title={artifact.path}>
          {artifact.path}
        </span>
        <span className="block text-xs text-muted">
          {formatBytes(artifact.bytes)}
          {artifact.promotedFrom && ` · promoted from ${artifact.promotedFrom}`}
        </span>
      </ListRow>
      {onPromote && (
        <Button size="sm" variant="ghost" onClick={onPromote}>
          Promote to project
        </Button>
      )}
      {onOpenFolder && (
        <Button size="sm" variant="ghost" onClick={onOpenFolder}>
          Open folder
        </Button>
      )}
    </li>
  );
}

function ArtifactList({
  label,
  empty,
  artifacts,
  selected,
  onSelect,
  onPromote,
  onOpenFolder,
}: {
  label: string;
  empty: string;
  artifacts: readonly ArtifactInfo[];
  selected: ArtifactInfo | undefined;
  onSelect: (artifact: ArtifactInfo) => void;
  onPromote?: (artifact: ArtifactInfo) => void;
  onOpenFolder?: (artifact: ArtifactInfo) => void;
}) {
  return (
    <section className="px-3 py-2" aria-label={label}>
      <SectionLabel marker>{label}</SectionLabel>
      {artifacts.length === 0 ? (
        <p className="m-0 py-2 text-sm text-muted">{empty}</p>
      ) : (
        <ul className="m-0 list-none p-0 pt-1">
          {artifacts.map((artifact) => (
            <ArtifactRow
              key={`${artifact.scope}:${artifact.path}`}
              artifact={artifact}
              selected={selected?.scope === artifact.scope && selected.path === artifact.path}
              onSelect={() => onSelect(artifact)}
              {...(onPromote ? { onPromote: () => onPromote(artifact) } : {})}
              {...(onOpenFolder ? { onOpenFolder: () => onOpenFolder(artifact) } : {})}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** The Artifacts tab: the workspace's and the project's files, and one viewer. */
function ArtifactsTab({ workspace }: { workspace: Workspace }) {
  const api = useApi();
  const [lists, setLists] = useState<ArtifactsEvent | undefined>();
  const [selected, setSelected] = useState<ArtifactInfo | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [local, setLocal] = useState(false);

  useEffect(() => {
    api
      .get("artifacts/local")
      .then((raw) => setLocal(parse(ArtifactsLocal, raw, "artifacts local").local))
      .catch(() => setLocal(false));
  }, [api]);

  useEffect(
    () =>
      api.subscribe(`artifacts:${workspace.id}`, (raw) => {
        setLists(parse(ArtifactsEvent, raw, "artifacts event"));
      }),
    [api, workspace.id],
  );

  const promote = (artifact: ArtifactInfo) => {
    setError(undefined);
    api
      .send("POST", `artifacts/workspaces/${workspace.id}/promote`, { path: artifact.path })
      .catch((caught: unknown) => setError(`${artifact.path}: ${message(caught)}`));
  };

  const openFolder = (artifact: ArtifactInfo) => {
    setError(undefined);
    api
      .send(
        "POST",
        `artifacts/${artifact.scope === "workspace" ? "workspaces" : "projects"}/${artifact.ownerId}/open-folder`,
        { path: artifact.path },
      )
      .catch((caught: unknown) => setError(`${artifact.path}: ${message(caught)}`));
  };

  if (!lists) return null;
  if (lists.workspace.length === 0 && lists.project.length === 0) {
    return (
      <EmptyState icon={FileText} title="No artifacts yet">
        Files the agent saves as artifacts show here, for this workspace and for the project.
      </EmptyState>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="max-h-[40%] shrink-0 overflow-y-auto border-b border-line">
        {error && (
          <Notice tone="fail" className="m-2">
            {error}
          </Notice>
        )}
        <ArtifactList
          label="This workspace"
          empty="This workspace has no artifacts."
          artifacts={lists.workspace}
          selected={selected}
          onSelect={setSelected}
          onPromote={promote}
          {...(local ? { onOpenFolder: openFolder } : {})}
        />
        <ArtifactList
          label="Project"
          empty="The project has no artifacts."
          artifacts={lists.project}
          selected={selected}
          onSelect={setSelected}
          {...(local ? { onOpenFolder: openFolder } : {})}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {selected ? (
          <ArtifactView key={fileUrl(selected)} source={fileUrl(selected)} name={selected.path} />
        ) : (
          <p className="m-0 p-4 text-sm text-muted">Select a file to read it.</p>
        )}
      </div>
    </div>
  );
}

/**
 * A Markdown file the agent linked in the chat. A click opens it over the page. The dialog sits in the document body,
 * because the link is inside a paragraph.
 */
function FileLink({
  workspaceId,
  path,
  children,
}: {
  workspaceId: string;
  path: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={path}
        className="cursor-pointer border-0 bg-transparent p-0 text-left text-accent-strong underline"
      >
        {children}
      </button>
      <ContentDialog open={open} onOpenChange={setOpen} title={path}>
        <ArtifactView
          source={`artifacts/workspaces/${workspaceId}/view?path=${encodeURIComponent(path)}`}
          name={path}
        />
      </ContentDialog>
    </>
  );
}

/** A file a question links. A click opens it over the page, so the user keeps the question and the draft. */
function QuestionArtifactLink({
  artifact,
  children,
}: {
  artifact: LinkedArtifact;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)} title={artifact.path}>
        <FileText aria-hidden="true" className="size-3.5" />
        {children}
      </Button>
      <ContentDialog open={open} onOpenChange={setOpen} title={artifact.path}>
        <ArtifactView source={fileUrl(artifact)} name={artifact.path} />
      </ContentDialog>
    </>
  );
}

function ChatArtifact({ artifact }: { artifact: LinkedArtifact }) {
  const { path } = artifact;
  const source = fileUrl(artifact);
  const scope = artifact.scope === "project" ? "Project" : "Workspace";
  const name = path.split("/").at(-1) ?? path;
  const kind = kindOf(name);
  const preview = kind === "html" || kind === "image";
  const Icon = kind === "html" ? FileCode : FileText;
  return (
    <span className="relative my-2.5 block overflow-hidden rounded-[13px] border border-line bg-panel hover:border-muted">
      {preview && <ArtifactThumbnail source={source} name={name} />}
      <ArtifactDialog source={source} name={name} scope={scope}>
        <button
          type="button"
          title={path}
          className="flex min-h-16 w-full cursor-pointer items-center gap-2.5 px-3.5 py-2 text-left text-[13px] leading-5 text-fg after:absolute after:inset-0 focus-visible:-outline-offset-2 max-sm:px-2.5"
        >
          <Icon
            aria-hidden="true"
            className={
              preview
                ? "size-[17px] shrink-0 text-accent-strong"
                : "size-[17px] shrink-0 text-muted"
            }
          />
          <span className="min-w-0 flex-1">
            <bdi className="block font-medium [overflow-wrap:anywhere]">{name}</bdi>
            <span className="block text-xs text-muted">{scope} artifact</span>
          </span>
          <span className="flex items-center gap-1 font-medium text-accent-strong">
            {preview ? "Open" : "Read"}
            <ChevronRight aria-hidden="true" className="size-3" />
          </span>
        </button>
      </ArtifactDialog>
    </span>
  );
}

function ProjectArtifacts({ workspace, phone }: { workspace: Workspace; phone: boolean }) {
  const api = useApi();
  const [files, setFiles] = useState<ArtifactInfo[]>();
  useEffect(
    () =>
      api.subscribe(`artifacts:${workspace.id}`, (raw) => {
        const { project } = parse(ArtifactsEvent, raw, "project artifacts");
        setFiles(
          project.filter(
            (file) => file.scope === "project" && file.ownerId === workspace.projectId,
          ),
        );
      }),
    [api, workspace.id, workspace.projectId],
  );
  return (
    <section
      aria-label="Project artifacts"
      className={phone ? "py-2" : "mt-5 border-t border-line pt-4"}
    >
      {!phone && (
        <h3 className="m-0 mb-1 flex items-center gap-2 text-sm font-semibold">
          Artifacts
          {files && (
            <span className="rounded-md bg-raised px-1.5 text-xs font-normal text-muted">
              {files.length}
            </span>
          )}
        </h3>
      )}
      {!files?.length && (
        <span className="text-muted">
          {files ? "No project artifacts yet." : "Loading artifacts…"}
        </span>
      )}
      <div className={phone ? undefined : "max-h-56 overflow-y-auto [scrollbar-width:thin]"}>
        {files?.map((file) => (
          <ArtifactDialog
            key={file.path}
            source={fileUrl(file)}
            name={file.path.split("/").at(-1) ?? file.path}
            scope="Project"
            back={phone ? "Back to list" : "Back to chat"}
          >
            <button
              type="button"
              title={file.path}
              className="flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-lg text-left hover:bg-raised"
            >
              <FileText className="size-4 shrink-0 text-accent-strong" />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{file.path}</span>
              <ChevronRight className="size-3 shrink-0 text-muted" />
            </button>
          </ArtifactDialog>
        ))}
      </div>
    </section>
  );
}

export const artifactsWeb: WebModule = {
  id: "artifacts",
  requires: ["workspaces", "agents", "attention"],
  core: true,
  setup(host) {
    host.use(WorkspaceViewKey).addTab({
      id: "artifacts",
      title: "Artifacts",
      order: 3,
      wide: true,
      component: ArtifactsTab,
    });
    const agents = host.use(AgentsWebKey);
    agents.setFileLink(FileLink);
    agents.setArtifactLink(ChatArtifact);
    agents.setProjectArtifacts(ProjectArtifacts);
    host.use(AttentionWebKey).setArtifactLink(QuestionArtifactLink);
  },
};
