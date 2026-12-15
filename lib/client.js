// Browser half of @jaco-tech/dsh-odoo-activities, in the format DSH's client
// module system loads (dsh-client-modules: a script that registers one factory
// with window.__ModuleLoader__; the factory runs when the plugin materializes).
//
// It removes `?session=<id>` from the address bar at once (so a reload stays
// where the user went next), then opens that Session as soon as the Client's
// session catalog lists it, through the workspace UI's own navigation
// (`ctx.uiWorkspace.openSession`, dsh-client-ui-workspace 0.3.0-rc.2: "Select a
// Session and show its Conversation as one UI navigation action"; a later
// navigation, so a pending deep link is dropped if the page goes away first).
// Navigation only: it never
// creates a session or sends a prompt.
//
// The id rules are the ones in lib/deep-link.js (tests cover both copies).
window.__ModuleLoader__.load({
  id: "@jaco-tech/dsh-odoo-activities",
  factory: function (require) {
    var module = { exports: {} };

    var SESSION_PARAM = "session";
    var SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

    var name = "dsh-odoo-activities-client";
    var inject = ["uiWorkspace", "sessions"];
    // How long to wait for the session to appear in the Host catalog once the
    // catalog has loaded (a session created just before the link was opened).
    var GRACE_MS = 10000;

    function sessionFromUrl(href) {
      var values = new URL(href).searchParams.getAll(SESSION_PARAM);
      if (values.length !== 1) return undefined;
      return SESSION_ID.test(values[0]) ? values[0] : undefined;
    }

    // Only `ids` expresses Host-list membership; `byId` also holds retained
    // subagent fallbacks (SessionListState, dsh-api-session-controller).
    function listed(state, sessionId) {
      return Boolean(state && Array.isArray(state.ids) && state.ids.indexOf(sessionId) !== -1);
    }

    function apply(ctx) {
      // Never throw: a failed deep link must not fail the plugin or the page.
      try {
        start(ctx);
      } catch (error) {
        console.warn("[odoo-activities] deep link failed: " + (error && error.message));
      }
    }

    // DSH restores the last selected Session (localStorage `dsh.sessions.current`)
    // asynchronously once the catalog is ready, and on 0.3.0-rc.2 that restore
    // can land AFTER our navigation and put the old Session back (measured:
    // openSession selects the target, ~200 ms later the selection is the
    // previous one). So after navigating we watch the selection for a short
    // window: if it falls back to the Session that was selected before, we
    // navigate once more. A different Session (the user clicked) is left alone.
    var WATCH_MS = 5000;
    var SETTLE_MS = 600;

    function navigate(ctx, sessionId) {
      var selection = ctx.uiWorkspace.selection;
      var read = function () {
        var snapshot = selection && typeof selection.getSnapshot === "function" ? selection.getSnapshot() : undefined;
        return snapshot ? snapshot.sessionId : undefined;
      };
      var previous = read();
      try {
        ctx.uiWorkspace.openSession(sessionId);
      } catch (error) {
        console.warn("[odoo-activities] could not open session " + sessionId + ": " + (error && error.message));
        return;
      }
      if (previous === undefined || previous === sessionId || !selection || typeof selection.subscribe !== "function") return;
      var stop = function () {};
      var timer = setTimeout(function () {
        stop();
      }, WATCH_MS);
      var pending;
      stop = selection.subscribe(function () {
        if (read() !== previous || pending !== undefined) return;
        // The restore wrote its selection but is still mounting the old
        // Session's view (measured: re-opening in the same turn leaves the old
        // view on screen). Re-open once it has settled.
        pending = setTimeout(function () {
          clearTimeout(timer);
          stop();
          try {
            ctx.uiWorkspace.openSession(sessionId);
          } catch (error) {
            console.warn("[odoo-activities] could not re-open session " + sessionId + ": " + (error && error.message));
          }
        }, SETTLE_MS);
      }) || stop;
    }

    function start(ctx) {
      if (typeof window === "undefined" || !window.location) return;
      var href = window.location.href;
      var url = new URL(href);
      if (!url.searchParams.has(SESSION_PARAM)) return;
      var sessionId = sessionFromUrl(href);
      url.searchParams.delete(SESSION_PARAM);
      if (window.history && typeof window.history.replaceState === "function") {
        window.history.replaceState(window.history.state, "", url.toString());
      }
      if (sessionId === undefined) {
        console.warn("[odoo-activities] ignored a malformed ?session= parameter");
        return;
      }

      // ctx.uiWorkspace.openSession throws "unknown session" until the Client's
      // session catalog has loaded (measured on DSH 0.3.0-rc.2: the plugin
      // applies before the first list pull). Wait for the catalog to list the
      // id, then navigate once.
      var list = ctx.sessions.list;
      var done = false;
      var readyAt;
      var unsubscribe = function () {};
      var timer;

      function finish() {
        if (done) return;
        done = true;
        unsubscribe();
        if (timer !== undefined) clearTimeout(timer);
      }

      function check() {
        if (done) return;
        var state = list.getSnapshot();
        if (listed(state, sessionId)) {
          finish();
          navigate(ctx, sessionId);
          return;
        }
        if (state && state.phase === "ready" && readyAt === undefined) {
          readyAt = Date.now();
          timer = setTimeout(function () {
            if (done) return;
            finish();
            console.warn("[odoo-activities] session " + sessionId + " is not in the session list");
          }, GRACE_MS);
        }
      }

      // Disposal (plugin disabled, HMR) stops the wait: cordis runs an effect's
      // returned disposer then. There is no "dispose" event in cordis 4.2.
      if (typeof ctx.effect === "function") ctx.effect(function () { return finish; });
      unsubscribe = list.subscribe(check);
      check();
    }

    module.exports = { name: name, inject: inject, apply: apply, SESSION_ID: SESSION_ID };
    return module.exports;
  }
});
