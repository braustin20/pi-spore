import { createHash, createHmac, randomBytes } from "node:crypto";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { ArtifactsKey } from "@pi-spore/mod-artifacts/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type BridgeCaller, bridgeCaller, type ServerHost } from "@pi-spore/module-api";
import {
  type ArtifactInfo,
  FindWorkspaceFiles,
  FindWorkspaces,
  FoundWorkspaceFiles,
  imageTypeOfPath,
  ListWorkspaceArtifacts,
  parse,
  parseJsonBody,
  ReadWorkspaceArtifact,
  ReadWorkspaceFile,
  ReadWorkspaceMessage,
  SearchWorkspaceChats,
  sniffImage,
  type Workspace,
  WorkspaceFile,
} from "@pi-spore/shared";

const reference = ({ id, projectId, name, state, planner }: Workspace) => ({
  id,
  projectId,
  name,
  state,
  planner,
});
const fileInfo = ({ path, bytes, updatedAt }: ArtifactInfo) => ({ path, bytes, updatedAt });

function range(total: number, offset = 0, limit = 25) {
  if (offset > total) throw new ApiError(400, "bad_offset", "Offset is past the end");
  const end = offset + limit;
  return { total, offset, ...(end < total ? { nextOffset: end } : {}) };
}

function artifactError(error: unknown): never {
  if (error instanceof ApiError) {
    if (error.status === 413 || error.code === "bad_path") throw error;
    if (error.status === 403 || error.status === 415)
      throw new ApiError(
        error.status,
        error.code,
        "Expected a regular, unlinked workspace artifact",
      );
  }
  if (
    (error instanceof ApiError && error.status === 404) ||
    (error as NodeJS.ErrnoException).code === "ENOENT"
  )
    throw new ApiError(404, "artifact_not_found", "No such workspace artifact");
  throw new ApiError(503, "artifacts_unavailable", "Workspace artifacts are unavailable");
}

function textPage(bytes: Buffer, offset: number) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes("\0")) throw new Error();
  } catch {
    throw new ApiError(
      415,
      "unsupported_artifact",
      "Expected UTF-8 text or a PNG, JPEG, GIF or WebP image",
    );
  }
  return stringPage(text, offset);
}

function stringPage(text: string, offset: number) {
  const splitsPair = (at: number) => text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff;
  if (splitsPair(offset)) throw new ApiError(400, "bad_offset", "Offset splits a character");
  const page = range(text.length, offset, splitsPair(offset + 8192) ? 8191 : 8192);
  return { ...page, text: text.slice(offset, page.nextOffset) };
}

