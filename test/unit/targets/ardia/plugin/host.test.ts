// Ardi's Ardia plugin: one bridge process per channel the extension opens,
// with the extension's messages written to it as lines and its lines sent
// back in order, however far the extension falls behind.
import { describe, expect, test } from "bun:test";

import { startHost, type Ardia } from "../../../../../src/targets/ardia/plugin/host";
import { BRIDGE_FRAMING_ENV } from "../../../../../src/bridge/protocol";
import { TOPICS } from "../../../../../src/targets/ardia/protocol";

type Handler<T> = (event: T) => void;
const event = <T>() => {
  const handlers: Handler<T>[] = [];
  return { on: (handler: Handler<T>) => void handlers.push(handler), emit: (value: T) => handlers.forEach((h) => h(value)) };
};

function fakeArdia() {
  const sent: { client: number; topic: string; payload: any }[] = [];
  const replies: { client: number; requestId: number; payload: any }[] = [];
  const spawns: { command: string; args: string[]; options: any; resolve(id: number): void; reject(error: Error): void }[] = [];
  const writes: { id: number; data: string }[] = [];
  const stdinClosed: number[] = [];
  const kills: number[] = [];
  const store = new Map<string, unknown>();
  let refuse = 0;
  const message = event<{ client: number; topic: string; payload: any; requestId: number | null }>();
  const disconnected = event<{ client: number }>();
  const output = event<{ id: number; stream: "stdout" | "stderr"; data: string }>();
  const exit = event<{ id: number; code: number | null; signal: number | null }>();
  const ardia: Ardia = {
    extensions: {
      message,
      disconnected,
      send(client, topic, payload) {
        if (refuse > 0 && refuse--) throw new Error("the extension isn't keeping up; the message was dropped");
        sent.push({ client, topic, payload });
      },
      reply: (client, requestId, payload) => void replies.push({ client, requestId, payload }),
    },
    process: {
      spawn: (command, args, options) => new Promise((resolve, reject) => spawns.push({ command, args, options, resolve: (id) => resolve({ id, pid: id }), reject })),
      write: async (id, data) => void writes.push({ id, data }),
      closeStdin: (id) => (stdinClosed.push(id), true),
      kill: async (id) => void kills.push(id),
      output,
      exit,
    },
    storage: { get: async (key) => store.get(key), set: async (key, value) => void store.set(key, value) },
  };
  const tick = () => new Promise((done) => setTimeout(done, 0));
  return {
    ardia, sent, replies, spawns, writes, stdinClosed, kills, store, output, exit, tick,
    refuseNext: (count: number) => void (refuse = count),
    from: (client: number, topic: string, payload: unknown, requestId: number | null = null) => message.emit({ client, topic, payload, requestId }),
    disconnect: (client: number) => disconnected.emit({ client }),
  };
}

const LAUNCH = { command: "/bin/sh", args: ["-c", "exec launch.sh"] };

