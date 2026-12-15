import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  ASSISTANT_MARKER,
  WRITE_TOOLS,
  registerWriteTools,
  resetWriteMemo,
  writeKey,
} from "../lib/writes.js";

beforeEach(() => resetWriteMemo());

function harness({ approvalOutcome = "allowed-once", hasApproval = true, search = {}, activityRows = [], createId = 888, messageId = 555, feedbackId = 777 } = {}) {
  const tools = {};
  const sequence = [];
  const approvalCalls = [];
  const approval = hasApproval ? {
    async request(req) {
      approvalCalls.push(req);
      sequence.push("approval");
      return approvalOutcome;
    },
  } : undefined;
  const ctx = {
    tools: { register(def) { tools[def.name] = def; } },
    get(name) { return name === "approval" ? approval : undefined; },
    approval,
  };
  const calls = [];
  const client = {
    async call(model, method, params) {
      calls.push({ model, method, params });
      sequence.push(`call:${model}/${method}`);
      if (model === "mail.message" && method === "search_read") return search.note ?? [];
      if (model === "mail.activity" && method === "read") return activityRows;
      if (model === "mail.activity" && method === "search_read") return search.schedule ?? [];
      if (model === "ir.model" && method === "search_read") return search.model === undefined ? [{ id: 99 }] : search.model;
      if (model === "mail.activity" && method === "create") return [createId];
      if (model === "mail.activity" && method === "action_feedback") return feedbackId;
      if (method === "message_post") return [messageId];
      throw new Error(`unexpected call ${model}/${method}`);
    },
  };
  registerWriteTools(ctx, {
    getClient: async () => client,
    getIdentity: async () => ({ uid: 7, tz: "Europe/Brussels" }),
  });
  return { tools, calls, sequence, approvalCalls, client };
}

const exec = (callId = "c1", session = "s1") => ({
  callId,
  agent: { session: { id: session } },
  signal: new AbortController().signal,
});

test("registers the three gated write tools", () => {
  const { tools } = harness();
  assert.deepEqual(Object.keys(tools).sort(), [...WRITE_TOOLS].sort());
  for (const def of Object.values(tools)) {
    assert.equal(def.host, "independent");
    assert.ok(def.description.length > 20);
    assert.equal(def.parameters.additionalProperties, false);
    assert.equal(def.output.schema.additionalProperties, false);
  }
});

test("writeKey is safe for the hidden HTML marker", () => {
  assert.equal(writeKey({ callId: "a/b c", agent: { session: { id: "odoo-crm.lead-42" } } }), "odoo-crm.lead-42:a_b_c");
});

test("odoo_log_note asks approval before posting and marks the note", async () => {
  const { tools, calls, sequence, approvalCalls } = harness();
  const result = await tools.odoo_log_note.execute({
    model: "crm.lead",
    res_id: 42,
    body: "Hello <script>&bye\nsecond line",
  }, exec());
  assert.deepEqual(result, { status: "applied", id: 555 });
  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0].toolName, "odoo_log_note");
  assert.equal(approvalCalls[0].callId, "c1");
  assert.equal(approvalCalls[0].agent.session.id, "s1");
  assert.match(approvalCalls[0].reason, /crm\.lead #42/);
  assert.ok(sequence.indexOf("approval") < sequence.indexOf("call:crm.lead/message_post"));
  const post = calls.find((call) => call.method === "message_post");
  assert.equal(post.model, "crm.lead");
  assert.deepEqual(post.params.ids, [42]);
  assert.equal(post.params.body_is_html, true);
  assert.equal(post.params.subtype_xmlid, "mail.mt_note");
  assert.match(post.params.body, /&lt;script&gt;&amp;bye<br>second line/);
  assert.match(post.params.body, new RegExp(ASSISTANT_MARKER));
  assert.match(post.params.body, /<span data-id="assistant-write:s1:c1">🤖 via assistant<\/span>/);
  assert.doesNotMatch(post.params.body, /<!--/, "comments are stripped by Odoo's sanitizer");
});

