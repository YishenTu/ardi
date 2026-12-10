import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

const root = import.meta.dirname;
const target = process.env.ARDI_BUILD_TARGET ?? "";
const targetDir = resolve(root, "src/targets", target);
if (!target || !existsSync(join(targetDir, "target.json"))) {
  throw new Error(`Set ARDI_BUILD_TARGET to one of: ${readdirSync(resolve(root, "src/targets"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).join(", ")}.`);
}

// A target with plugin/plugin.json ships as an Ardia plugin folder: the
// extension in ext/ (the plugin bundles it), the rest beside it.
const pluginManifest = join(targetDir, "plugin/plugin.json");
const isPlugin = existsSync(pluginManifest);
const distDir = resolve(process.env.ARDI_BUILD_DIR || join(root, "dist"), target);

function bun(args: string[], what: string) {
  // Its summary only on failure.
  const result = spawnSync("bun", ["build", ...args], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`bun build of ${what} failed:\n${result.stdout}${result.stderr}${result.error?.message ?? ""}`);
}

// Each distribution carries its target's bridge and Pi setup beside its extension.
function host(): Plugin {
  return {
    name: "ardi-host",
    buildStart() {
      // So `bun run dev` rebuilds on bridge and agent changes too.
      for (const file of readdirSync(resolve(root, "src"), { recursive: true, withFileTypes: true })) {
        if (file.isFile()) this.addWatchFile(join(file.parentPath, file.name));
      }
    },
    writeBundle({ dir }) {
      const extension = dir ?? distDir;
      const out = isPlugin ? dirname(extension) : extension;
      // Vite empties only ext/; the installer copies the whole plugin folder.
      if (isPlugin) for (const name of readdirSync(out)) if (name !== "ext") rmSync(join(out, name), { recursive: true, force: true });
      // The bridge runs on the user's Node, which Pi needs anyway.
      bun([join(targetDir, "bridge/main.ts"), "--target=node", "--outdir", join(out, "bridge")], "the bridge");
      writeFileSync(join(out, "bridge/package.json"), JSON.stringify({ type: "module" }) + "\n");
      // Pi supplies its own SDK and typebox to extensions.
      bun([join(targetDir, "agent/extension/index.ts"), "--target=node", "--external", "@earendil-works/pi-coding-agent", "--external", "typebox", "--outdir", join(out, "agent/extension")], "the Pi extension");
      cpSync(resolve(root, "src/agent/system-prompt.md"), join(out, "agent/system-prompt.md"));
      cpSync(join(targetDir, "agent/references"), join(out, "agent/references"), { recursive: true, filter: (path) => !path.endsWith(".DS_Store") });
      // For the installer: where it registers the target, and what to tell the user.
      cpSync(join(targetDir, "target.json"), join(out, "target.json"));
      const { version } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { version: string };
      if (isPlugin) {
        // Ardia supplies its ardia/* modules.
        bun([join(targetDir, "plugin/main.ts"), "--target=browser", "--external", "ardia/*", "--outfile", join(out, "main.js")], "the plugin");
        const plugin = JSON.parse(readFileSync(pluginManifest, "utf8"));
        writeFileSync(join(out, "plugin.json"), JSON.stringify({ ...plugin, version }, null, 2) + "\n");
      }
      const base = JSON.parse(readFileSync(resolve(root, "src/manifest.json"), "utf8"));
      const overlay = JSON.parse(readFileSync(join(targetDir, "manifest.json"), "utf8"));
      const manifest = { ...base, ...overlay, permissions: [...base.permissions, ...(overlay.permissions ?? [])] };
      manifest.action = { ...manifest.action, default_title: manifest.name };
      writeFileSync(join(extension, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    },
  };
}

export default defineConfig({
  plugins: [host()],
  build: {
    outDir: isPlugin ? join(distDir, "ext") : distDir,
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        sidepanel: resolve(root, "src/sidepanel/index.html"),
        background: join(targetDir, "background/index.ts"),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === "background" ? "background.js" : "assets/[name]-[hash].js",
      },
    },
  },
});
