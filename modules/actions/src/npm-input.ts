import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import Type from "typebox";
import { Check } from "typebox/value";

const hash = Type.String({ pattern: "^[0-9a-f]{64}$" });
const profile = Type.Object(
  {
    archive: hash,
    tools: hash,
    build: Type.Boolean(),
    inputs: hash,
    publicFiles: Type.Record(Type.String(), hash),
  },
  { additionalProperties: false },
);
export function npmInput(home: string, project: string) {
  const dir = join(home, "isolated-npm", project);
  const path = join(dir, "profile.json");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (realpathSync(path) !== path || !stat.isFile() || stat.nlink !== 1 || stat.size > 1048576)
    throw new Error("Unsafe isolated npm profile");
  const bytes = readFileSync(path);
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString());
  } catch {
    throw new Error("Invalid isolated npm profile JSON");
  }
  if (!Check(profile, value)) throw new Error("Invalid isolated npm profile");
  const archive = join(dir, "inputs.tar");
  const bundle = lstatSync(archive, { bigint: true, throwIfNoEntry: false });
  if (
    !bundle?.isFile() ||
    bundle.nlink !== 1n ||
    bundle.size > 1073741824n ||
    realpathSync(archive) !== archive
  )
    throw new Error("Missing or unsafe isolated npm archive");
  return {
    ...value,
    pin: createHash("sha256").update(bytes).digest("hex"),
    identity: `${bundle.dev}:${bundle.ino}:${bundle.ctimeNs}`,
  };
}

export async function verifyArchive(
  home: string,
  project: string,
  expected: string,
  signal: AbortSignal,
) {
  const path = join(home, "isolated-npm", project, "inputs.tar");
  const stat = lstatSync(path);
  if (realpathSync(path) !== path || !stat.isFile() || stat.nlink !== 1 || stat.size > 2 ** 30)
    throw new Error("Unsafe isolated npm archive");
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path, {
    signal,
  }))
    digest.update(chunk);
  if (digest.digest("hex") !== expected) throw new Error("Isolated npm archive checksum changed");
  return path;
}
