import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OdooError,
  createOdooClient,
  firstId,
  parseEnvFile,
  readCredentials,
} from "../lib/odoo.js";

test("parseEnvFile reads exported and bare assignments", () => {
  const env = parseEnvFile([
    "# comment",
    'export ODOO_URL="https://proxy.example:8070"',
    "ODOO_DB='via-odoo-proxy'",
    "ODOO_API_KEY=opaque-token",
    "EMPTY=",
  ].join("\n"));
  assert.equal(env.ODOO_URL, "https://proxy.example:8070");
  assert.equal(env.ODOO_DB, "via-odoo-proxy");
  assert.equal(env.ODOO_API_KEY, "opaque-token");
  assert.equal(env.EMPTY, "");
});

test("readCredentials reads URL and token from the env file", () => {
  const dir = mkdtempSync(join(tmpdir(), "odoo-creds-"));
  const file = join(dir, "prod.env");
  writeFileSync(file, 'export ODOO_URL="https://proxy.test:8070/"\nexport ODOO_API_KEY="tok"\n');
  try {
    const creds = readCredentials(file);
    assert.equal(creds.url, "https://proxy.test:8070");
    assert.equal(creds.apiKey, "tok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readCredentials refuses a missing or incomplete file", () => {
  assert.throws(() => readCredentials("/nonexistent/prod.env"), /not readable/);
  const dir = mkdtempSync(join(tmpdir(), "odoo-creds-"));
  const file = join(dir, "prod.env");
  writeFileSync(file, 'export ODOO_URL="https://proxy.test"\n');
  try {
    assert.throws(() => readCredentials(file), /ODOO_API_KEY is empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createOdooClient posts JSON/2 with bearer auth and returns the body", async () => {
  const calls = [];
  const client = createOdooClient({
    url: "https://proxy.test:8070/",
    apiKey: "tok",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, text: async () => '[{"id":1}]' };
    },
  });
  const rows = await client.call("mail.activity", "search_read", { domain: [["id", "=", 1]] });
  assert.deepEqual(rows, [{ id: 1 }]);
  assert.equal(calls[0].url, "https://proxy.test:8070/json/2/mail.activity/search_read");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer tok");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), { domain: [["id", "=", 1]] });
});

test("createOdooClient surfaces Odoo errors without the token", async () => {
  const client = createOdooClient({
    url: "https://proxy.test",
    apiKey: "secret-token",
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ message: "blocked" }),
    }),
  });
  await assert.rejects(
    () => client.call("crm.lead", "write", { ids: [1] }),
    (error) => {
      assert.ok(error instanceof OdooError);
      assert.equal(error.status, 403);
      assert.match(error.message, /crm\.lead\/write failed \(HTTP 403\): blocked/);
      assert.ok(!error.message.includes("secret-token"));
      return true;
    },
  );
});

test("firstId accepts an int or an id list", () => {
  assert.equal(firstId(42), 42);
  assert.equal(firstId([43]), 43);
  assert.equal(firstId([]), undefined);
  assert.equal(firstId(false), undefined);
});
