# AGENTS.md

- Every subdirectory is a build target: the build, packaging scripts and tests enumerate them. Each needs `manifest.json` (overlay on `src/manifest.json`), `target.json`, `background/index.ts`, `bridge/main.ts`, `agent/extension/index.ts` and `agent/references/`.
- A target with `plugin/plugin.json` ships as an Ardia plugin folder: the extension in `ext/`, the plugin's `main.js` (from `plugin/main.ts`, with Ardia's `ardia/*` modules, no Node) and the bridge beside it. Its `target.json` names `pluginLocations` instead of a native host. The plugin's id, name, description and capabilities are what the user approved: changing them asks again.
- Reference paths must resolve to the running build's `agent/references/`. Do not rewrite a shared `~/.ardi/references` link: the two distributions can run concurrently.
