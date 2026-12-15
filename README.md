# @jaco-tech/dsh-odoo-activities

A [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) (DSH) plugin that links a personal assistant to Odoo activities and chatter.

**Status: 0.3.1.** It adds:

- **`?session=<id>` deep links** in the DSH web UI. The DSH 0.3.0-rc.2 web client never reads a `session` query parameter. This plugin's browser half reads it once at page load and opens that session through the workspace UI's own navigation (`ctx.uiWorkspace.openSession`). It then removes the parameter from the address bar.
- **`/todo [week | <model>]`**: lists the user's Odoo activities that are overdue or due today (through odoo-proxy, using the user's own credentials file). `week` widens the window to the next seven days; `<model>` filters by model (e.g. `/todo crm.lead`). In an `odoo-<model>-<id>` record session, the record's open activities (anyone's) are listed too.
- **A short session-start digest**: a runtime-context entry with "N overdue, M due today" (no full list). In a record session it also names the record's open activities (up to five, fenced as untrusted Odoo data). Refreshed at the start of a step, cached for `digestCacheSeconds`.
- **Three confirmed Odoo writes** through DSH's approval service:
  - `odoo_log_note`: post an internal chatter note (`mail.mt_note`, never a customer message).
  - `odoo_activity_done`: mark a `mail.activity` done, with optional feedback.
  - `odoo_schedule_activity`: schedule an activity for the current user on a record.

  Each tool asks the user for approval **before** forwarding the write; only `allowed-once` proceeds, and a missing approval service fails closed. The approval ask and outcome are logged in the session log. Every written body carries the visible `🤖 via assistant` marker. A retry is idempotent: the same tool call id is remembered in-process, the log note carries a hidden marker searched before creating, an already-done activity is recognised by its archived state, and an identical open activity is returned instead of created twice.

Planned: an `/odoo/open` route that opens one session per Odoo record.

## Deep links

It waits until the session list shows the linked id. If the list has loaded and the id is still missing after 10 s, the link is dropped with a console warning (the parameter is already gone, so a reload does not retry). A session the user picks by hand during that wait is overridden when the linked one appears.

The link only navigates. It never creates a session and never sends a prompt, so a crafted link cannot make the agent act. Ids must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`; any other id is stripped and ignored.

## Install

Pinned to DSH **0.3.0-rc.2** (`engines.dsh`). Add the package to the DSH install and load it with one patch row. The row's presence is what makes DSH serve the browser half (`dsh.client` in `package.json`):

```yaml
- insert:
    - id: odoo-activities
      name: '@jaco-tech/dsh-odoo-activities'
```

DSH imports a row's `name:` relative to the **profile** directory, so the package must be resolvable from `$DSH_HOME/profiles/<profile>/node_modules`, for example as a symlink to the install root's copy.

The host half reads `ODOO_URL` and `ODOO_API_KEY` from `~/.credentials/env/odoo/prod.env` (the file odoo-connect already uses; `ODOO_URL` is odoo-proxy and the key is the instance token). Optional config in the patch row:

```yaml
- insert:
    - id: odoo-activities
      name: '@jaco-tech/dsh-odoo-activities'
      config:
        credentialsFile: ~/.credentials/env/odoo/prod.env
        digest: true
        digestCacheSeconds: 60
```

## Develop

```bash
npm ci
npm test   # hermetic: cordis Context for the host half, a fake module loader + location for the browser half,
           # and a fake Odoo HTTP endpoint for /todo, the digest and the write gate
```

The browser half (`lib/client.js`) is written by hand in the format DSH's client module system loads, so there is no build step. Its id rule is duplicated from `lib/deep-link.js`, and a test checks that both copies match.

## Release

Tag `v<version>` on `main` (CI checks the tag equals `package.json`'s version). CI stages the package through npm Trusted Publishing (environment `npm-release`); a maintainer approves the staged version with 2FA.

## License

MIT