test("a rejected, cancelled or unavailable approval writes nothing", async () => {
  for (const outcome of ["rejected", "cancelled", "unavailable"]) {
    resetWriteMemo();
    const { tools, calls } = harness({ approvalOutcome: outcome });
    await assert.rejects(
      () => tools.odoo_log_note.execute({ model: "crm.lead", res_id: 42, body: "x" }, exec()),
      new RegExp(`Write not confirmed \\(${outcome}\\)`),
    );
    assert.equal(calls.some((call) => call.method === "message_post"), false);
  }

  resetWriteMemo();
  const { tools, calls } = harness({ hasApproval: false });
  await assert.rejects(
    () => tools.odoo_log_note.execute({ model: "crm.lead", res_id: 42, body: "x" }, exec()),
    /Write gate unavailable/,
  );
  assert.equal(calls.some((call) => call.method === "message_post"), false);
});

test("odoo_log_note is idempotent per call id and via its hidden marker", async () => {
  const first = harness();
  const args = { model: "crm.lead", res_id: 42, body: "Same note" };
  const one = await first.tools.odoo_log_note.execute(args, exec("c9"));
  const two = await first.tools.odoo_log_note.execute(args, exec("c9"));
  assert.deepEqual(one, two);
  assert.equal(first.calls.filter((call) => call.method === "message_post").length, 1);
  assert.equal(first.approvalCalls.length, 1);

  resetWriteMemo();
  const second = harness({ search: { note: [{ id: 555 }] } });
  const three = await second.tools.odoo_log_note.execute(args, exec("c9"));
  assert.deepEqual(three, { status: "already_applied", id: 555 });
  assert.equal(second.approvalCalls.length, 0);
  assert.equal(second.calls.some((call) => call.method === "message_post"), false);
});

