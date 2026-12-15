// Hermetic tests for the ?session= deep link: the pure helpers, and the browser
// bundle run against a fake __ModuleLoader__, location and history, the way
// dsh-client-modules registers and materializes it. No DSH, no browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { SESSION_ID, sessionFromUrl, withoutSession } from "../lib/deep-link.js";

const BASE = "https://assistant.example/";

test("reads one well-formed session id", () => {
  assert.equal(sessionFromUrl(`${BASE}?session=odoo-example.model-42`), "odoo-example.model-42");
  assert.equal(sessionFromUrl(`${BASE}?session=webhook-0b6f1c9e-1d2a-4c55-9a51-3f0e8a1b2c3d`), "webhook-0b6f1c9e-1d2a-4c55-9a51-3f0e8a1b2c3d");
});

test("refuses absent, repeated and malformed ids", () => {
  for (const q of ["", "?session=", "?session=a&session=b", "?session=../x", "?session=%3Cscript%3E", "?session=-lead", `?session=${"a".repeat(201)}`]) {
    assert.equal(sessionFromUrl(`${BASE}${q}`), undefined, q);
  }
});

test("withoutSession keeps every other parameter", () => {
  assert.equal(withoutSession(`${BASE}?a=1&session=x&b=2#h`), `${BASE}?a=1&b=2#h`);
});

/** A fake `ctx.sessions.list` (ObservableSnapshot<SessionListState>). */
function fakeList(state) {
  const subs = new Set();
  return {
    getSnapshot: () => state,
    subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); },
    set(next) { state = next; for (const fn of [...subs]) fn(); },
    get subscribers() { return subs.size; },
  };
}
const row = (...ids) => ({ phase: "ready", ids, byId: Object.fromEntries(ids.map((id) => [id, { sessionId: id }])) });

/** Load lib/client.js as the browser would and return its exports plus the fakes. */
function loadClient(href, { list = fakeList(row()), openSession } = {}) {
  const calls = { opened: [], replaced: [], warned: [] };
  const timers = [];
  let registered;
  const window = {
    location: { href },
    history: { state: { k: 1 }, replaceState: (state, _t, url) => calls.replaced.push({ state, url }) },
    __ModuleLoader__: { load: (r) => { registered = r; } },
  };
  window.window = window;
  const sandbox = {
    window, URL, Date,
    console: { warn: (m) => calls.warned.push(m) },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
  };
  runInNewContext(readFileSync(new URL("../lib/client.js", import.meta.url), "utf8"), sandbox);
  assert.equal(registered.id, "@jaco-tech/dsh-odoo-activities");
  const exports = registered.factory(() => { throw new Error("no requires expected"); });
  const disposers = [];
  const ctx = {
    effect: (fn) => { disposers.push(fn()); },
    sessions: { list },
    uiWorkspace: { openSession: openSession ?? ((id) => calls.opened.push(id)) },
  };
  const fireTimers = () => { for (const t of timers) t.fn?.(); };
  const dispose = () => { for (const d of disposers) d(); };
  const liveTimers = () => timers.filter((t) => t.fn).length;
  return { exports, ctx, calls, list, fireTimers, dispose, liveTimers, window };
}

test("client bundle registers a cordis client plugin", () => {
  const { exports } = loadClient(BASE);
  assert.equal(exports.name, "dsh-odoo-activities-client");
  assert.deepEqual([...exports.inject], ["uiWorkspace", "sessions"]);
  assert.equal(exports.SESSION_ID.source, SESSION_ID.source, "client.js and deep-link.js must use the same id rule");
});

test("client opens a session the catalog already lists, and strips the parameter", () => {
  const { exports, ctx, calls, list } = loadClient(`${BASE}?session=odoo-example.thing-7&x=1`, { list: fakeList(row("a", "odoo-example.thing-7")) });
  exports.apply(ctx);
  assert.deepEqual(calls.opened, ["odoo-example.thing-7"]);
  assert.deepEqual(calls.replaced, [{ state: { k: 1 }, url: `${BASE}?x=1` }]);
  assert.equal(list.subscribers, 0, "unsubscribed once done");
});

test("client waits for the catalog to load before navigating (the 0.2.2-rc.5 boot order)", () => {
  const list = fakeList({ phase: "pending", ids: [], byId: {} });
  const { exports, ctx, calls } = loadClient(`${BASE}?session=odoo-x-1`, { list });
  exports.apply(ctx);
  assert.deepEqual(calls.opened, [], "nothing before the catalog lists it");
  assert.equal(calls.replaced.length, 1, "parameter stripped at once");
  list.set(row("other"));
  assert.deepEqual(calls.opened, []);
  list.set(row("other", "odoo-x-1"));
  assert.deepEqual(calls.opened, ["odoo-x-1"]);
  list.set(row("other", "odoo-x-1"));
  assert.deepEqual(calls.opened, ["odoo-x-1"], "navigates once");
});

test("client gives up quietly when a loaded catalog never lists the id", () => {
  const { exports, ctx, calls, list, fireTimers } = loadClient(`${BASE}?session=odoo-gone-1`, { list: fakeList(row("a")) });
  exports.apply(ctx);
  fireTimers();
  assert.deepEqual(calls.opened, []);
  assert.match(calls.warned.join(" "), /odoo-gone-1 is not in the session list/);
  assert.equal(list.subscribers, 0);
  list.set(row("a", "odoo-gone-1"));
  assert.deepEqual(calls.opened, [], "no late navigation after giving up");
});

