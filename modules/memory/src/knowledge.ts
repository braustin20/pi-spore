import { DatabaseSync } from "node:sqlite";
import type { Exec } from "@pi-spore/module-api";
import type {
  KnowledgeNote,
  KnowledgeQuery,
  KnowledgeResult,
  MemoryNote,
  MemoryOwner,
  Project,
} from "@pi-spore/shared";
import { characterStart, documentPassage, documents, readDocument } from "./documents.js";
import { loadNote, noteCandidates } from "./files.js";

type Source = MemoryNote | { path: string; body: string };
type Hit = { source: Source; offset: number; end: number };
const stop = new Set(
  "about all an and any are as at be by can could did do does for from had has have how if in into is it me my near not of on or our please should so that the their them there these they this to use used using was we were what when where which who why will with would you your".split(
    " ",
  ),
);
const passageSize = 640;

function passageEnd(body: string, offset: number) {
  const end = offset + passageSize;
  if (end >= body.length) return body.length;
  const tail = body.slice(end - passageSize / 2, end);
  const boundary = Math.max(tail.lastIndexOf("\n"), tail.lastIndexOf(" "));
  if (boundary >= 0) return end - tail.length + boundary + 1;
  return characterStart(body, end);
}

function rank(sources: Source[], terms: string[]): Hit[] {
  if (!terms.length) return [];
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE passages USING fts5(text); BEGIN");
    const insert = db.prepare("INSERT INTO passages(rowid, text) VALUES (?, ?)");
    const rows: Hit[] = [];
    for (const source of sources) {
      const { body } = source;
      for (let offset = 0; offset < body.length; ) {
        const end = passageEnd(body, offset);
        const heading =
          offset === 0 && "title" in source ? `${source.title}\n${source.conditions}\n` : "";
        const id = rows.push({ source, offset, end });
        insert.run(id, heading + body.slice(offset, end));
        offset = end;
      }
    }
    db.exec("COMMIT");
    const query = terms.map((word) => `"${word}"`).join(" OR ");
    const best = new Map<Source, Hit>();
    const matches = db.prepare(
      "SELECT rowid FROM passages WHERE passages MATCH ? ORDER BY rank, rowid",
    );
    for (const { rowid } of matches.iterate(query)) {
      const hit = rows[Number(rowid) - 1];
      if (hit && !best.has(hit.source)) best.set(hit.source, hit);
    }
    return [...best.values()];
  } finally {
    db.close();
  }
}

export function notePassage(
  note: MemoryNote,
  offset = 0,
  end = passageEnd(note.body, offset),
): KnowledgeNote {
  const { id, owner, revision, updatedAt, status, correctedAt, correctedBy, body } = note;
  let clipped = offset > 0 || end < body.length;
  const shorten = (value: string) => {
    if (value.length > 200) clipped = true;
    return value.trim().slice(0, 200).toWellFormed();
  };
  const attribution = ({ kind, reference }: MemoryNote["source"]) => ({
    kind: shorten(kind),
    reference: shorten(reference),
  });
  return {
    kind: "note",
    id,
    owner,
    revision,
    updatedAt,
    status,
    title: shorten(note.title),
    conditions: shorten(note.conditions),
    source: attribution(note.source),
    ...(correctedAt !== undefined && { correctedAt }),
    ...(correctedBy && { correctedBy: attribution(correctedBy) }),
    text: body.slice(offset, end),
    offset,
    line: body.slice(0, offset).split("\n").length,
    clipped,
  };
}

export async function search(
  exec: Exec,
  home: string,
  project: Project,
  { query, baseline }: KnowledgeQuery,
  includeGlobal = true,
) {
  const words = query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const terms = [...new Set(words.filter((word) => !stop.has(word)))];
  const result: KnowledgeResult = {
    docs: "complete",
    project: "complete",
    global: "complete",
    omitted: terms.length > 16,
    matches: [],
    baseline: [],
  };
  const sources: Source[] = [];
  const preferences: MemoryNote[] = [];
  const listed = await documents(exec, project).catch(() => undefined);
  if (!listed) result.docs = "unavailable";
  else {
    if (listed.partial || listed.paths.size > 384) result.docs = "partial";
    let budget = 4 * 1024 * 1024;
    for (const path of [...listed.paths].slice(0, 384)) {
      if (budget <= 0) {
        result.docs = "partial";
        break;
      }
      try {
        const body = await readDocument(project.path, path, budget);
        budget -= Buffer.byteLength(body);
        sources.push({ path, body });
      } catch {
        result.docs = "partial";
      }
    }
  }
  const owners: MemoryOwner[] = [{ scope: "project", projectId: project.id }];
  if (includeGlobal) owners.push({ scope: "global" });
  for (const owner of owners) {
    const files = await noteCandidates(home, owner).catch(() => undefined);
    if (!files) {
      result[owner.scope] = "unavailable";
      continue;
    }
    if (files.partial) result[owner.scope] = "partial";
    for (const id of files.ids) {
      const note = await loadNote(home, owner, id).catch(() => undefined);
      if (!note) {
        result[owner.scope] = "partial";
        continue;
      }
      sources.push(note);
      if (baseline && owner.scope === "global" && note.status === "user-confirmed")
        preferences.push(note);
    }
  }

  const hits = rank(sources, terms.slice(0, 16));
  const docs = hits.filter(({ source }) => "path" in source);
  const notes = hits.filter(({ source }) => "owner" in source);
  const selected = [
    ...docs.slice(0, Math.max(3, 6 - notes.length)),
    ...notes.slice(0, Math.max(3, 6 - docs.length)),
  ];
  const extras = preferences
    .filter((note) => !selected.some(({ source }) => source === note))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (hits.length > 6 || extras.length > 3) result.omitted = true;

  const eligible = docs.length ? await documents(exec, project).catch(() => undefined) : listed;
  if (!eligible) result.docs = "unavailable";
  else if (eligible.partial) result.docs = "partial";
  const current = async (note: MemoryNote) => {
    const latest = await loadNote(home, note.owner, note.id).catch(() => undefined);
    if (latest?.version === note.version) return true;
    result[note.owner.scope] = "partial";
    return false;
  };
  for (const { source, offset, end } of selected) {
    if ("path" in source) {
      if (!eligible) continue;
      const body =
        eligible.paths.has(source.path) &&
        (await readDocument(project.path, source.path).catch(() => undefined));
      if (body !== source.body) result.docs = "partial";
      else result.matches.push(documentPassage(source.path, body, offset, end));
    } else if (await current(source)) {
      result.matches.push(notePassage(source, offset, end));
    }
  }
  for (const note of extras.slice(0, 3)) {
    if (await current(note)) result.baseline.push(notePassage(note));
  }
  return result;
}