test("odoo_activity_done confirms, posts feedback with the marker and skips an archived activity", async () => {
  const activity = {
    id: 11,
    summary: "Call Acme",
    res_model: "crm.lead",
    res_id: 42,
    res_name: "Acme",
    date_deadline: "2026-12-15",
    activity_type_id: [1, "Phone Call"],
    user_id: [7, "Jaco"],
    active: true,
  };
  const { tools, calls, sequence, approvalCalls } = harness({ activityRows: [activity] });
  const result = await tools.odoo_activity_done.execute({ activity_id: 11, feedback: "Done by phone" }, exec());
  assert.deepEqual(result, { status: "applied", id: 777 });
  assert.equal(approvalCalls.length, 1);
  assert.match(approvalCalls[0].reason, /Mark activity #11 "Call Acme" on crm\.lead #42 \(Acme\), due 2026-12-15, as done/);
  assert.ok(sequence.indexOf("approval") < sequence.indexOf("call:mail.activity/action_feedback"));
  const done = calls.find((call) => call.method === "action_feedback");
  assert.deepEqual(done.params.ids, [11]);
  assert.match(done.params.feedback, /^Done by phone\n\n🤖 via assistant$/);

  resetWriteMemo();
  const archived = harness({ activityRows: [{ ...activity, active: false }] });
  const again = await archived.tools.odoo_activity_done.execute({ activity_id: 11 }, exec());
  assert.deepEqual(again, { status: "already_done", id: 11 });
  assert.equal(archived.approvalCalls.length, 0);
  assert.equal(archived.calls.some((call) => call.method === "action_feedback"), false);
});

test("odoo_activity_done uses only the marker when no feedback is given", async () => {
  const { tools, calls } = harness({
    activityRows: [{ id: 11, summary: null, res_model: "crm.lead", res_id: 42, res_name: "Acme", date_deadline: "2026-12-15", activity_type_id: [1, "To Do"], user_id: [7, "Jaco"], active: true }],
  });
  await tools.odoo_activity_done.execute({ activity_id: 11 }, exec());
  const done = calls.find((call) => call.method === "action_feedback");
  assert.equal(done.params.feedback, "🤖 via assistant");
});

test("odoo_activity_done refuses an unknown activity before asking approval", async () => {
  const { tools, approvalCalls } = harness({ activityRows: [] });
  await assert.rejects(
    () => tools.odoo_activity_done.execute({ activity_id: 99 }, exec()),
    /activity #99 not found/,
  );
  assert.equal(approvalCalls.length, 0);
});

test("odoo_schedule_activity creates once, with the marker and current user", async () => {
  const { tools, calls, sequence, approvalCalls } = harness({ createId: 888 });
  const args = { model: "crm.lead", res_id: 42, summary: "Follow up", date_deadline: "2026-12-20", note: "Call <them>" };
  const result = await tools.odoo_schedule_activity.execute(args, exec());
  assert.deepEqual(result, { status: "applied", id: 888 });
  assert.equal(approvalCalls.length, 1);
  assert.match(approvalCalls[0].reason, /Schedule an activity on crm\.lead #42: "Follow up", due 2026-12-20/);
  assert.ok(sequence.indexOf("approval") < sequence.indexOf("call:mail.activity/create"));
  const create = calls.find((call) => call.method === "create");
  const vals = create.params.vals_list[0];
  assert.equal(vals.res_model_id, 99);
  assert.equal("res_model" in vals, false);
  assert.equal(vals.res_id, 42);
  assert.equal(vals.summary, "Follow up");
  assert.equal(vals.date_deadline, "2026-12-20");
  assert.equal(vals.user_id, 7);
  assert.match(vals.note, /Call &lt;them&gt;/);
  assert.match(vals.note, /🤖 via assistant/);
  assert.equal("activity_type_id" in vals, false);

  const again = await tools.odoo_schedule_activity.execute(args, exec());
  assert.deepEqual(again, result);
  assert.equal(calls.filter((call) => call.method === "create").length, 1);
});

test("odoo_schedule_activity returns an identical open activity instead of duplicating", async () => {
  const { tools, calls, approvalCalls } = harness({ search: { schedule: [{ id: 321 }] } });
  const result = await tools.odoo_schedule_activity.execute({
    model: "crm.lead",
    res_id: 42,
    summary: "Follow up",
    date_deadline: "2026-12-20",
  }, exec());
  assert.deepEqual(result, { status: "already_scheduled", id: 321 });
  assert.equal(approvalCalls.length, 0);
  assert.equal(calls.some((call) => call.method === "create"), false);
});

test("odoo_schedule_activity refuses an unknown ir.model before asking approval", async () => {
  const { tools, calls, approvalCalls } = harness({ search: { model: [] } });
  await assert.rejects(
    () => tools.odoo_schedule_activity.execute({ model: "crm.lead", res_id: 42, summary: "x", date_deadline: "2026-12-20" }, exec()),
    /Odoo model crm\.lead not found in ir\.model/,
  );
  assert.equal(approvalCalls.length, 0);
  assert.equal(calls.some((call) => call.method === "create"), false);
});

test("write tools validate arguments before any network call", async () => {
  const { tools, calls } = harness();
  await assert.rejects(
    () => tools.odoo_log_note.execute({ model: "bad model!", res_id: 42, body: "x" }, exec()),
    /not an Odoo model name/,
  );
  await assert.rejects(
    () => tools.odoo_log_note.execute({ model: "crm.lead", res_id: 0, body: "x" }, exec()),
    /res_id must be a positive integer/,
  );
  await assert.rejects(
    () => tools.odoo_log_note.execute({ model: "crm.lead", res_id: 42, body: "  " }, exec()),
    /body must be a non-empty string/,
  );
  await assert.rejects(
    () => tools.odoo_schedule_activity.execute({ model: "crm.lead", res_id: 42, summary: "x", date_deadline: "2026-02-31" }, exec()),
    /date_deadline is not a real date/,
  );
  assert.equal(calls.length, 0);
});
