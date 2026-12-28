import { createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ApiError, type Store } from "@pi-spore/module-api";
import {
  ReadWorkspaceMessage,
  type SearchWorkspaceChats,
  type WorkspaceChatMatches,
} from "@pi-spore/shared";
import Type, { type Static } from "typebox";
import { Check } from "typebox/value";

type Search = Static<typeof SearchWorkspaceChats>;
type Read = Static<typeof ReadWorkspaceMessage>;
type Page = Omit<Static<typeof WorkspaceChatMatches>, "workspace">;
type Message = { role: "user" | "assistant"; text: string };
export interface ChatEvidence {
  search(input: Search): Promise<Page>;
  read(input: Read): Promise<Message & { closed: boolean }>;
}

const chunk = 64 * 1024;
const scanBytes = 8 * 1024 * 1024;
const id = ReadWorkspaceMessage.properties.reference.properties.entryId;
const Header = Type.Object({
  type: Type.Literal("session"),
  id: Type.String(),
  version: Type.Union([Type.Literal(2), Type.Literal(3)]),
});
const Entry = Type.Object({
  type: Type.String(),
  id,
  parentId: Type.Union([id, Type.Null()]),
  message: Type.Optional(Type.Unknown()),
});
const Body = Type.Object({
  role: Type.String(),
  display: Type.Optional(Type.Boolean()),
  hidden: Type.Optional(Type.Boolean()),
  content: Type.Optional(Type.Unknown()),
});
const Blocks = Type.Array(Type.Object({ type: Type.String(), text: Type.Optional(Type.String()) }));
const decoder = new TextDecoder("utf-8", { fatal: true });
const parse = (bytes: Buffer): unknown => JSON.parse(decoder.decode(bytes));

function visible(value: unknown): Message | undefined {
  if (!Check(Body, value)) throw new Error();
  const { role, content } = value;
  if ((role !== "user" && role !== "assistant") || value.display === false || value.hidden) return;
  let text: string;
  if (typeof content === "string" && role === "user") text = content;
  else {
    if (!Check(Blocks, content)) throw new Error();
    const parts: string[] = [];
    for (const block of content) {
      if (block.type !== "text") continue;
      if (block.text === undefined) throw new Error();
      parts.push(block.text);
    }
    text = parts.join("\n");
  }
  if (role === "user") {
    // These additions ride on a user message, not in Pi's custom or system entries.
    text =
      text.split(
        /(?:^|\n\n)(?:Private project context|Private card context update|First-task orientation|Memory request: |No memory request issued: |Review comments on your changes\. Address each one\.)/,
        1,
      )[0] ?? "";
  }
  if (text.trim()) return { role, text: text.toWellFormed() };
}

function excerpt(entry: Static<typeof Entry>, pattern: RegExp) {
  if (entry.type !== "message") return;
  const message = visible(entry.message);
  if (!message) return;
  const { text, role } = message;
  const at = text.search(pattern);
  if (at < 0) return;
  let offset = Math.max(0, at - 80);
  if (text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff) offset++;
  return {
    role,
    excerpt: text.slice(offset, offset + 400).toWellFormed(),
    offset,
    total: text.length,
  };
}

async function bytes(file: FileHandle, start: number, end: number) {
  const buffer = Buffer.alloc(end - start);
  const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
  if (bytesRead !== buffer.length) throw new Error();
  return buffer;
}

// A position is the exclusive byte end of a JSONL record. Keep at most one split record across chunks.
async function* backwards(file: FileHandle, end: number, headerEnd: number) {
  const first = end;
  let position = end;
  let tail: Buffer[] = [];
  while (end > headerEnd) {
    const start = Math.max(headerEnd, end - chunk);
    const buffer = await bytes(file, start, end);
    let right = buffer.length;
    while (right > 0) {
      const newline = buffer.lastIndexOf(10, right - 1);
      const part = buffer.subarray(newline + 1, right);
      if (position - (start + newline + 1) > scanBytes) throw new Error();
      if (newline < 0 && start > headerEnd) {
        tail.push(part);
        break;
      }
      const line = tail.length ? Buffer.concat([part, ...tail.reverse()]) : part;
      tail = [];
      const before = start + newline;
      if (line.length) yield { line, position, before };
      else if (position !== first) throw new Error();
      position = before;
      right = newline;
    }
    end = start;
  }
}

type Chat = { id: string; closed: number; session_file: string | null; pi: number };
class Failure extends Error {
  constructor(readonly reason: "missing" | "unavailable" | "changed") {
    super(reason);
  }
}

interface Source {
  file: FileHandle;
  size: number;
  headerEnd: number;
  proof(entryId: string, position: number, query?: string): string;
}

async function scan(
  { file, size, headerEnd, proof }: Source,
  chatId: string,
  query: string,
  resume?: Read["reference"],
): Promise<Page> {
  const end = resume?.position ?? size;
  let parent = resume?.entryId;
  if (resume && resume.proof !== proof(resume.entryId, end, query)) throw new Failure("changed");
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const matches: Page["matches"] = [];
  let count = 0;
  try {
    for await (const { line, position, before } of backwards(file, end, headerEnd)) {
      const entry = parse(line);
      if (!Check(Entry, entry)) throw new Error();
      count++;
      if (!parent || entry.id === parent) {
        const match = excerpt(entry, pattern);
        if (match) {
          const reference = { entryId: entry.id, position, proof: proof(entry.id, position) };
          matches.push({ reference, ...match });
        }
        if (entry.parentId === null) return { coverage: "complete", matches };
        parent = entry.parentId;
      }
      if (count >= 4096 || end - before >= scanBytes || matches.length >= 10) {
        const resume = { entryId: parent, position: before, proof: proof(parent, before, query) };
        return { coverage: "partial", matches, nextCursor: { chatId, resume } };
      }
    }
    return { coverage: parent ? "truncated" : "complete", matches };
  } catch {
    return { coverage: "truncated", matches };
  }
}

