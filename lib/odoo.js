// Minimal Odoo JSON/2 client for the host half, using the credentials file
// odoo-connect already writes (~/.credentials/env/odoo/prod.env). ODOO_URL is
// the odoo-proxy; ODOO_API_KEY is the instance's opaque token, so the real
// Odoo key never reaches this process.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export const DEFAULT_CREDENTIALS_FILE = "~/.credentials/env/odoo/prod.env";

/** Parse a shell-sourceable env file (`export KEY="value"` or `KEY=value`). */
export function parseEnvFile(text) {
  const values = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function expandHome(path) {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return path;
}

/** Read ODOO_URL and ODOO_API_KEY from the credentials file. */
export function readCredentials(path = DEFAULT_CREDENTIALS_FILE) {
  const file = expandHome(path);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`Odoo credentials file not readable (${file}): ${error.code ?? error.message}`);
  }
  const env = parseEnvFile(text);
  if (!env.ODOO_URL) throw new Error(`ODOO_URL is empty in ${file}`);
  if (!env.ODOO_API_KEY) throw new Error(`ODOO_API_KEY is empty in ${file}`);
  return { url: env.ODOO_URL.replace(/\/+$/, ""), apiKey: env.ODOO_API_KEY, file };
}

export class OdooError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "OdooError";
    this.status = status;
  }
}

/**
 * Create a JSON/2 client. `call(model, method, params, signal)` posts to
 * `${url}/json/2/<model>/<method>` with the instance token as Bearer auth.
 */
export function createOdooClient({ url, apiKey, fetchImpl = fetch, timeoutMs = 10000 }) {
  const base = String(url).replace(/\/+$/, "");
  return {
    call(model, method, params = {}, signal) {
      const target = `${base}/json/2/${encodeURIComponent(model)}/${encodeURIComponent(method)}`;
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      return fetchImpl(target, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(params ?? {}),
        signal: combined,
      }).then(async (response) => {
        const text = await response.text();
        let body = null;
        if (text !== "") {
          try {
            body = JSON.parse(text);
          } catch {
            body = null;
          }
        }
        if (!response.ok) {
          const detail = body && typeof body === "object"
            ? body.message || body.error || JSON.stringify(body)
            : text;
          throw new OdooError(`Odoo JSON/2 ${model}/${method} failed (HTTP ${response.status}): ${String(detail).slice(0, 300)}`, response.status);
        }
        return body;
      });
    },
  };
}

/** Build a client from the credentials file; throws when it is missing. */
export function clientFromCredentials(path = DEFAULT_CREDENTIALS_FILE, options = {}) {
  const creds = readCredentials(path);
  return createOdooClient({ url: creds.url, apiKey: creds.apiKey, ...options });
}

/** First record id from a JSON/2 answer that may be an int or an id list. */
export function firstId(value) {
  if (Array.isArray(value)) return typeof value[0] === "number" ? value[0] : undefined;
  return typeof value === "number" ? value : undefined;
}
