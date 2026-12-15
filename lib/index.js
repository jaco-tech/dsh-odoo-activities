// Host half of @jaco-tech/dsh-odoo-activities (cordis plugin).
//
// v0.1.0 is the skeleton. Loading this package
// through a patch row makes DSH serve the browser half (lib/client.js, declared
// under `dsh.client` in package.json), which handles `?session=` deep links.
// The /todo command, the session-start digest and their config schema arrive
// in a later version. Until then the host half registers nothing
// and takes no config.

export const name = "odoo-activities";
export const inject = [];

export function apply(_ctx) {}