export function registerWorkspaceEvidence(
  host: ServerHost,
  requireWorker: (caller: BridgeCaller, role: "planner") => Workspace,
) {
  const agents = host.use(AgentsKey);
  const workspaces = host.use(WorkspacesKey);
  const projects = host.use(ProjectsKey);
  const artifacts = host.use(ArtifactsKey);
  // Helpers inherit the bridge token. Only the parent extension keeps this second credential.
  const key = randomBytes(32);
  const credential = (id: string) => createHmac("sha256", key).update(id).digest("hex");
  agents.addLaunchContext((agent) =>
    agent.kind === "worker" ? { env: { PI_SPORE_EVIDENCE_KEY: credential(agent.id) } } : undefined,
  );

  const isParent = (caller: BridgeCaller, proof: string | undefined) =>
    proof === credential(caller.agentId);
  const project = (caller: BridgeCaller, proof: string | undefined) => {
    const planner = requireWorker(caller, "planner");
    if (!isParent(caller, proof))
      throw new ApiError(403, "wrong_chat", "Workspace evidence requires the planner itself");
    return planner.projectId;
  };
  const target = (projectId: string, id: string) => {
    const workspace = workspaces.list({ projectId }).find((item) => item.id === id);
    if (!workspace)
      throw new ApiError(404, "workspace_not_found", "No such workspace in this project");
    return reference(workspace);
  };

  host.routes.get("/workspace-evidence/workspaces", (c) => {
    const projectId = project(bridgeCaller(c), c.req.header("x-spore-evidence"));
    const input = parseJsonBody(FindWorkspaces, c.req.query("input") ?? "", "workspace search");
    const query = input.query?.toLowerCase();
    const matches = workspaces
      .list({ projectId })
      .filter(
        ({ id, name, state }) =>
          (!input.state || input.state === state) &&
          (!query || name.toLowerCase().includes(query) || id.toLowerCase().includes(query)),
      );
    const page = range(matches.length, input.offset, input.limit);
    return c.json({
      projectId,
      ...page,
      workspaces: matches.slice(page.offset, page.nextOffset).map(reference),
    });
  });

  for (const route of ["files", "source"]) {
    host.routes.get(`/workspace-evidence/${route}`, async (c) => {
      const caller = bridgeCaller(c);
      const proof = c.req.header("x-spore-evidence");
      const projectId = project(caller, proof);
      const schema = route === "files" ? FindWorkspaceFiles : ReadWorkspaceFile;
      const input = parseJsonBody(schema, c.req.query("input") ?? "", "checkout evidence");
      if (!("path" in input) && input.scope === "source" && !input.query)
        throw new ApiError(400, "query_required", "Supply part of a relative path");
      const current = () => {
        const workspace = target(project(caller, proof), input.workspaceId);
        if (workspace.state === "archived" || workspaces.archiving().has(workspace.id))
          throw new ApiError(409, "checkout_unavailable", "No live workspace checkout");
        return workspace;
      };
      const workspace = workspaces.get(current().id);
      const unavailable = () =>
        new ApiError(503, "checkout_unavailable", "Cannot inspect this checkout");
      const owner = await projects.get(projectId).catch(() => {
        throw unavailable();
      });
      const evidence = projects.vcsFor(owner).evidence;
      if (!evidence)
        throw new ApiError(422, "not_supported", "No source evidence for this provider");
      const protection = await workspaces.checkoutProtection(owner, workspace.id).catch(() => {
        throw unavailable();
      });
      current();
      const result = await evidence.inspect(owner, workspace, protection, input).catch((error) => {
        if (
          error instanceof ApiError &&
          ["file_missing", "checkout_changed", "evidence_truncated"].includes(error.code)
        )
          throw error;
        throw unavailable();
      });
      const source = { ...result, workspace: current() };
      return "text" in result
        ? c.json(
            parse(
              WorkspaceFile,
              { ...source, ...stringPage(result.text, input.offset ?? 0) },
              "source evidence",
            ),
          )
        : c.json(parse(FoundWorkspaceFiles, source, "file evidence"));
    });
  }

  host.routes.get("/workspace-evidence/chats", async (c) => {
    const caller = bridgeCaller(c);
    const proof = c.req.header("x-spore-evidence");
    const projectId = project(caller, proof);
    const input = parseJsonBody(SearchWorkspaceChats, c.req.query("input") ?? "", "chat search");
    target(projectId, input.workspaceId);
    const page = await agents.chatEvidence.search(input);
    const workspace = target(project(caller, proof), input.workspaceId);
    return c.json({ workspace, ...page });
  });

  host.routes.get("/workspace-evidence/message", async (c) => {
    const caller = bridgeCaller(c);
    const proof = c.req.header("x-spore-evidence");
    const projectId = project(caller, proof);
    const input = parseJsonBody(ReadWorkspaceMessage, c.req.query("input") ?? "", "message read");
    target(projectId, input.workspaceId);
    const { text, role, closed } = await agents.chatEvidence.read(input);
    const workspace = target(project(caller, proof), input.workspaceId);
    const { chatId, reference } = input;
    return c.json({
      workspace,
      chatId,
      closed,
      reference,
      role,
      ...stringPage(text, input.offset ?? 0),
    });
  });

  host.routes.get("/workspace-evidence/artifacts", async (c) => {
    const caller = bridgeCaller(c);
    const projectId = project(caller, c.req.header("x-spore-evidence"));
    const input = parseJsonBody(
      ListWorkspaceArtifacts,
      c.req.query("input") ?? "",
      "artifact list",
    );
    const workspace = target(projectId, input.workspaceId);
    const { artifacts: files, omitted } = await artifacts
      .listEvidence(workspace.id)
      .catch(artifactError);
    requireWorker(caller, "planner");
    const page = range(files.length, input.offset, input.limit);
    return c.json({
      workspace,
      omitted,
      ...page,
      artifacts: files.slice(page.offset, page.nextOffset).map(fileInfo),
    });
  });

  host.routes.get("/workspace-evidence/file", async (c) => {
    const caller = bridgeCaller(c);
    const projectId = project(caller, c.req.header("x-spore-evidence"));
    const input = parseJsonBody(ReadWorkspaceArtifact, c.req.query("input") ?? "", "artifact read");
    const workspace = target(projectId, input.workspaceId);
    const { info, bytes } = await artifacts
      .readEvidence(workspace.id, input.path)
      .catch(artifactError);
    requireWorker(caller, "planner");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (input.sha256 && input.sha256 !== sha256)
      throw new ApiError(
        409,
        "artifact_changed",
        "The artifact changed; read it again from the start",
      );
    const source = { workspace, artifact: fileInfo(info), sha256 };
    const mimeType = imageTypeOfPath(info.path);
    if (mimeType) {
      if (input.offset) throw new ApiError(400, "bad_offset", "Images cannot be paged");
      if (bytes.length > 3 * 1024 * 1024)
        throw new ApiError(413, "image_too_large", "Image evidence is limited to 3 MiB");
      if (sniffImage(bytes) !== mimeType)
        throw new ApiError(415, "invalid_image", "Image bytes do not match the file extension");
      return c.json({ ...source, image: { mimeType, data: bytes.toString("base64") } });
    }
    return c.json({ ...source, ...textPage(bytes, input.offset ?? 0) });
  });
  return isParent;
}
