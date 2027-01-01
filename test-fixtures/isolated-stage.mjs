import assert from "node:assert/strict";
import { existsSync, watch, writeFileSync } from "node:fs";

export async function exercise({ sync, worker, packet, text, turn, schema }, call) {
  assert.equal(packet.instructions, undefined);
  assert.ok(packet.reading.includes("AGENTS.md"));
  assert.ok(packet.reading.includes("docs/index.md"));
  assert.ok(packet.reading.includes("docs/architecture.md"));
  assert.equal(text.includes("long reference"), false);
  const modes = schema.properties.op.enum;
  for (const op of ["run", "ask", "write", "delete"]) assert.equal(modes.includes(op), worker);
  assert.equal(modes.includes("skill"), false);
  assert.equal(modes.includes("context7"), !!packet.context7);
  assert.equal(modes.includes("unity_call"), worker && !!packet.unityMcp);
  const read = async (op, args = {}) => JSON.parse(await call({ op, ...args }));
  if (packet.context7) {
    if (existsSync(`${sync}/query-override`)) await read("context7", { query: "different" });
    assert.equal((await read("context7")).text, "public documentation");
    assert.equal((await read("context7", { offset: 7 })).text, "documentation");
  }
  if (existsSync(`${sync}/npm`)) {
    assert.match((await read("read", { path: "AGENTS.md" })).text, /AGENTS/);
    assert.match((await read("read", { path: "docs/index.md" })).text, /architecture/);
    const path = "docs/architecture.md";
    const { next } = await read("read", { path });
    assert.ok(next && (await read("read", { path, offset: next })).text);
    assert.match((await read("list", { path: "modules/actions/" })).text, /runner.ts/);
    assert.equal(JSON.parse((await read("git")).text).head, packet.head);
    if (!worker) {
      assert.match(packet.diff, /example.txt/);
      assert.equal((await read("read", { path: "example.txt" })).text, "tested\n");
      return { turn, summary: "Reviewed the change", verdict: "approve", findings: [] };
    }
    for (const action of ["check", "test"]) {
      const result = await read("run", { action });
      assert.ok(result.ok);
    }
    await call({ op: "write", path: "example.txt", text: "tested\n" });
    return { turn, summary: "Tested the change", tests: [] };
  }
  assert.match((await read("read", { path: "AGENTS.md" })).text, /Follow/);
  const path = "docs/architecture.md";
  const page = await read("read", { path });
  assert.match((await read("read", { path, offset: page.next })).text, /long reference/);
  assert.match((await read("search", { query: "long reference" })).text, /architecture.md/);
  assert.doesNotMatch(
    (await read("list")).text,
    /\.git|ignored|config.toml|private\.txt|notes\.md/,
  );
  assert.doesNotMatch((await read("read", { path: "docs/index.md" })).text, /example-only/);
  const git = JSON.parse((await read("git")).text);
  assert.equal(git.head, packet.head);
  if (!worker) {
    assert.equal(packet.revision.to, git.head);
    assert.match(packet.diff, /\+fixed|\+corrected/);
    if (existsSync(`${sync}/review-only`)) {
      assert.equal((await read("read", { path: "a.txt" })).text, "fixed");
      return { turn, summary: "Checked the change", verdict: "approve", findings: [] };
    }
    assert.match(packet.diff, /deleted file/);
    assert.match(packet.proofs[0].text, /exit 1[\s\S]*exit 0/);
    assert.equal(
      (await read("read", { path: "a.txt" })).text,
      packet.diff.includes("+corrected") ? "corrected" : "fixed",
    );
    if (existsSync(`${sync}/hold-verdict`)) {
      await new Promise((resolve) => {
        const watcher = watch(sync, () => {
          if (!existsSync(`${sync}/hold-verdict`)) {
            watcher.close();
            resolve();
          }
        });
        writeFileSync(`${sync}/ready`, git.head);
      });
    }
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
  if (packet.unityMcp) {
    await call({ op: "unity_open" });
    const [tool] = JSON.parse((await read("unity_tools")).text);
    const result = await read("unity_call", {
      tool: tool.name,
      arguments: { component: { enabled: false } },
    });
    assert.ok(result.next);
    const rest = await read("unity_result", { offset: result.next });
    assert.match(JSON.parse(result.text + rest.text).content[0].text, /complete$/);
    if (existsSync(`${sync}/close-editor`)) await call({ op: "unity_close" });
  } else if (packet.unity) {
    assert.equal(
      (await read("list", { path: "Assets/" })).text,
      "Assets/Notes.txt\nAssets/Scripts/Result.cs",
    );
    if (existsSync(`${sync}/text-asset`))
      await call({ op: "write", path: "Assets/Notes.txt", text: "modified" });
    await call({
      op: "write",
      path: "Assets/Scripts/Result.cs",
      text: "class Result { public const int Value = 1; }",
    });
  }
  if (existsSync(`${sync}/escape`))
    await call({ op: "write", path: "../outside.txt", text: "bad" });
  if (existsSync(`${sync}/command`)) await call({ op: "run", action: "setup" });
  const correction = git.changed.includes("test.mjs");
  if (correction) assert.match(text, /Try again/);
  else {
    if (existsSync(`${sync}/pending-edit`))
      await call({ op: "write", path: "a.txt", text: "pending" });
    if (existsSync(`${sync}/cancel`) || existsSync(`${sync}/interrupt`)) {
      await call({ op: "write", path: "a.txt", text: "pending" });
      await call({ op: "delete", path: "obsolete.txt" });
      assert.equal((await read("read", { path: "a.txt" })).text, "pending");
      writeFileSync(`${sync}/proposals`, "edited\n", { flag: "a" });
    }
    assert.equal(await call({ op: "ask", question: "Which result?" }), "fixed");
    writeFileSync(`${sync}/answered`, "yes");
    await call({
      op: "write",
      path: "test.mjs",
      text: existsSync(`${sync}/workspace`)
        ? `import assert from 'node:assert/strict';
import fs from 'node:fs';
assert.ok(fs.existsSync('.git'));
assert.match(fs.readFileSync('a.txt','utf8'),/fixed|corrected/,'wrong result');`
        : `import assert from 'node:assert/strict';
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
