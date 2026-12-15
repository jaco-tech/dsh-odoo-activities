// The three Odoo writes the plugin offers (dsagent#74: CODE GATE).
//
// Each tool asks DSH's approval service BEFORE forwarding the write. The
// approval service logs the ask and its outcome in the session log (fail
// closed when no answerer is composed), and only `allowed-once` proceeds. The
// body carries the visible `🤖 via assistant` marker, and a retry of the same
// call is idempotent: the same call id is remembered in-process, the log note
// carries a hidden marker searched before creating, an already-done activity
// is recognised by its archived state, and a matching open activity is found
// instead of created twice.
import { firstId } from "./odoo.js";
import { isModelName } from "./activities.js";

export const ASSISTANT_MARKER = "🤖 via assistant";
export const WRITE_TOOLS = ["odoo_log_note", "odoo_activity_done", "odoo_schedule_activity"];

export function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function paragraphs(text) {
  return escapeHtml(text).replace(/\r?\n/g, "<br>");
}

export function writeKey(exec) {
  const session = exec?.agent?.session?.id ?? "session";
  return `${session}:${exec?.callId ?? "call"}`.replace(/[^A-Za-z0-9._:-]/g, "_");
}

/** Internal note HTML with the visible marker and a hidden idempotency marker. */
export function noteHtml(body, key) {
  // Odoo's HTML sanitizer strips HTML comments and unknown data-* attributes;
  // `data-id` is in its allowed attribute list, so the idempotency token goes
  // there on the visible marker span.
  return `<p>${paragraphs(body)}</p><p><span data-id="assistant-write:${key}">${ASSISTANT_MARKER}</span></p>`;
}

/** Activity note HTML with the visible marker. */
export function activityNoteHtml(note) {
  const text = String(note ?? "").trim();
  return text === ""
    ? `<p><em>${ASSISTANT_MARKER}</em></p>`
    : `<p>${paragraphs(text)}</p><p><em>${ASSISTANT_MARKER}</em></p>`;
}

