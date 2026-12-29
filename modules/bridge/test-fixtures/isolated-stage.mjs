import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";

export async function exercise({ sync, worker, packet, text, turn, schema }, call) {
  assert.equal(packet.instructions, undefined);
  assert.ok(packet.reading.includes("AGENTS.md"));
  assert.ok(packet.reading.includes("docs/index.md"));
  assert.ok(packet.reading.includes("docs/architecture.md"));
  assert.equal(text.includes("long reference"), false);
  const modes = schema.properties.op.enum;
  for (const op of ["run", "ask", "write", "delete"]) assert.equal(modes.includes(op), worker);
  const read = async (op, args = {}) => JSON.parse(await call({ op, ...args }));
  assert.match((await read("skill")).text, /project-wiki/);
  assert.match((await read("context7")).text, /offline reference/);
  assert.match((await read("read", { path: "AGENTS.md" })).text, /Follow/);
  const path = "docs/architecture.md";
  const page = await read("read", { path });
  assert.match((await read("read", { path, offset: page.next })).text, /long reference/);
  assert.match((await read("search", { query: "long reference" })).text, /architecture.md/);
  assert.doesNotMatch((await read("list")).text, /\.git|ignored|config.toml/);
  const git = JSON.parse((await read("git")).text);
  assert.equal(git.head, packet.head);
  if (!worker) {
    assert.equal(packet.revision.to, git.head);
    assert.match(packet.diff, /\+fixed|\+corrected/);
    assert.match(packet.diff, /deleted file/);
    assert.match(packet.proofs[0].text, /exit 1[\s\S]*exit 0/);
    assert.equal(
      (await read("read", { path: "a.txt" })).text,
      packet.diff.includes("+corrected") ? "corrected" : "fixed",
    );
    writeFileSync(`${sync}/reviewed`, git.head);
    if (existsSync(`${sync}/readonly`)) await call({ op: "delete", path: "a.txt" });
    const revise = !packet.diff.includes("+corrected");
    return {
      turn,
      summary: "Checked proof and comparison",
      verdict: revise ? "revise" : "approve",
      findings: revise
        ? [
            {
              title: "Try again",
              severity: "important",
              detail: "Correction requested",
              file: "a.txt",
              line: 1,
            },
          ]
        : [],
    };
  }
  if (existsSync(`${sync}/escape`))
    await call({ op: "write", path: "../outside.txt", text: "bad" });
  if (existsSync(`${sync}/command`)) await call({ op: "run", action: "setup" });
  const correction = git.changed.includes("test.mjs");
  if (correction) assert.match(text, /Try again/);
  else {
    assert.equal(await call({ op: "ask", question: "Which result?" }), "fixed");
    await call({
      op: "write",
      path: "test.mjs",
      text: `import assert from 'node:assert/strict';
import fs from 'node:fs';
assert.equal(process.cwd(),'/work');
for(const name of ['.git','ignored.txt','/etc/passwd','/proc/1','/bin/sh','/broker'])assert.equal(fs.existsSync(name),false);
assert.equal(process.env.PI_SPORE_WORKSPACE_PATH,undefined);
assert.throws(()=>fs.writeFileSync('a.txt','overwrite'));
assert.match(fs.readFileSync('a.txt','utf8'),/fixed|corrected/,'wrong result');`,
    });
    const failure = await read("run", { action: "test" });
    assert.equal(failure.ok, false);
    assert.match(failure.log, /wrong result/);
    await call({ op: "delete", path: "obsolete.txt" });
  }
  await call({ op: "write", path: "a.txt", text: correction ? "corrected" : "fixed" });
  assert.equal((await read("run", { action: "test" })).ok, true);
  return {
    turn,
    summary: "Implemented",
    tests: correction ? [] : [{ name: "result", regression: true }],
  };
}
