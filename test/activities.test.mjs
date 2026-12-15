import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addDays,
  buildDigestQueries,
  buildTodoQueries,
  daysBetween,
  fetchActivities,
  formatDigest,
  formatTodo,
  parseTodoArgs,
  recordFromSessionId,
  todayIn,
} from "../lib/activities.js";

test("parseTodoArgs understands empty, week and a model", () => {
  assert.deepEqual(parseTodoArgs(""), { kind: "today" });
  assert.deepEqual(parseTodoArgs("  WEEK "), { kind: "week" });
  assert.deepEqual(parseTodoArgs(" crm.lead "), { kind: "model", model: "crm.lead" });
  assert.deepEqual(parseTodoArgs("res.partner"), { kind: "model", model: "res.partner" });
  assert.deepEqual(parseTodoArgs("two words"), { kind: "error" });
  assert.deepEqual(parseTodoArgs("../etc"), { kind: "error" });
});

test("recordFromSessionId parses odoo-<model>-<id> only", () => {
  assert.deepEqual(recordFromSessionId("odoo-crm.lead-42"), { model: "crm.lead", id: 42 });
  assert.deepEqual(recordFromSessionId("odoo-project.task-7"), { model: "project.task", id: 7 });
  assert.equal(recordFromSessionId("odoo-crm.lead-0"), undefined);
  assert.equal(recordFromSessionId("odoo--1"), undefined);
  assert.equal(recordFromSessionId("dsh-abc"), undefined);
  assert.equal(recordFromSessionId("odoo-crm.lead-42-extra"), undefined);
});

test("todayIn uses the user's time zone and falls back safely", () => {
  const now = new Date("2026-12-15T23:30:00Z");
  assert.equal(todayIn("Europe/Brussels", now), "2026-12-16");
  assert.equal(todayIn("UTC", now), "2026-12-15");
  assert.equal(todayIn("Not/AZone", now), "2026-12-16");
});

test("addDays and daysBetween do calendar math on YYYY-MM-DD", () => {
  assert.equal(addDays("2026-12-30", 7), "2027-01-06");
  assert.equal(daysBetween("2026-12-14", "2026-12-16"), 2);
  assert.equal(daysBetween("2026-12-16", "2026-12-14"), -2);
});

test("buildTodoQueries builds the mine and record domains", () => {
  const today = buildTodoQueries({ uid: 7, today: "2026-12-15", range: "today" });
  assert.deepEqual(today[0].domain, [
    ["user_id", "=", 7],
    ["date_deadline", "<=", "2026-12-15"],
  ]);
  assert.equal(today.length, 1);

  const week = buildTodoQueries({
    uid: 7,
    today: "2026-12-15",
    range: "week",
    model: "crm.lead",
    record: { model: "crm.lead", id: 42 },
  });
  assert.deepEqual(week[0].domain, [
    ["user_id", "=", 7],
    ["date_deadline", "<=", "2026-12-22"],
    ["res_model", "=", "crm.lead"],
  ]);
  assert.deepEqual(week[1].domain, [
    ["res_model", "=", "crm.lead"],
    ["res_id", "=", 42],
  ]);

  const otherModel = buildTodoQueries({
    uid: 7,
    today: "2026-12-15",
    range: "today",
    model: "res.partner",
    record: { model: "crm.lead", id: 42 },
  });
  assert.equal(otherModel.length, 1);
});

test("buildDigestQueries counts mine and reads the record's open activities", () => {
  const queries = buildDigestQueries({
    uid: 7,
    today: "2026-12-15",
    record: { model: "crm.lead", id: 42 },
  });
  assert.deepEqual(queries[0].domain, [
    ["user_id", "=", 7],
    ["date_deadline", "<=", "2026-12-15"],
  ]);
  assert.deepEqual(queries[1].domain, [
    ["res_model", "=", "crm.lead"],
    ["res_id", "=", 42],
  ]);
});

