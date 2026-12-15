// End-to-end host wiring with a fake Odoo HTTP endpoint: /todo, the digest
// context entry, the pre-step refresh and the tool registrations.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/index.js";
import { addDays, todayIn } from "../lib/activities.js";

function makeHarness(t, { oldTodo = [], todayTodo = [], recordRows = [], readNote = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "odoo-plugin-"));
  const creds = join(dir, "prod.env");
  writeFileSync(creds, 'export ODOO_URL="https://proxy.test:8070"\nexport ODOO_API_KEY="tok"\n');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const requests = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init });
    const body = JSON.parse(init.body);
    const respond = (value) => ({ ok: true, status: 200, text: async () => JSON.stringify(value) });
    if (url.endsWith("/res.users/context_get")) return respond({ uid: 7, tz: "Europe/Brussels" });
    if (url.endsWith("/mail.activity/search_read")) {
      const first = body.domain[0];
      if (first[0] === "user_id") {
        // Digest asks for all overdue+today; wrap those as RED today vs older.
        const today = todayIn("Europe/Brussels", new Date());
        return respond([...oldTodo, ...todayTodo].map((row) => ({
          id: row.id,
          date_deadline: row.date_deadline,
          res_model: "crm.lead",
          res_id: 42,
          res_name: "Acme",
          summary: row.summary,
          activity_type_id: [1, "To Do"],
          user_id: [7, "Jaco"],
        })).filter((row) => !row.date_deadline || row.date_deadline <= today));
      }
      return respond(recordRows);
    }
    if (url.endsWith("/mail.message/search_read")) return respond(readNote ? [{ id: 555 }] : []);
    return respond([]);
  };
  t.after(() => { globalThis.fetch = realFetch; });

  const registrations = { commands: {}, contexts: [], tools: {}, hooks: {} };
  const approvalCalls = [];
  const ctx = {
    commands: { register(def) { registrations.commands[def.name] = def; return () => {}; } },
    systemPrompt: { context(def) { registrations.contexts.push(def); return () => {}; } },
    tools: { register(def) { registrations.tools[def.name] = def; return () => {}; } },
    on(event, handler) { (registrations.hooks[event] ??= []).push(handler); return () => {}; },
    get(name) {
      if (name !== "approval") return undefined;
      return process.env.TEST_NO_APPROVAL ? undefined : {
        async request(req) { approvalCalls.push(req); return "allowed-once"; },
      };
    },
  };
  apply(ctx, { credentialsFile: creds, digest: true, digestCacheSeconds: 60 });
  return { ctx, registrations, requests, approvalCalls };
}

test("apply wires the /todo command, the digest context and the three write tools", (t) => {
  const { registrations } = makeHarness(t);
  assert.ok(registrations.commands.todo);
  assert.equal(registrations.commands.todo.input.hint, "week | <model>");
  assert.equal(registrations.contexts.length, 1);
  assert.equal(registrations.contexts[0].name, "odoo-activities:digest");
  assert.ok(registrations.hooks["agent/pre-step"]?.length === 1);
  assert.deepEqual(Object.keys(registrations.tools).sort(), [
    "odoo_activity_done",
    "odoo_log_note",
    "odoo_schedule_activity",
  ]);
});

test("/todo lists today's activities and the record's open activities", async (t) => {
  const today = todayIn("Europe/Brussels", new Date());
  const { registrations, requests } = makeHarness(t, {
    oldTodo: [{ id: 1, date_deadline: addDays(today, -1) }],
    todayTodo: [{ id: 2, date_deadline: today }],
    recordRows: [{ id: 3, res_model: "crm.lead", res_id: 42, res_name: "Acme", summary: "Colleague call", date_deadline: today, activity_type_id: [1, "Call"], user_id: [8, "Laurens"] }],
  });
  const result = await registrations.commands.todo.handler({
    rawInput: "",
    agent: { session: { id: "odoo-crm.lead-42" } },
    signal: new AbortController().signal,
  });
  assert.equal(result.kind, "success");
  assert.match(result.text, /Your Odoo activities — overdue or due today \(2\):/);
  assert.match(result.text, /Open activities on crm\.lead #42 "Acme" \(1\):/);
  assert.match(result.text, /Colleague call/);
  assert.equal(requests.some((request) => request.url.endsWith("/res.users/context_get")), true);

  const bad = await registrations.commands.todo.handler({
    rawInput: "not a model!",
    agent: { session: { id: "s1" } },
    signal: new AbortController().signal,
  });
  assert.equal(bad.kind, "error");
  assert.match(bad.text, /Usage: \/todo/);
});

test("the digest refreshes at pre-step, is cached and fences record data", async (t) => {
  const today = todayIn("Europe/Brussels", new Date());
  const { registrations, requests } = makeHarness(t, {
    oldTodo: [{ id: 1, date_deadline: addDays(today, -1) }],
    todayTodo: [{ id: 2, date_deadline: today }],
    recordRows: [{ id: 3, res_model: "crm.lead", res_id: 42, res_name: "Acme", summary: "Colleague call", date_deadline: today, activity_type_id: [1, "Call"], user_id: [8, "Laurens"] }],
  });
  const contextDef = registrations.contexts[0];
  assert.equal(contextDef.text({ session: { id: "odoo-crm.lead-42" } }), "");

  const preStep = registrations.hooks["agent/pre-step"][0];
  const decision = await preStep(
    { agent: { session: { id: "odoo-crm.lead-42" } }, signal: new AbortController().signal },
    async () => ({ kind: "continue" }),
  );
  assert.deepEqual(decision, { kind: "continue" });
  const text = contextDef.text({ session: { id: "odoo-crm.lead-42" } });
  assert.match(text, /^Odoo activities \(via assistant\): 1 overdue, 1 due today\./);
  assert.match(text, /Current record crm\.lead #42 "Acme" has 1 open activity:/);
  assert.match(text, /<untrusted-data source="odoo\.activities">/);
  assert.match(text, /Colleague call/);

  const before = requests.length;
  await preStep(
    { agent: { session: { id: "odoo-crm.lead-42" } }, signal: new AbortController().signal },
    async () => ({ kind: "continue" }),
  );
  assert.equal(requests.length, before, "second pre-step within the cache TTL made no new Odoo calls");
});

test("digest can be disabled by config", () => {
  const registrations = { commands: {}, contexts: [], tools: {}, hooks: {} };
  const ctx = {
    commands: { register(def) { registrations.commands[def.name] = def; } },
    systemPrompt: { context(def) { registrations.contexts.push(def); } },
    tools: { register(def) { registrations.tools[def.name] = def; } },
    on(event, handler) { (registrations.hooks[event] ??= []).push(handler); },
    get() { return undefined; },
  };
  apply(ctx, { digest: false });
  assert.equal(registrations.contexts.length, 0);
  assert.equal(registrations.hooks["agent/pre-step"], undefined);
  assert.ok(registrations.commands.todo);
  assert.equal(Object.keys(registrations.tools).length, 3);
});
