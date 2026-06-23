# Building PilotBPM Applets

An **applet** is a self-contained, prebuilt static web app that PilotBPM runs inside a
**sandboxed iframe**. Anyone can build one; the PilotBPM platform team vets and publishes it.
This document is the complete developer contract.

> In-app version of this guide: `/docs/building-applets`.

---

## Security model (read first)

- Your applet is served from an **isolated origin** into an iframe with
  `sandbox="allow-scripts allow-forms allow-popups"` and **no** `allow-same-origin`. It runs at a
  **null origin** — it cannot read PilotBPM cookies, the session, or the parent page DOM.
- **No server runtime.** PilotBPM never runs your build, installs dependencies, or executes server
  code. You ship **prebuilt static files**.
- The only path to workspace data is the **bridge** (below). Every request is re-checked
  server-side against the scopes an admin approved at install. Requesting an ungranted scope errors.
- Bundles are **pinned to an immutable commit SHA** at ingest, so what was vetted is exactly what runs.

---

## Repository layout

Place `pilot-applet.json` at the **repository root** and point it at your built HTML entry:

```
my-applet/
  pilot-applet.json     # manifest (repo root, required)
  dist/
    index.html          # entry
    app.js
    styles.css
```

The folder containing your `entry` becomes the **bundle root**. Above, `dist/` is served as the
root, so `index.html` references assets relatively (`./app.js`). Files outside that folder
(e.g. `src/`) are **not** shipped.

---

## Manifest: `pilot-applet.json`

```json
{
  "name": "Sticker Sheet",
  "version": "1.2.0",
  "entry": "dist/index.html",
  "description": "Generate printable asset labels.",
  "icon": "Boxes",
  "category": "Utilities",
  "scopes": ["read_current_user", "access_selected_document"],
  "csp": ["https://api.example.com"]
}
```

| Field | Required | Notes |
| --- | --- | --- |
| `name` | yes | Display name. |
| `entry` | yes | Relative path to the HTML entry; must end in `.html`; no `..`. |
| `version` | no | Defaults to `1.0.0`. |
| `description` / `icon` / `category` | no | Marketplace display; overridable by the platform team. |
| `scopes` | no | Data scopes you intend to use. Unknown scopes are rejected at ingest. |
| `csp` | no | Extra origins appended to the served page's `connect-src` (for your own APIs). |

---

## Bundle rules & limits

- **Static assets only.** Allowed: `html, htm, js, mjs, css, json, map, txt, svg, png, jpg, jpeg,
  gif, webp, ico, bmp, woff, woff2, ttf, otf, eot, wasm`.
- **Caps:** 200 files, 4 MB per file, 8 MB total.
- Push updates to your repo, then ask the platform team to **re-ingest** to bump the pinned commit.

---

## The bridge

Communication is via `postMessage`. Messages are tagged `{ pilot: true }`.

### Handshake

1. On load, the applet posts `{ pilot: true, type: "ready" }`.
2. The host replies `{ pilot: true, type: "init", scopes, selection }`.
   - `scopes`: string[] actually granted.
   - `selection`: `{ documentId?, runId? }` for the current context (may be empty).
3. To fetch data, the applet posts `{ pilot: true, type: "request", id, scope, payload }`.
4. The host answers `{ pilot: true, type: "response", id, ok, data, error }` with the matching `id`.

### Recommended: the SDK

A ~1 KB helper is served at the workspace root path `applet-sdk.js`. Vendor it into your bundle or
load it relatively, then:

```html
<script src="applet-sdk.js"></script>
<script>
  PilotBPM.ready((ctx) => {
    // ctx.scopes -> granted scopes
    // ctx.selection -> { documentId?, runId? }
  });

  async function loadUser() {
    try {
      const me = await PilotBPM.request("read_current_user");
      document.title = `Hi, ${me.name}`;
    } catch (err) {
      // scope not granted, or no selection — degrade gracefully
      console.warn(err.message);
    }
  }
</script>
```

`PilotBPM.request(scope, payload?)` returns a Promise that resolves with `data` or rejects with the
host's error message.

### Per-user storage

With the `applet_storage` scope, the SDK exposes a small key/value store, scoped to the current
user + your app. Values are JSON (up to 256 KB per key, 100 keys per app) and sync across the user's
devices. Great for things like a PDF editor remembering saved signatures.

```js
await PilotBPM.storage.set("signatures", [{ name: "Full", dataUrl: "..." }]);
const sigs = await PilotBPM.storage.get("signatures"); // value, or null
const keys = await PilotBPM.storage.keys();            // string[]
await PilotBPM.storage.remove("signatures");
```

Under the hood these are ordinary `request("applet_storage", { action, key, value })` calls, so they
work without the SDK too.

### Without the SDK

```js
const pending = new Map();
let seq = 0;

window.addEventListener("message", (e) => {
  const m = e.data;
  if (!m || m.pilot !== true) return;
  if (m.type === "init") onInit(m.scopes, m.selection);
  if (m.type === "response" && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.ok ? resolve(m.data) : reject(new Error(m.error));
  }
});

function request(scope, payload = {}) {
  return new Promise((resolve, reject) => {
    const id = "r" + ++seq;
    pending.set(id, { resolve, reject });
    parent.postMessage({ pilot: true, type: "request", id, scope, payload }, "*");
  });
}

parent.postMessage({ pilot: true, type: "ready" }, "*");
```

---

## Scopes

Declare needed scopes in the manifest; an admin approves them on install; each request is verified
server-side against the approved set. All data is **tenant-scoped** and limited to what the user can access.

| Scope | Returns |
| --- | --- |
| `no_tenant_data` | `{}` — declare this if you need nothing from PilotBPM. |
| `read_current_user` | `{ id, name, email }` |
| `access_selected_document` | `{ id, name, mimeType, sizeBytes, url }` |
| `access_selected_process_run` | `{ id, name, status }` |
| `applet_storage` | A durable, per-user, per-app key/value store. Use it to remember user preferences and data (e.g. saved signatures). Isolated per app; never shared across apps or users. |
| `read_files` / `write_files` | Reserved; acknowledged today, brokered file I/O is on the roadmap. |

---

## Submitting

There are two paths, and both end with PilotBPM pinning an immutable commit, validating the
manifest + bundle, testing it sandboxed, and publishing it for workspaces to install.

### Preferred: the managed apps repository

PilotBPM maintains a single curated monorepo of vetted apps. Trust comes from review of the actual
diff before merge — not from auditing a stranger's repo.

- Each app lives in its own folder: `apps/<slug>/`, with `pilot-applet.json` and a **prebuilt** bundle
  (e.g. `apps/<slug>/dist/`) committed alongside the source.
- Open a pull request adding or updating your app's folder. CI builds and the team reviews it.
- Once merged, PilotBPM ingests that folder at a pinned commit. The ingester accepts a subdirectory
  (e.g. `https://github.com/<org>/apps/tree/<sha>/apps/<slug>`), so the manifest is read at
  `apps/<slug>/pilot-applet.json` and that folder becomes the bundle root.

### Standalone repo

1. Build to static files; commit `pilot-applet.json` at the repo root.
2. Make the repo reachable (public, or share access with the PilotBPM team).
3. Send the repo URL to the team, or have a workspace admin use **Request an app** from their Tools
   marketplace.

---

## Local development tips

- Test as a plain static site first: `npx serve dist`. If it works standalone with relative paths,
  it will work in the sandbox.
- Don't depend on cookies, the parent's `localStorage`, top-level navigation, or third-party origins
  you didn't list in `csp`.
- Handle ungranted scopes — `request` rejects; degrade gracefully.
