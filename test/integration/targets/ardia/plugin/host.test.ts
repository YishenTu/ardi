// The extension's background and Ardi's Ardia plugin together, running the
// real Ardia bridge with the fake pi: Ardia's plugin bridge and
// `ardia/process` are stood in for by memory and Node.
import { afterEach, expect, test } from "bun:test";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

import { resolve } from "node:path";

import { FAKE_PI } from "../../../../support/executables";
import { waitFor } from "../../../../support/wait";
import { pluginBridge, type PluginBridge } from "../../../../../src/targets/ardia/background/plugin";
import { startHost, type Ardia } from "../../../../../src/targets/ardia/plugin/host";
import { joinParts } from "../../../../../src/parts";
import type { BridgeEvent } from "../../../../../src/bridge/protocol";

const MAIN = resolve(import.meta.dirname, "../../../../../src/targets/ardia/bridge/main.ts");

const children = new Map<number, ChildProcessWithoutNullStreams>();
const stops: (() => void)[] = [];
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  children.forEach((child) => child.kill());
  children.clear();
});

const event = <T>() => {
  const handlers: ((value: T) => void)[] = [];
  return { on: (handler: (value: T) => void) => void handlers.push(handler), emit: (value: T) => handlers.forEach((h) => h(value)) };
};
// Every message crosses as JSON, a turn later, as over Ardia's socket.
const across = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));

function connect() {
  const CLIENT = 1;
  const message = event<{ client: number; topic: string; payload: any; requestId: number | null }>();
  const toExtension = new Map<string, ((payload: any) => void)[]>();
  const requests = new Map<number, (answer: unknown) => void>();
  let nextRequest = 0;
  const output = event<{ id: number; stream: "stdout" | "stderr"; data: string }>();
  const exit = event<{ id: number; code: number | null; signal: number | null }>();
  const exits: number[] = [];
  let nextId = 0;

  const ardia: Ardia = {
    extensions: {
      message,
      disconnected: event<{ client: number }>(),
      send: (_client, topic, payload) => {
        const copy = across(payload);
        setTimeout(() => toExtension.get(topic)?.forEach((handler) => handler(copy)));
      },
      reply: (_client, requestId, payload) => {
        const copy = across(payload);
        setTimeout(() => requests.get(requestId)?.(copy));
      },
    },
    process: {
      async spawn(command, args, { cwd, env }) {
        const id = ++nextId;
        const child = spawn(command, args, { cwd, env: { ...process.env, ...env } });
        children.set(id, child);
        child.stdout.setEncoding("utf8").on("data", (data: string) => output.emit({ id, stream: "stdout", data }));
        child.stderr.setEncoding("utf8").on("data", (data: string) => output.emit({ id, stream: "stderr", data }));
        child.on("exit", (code) => {
          exits.push(code ?? -1);
          exit.emit({ id, code, signal: null });
        });
        return { id, pid: child.pid! };
      },
      write: (id, data) => new Promise((done) => children.get(id)!.stdin.write(data, () => done())),
      closeStdin: (id) => (children.get(id)!.stdin.end(), true),
      kill: async (id) => void children.get(id)?.kill("SIGKILL"),
      output,
      exit,
    },
    storage: { get: async () => undefined, set: async () => {} },
  };
  startHost(ardia, { command: process.execPath, args: [MAIN] });

  const bridge: PluginBridge = {
    send(topic, payload) {
      const copy = across(payload);
      setTimeout(() => message.emit({ client: CLIENT, topic, payload: copy, requestId: null }));
      return true;
    },
    request(topic, payload) {
      const requestId = ++nextRequest;
      const copy = across(payload);
      return new Promise((done) => {
        requests.set(requestId, done);
        setTimeout(() => message.emit({ client: CLIENT, topic, payload: copy, requestId }));
      });
    },
    on(topic, handler) {
      toExtension.set(topic, [...(toExtension.get(topic) ?? []), handler]);
      return () => {};
    },
  };
  const plugin = pluginBridge(bridge);
  stops.push(() => plugin.stop());
  return { plugin, exits };
}

test("a chat runs through the plugin: requests bigger than a bridge message reach pi, and pi's replies come back", async () => {
  const { plugin, exits } = connect();
  const port = plugin.connect();
  const events: BridgeEvent[] = [];
  port.onMessage.addListener(joinParts<BridgeEvent>((event) => events.push(event)));

  port.postMessage({ type: "start", piPath: FAKE_PI });
  await waitFor(() => expect(events.map((e) => e.type)).toContain("ready"), 10_000);

  // Over Ardia's 1 MB per message, with characters that take several bytes.
  const text = "héllo 😀 ".repeat(150_000);
  port.postMessage({ type: "prompt", text });
  await waitFor(() => expect(events).toContainEqual({ type: "chunk", chunk: { type: "text", content: `echo: ${text}` } }), 20_000);

  // As when the browser disconnects a native host: the bridge stops cleanly.
  port.disconnect();
  await waitFor(() => expect(exits).toEqual([0]), 10_000);
}, 30_000);
