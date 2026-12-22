import { hermesModule } from "@pi-spore/mod-hermes/server";
import { providersModule } from "@pi-spore/mod-providers/server";
import type { ServerModule } from "@pi-spore/module-api";
import { setupModules } from "@pi-spore/server-core";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hermesRetirementBlocker, providersRetirementBlocker } from "./retirement.js";

const hermes = { ...hermesModule, retirementBlocker: hermesRetirementBlocker };
const providers = { ...providersModule, retirementBlocker: providersRetirementBlocker };
let server: TestServer;
beforeEach(async () => {
  server = await createTestServer([]);
});
afterEach(() => server.close());

function start(...retired: ServerModule[]) {
  return setupModules(
    retired,
    retired.map((module) => module.id),
    server.services,
  );
}

async function blocked(module: ServerModule, category: string) {
  const setup = vi.fn();
  const resume = vi.spyOn(server.services.jobs, "resume");
  const changes = () => server.store.get("SELECT total_changes()");
  const before = changes();
  await expect(
    setupModules(
      [{ id: "first", requires: [], core: true, setup }, module],
      [module.id],
      server.services,
    ),
  ).rejects.toThrow(
    `Unresolved ${module.id} ${category}. Resolve it with the previous version of pi-spore and retry.`,
  );
  expect(setup).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  expect(changes()).toEqual(before);
  resume.mockRestore();
}

it("allows fresh and settled installs with unrelated Home and PR work", async () => {
  await start(hermes, providers);
  server.store.migrate("previous", [
    `
    CREATE TABLE hermes_handoffs(id, state, resolution, resent_as);
    INSERT INTO hermes_handoffs VALUES ('a', 'uncertain', 'resent', 'b'), ('b', 'completed', NULL, NULL),
      ('c', 'uncertain', 'dropped', NULL), ('d', 'cancelled', 'interrupted', NULL);
    CREATE TABLE hermes_chat_runs(state, resolution);
    INSERT INTO hermes_chat_runs VALUES ('interrupted', 'interrupted'), ('interrupted', NULL);
    CREATE TABLE hermes_controls(state);
    INSERT INTO hermes_controls VALUES ('answered'), ('expired');
    INSERT INTO core_jobs(id, kind, subject, state, step, attempts, created_at, updated_at)
      VALUES ('j', 'hermes.ask', '{}', 'done', 'deliver', 0, 1, 1);
    CREATE TABLE providers_applies(state, routed_at);
    INSERT INTO providers_applies VALUES ('applied', 1), ('restored', NULL), ('failed', NULL), ('rolled_back', 1);
    CREATE TABLE attention_approvals(id, kind, state);
    INSERT INTO attention_approvals VALUES ('p', 'provider-apply', 'approved'), ('r', 'provider-route', 'declined'),
      ('pr', 'workspace-pr', 'open'), ('done', 'run-pr', 'approved');
    CREATE TABLE agents_deliveries(state, message, options);
    INSERT INTO agents_deliveries VALUES
      ('pending', 'The user answered your question (request_human_input, question q).\n\nAnswer: Hermes answered your ask_hermes', NULL),
      ('pending', 'The user approved your request (approval done).', NULL),
      ('pending', 'The user declined your request (approval gone).\n\nRequest: Open the PR of run "example"', NULL),
      ('pending', 'Hermes answered your ask_hermes a', '{}'),
      ('done', 'Hermes answered your ask_hermes b', NULL);
  `,
  ]);
  await start(hermes, providers);
});

it("stops before setup or recovery on unresolved Hermes work, including a queued result", async () => {
  const { store } = server;
  store.migrate("previous", [
    `
    CREATE TABLE hermes_handoffs(id, direction, state, resolution, resent_as);
    INSERT INTO hermes_handoffs VALUES ('h', 'in', 'pending', NULL, NULL);
    CREATE TABLE hermes_chat_runs(state, resolution);
    CREATE TABLE hermes_controls(state);
    CREATE TABLE agents_deliveries(state, message);
  `,
  ]);
  await start(providers);
  await blocked(hermes, "handoff");
  store.run(
    "UPDATE hermes_handoffs SET direction = 'out', state = 'uncertain', resolution = 'resent'",
  );
  await blocked(hermes, "handoff");
  store.run("UPDATE hermes_handoffs SET resolution = 'dropped'");
  store.run("INSERT INTO hermes_chat_runs VALUES ('unknown', 'interrupted')");
  await blocked(hermes, "chat run");
  store.run("UPDATE hermes_chat_runs SET state = 'interrupted'");
  store.run("INSERT INTO hermes_controls VALUES ('answering')");
  await blocked(hermes, "control");
  store.run("UPDATE hermes_controls SET state = 'expired'");
  store.run(`INSERT INTO core_jobs(id, kind, subject, state, step, attempts, created_at, updated_at)
    VALUES ('j', 'hermes.inbound', '{}', 'waiting', 'watch', 0, 1, 1)`);
  await blocked(hermes, "job");
  store.run("UPDATE core_jobs SET state = 'cancelled'");
  store.run(
    "INSERT INTO agents_deliveries VALUES ('pending', 'Hermes answered your ask_hermes h (uncertain): result')",
  );
  await blocked(hermes, "delivery");
});

it("stops on incomplete provider changes, open approvals and undelivered decisions", async () => {
  const { store } = server;
  store.migrate("previous", [
    `
    CREATE TABLE providers_applies(state, routed_at);
    INSERT INTO providers_applies VALUES ('checking', NULL);
    CREATE TABLE attention_approvals(id, kind, state);
    CREATE TABLE agents_deliveries(state, message, options);
  `,
  ]);
  await start(hermes);
  await blocked(providers, "apply");
  store.run("UPDATE providers_applies SET state = 'applied', routed_at = 1");
  store.run("INSERT INTO attention_approvals VALUES ('a', 'provider-route', 'open')");
  await blocked(providers, "approval");
  store.run("UPDATE attention_approvals SET state = 'declined'");
  store.run(
    "INSERT INTO agents_deliveries VALUES ('pending', 'The user declined your request (approval a).', NULL)",
  );
  await blocked(providers, "approval delivery");
  store.run("DELETE FROM attention_approvals");
  await blocked(providers, "unidentified approval delivery");
});
