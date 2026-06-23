/**
 * PilotBPM Applet SDK (optional helper, ~1KB).
 *
 * Drop this into your applet bundle and load it before your code:
 *   <script src="applet-sdk.js"></script>
 *
 * Your applet runs in a sandboxed, null-origin iframe and talks to PilotBPM
 * only through postMessage. The host re-checks every request against the
 * scopes an admin granted at install time — requesting a scope you weren't
 * granted returns an error.
 *
 * Usage:
 *   PilotBPM.ready(function (ctx) {
 *     // ctx.scopes -> string[] granted scopes
 *     // ctx.selection -> { documentId?, runId? }
 *   });
 *   const me = await PilotBPM.request("read_current_user");
 *
 * Per-user storage (requires the applet_storage scope):
 *   await PilotBPM.storage.set("signatures", [...]);
 *   const sigs = await PilotBPM.storage.get("signatures"); // value or null
 *   const keys = await PilotBPM.storage.keys();
 *   await PilotBPM.storage.remove("signatures");
 *
 * Available scopes: no_tenant_data, read_current_user,
 * access_selected_document, access_selected_process_run, read_files,
 * write_files, applet_storage.
 */
(function () {
  var pending = {};
  var seq = 0;
  var readyCbs = [];
  var ctx = null;

  function send(msg) {
    msg.pilot = true;
    parent.postMessage(msg, "*");
  }

  var readyTimer = null;
  window.addEventListener("message", function (event) {
    var msg = event.data;
    if (!msg || msg.pilot !== true) return;
    if (msg.type === "init") {
      if (readyTimer) { clearInterval(readyTimer); readyTimer = null; }
      ctx = { scopes: msg.scopes || [], selection: msg.selection || {} };
      readyCbs.forEach(function (cb) { cb(ctx); });
      readyCbs = [];
    } else if (msg.type === "response" && msg.id && pending[msg.id]) {
      var p = pending[msg.id];
      delete pending[msg.id];
      if (msg.ok) p.resolve(msg.data);
      else p.reject(new Error(msg.error || "Request failed"));
    }
  });

  window.PilotBPM = {
    ready: function (cb) {
      if (ctx) cb(ctx);
      else readyCbs.push(cb);
    },
    request: function (scope, payload) {
      return new Promise(function (resolve, reject) {
        var id = "r" + ++seq;
        pending[id] = { resolve: resolve, reject: reject };
        send({ type: "request", id: id, scope: scope, payload: payload || {} });
      });
    },
    storage: {
      get: function (key) {
        return window.PilotBPM.request("applet_storage", { action: "get", key: key }).then(function (r) { return r.value; });
      },
      set: function (key, value) {
        return window.PilotBPM.request("applet_storage", { action: "set", key: key, value: value });
      },
      remove: function (key) {
        return window.PilotBPM.request("applet_storage", { action: "remove", key: key });
      },
      keys: function () {
        return window.PilotBPM.request("applet_storage", { action: "keys" }).then(function (r) { return r.keys; });
      },
    },
  };

  // Announce readiness so the host sends the init handshake. We retry until the
  // host replies with `init`: in a freshly opened pop-out window the host React
  // tree may hydrate *after* this script runs, so the first "ready" can be sent
  // before the host's message listener is attached. Retrying closes that race.
  send({ type: "ready" });
  var readyTries = 0;
  readyTimer = setInterval(function () {
    if (ctx || readyTries++ > 40) { clearInterval(readyTimer); readyTimer = null; return; }
    send({ type: "ready" });
  }, 150);
})();
