import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import { FAKE_PI } from "../support/executables";
import { BRIDGE_FRAMING_ENV } from "../../src/bridge/protocol";
import { cleanUp, installEnv, LAUNCHER, readHostManifest, startHost, unzipFile } from "../support/nativeHost";
import { waitFor } from "../support/wait";
import type { BridgeEvent } from "../../src/bridge/protocol";
import { joinParts } from "../../src/parts";

const root = resolve(import.meta.dirname, "../..");
const run = async (args: string[], env = process.env) => {
  const child = Bun.spawn([process.execPath, ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ code, output: code ? stdout + stderr : "" }).toEqual({ code: 0, output: "" });
};

test("both distributions build and install without overwriting each other", async () => {
  const home = mkdtempSync(join(tmpdir(), "ardi-install-"));
  const buildDir = join(home, "dist");
  const homeEnv = installEnv(home);
  const env = { ...process.env, ...homeEnv, ARDI_BUILD_DIR: buildDir, ARDI_RELEASE_DIR: join(home, "zips") };
  // Pi supplies these dependencies via loader aliases; direct test imports
  // need equivalent resolution outside the repository.
  symlinkSync(join(root, "node_modules"), join(home, "node_modules"), "junction");
  // Ardia doesn't support Windows yet.
  const targets = process.platform === "win32" ? ["chrome"] : ["ardia", "chrome"];
  try {
    await run(["run", "build"], env);
    for (const target of ["ardia", "chrome"]) writeFileSync(join(buildDir, target, "build-marker.txt"), target);
    await run(["scripts/zip.ts"], env);
    for (const target of targets) {
      // Ardia's is a plugin folder bundling the extension, installed into
      // Ardia's plugins; Chrome's an extension with a native host.
      const plugin = target === "ardia";
      const archive = join(env.ARDI_RELEASE_DIR, `ardi-${target}.zip`);
      // Loaded on its own, the plugin's extension would have no bridge.
      expect(existsSync(archive)).toBe(!plugin);
      if (!plugin) expect(unzipFile(archive, "build-marker.txt")).toBe(target);
      const out = join(buildDir, target);
      const extensionDir = plugin ? join(out, "ext") : out;
      const manifest = JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8"));
      expect(manifest.permissions.includes("nativeMessaging")).toBe(!plugin);
      expect(manifest.permissions.includes("debugger")).toBe(target === "chrome");
      // The extension ID, and so the native host's allowlist, comes from the target's key.
      expect(manifest.key).toBe(JSON.parse(readFileSync(join(root, "src/targets", target, "manifest.json"), "utf8")).key);
      expect(existsSync(join(out, "bridge/main.js"))).toBe(true);
      const agent = readFileSync(join(out, "agent/extension/index.js"), "utf8");
      expect(agent).not.toContain("ARDI_BROWSER_URL) return");
      expect(existsSync(join(out, "agent/references", target === "chrome" ? "ardia-app.md" : "chrome.md"))).toBe(false);
      await run(["scripts/install-host.ts", target], env);
      const pluginDir = join(home, ".config/ardia/plugins/ardi");
      // The plugin's code: Ardia's modules, no Node.
      if (plugin) expect(readFileSync(join(out, "main.js"), "utf8")).not.toMatch(/["']node:/);
      let launcher: string;
      if (plugin) {
        expect(JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8")).version).toBe(manifest.version);
        // The whole build, as built.
        expect(readFileSync(join(pluginDir, "build-marker.txt"), "utf8")).toBe(target);
        expect(existsSync(join(pluginDir, "ext/background.js"))).toBe(true);
        launcher = join(home, ".ardi/runtime/ardia", LAUNCHER);
      } else {
        const hostName = "com.ardi.chrome.pi";
        const host = readHostManifest(homeEnv, hostName);
        const id = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32).replace(/./g, h => String.fromCharCode(97 + parseInt(h, 16)));
        expect(host.name).toBe(hostName);
        expect(host.allowed_origins).toEqual([`chrome-extension://${id}/`]);
        expect(readFileSync(join(out, "background.js"), "utf8")).toContain(hostName);
        launcher = host.path;
      }
      const installed = plugin ? pluginDir : out;
      const log = join(home, `${target}-launch.json`);
      // Ardi's plugin asks for JSON lines; Chrome speaks native messaging.
      const child = startHost(launcher, { ...process.env, ...homeEnv, FAKE_PI_LAUNCH_LOG: log, ARDI_BROWSER_MODE: target === "chrome" ? "ardia" : "chrome", ARDI_BROWSER_URL: "http://invalid.test", ...(plugin ? { [BRIDGE_FRAMING_ENV]: "lines" } : {}) });
      const exited = new Promise(resolve => child.once("exit", resolve));
      let ready = false;
      const receive = joinParts<BridgeEvent>(event => { if (event.type === "ready") ready = true; });
      let pending = Buffer.alloc(0);
      child.stdout.on("data", (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        if (plugin) {
          const lines = pending.toString().split("\n");
          pending = Buffer.from(lines.pop()!);
          for (const line of lines) if (line) receive(JSON.parse(line));
          return;
        }
        while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32LE(0)) {
          const length = pending.readUInt32LE(0);
          receive(JSON.parse(pending.subarray(4, 4 + length).toString()));
          pending = pending.subarray(4 + length);
        }
      });
      try {
        const start = JSON.stringify({ type: "start", piPath: FAKE_PI });
        const body = Buffer.from(start);
        const header = Buffer.alloc(4); header.writeUInt32LE(body.length);
        child.stdin.write(plugin ? `${start}\n` : Buffer.concat([header, body]));
        await waitFor(() => expect(ready).toBe(true));
        const launch = JSON.parse(readFileSync(log, "utf8"));
        // Windows may report either the short (8.3) or long form of a path.
        expect(realpathSync.native(launch.cwd)).toBe(realpathSync.native(join(home, ".ardi")));
        expect(launch.relay).toBe(target === "chrome");
        const args: string[] = launch.args;
        const extension = args[args.indexOf("--extension") + 1];
        const registered: { name: string; description: string }[] = [];
        expect(realpathSync.native(extension)).toBe(realpathSync.native(join(installed, "agent/extension")));
        const { default: register } = await import(join(extension, "index.js"));
        // Prompt sections the extension adds before each run, as pi would collect them.
        const sections: Record<string, string> = {};
        const on = (event: string, handler: (e: { systemPromptOptions: { sections: Record<string, string> } }) => void) => {
          if (event !== "before_agent_start") return;
          const e = { systemPromptOptions: { sections: {} as Record<string, string> } };
          handler(e);
          Object.assign(sections, e.systemPromptOptions.sections);
        };
        register({ on, registerTool(tool: { name: string; description: string }) { registered.push(tool); } });
        const enabled = args[args.indexOf("--tools") + 1].split(",");
        expect(enabled).toEqual(expect.arrayContaining(registered.map(t => t.name)));
        expect(registered.map(t => t.name)).toContain(target === "chrome" ? "browser_exec" : "ardia_exec");
        expect(enabled).not.toContain(target === "chrome" ? "ardia_exec" : "browser_exec");
        // The path as pi loads the extension (Windows may spell `out` in 8.3 form).
        const reference = join(extension, "..", "references", target === "chrome" ? "chrome.md" : "ardia-app.md");
        // Every reference a tool description or prompt section points pi at ships with the build.
        const references = join(extension, "..", "references");
        // Split on the directory itself: the path may contain spaces.
        const texts = [...registered.map(t => t.description), ...Object.values(sections)];
        const named = texts.flatMap(text => text.split(references + sep).slice(1).map(rest => join(references, rest.match(/^[\w.-]+\.md/)?.[0] ?? rest)));
        expect(named).toContain(reference);
        for (const path of named) expect(existsSync(path)).toBe(true);
        // The browser section lists its references one per line, "- <path>: when to read it".
        // Found without assuming their directory, so a resolver aimed elsewhere fails too.
        const listed = [...Object.values(sections).join("\n").matchAll(/^- (.+\.md): /gm)].map(m => m[1]);
        if (target === "ardia") expect(listed.length).toBeGreaterThan(0);
        for (const path of listed) {
          expect(path.startsWith(references + sep)).toBe(true);
          expect(existsSync(path)).toBe(true);
        }
        expect(existsSync(join(home, ".ardi/references"))).toBe(false);
      } finally { child.stdin.end(); await exited; }

    }
    const chrome = readFileSync(join(home, ".ardi/runtime/chrome", LAUNCHER), "utf8");
    expect(chrome).toContain(join("dist", "chrome", "bridge", "main.js"));
    if (targets.includes("ardia")) {
      expect(readFileSync(join(home, ".ardi/runtime/ardia", LAUNCHER), "utf8")).toContain(join(".config", "ardia", "plugins", "ardi", "bridge", "main.js"));
      await run(["scripts/install-host.ts", "ardia"], env);
      expect(readFileSync(join(home, ".ardi/runtime/chrome", LAUNCHER), "utf8")).toBe(chrome);
    }
  } finally { cleanUp(homeEnv); rmSync(home, { recursive: true, force: true }); }
}, 60_000);