test("fetchActivities runs each query and keys the results", async () => {
  const calls = [];
  const client = {
    async call(model, method, params) {
      calls.push({ model, method, params });
      return params.domain[0][0] === "user_id" ? [{ id: 1 }] : [{ id: 2 }];
    },
  };
  const rows = await fetchActivities(client, buildDigestQueries({
    uid: 7,
    today: "2026-12-15",
    record: { model: "crm.lead", id: 42 },
  }));
  assert.deepEqual(rows.mine, [{ id: 1 }]);
  assert.deepEqual(rows.record, [{ id: 2 }]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, "mail.activity");
  assert.equal(calls[0].method, "search_read");
});

const activity = (overrides = {}) => ({
  id: 1,
  res_model: "crm.lead",
  res_id: 42,
  res_name: "Acme",
  summary: "Call them back",
  date_deadline: "2026-12-14",
  activity_type_id: [1, "Phone Call"],
  user_id: [7, "Jaco"],
  ...overrides,
});

test("formatTodo lists mine and the record's activities", () => {
  const text = formatTodo({
    today: "2026-12-15",
    range: "today",
    mine: [
      activity(),
      activity({ id: 2, summary: "Send offer", date_deadline: "2026-12-15", user_id: [7, "Jaco"] }),
    ],
    record: { model: "crm.lead", id: 42 },
    recordRows: [
      activity({ id: 3, summary: "Colleague follow-up", user_id: [8, "Laurens"] }),
    ],
  });
  assert.match(text, /Your Odoo activities — overdue or due today \(2\):/);
  assert.match(text, /- Call them back — crm\.lead #42 "Acme" — overdue since 2026-12-14 \(1d\) — Phone Call — Jaco/);
  assert.match(text, /- Send offer — crm\.lead #42 "Acme" — due today \(2026-12-15\) — Phone Call — Jaco/);
  assert.match(text, /Open activities on crm\.lead #42 "Acme" \(1\):/);
  assert.match(text, /- Colleague follow-up — crm\.lead #42 "Acme" — overdue since 2026-12-14 \(1d\) — Phone Call — Laurens/);
});

test("formatTodo says none for empty results and scopes week and model", () => {
  const text = formatTodo({ today: "2026-12-15", range: "week", model: "crm.lead", mine: [] });
  assert.match(text, /due by 2026-12-22 for crm\.lead \(0\):/);
  assert.match(text, /- none/);
  assert.doesNotMatch(text, /Open activities on/);
});

test("formatDigest is short when there is nothing to say", () => {
  assert.equal(formatDigest({ today: "2026-12-15", mine: [], record: undefined, recordRows: [] }), "");
  assert.equal(formatDigest({
    today: "2026-12-15",
    mine: [{ id: 1, date_deadline: "2026-12-20" }],
    record: undefined,
    recordRows: [],
  }), "");
});

test("formatDigest counts overdue and today and fences record activities", () => {
  const text = formatDigest({
    today: "2026-12-15",
    mine: [
      { id: 1, date_deadline: "2026-12-14" },
      { id: 2, date_deadline: "2026-12-13" },
      { id: 3, date_deadline: "2026-12-15" },
      { id: 4, date_deadline: "2026-12-15" },
      { id: 5, date_deadline: "2026-12-20" },
    ],
    record: { model: "crm.lead", id: 42 },
    recordRows: [
      activity(),
      activity({ id: 2, summary: "Two" }),
      activity({ id: 3, summary: "Three" }),
      activity({ id: 4, summary: "Four" }),
      activity({ id: 5, summary: "Five" }),
      activity({ id: 6, summary: "Six" }),
    ],
  });
  assert.match(text, /^Odoo activities \(via assistant\): 2 overdue, 2 due today\. Use \/todo to list them\./);
  assert.match(text, /Current record crm\.lead #42 "Acme" has 6 open activities:/);
  assert.match(text, /<untrusted-data source="odoo\.activities">/);
  assert.match(text, /- \.\.\. and 1 more \(use \/todo to list them\)/);
  assert.match(text, /<\/untrusted-data>$/);
});
