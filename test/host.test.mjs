// The host half loads into a real cordis Context, as DSH's loader does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";

test("host plugin loads into a cordis Context", async () => {
  const plugin = await import("../lib/index.js");
  assert.equal(plugin.name, "odoo-activities");
  assert.deepEqual(plugin.inject, []);
  const ctx = new Context();
  const fiber = await ctx.plugin(plugin, {});
  assert.ok(fiber);
});

test("package declares the web client half DSH serves", async () => {
  const { default: pkg } = await import("../package.json", { with: { type: "json" } });
  assert.equal(pkg.dsh.client.platform, "web");
  assert.equal(pkg.exports["./client"], "./lib/client.js");
  for (const f of ["lib/index.js", "lib/client.js"]) assert.ok(pkg.files.includes(f), f);
});