function requireString(value, name, { max = 20000 } = {}) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${name} must be a non-empty string`);
  if (value.length > max) throw new Error(`${name} is longer than ${max} characters`);
  return value;
}

function requireRecordId(value) {
  if (!Number.isInteger(value) || value <= 0) throw new Error("res_id must be a positive integer");
  return value;
}

function requireDate(value, name) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`${name} must be YYYY-MM-DD`);
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new Error(`${name} is not a real date: ${value}`);
  }
  return value;
}

function reasonPreview(text, max = 400) {
  const one = String(text).replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** Ask DSH's approval service; returns only on `allowed-once`, otherwise throws (fail closed). */
export async function requireApproval(ctx, { toolName, exec, reason }) {
  const approval = typeof ctx.get === "function" ? ctx.get("approval") : ctx.approval;
  if (!approval || typeof approval.request !== "function") {
    throw new Error("Write gate unavailable: the approval service is not composed; nothing was written.");
  }
  if (!exec?.agent) {
    throw new Error("Write gate unavailable: no agent for this tool call; nothing was written.");
  }
  const outcome = await approval.request({
    agent: exec.agent,
    toolName,
    ...(exec.callId === undefined ? {} : { callId: exec.callId }),
    reason,
    ...(exec.signal === undefined ? {} : { signal: exec.signal }),
  });
  if (outcome !== "allowed-once") {
    throw new Error(`Write not confirmed (${outcome}); nothing was written.`);
  }
}

const completed = new Map();
const inflight = new Map();

/** Run one tool body at most once per exact tool call; remember the success. */
export async function once(key, fn) {
  if (completed.has(key)) return completed.get(key);
  if (inflight.has(key)) return inflight.get(key);
  const promise = (async () => fn())();
  inflight.set(key, promise);
  try {
    const value = await promise;
    completed.set(key, value);
    if (completed.size > 200) completed.delete(completed.keys().next().value);
    return value;
  } finally {
    inflight.delete(key);
  }
}

function outputSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      status: {
        type: "string",
        enum: ["applied", "already_applied", "already_done", "already_scheduled"],
      },
      id: { type: "integer" },
    },
    required: ["status", "id"],
  };
}

function renderValue(_args, value) {
  return [{ type: "text", text: JSON.stringify(value) }];
}

/**
 * Register the gated write tools on ctx.tools.
 * @param {object} ctx cordis context
 * @param {{getClient: () => Promise<object>, getIdentity: () => Promise<{uid:number}>}} deps
 */
export function registerWriteTools(ctx, { getClient, getIdentity }) {
  const output = { schema: outputSchema(), render: renderValue };

  ctx.tools.register({
    name: "odoo_log_note",
    host: "independent",
    description: "Log an internal note on an Odoo record's chatter (mail.thread model). The user must confirm in the approval card before anything is written; the note is marked '🤖 via assistant'. Never post a customer-facing message with this tool.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        model: { type: "string", description: "Odoo model, e.g. crm.lead or project.task." },
        res_id: { type: "integer", description: "Record id." },
        body: { type: "string", description: "Plain-text body of the internal note. The user sees the exact text before confirming." },
      },
      required: ["model", "res_id", "body"],
    },
    output,
    async execute(args, exec) {
      if (!args || typeof args !== "object") throw new Error("invalid arguments");
      const model = requireString(args.model, "model", { max: 100 });
      if (!isModelName(model)) throw new Error(`model is not an Odoo model name: ${model}`);
      const resId = requireRecordId(args.res_id);
      const body = requireString(args.body, "body");
      const key = writeKey(exec);
      return once(key, async () => {
        const client = await getClient();
        const marker = `assistant-write:${key}`;
        const existing = await client.call("mail.message", "search_read", {
          domain: [["model", "=", model], ["res_id", "=", resId], ["body", "ilike", marker]],
          fields: ["id"],
          limit: 1,
        }, exec.signal);
        if (Array.isArray(existing) && existing.length > 0) {
          return { status: "already_applied", id: existing[0].id };
        }
        await requireApproval(ctx, {
          toolName: "odoo_log_note",
          exec,
          reason: `Log an internal note on ${model} #${resId}:\n\n${reasonPreview(body)}`,
        });
        const result = await client.call(model, "message_post", {
          ids: [resId],
          body: noteHtml(body, key),
          body_is_html: true,
          message_type: "comment",
          subtype_xmlid: "mail.mt_note",
        }, exec.signal);
        const id = firstId(result);
        if (id === undefined) throw new Error("Odoo did not return the new note id");
        return { status: "applied", id };
      });
    },
  });

  ctx.tools.register({
    name: "odoo_activity_done",
    host: "independent",
    description: "Mark an Odoo activity (mail.activity) as done, optionally with feedback. The user must confirm in the approval card; the confirmation shows the activity's summary, record and due date. A retry on an activity that is already done changes nothing.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        activity_id: { type: "integer", description: "mail.activity id." },
        feedback: { type: "string", description: "Optional feedback text stored with the completion message." },
      },
      required: ["activity_id"],
    },
    output,
    async execute(args, exec) {
      if (!args || typeof args !== "object") throw new Error("invalid arguments");
      const activityId = requireRecordId(args.activity_id);
      if (args.feedback !== undefined) requireString(args.feedback, "feedback");
      const key = writeKey(exec);
      return once(key, async () => {
        const client = await getClient();
        const rows = await client.call("mail.activity", "read", {
          ids: [activityId],
          fields: ["summary", "res_model", "res_id", "res_name", "date_deadline", "activity_type_id", "user_id", "active"],
        }, exec.signal);
        if (!Array.isArray(rows) || rows.length === 0) throw new Error(`Odoo activity #${activityId} not found`);
        const activity = rows[0];
        if (activity.active === false) return { status: "already_done", id: activityId };
        const summary = activity.summary || (Array.isArray(activity.activity_type_id) ? activity.activity_type_id[1] : "") || "(no summary)";
        const feedback = args.feedback && args.feedback.trim() !== "" ? `${args.feedback.trim()}\n\n${ASSISTANT_MARKER}` : ASSISTANT_MARKER;
        await requireApproval(ctx, {
          toolName: "odoo_activity_done",
          exec,
          reason: `Mark activity #${activityId} "${reasonPreview(summary, 120)}" on ${activity.res_model} #${activity.res_id}${activity.res_name ? ` (${reasonPreview(activity.res_name, 80)})` : ""}, due ${activity.date_deadline || "no date"}, as done.`,
        });
        const result = await client.call("mail.activity", "action_feedback", {
          ids: [activityId],
          feedback,
        }, exec.signal);
        const messageId = firstId(result);
        return { status: "applied", id: messageId ?? activityId };
      });
    },
  });

  ctx.tools.register({
    name: "odoo_schedule_activity",
    host: "independent",
    description: "Schedule an Odoo activity for the current user on a record. The user must confirm in the approval card before anything is created; the confirmation shows the record, summary and due date. An identical open activity (same record, summary, due date and assignee) is returned instead of creating a second one.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        model: { type: "string", description: "Odoo model, e.g. crm.lead or project.task." },
        res_id: { type: "integer", description: "Record id." },
        summary: { type: "string", description: "Short activity summary." },
        date_deadline: { type: "string", description: "Due date, YYYY-MM-DD." },
        activity_type_id: { type: "integer", description: "Optional mail.activity.type id; Odoo's default type is used when omitted." },
        note: { type: "string", description: "Optional plain-text note for the activity." },
      },
      required: ["model", "res_id", "summary", "date_deadline"],
    },
    output,
    async execute(args, exec) {
      if (!args || typeof args !== "object") throw new Error("invalid arguments");
      const model = requireString(args.model, "model", { max: 100 });
      if (!isModelName(model)) throw new Error(`model is not an Odoo model name: ${model}`);
      const resId = requireRecordId(args.res_id);
      const summary = requireString(args.summary, "summary", { max: 200 }).trim();
      const deadline = requireDate(args.date_deadline, "date_deadline");
      if (args.activity_type_id !== undefined && (!Number.isInteger(args.activity_type_id) || args.activity_type_id <= 0)) {
        throw new Error("activity_type_id must be a positive integer");
      }
      if (args.note !== undefined) requireString(args.note, "note", { max: 10000 });
      const key = writeKey(exec);
      return once(key, async () => {
        const client = await getClient();
        const { uid } = await getIdentity();
        const existing = await client.call("mail.activity", "search_read", {
          domain: [
            ["res_model", "=", model],
            ["res_id", "=", resId],
            ["user_id", "=", uid],
            ["summary", "=", summary],
            ["date_deadline", "=", deadline],
          ],
          fields: ["id"],
          limit: 1,
        }, exec.signal);
        if (Array.isArray(existing) && existing.length > 0) {
          return { status: "already_scheduled", id: existing[0].id };
        }
        const models = await client.call("ir.model", "search_read", {
          domain: [["model", "=", model]],
          fields: ["id"],
          limit: 1,
        }, exec.signal);
        if (!Array.isArray(models) || models.length === 0) {
          throw new Error(`Odoo model ${model} not found in ir.model`);
        }
        const resModelId = models[0].id;
        await requireApproval(ctx, {
          toolName: "odoo_schedule_activity",
          exec,
          reason: `Schedule an activity on ${model} #${resId}: "${reasonPreview(summary, 120)}", due ${deadline}${args.note ? ` — ${reasonPreview(args.note, 200)}` : ""}, assigned to you.`,
        });
        const vals = {
          res_model_id: resModelId,
          res_id: resId,
          summary,
          date_deadline: deadline,
          user_id: uid,
          note: activityNoteHtml(args.note),
        };
        if (args.activity_type_id !== undefined) vals.activity_type_id = args.activity_type_id;
        const result = await client.call("mail.activity", "create", { vals_list: [vals] }, exec.signal);
        const id = firstId(result);
        if (id === undefined) throw new Error("Odoo did not return the new activity id");
        return { status: "applied", id };
      });
    },
  });
}

/** Test hook: forget remembered call ids. */
export function resetWriteMemo() {
  completed.clear();
  inflight.clear();
}
