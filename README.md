# PilotBPM Apps

The curated, public library of apps for [PilotBPM](https://pilotbpm.app). PilotBPM pulls apps from
this repository, pins them to an immutable commit, validates them, and publishes them to workspaces.

Apps run as **static bundles inside a sandboxed, null-origin iframe** with a permissioned
`postMessage` bridge — they never get your session, cookies, or direct access to PilotBPM data. They
only receive what an admin approves, scoped to the current workspace.

## Repository layout

```
apps/
  <slug>/
    pilot-applet.json     # manifest: name, version, entry, scopes, csp
    index.html            # entry (or point `entry` at dist/index.html)
    app.js, vendor/, …    # prebuilt static assets
```

Bundles must be **prebuilt static files** — PilotBPM never runs a build at ingest time. If your app
has a build step, commit the built `dist/` and set `entry` to `dist/index.html`. CI
(`.github/workflows/build.yml`) builds and commits `dist/` on merge for apps that define a build
script.

## Contributing an app

1. Fork this repo and add your app under `apps/<your-slug>/`.
2. Include a valid `pilot-applet.json` and the prebuilt bundle.
3. Open a pull request. CI builds it; a maintainer reviews the diff and tests it sandboxed.
4. Once merged, PilotBPM ingests `apps/<your-slug>/` at the merge commit and publishes it.

See **[APPLETS.md](./APPLETS.md)** for the full developer guide: manifest fields, the `postMessage`
bridge, the SDK (`applet-sdk.js`), available data scopes, and per-user storage.

## Trust & security

- Every merge is human-reviewed (`CODEOWNERS` + branch protection). Trust comes from review, not
  from trusting contributors.
- CI runs on `pull_request` with **no write secrets**; maintainers commit reviewed bundles.
- PilotBPM pins an immutable commit SHA, re-validates the manifest and bundle, and runs everything
  sandboxed — defense in depth.

## License

App framework, docs, and SDK are MIT (see [LICENSE](./LICENSE)). Each app under `apps/<slug>/` keeps
its own license; respect upstream licenses for any vendored code.
