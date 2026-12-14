// Pure helpers for the `?session=<id>` deep link, shared by the browser half
// (lib/client.js inlines the same rules) and the tests.
//
// DSH 0.2.2-rc.5's web client never reads a `session` query parameter (checked
// in @deepseek-ai/dsh-client-connection, -ui-workspace, -ui-session and the
// web-frontend bundle): the only query parameters it reads are its launch token
// and `interactions`. This plugin adds the parameter.

/** Query parameter this plugin reads. */
export const SESSION_PARAM = "session";

/** A session id we are willing to navigate to: DSH ids and our odoo-<model>-<id>. */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/**
 * Read the session id from a URL.
 * @param {string | URL} href
 * @returns {string | undefined} the id, or undefined when absent, repeated or malformed
 */
export function sessionFromUrl(href) {
  const url = new URL(href);
  const values = url.searchParams.getAll(SESSION_PARAM);
  if (values.length !== 1) return undefined;
  return SESSION_ID.test(values[0]) ? values[0] : undefined;
}

/**
 * The same URL without the parameter, so a reload or a shared address does not
 * navigate again.
 * @param {string | URL} href
 * @returns {string}
 */
export function withoutSession(href) {
  const url = new URL(href);
  url.searchParams.delete(SESSION_PARAM);
  return url.toString();
}