describe("plugin host", () => {
  test("runs the launcher with line framing, writes each message as one line in order, and sends back each line", async () => {
    const f = fakeArdia();
    startHost(f.ardia, LAUNCH, { retryMs: 1 });
    f.from(7, TOPICS.open, { channel: "a" });
    // Sent before the process started; one in two chunks.
    f.from(7, TOPICS.data, { channel: "a", data: '{"type":"st', last: false });
    f.from(7, TOPICS.data, { channel: "a", data: 'art"}', last: true });
    f.from(7, TOPICS.data, { channel: "a", data: '{"type":"prompt","text":"hi"}', last: true });
    expect(f.spawns).toHaveLength(1);
    expect(f.spawns[0]).toMatchObject({ ...LAUNCH, options: { env: { [BRIDGE_FRAMING_ENV]: "lines" } } });
    // The bridge answers before spawn's promise settles.
    f.output.emit({ id: 3, stream: "stdout", data: '{"type":"ready"}\n{"type":"chu' });
    f.spawns[0].resolve(3);
    await f.tick();
    f.output.emit({ id: 3, stream: "stdout", data: 'nk"}\n' });
    await f.tick();

    expect(f.writes).toEqual([{ id: 3, data: '{"type":"start"}\n' }, { id: 3, data: '{"type":"prompt","text":"hi"}\n' }]);
    expect(f.sent).toEqual([
      { client: 7, topic: TOPICS.message, payload: { channel: "a", message: { type: "ready" } } },
      { client: 7, topic: TOPICS.message, payload: { channel: "a", message: { type: "chunk" } } },
    ]);
  });

  test("an extension that falls behind gets every message later, in order", async () => {
    const f = fakeArdia();
    startHost(f.ardia, LAUNCH, { retryMs: 1 });
    f.from(1, TOPICS.open, { channel: "a" });
    f.spawns[0].resolve(1);
    await f.tick();
    f.refuseNext(2);
    f.output.emit({ id: 1, stream: "stdout", data: '{"n":1}\n{"n":2}\n{"n":3}\n' });
    await new Promise((done) => setTimeout(done, 20));
    expect(f.sent.map((s) => s.payload.message)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  test("a bridge that can't start, or dies without saying why, is reported in the chat and closed", async () => {
    const f = fakeArdia();
    startHost(f.ardia, LAUNCH, { retryMs: 1 });
    f.from(1, TOPICS.open, { channel: "a" });
    f.spawns[0].reject(new Error("subprocesses are turned off for this plugin"));
    await f.tick();
    expect(f.sent.map((s) => s.topic)).toEqual([TOPICS.message, TOPICS.closed]);
    expect(f.sent[0].payload.message).toEqual({ type: "fatal", message: expect.stringContaining("subprocesses are turned off") });

    // The shell can't find the launcher: not installed.
    f.sent.length = 0;
    f.from(1, TOPICS.open, { channel: "x" });
    f.spawns[1].resolve(9);
    await f.tick();
    f.exit.emit({ id: 9, code: 127, signal: null });
    expect(f.sent[0].payload.message.message).toContain("installer");

    f.sent.length = 0;
    f.from(1, TOPICS.open, { channel: "b" });
    f.spawns[2].resolve(2);
    await f.tick();
    f.output.emit({ id: 2, stream: "stderr", data: "Error: Cannot find module\n" });
    f.exit.emit({ id: 2, code: 1, signal: null });
    await f.tick();
    expect(f.sent[0].payload).toEqual({ channel: "b", message: { type: "fatal", message: expect.stringContaining("Cannot find module") } });
    expect(f.sent[1]).toMatchObject({ topic: TOPICS.closed, payload: { channel: "b" } });

    // One that reported its own fatal error isn't reported twice.
    f.sent.length = 0;
    f.from(1, TOPICS.open, { channel: "c" });
    f.spawns[3].resolve(3);
    await f.tick();
    f.output.emit({ id: 3, stream: "stdout", data: '{"type":"fatal","message":"pi is missing"}\n' });
    f.exit.emit({ id: 3, code: 1, signal: null });
    await f.tick();
    expect(f.sent.map((s) => s.topic)).toEqual([TOPICS.message, TOPICS.closed]);
  });

  test("closing a channel, or the extension disconnecting, ends the bridge's input, and kills it if it doesn't exit", async () => {
    const f = fakeArdia();
    startHost(f.ardia, LAUNCH, { retryMs: 1, killAfterMs: 5 });
    f.from(1, TOPICS.open, { channel: "a" });
    f.from(1, TOPICS.open, { channel: "b" });
    f.from(2, TOPICS.open, { channel: "c" });
    f.spawns.forEach((spawn, index) => spawn.resolve(index + 1));
    await f.tick();

    f.from(1, TOPICS.close, { channel: "a" });
    await f.tick();
    expect(f.stdinClosed).toEqual([1]);
    // Killed if it hasn't exited by then.
    await new Promise((done) => setTimeout(done, 20));
    expect(f.kills).toEqual([1]);
    f.exit.emit({ id: 1, code: null, signal: 9 });

    f.disconnect(1);
    await f.tick();
    expect(f.stdinClosed).toEqual([1, 2]);
    await new Promise((done) => setTimeout(done, 20));
    expect(f.kills).toEqual([1, 2]);
    // An unknown channel is closed so the extension doesn't wait on it.
    f.from(2, TOPICS.data, { channel: "zzz", data: "{}", last: true });
    expect(f.sent.at(-1)).toMatchObject({ client: 2, topic: TOPICS.closed, payload: { channel: "zzz" } });
  });

  test("answers heartbeats with its instance, and keeps the extension's data", async () => {
    const f = fakeArdia();
    startHost(f.ardia, LAUNCH);
    f.from(1, TOPICS.ping, null, 1);
    f.from(1, TOPICS.set, { key: "settings", value: { a: 1 } }, 2);
    await f.tick();
    f.from(2, TOPICS.get, { key: "settings" }, 3);
    await f.tick();
    expect(f.replies[0].payload.instance).toEqual(expect.any(String));
    expect(f.replies.slice(1)).toEqual([
      { client: 1, requestId: 2, payload: null },
      { client: 2, requestId: 3, payload: { value: { a: 1 } } },
    ]);
  });
});
