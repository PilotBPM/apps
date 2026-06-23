## App

- **Slug:** `apps/<slug>`
- **What it does:**
- **Upstream/source (if derived):** <link + license>

## Manifest

- [ ] `pilot-applet.json` present with `name`, `version`, `entry`
- [ ] Declares only the scopes it actually uses
- [ ] `csp` lists every external `connect-src` domain (empty if none)

## Bundle

- [ ] Prebuilt static files committed (or `dist/` built by CI)
- [ ] Works as a standalone static site with relative paths (`npx serve <dir>`)
- [ ] No cookies, no parent `localStorage`, no top-level navigation, no unlisted origins

## Review notes

- [ ] I tested the app in the sandbox
- [ ] Ungranted scopes are handled gracefully
