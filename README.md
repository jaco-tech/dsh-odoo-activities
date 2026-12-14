# @jaco-tech/dsh-odoo-activities

A [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) (DSH) plugin that links a personal assistant to Odoo activities and chatter.

**Status: 0.1.0 skeleton.** Today it adds one thing: **`?session=<id>` deep links** in the DSH web UI. The DSH 0.2.2-rc.5 web client never reads a `session` query parameter. This plugin's browser half reads it once at page load and opens that session through the workspace UI's own navigation (`ctx.uiWorkspace.openSession`). It then removes the parameter from the address bar.

It waits until the session list shows that id. If the list has loaded and the id is still missing after 10 s, the link is dropped with a console warning (the parameter is already gone, so a reload does not retry). A session the user picks by hand during that wait is overridden when the linked one appears.

The link only navigates. It never creates a session and never sends a prompt, so a crafted link cannot make the agent act. Ids must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`; any other id is stripped and ignored.

Planned: a `/todo` command and a session-start digest of the user's Odoo activities, and an `/odoo/open` route that opens one session per Odoo record.

## Install

Pinned to DSH **0.2.2-rc.5** (`engines.dsh`). Add the package to the DSH install and load it with one patch row. The row's presence is what makes DSH serve the browser half (`dsh.client` in `package.json`):

```yaml
- insert:
    - id: odoo-activities
      name: '@jaco-tech/dsh-odoo-activities'
```

DSH imports a row's `name:` relative to the **profile** directory, so the package must be resolvable from `$DSH_HOME/profiles/<profile>/node_modules`, for example as a symlink to the install root's copy.

## Develop

```bash
npm ci
npm test   # hermetic: cordis Context for the host half, a fake module loader + location for the browser half
```

The browser half (`lib/client.js`) is written by hand in the format DSH's client module system loads, so there is no build step. Its id rule is duplicated from `lib/deep-link.js`, and a test checks that both copies match.

## Release

Tag `v<version>` on `main` (CI checks the tag equals `package.json`'s version). CI publishes the package through npm Trusted Publishing (environment `npm-release`).

## License

MIT