export function chatEvidence(store: Store, root: string): ChatEvidence {
  const key = randomBytes(32);
  const chats = (workspaceId: string, chatId?: string, cursor?: string) =>
    store.all<Chat>(
      `SELECT id, closed, session_file, (runtime = 'pi' AND resume_ref IS NULL) AS pi
       FROM agents_agents WHERE workspace_id = ? AND kind IN ('worker','side')
       AND (? IS NULL OR id = ?) AND (? IS NULL OR id <= ?) ORDER BY id DESC LIMIT 2`,
      workspaceId,
      chatId ?? null,
      chatId ?? null,
      cursor ?? null,
      cursor ?? null,
    );
  const notFound = () => new ApiError(404, "chat_not_found", "No such chat in this workspace");

  async function session<T>(workspaceId: string, chat: Chat, use: (source: Source) => Promise<T>) {
    if (!chat.pi) throw new Failure("unavailable");
    const path = chat.session_file;
    if (!path) throw new Failure("missing");
    if (dirname(path) !== join(root, workspaceId) || !path.endsWith(".jsonl"))
      throw new Failure("unavailable");
    try {
      const expected = join(
        await realpath(dirname(root)),
        basename(root),
        workspaceId,
        basename(path),
      );
      if ((await realpath(path)) !== expected) throw new Failure("unavailable");
      const file = await open(
        expected,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const version = async () => {
          const stat = await file.stat({ bigint: true });
          const current = await lstat(expected, { bigint: true });
          if (
            !stat.isFile() ||
            stat.nlink !== 1n ||
            current.ino !== stat.ino ||
            current.dev !== stat.dev ||
            (await realpath(path)) !== expected
          )
            throw new Failure("unavailable");
          return {
            size: Number(stat.size),
            stamp: `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`,
          };
        };
        const { stamp, size } = await version();
        const head = await bytes(file, 0, Math.min(chunk, size));
        const newline = head.indexOf(10);
        if (newline < 0 && size > head.length) throw new Failure("unavailable");
        const headerEnd = newline < 0 ? head.length : newline + 1;
        if (!Check(Header, parse(head.subarray(0, headerEnd)))) throw new Failure("unavailable");
        // Only positions reached from the leaf may be used for direct reads or resumed walks.
        const proof = (entryId: string, position: number, query?: string) =>
          createHmac("sha256", key)
            .update(JSON.stringify([workspaceId, chat.id, stamp, entryId, position, query]))
            .digest("hex");
        const result = await use({ file, size, headerEnd, proof });
        if ((await version()).stamp !== stamp) throw new Failure("changed");
        return result;
      } finally {
        await file.close();
      }
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure(
        (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable",
      );
    }
  }

  function recheck(workspaceId: string, chat: Chat) {
    const [current] = chats(workspaceId, chat.id);
    if (!current) throw notFound();
    if (current.pi !== chat.pi || current.session_file !== chat.session_file)
      throw new ApiError(409, "chat_changed", "Chat changed; search again");
    return current.closed === 1;
  }

  return {
    async search({ workspaceId, chatId, cursor, query }) {
      const [chat, next] = chats(workspaceId, chatId, cursor?.chatId);
      if (cursor && cursor.chatId !== chat?.id) throw notFound();
      if (!chat) {
        if (chatId) throw notFound();
        return { coverage: "complete", matches: [] };
      }
      let page: Page;
      try {
        page = await session(workspaceId, chat, (source) =>
          scan(source, chat.id, query, cursor?.resume),
        );
      } catch (error) {
        if (!(error instanceof Failure)) throw error;
        page = { coverage: error.reason, matches: [] };
      }
      if (!page.nextCursor && next) page.nextCursor = { chatId: next.id };
      page.chat = { chatId: chat.id, closed: recheck(workspaceId, chat) };
      return page;
    },
    async read({ workspaceId, chatId, reference }) {
      const [chat] = chats(workspaceId, chatId);
      if (!chat) throw notFound();
      const { entryId, position } = reference;
      const message = await session(workspaceId, chat, async ({ file, headerEnd, proof }) => {
        if (reference.proof !== proof(entryId, position)) throw new Failure("changed");
        for await (const { line } of backwards(file, position, headerEnd)) {
          const entry = parse(line);
          if (Check(Entry, entry) && entry.type === "message" && entry.id === entryId) {
            const message = visible(entry.message);
            if (message) return message;
          }
          break;
        }
        throw new Failure("missing");
      }).catch((error) => {
        if (error instanceof Failure && error.reason === "changed")
          throw new ApiError(
            409,
            "message_changed",
            "Changed chat or invalid reference; search again",
          );
        if (error instanceof Failure && error.reason === "missing")
          throw new ApiError(404, "message_missing", "Message or session missing");
        throw new ApiError(503, "message_unavailable", "Message unavailable");
      });
      return { ...message, closed: recheck(workspaceId, chat) };
    },
  };
}
