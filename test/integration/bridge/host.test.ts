// The bridge as the browser runs it: a process speaking Chrome's native
// messaging framing on stdin/stdout, running the fake pi. Any target's entry
// runs the shared host; Ardia's has no relay.
import { afterEach, expect, test } from "bun:test";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { FAKE_PI, executable } from "../../support/executables";
import { waitFor } from "../../support/wait";
import { type BridgeEvent, type BridgeRequest } from "../../../src/bridge/protocol";
import { joinParts, toParts } from "../../../src/parts";

const MAIN = resolve(import.meta.dirname, "../../../src/targets/ardia/bridge/main.ts");

let bridge: ChildProcessWithoutNullStreams;

afterEach(() => bridge.kill());

// One native message: a 4-byte little-endian length, then the JSON.
function frame(request: BridgeRequest): Buffer {
  const body = Buffer.from(JSON.stringify(request), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

// Starts the bridge and collects the events it sends, as the extension reads them.
function startBridge(env: NodeJS.ProcessEnv = process.env): BridgeEvent[] {
  const events: BridgeEvent[] = [];
  const listen = joinParts<BridgeEvent>((event) => events.push(event));
  bridge = spawn(process.execPath, [MAIN], { env });
  let buffer = Buffer.alloc(0);
  bridge.stdout.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
      const length = buffer.readUInt32LE(0);
      listen(JSON.parse(buffer.subarray(4, 4 + length).toString("utf8")));
      buffer = buffer.subarray(4 + length);
    }
  });
  return events;
}

test("reads framed requests however stdin splits them, answers in frames, and stops when the browser disconnects", async () => {
  const events = startBridge();
  const preferredModel = { provider: "fake", id: "m2" };
  const start = frame({ type: "start", piPath: FAKE_PI, preferredModel });
  // One message split across writes.
  bridge.stdin.write(start.subarray(0, 3));
  bridge.stdin.write(start.subarray(3));
  await waitFor(() => expect(events.find((e) => e.type === "ready")?.model.current).toEqual(preferredModel), 10_000);

  // Two messages in one write.
  bridge.stdin.write(Buffer.concat([frame({ type: "check_pi", piPath: FAKE_PI }), frame({ type: "prompt", text: "hi" })]));
  await waitFor(() => expect(events).toContainEqual({ type: "pi_check", command: FAKE_PI, version: "0.0.0-fake" }), 10_000);
  await waitFor(() => expect(events).toContainEqual({ type: "chunk", chunk: { type: "text", content: "echo: hi" } }), 10_000);
  // Idle once done, counting every request but browser replies.
  await waitFor(() => expect(events.findLast((e) => e.type === "busy")).toEqual({ type: "busy", busy: false, requests: 3 }), 10_000);

  const exited = new Promise<number | null>((done) => bridge.on("exit", done));
  bridge.stdin.end();
  expect(await exited).toBe(0);
});

test("a pi that doesn't exit when the browser disconnects is killed", async () => {
  const log = join(homedir(), "stuck-pi-launch.json");
  process.env.FAKE_PI_LAUNCH_LOG = log;
  process.env.FAKE_PI_IGNORE_EOF = "1";
  try {
    const events = startBridge();
    bridge.stdin.write(frame({ type: "start", piPath: FAKE_PI }));
    await waitFor(() => expect(events.map((e) => e.type)).toContain("ready"), 10_000);
    const { pid } = JSON.parse(readFileSync(log, "utf8")) as { pid: number };
    const exited = new Promise<number | null>((done) => bridge.on("exit", done));
    bridge.stdin.end();
    expect(await exited).toBe(0);
    await waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  } finally {
    delete process.env.FAKE_PI_LAUNCH_LOG;
    delete process.env.FAKE_PI_IGNORE_EOF;
  }
});