test("a failing openSession is reported, never thrown", () => {
  const { exports, ctx, calls } = loadClient(`${BASE}?session=odoo-x-1`, {
    list: fakeList(row("odoo-x-1")),
    openSession: () => { throw new Error("sessions.retain: unknown session odoo-x-1"); },
  });
  assert.doesNotThrow(() => exports.apply(ctx));
  assert.match(calls.warned.join(" "), /could not open session odoo-x-1/);
});

test("client does nothing without the parameter", () => {
  const { exports, ctx, calls, list } = loadClient(`${BASE}?x=1`);
  exports.apply(ctx);
  assert.deepEqual(calls, { opened: [], replaced: [], warned: [] });
  assert.equal(list.subscribers, 0);
});

test("client strips but does not follow a malformed id", () => {
  const { exports, ctx, calls } = loadClient(`${BASE}?session=..%2Fetc`);
  exports.apply(ctx);
  assert.deepEqual(calls.opened, []);
  assert.equal(calls.replaced.length, 1);
  assert.equal(calls.warned.length, 1);
});

test("disposal stops a pending deep link", () => {
  const list = fakeList({ phase: "pending", ids: [], byId: {} });
  const { exports, ctx, calls, dispose } = loadClient(`${BASE}?session=odoo-x-1`, { list });
  exports.apply(ctx);
  assert.equal(list.subscribers, 1);
  dispose();
  assert.equal(list.subscribers, 0);
  list.set(row("odoo-x-1"));
  assert.deepEqual(calls.opened, []);
});

test("pending -> ready without the id arms the timer; success clears it", () => {
  const list = fakeList({ phase: "pending", ids: [], byId: {} });
  const { exports, ctx, calls, liveTimers } = loadClient(`${BASE}?session=odoo-x-1`, { list });
  exports.apply(ctx);
  assert.equal(liveTimers(), 0);
  list.set(row("a"));
  assert.equal(liveTimers(), 1);
  list.set(row("a", "odoo-x-1"));
  assert.deepEqual(calls.opened, ["odoo-x-1"]);
  assert.equal(liveTimers(), 0, "timer cleared on success");
});

test("membership is ids, not byId fallbacks", () => {
  const list = fakeList({ phase: "ready", ids: ["a"], byId: { a: {}, "odoo-x-1": {} } });
  const { exports, ctx, calls } = loadClient(`${BASE}?session=odoo-x-1`, { list });
  exports.apply(ctx);
  assert.deepEqual(calls.opened, []);
});

test("a throwing replaceState or session list never escapes apply", () => {
  const a = loadClient(`${BASE}?session=odoo-x-1`, { list: fakeList(row("odoo-x-1")) });
  a.window.history.replaceState = () => { throw new Error("SecurityError"); };
  assert.doesNotThrow(() => a.exports.apply(a.ctx));
  assert.match(a.calls.warned.join(" "), /deep link failed: SecurityError/);
  const b = loadClient(`${BASE}?session=odoo-x-1`);
  b.ctx.sessions = {};
  assert.doesNotThrow(() => b.exports.apply(b.ctx));
});

test("client keeps the hash and refuses a repeated parameter", () => {
  const a = loadClient(`${BASE}?session=odoo-x-1&y=2#frag`, { list: fakeList(row("odoo-x-1")) });
  a.exports.apply(a.ctx);
  assert.equal(a.calls.replaced[0].url, `${BASE}?y=2#frag`);
  const b = loadClient(`${BASE}?session=a1&session=b2`, { list: fakeList(row("a1", "b2")) });
  b.exports.apply(b.ctx);
  assert.deepEqual(b.calls.opened, []);
  assert.equal(b.calls.replaced[0].url, BASE);
});

/** A fake `ctx.uiWorkspace.selection` (persisted store of { sessionId }). */
function fakeSelection(sessionId) {
  const subs = new Set();
  let state = { sessionId };
  return {
    getSnapshot: () => state,
    subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); },
    set(id) { state = { sessionId: id }; for (const fn of [...subs]) fn(); },
    get subscribers() { return subs.size; },
  };
}

test("client re-opens the target when DSH's restore puts the previous session back (0.3.0-rc.2 race)", () => {
  const selection = fakeSelection("old-session");
  const { exports, ctx, calls, fireTimers } = loadClient(`${BASE}?session=odoo-example.thing-7`, { list: fakeList(row("old-session", "odoo-example.thing-7")) });
  ctx.uiWorkspace.selection = selection;
  exports.apply(ctx);
  assert.deepEqual(calls.opened, ["odoo-example.thing-7"]);
  selection.set("old-session"); // the async restore lands after our navigation
  assert.deepEqual(calls.opened, ["odoo-example.thing-7"], "waits for the restore to settle");
  fireTimers();
  assert.deepEqual(calls.opened, ["odoo-example.thing-7", "odoo-example.thing-7"]);
  assert.equal(selection.subscribers, 0, "stops watching after the re-open");
});

test("client leaves the selection alone when the user picks another session", () => {
  const selection = fakeSelection("old-session");
  const { exports, ctx, calls, fireTimers } = loadClient(`${BASE}?session=odoo-example.thing-7`, { list: fakeList(row("old-session", "odoo-example.thing-7", "third")) });
  ctx.uiWorkspace.selection = selection;
  exports.apply(ctx);
  selection.set("third");
  fireTimers(); // the watch window ends
  assert.deepEqual(calls.opened, ["odoo-example.thing-7"]);
  assert.equal(selection.subscribers, 0, "watch window closed");
});
