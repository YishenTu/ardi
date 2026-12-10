// Development deploy, from any worktree: builds into the main checkout's
// dist/, where Chrome loads Ardi unpacked, and installs Ardia's plugin.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

const common = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).stdout.trim();
if (!common) throw new Error("Run this inside Ardi's git repository.");
const env = { ...process.env, ARDI_BUILD_DIR: join(dirname(common), "dist") };

const run = (...args: string[]) => {
  if (spawnSync("bun", ["run", "--silent", ...args], { env, stdio: "inherit" }).status !== 0) process.exit(1);
};
run("typecheck");
run("build:chrome", "--logLevel", "warn");
console.log("Built Chrome's Ardi; reload it in chrome://extensions.");
run("ardia");