test("disconnecting while pi is still starting exits cleanly and stops pi", async () => {
  const log = join(homedir(), "starting-pi-launch.json");
  process.env.FAKE_PI_LAUNCH_LOG = log;
  process.env.FAKE_PI_STALL = "1";
  try {
    const events = startBridge();
    bridge.stdin.write(frame({ type: "start", piPath: FAKE_PI }));
    // The fake pi creates the log before filling it: wait until it parses.
    const { pid } = await waitFor(() => JSON.parse(readFileSync(log, "utf8")) as { pid: number }, 10_000);
    const exited = new Promise<number | null>((done) => bridge.on("exit", done));
    bridge.stdin.end();
    expect(await exited).toBe(0);
    expect(events.map((e) => e.type)).not.toContain("fatal");
    await waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  } finally {
    delete process.env.FAKE_PI_LAUNCH_LOG;
    delete process.env.FAKE_PI_STALL;
  }
});

// A fatal error is the last thing the extension hears, so it must arrive even
// when the extension is still reading earlier output.
test("a fatal error reaches a slow reader before the bridge exits", async () => {
  const log = join(homedir(), "slow-reader-launch.json");
  process.env.FAKE_PI_LAUNCH_LOG = log;
  try {
    const events = startBridge();
    bridge.stdin.write(frame({ type: "start", piPath: FAKE_PI }));
    await waitFor(() => expect(events.map((e) => e.type)).toContain("ready"), 10_000);
    const { pid } = JSON.parse(readFileSync(log, "utf8")) as { pid: number };
    const exited = new Promise<number | null>((done) => bridge.on("exit", done));
    // Stop reading while megabytes of reply queue up, then lose pi.
    bridge.stdout.pause();
    bridge.stdin.write(frame({ type: "prompt", text: "x".repeat(4 * 1024 * 1024) }));
    await Bun.sleep(500);
    process.kill(pid);
    await Bun.sleep(500);
    // Input after the failure must not write behind the fatal error.
    bridge.stdin.write(frame({ type: "prompt", text: "after" }));
    await Bun.sleep(200);
    bridge.stdout.resume();
    expect(await exited).toBe(1);
    await waitFor(() => expect(events.map((e) => e.type)).toContain("fatal"));
  } finally {
    delete process.env.FAKE_PI_LAUNCH_LOG;
  }
}, 20_000);

test("takes a request the extension sent in parts", async () => {
  const events = startBridge();
  bridge.stdin.write(frame({ type: "start", piPath: FAKE_PI }));
  await waitFor(() => expect(events.map((e) => e.type)).toContain("ready"), 10_000);
  const parts = toParts({ type: "prompt", text: "in pieces" }, 8) as BridgeRequest[];
  expect(parts.length).toBeGreaterThan(1);
  bridge.stdin.write(Buffer.concat(parts.map(frame)));
  await waitFor(() => expect(events).toContainEqual({ type: "chunk", chunk: { type: "text", content: "echo: in pieces" } }), 10_000);
});

// `ardia windows --json`: the user is in the Work profile (the focused
// window's), which has tabs in both windows; Ardia lists unloaded tabs too,
// with no targetId.
const FAKE_ARDIA = String.raw`
const tab = (url, profile, loaded) => ({ id: url, url, title: "Title of " + url, profile, targetId: loaded ? "T-" + url : null });
console.log(JSON.stringify([
  { focused: false, profile: "default", tabs: [tab("https://other-window.test/", "work", true), tab("https://home.test/", "default", true)] },
  { focused: true, profile: "work", tabs: [tab("https://work.test/", "work", true), tab("https://asleep.test/", "work", false), tab("https://personal.test/", "default", true)] },
]));
`;

test.skipIf(process.platform === "win32")("lists the loaded tabs of the Ardia profile the user is in", async () => {
  const bin = join(homedir(), "fake-ardia");
  executable("ardia", FAKE_ARDIA, bin);
  const events = startBridge({ ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` });
  bridge.stdin.write(frame({ type: "list_tabs" }));
  await waitFor(() => expect(events).toContainEqual({ type: "tabs", tabs: ["https://other-window.test/", "https://work.test/"].map((url) => ({ title: "Title of " + url, url })) }), 10_000);
});
