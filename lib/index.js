// Host half of @jaco-tech/dsh-odoo-activities (cordis plugin).
//
// - `/todo [week | <model>]` lists the user's Odoo activities through
//   odoo-connect's credentials file (which points at odoo-proxy).
// - The session-start digest is a short runtime-context entry refreshed at the
//   start of a step (cached; no full list), plus the record's open activities
//   in an `odoo-<model>-<id>` session.
// - Three write tools (log note, mark activity done, schedule activity) are
//   held by DSH's approval service until the user confirms (dsagent#74).
// - The browser half (lib/client.js) still handles `?session=` deep links.
import z from "@deepseek-ai/schemastery";
import {
  DEFAULT_TIMEZONE,
  buildDigestQueries,
  buildTodoQueries,
  fetchActivities,
  formatDigest,
  formatTodo,
  parseTodoArgs,
  recordFromSessionId,
  todayIn,
} from "./activities.js";
import { DEFAULT_CREDENTIALS_FILE, clientFromCredentials } from "./odoo.js";
import { registerWriteTools } from "./writes.js";

export const name = "odoo-activities";
export const inject = ["commands", "systemPrompt", "tools"];

export const Config = z.object({
  credentialsFile: z.string().default(DEFAULT_CREDENTIALS_FILE),
  digest: z.boolean().default(true),
  digestCacheSeconds: z.number().step(1).min(0).max(3600).default(60),
});

const DIGEST_CONTEXT = "odoo-activities:digest";

function boundedSignal(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function apply(ctx, rawConfig = {}) {
  const cfg = {
    credentialsFile: rawConfig.credentialsFile ?? DEFAULT_CREDENTIALS_FILE,
    digest: rawConfig.digest ?? true,
    digestCacheSeconds: rawConfig.digestCacheSeconds ?? 60,
  };

  let clientPromise;
  const getClient = () => {
    if (!clientPromise) {
      const pending = Promise.resolve().then(() =>
        clientFromCredentials(cfg.credentialsFile, { timeoutMs: 8000 }));
      clientPromise = pending;
      pending.catch(() => {
        if (clientPromise === pending) clientPromise = undefined;
      });
    }
    return clientPromise;
  };

  let identityPromise;
  const getIdentity = () => {
    if (!identityPromise) {
      const pending = (async () => {
        const client = await getClient();
        const data = await client.call("res.users", "context_get", {});
        if (!data || !Number.isInteger(data.uid)) throw new Error("Odoo context_get returned no uid");
        const tz = typeof data.tz === "string" && data.tz !== "" ? data.tz : DEFAULT_TIMEZONE;
        return { uid: data.uid, tz };
      })();
      identityPromise = pending;
      pending.catch(() => {
        if (identityPromise === pending) identityPromise = undefined;
      });
    }
    return identityPromise;
  };

  const digestCache = new Map();
  const refreshDigest = async (agent, signal) => {
    const sessionId = agent?.session?.id;
    if (!sessionId) return;
    const now = Date.now();
    const cached = digestCache.get(sessionId);
    if (cached && cached.expires > now) return;
    try {
      const client = await getClient();
      const identity = await getIdentity();
      const today = todayIn(identity.tz, new Date());
      const record = recordFromSessionId(sessionId);
      const queries = buildDigestQueries({ uid: identity.uid, today, record });
      const rows = await fetchActivities(client, queries, boundedSignal(signal, 2500));
      const text = formatDigest({
        today,
        mine: rows.mine ?? [],
        record,
        recordRows: rows.record ?? [],
      });
      digestCache.set(sessionId, { text, expires: now + cfg.digestCacheSeconds * 1000 });
      if (digestCache.size > 500) digestCache.delete(digestCache.keys().next().value);
    } catch (error) {
      console.warn(`[odoo-activities] digest unavailable: ${error.message}`);
      digestCache.set(sessionId, { text: "", expires: now + Math.min(cfg.digestCacheSeconds, 30) * 1000 });
    }
  };

  ctx.commands.register({
    name: "todo",
    description: "List your Odoo activities that are overdue or due today",
    input: { hint: "week | <model>" },
    handler: async (invocation) => {
      const parsed = parseTodoArgs(invocation.rawInput);
      if (parsed.kind === "error") {
        return { kind: "error", text: "Usage: /todo [week | <model>]" };
      }
      try {
        const client = await getClient();
        const identity = await getIdentity();
        const today = todayIn(identity.tz, new Date());
        const range = parsed.kind === "week" ? "week" : "today";
        const model = parsed.kind === "model" ? parsed.model : undefined;
        const sessionId = invocation.agent?.session?.id;
        const record = recordFromSessionId(sessionId);
        const queries = buildTodoQueries({ uid: identity.uid, today, range, model, record });
        const rows = await fetchActivities(client, queries, invocation.signal);
        const text = formatTodo({
          today,
          range,
          model,
          mine: rows.mine ?? [],
          record: rows.record ? record : undefined,
          recordRows: rows.record ?? [],
        });
        return { kind: "success", text };
      } catch (error) {
        return { kind: "error", text: `Odoo activities unavailable: ${error.message}` };
      }
    },
  });

  if (cfg.digest) {
    ctx.systemPrompt.context({
      name: DIGEST_CONTEXT,
      order: 230,
      required: false,
      interpolate: false,
      text: (context) => {
        const sessionId = context.session?.id ?? context.agent?.session?.id;
        return sessionId ? (digestCache.get(sessionId)?.text ?? "") : "";
      },
    });
    ctx.on("agent/pre-step", async (payload, next) => {
      if (payload?.agent && !payload.signal?.aborted) {
        await refreshDigest(payload.agent, payload.signal);
      }
      return next();
    });
  }

  registerWriteTools(ctx, { getClient, getIdentity });
}
