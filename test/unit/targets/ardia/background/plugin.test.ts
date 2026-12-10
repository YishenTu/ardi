import { afterEach, describe, expect, test } from "bun:test";

import { pluginBridge, type PluginBridge } from "../../../../../src/targets/ardia/background/plugin";
import { TOPICS, type DataFrame } from "../../../../../src/targets/ardia/protocol";

// Ardia's ardiaPluginBridge, as the extension sees it, with the plugin's side
// scripted by each test.
function fakeBridge() {
  const sent: { topic: string; payload: any }[] = [];
  const handlers = new Map<string, ((payload: any) => void)[]>();
  const answers = new Map<string, (payload: any) => unknown>();
  const bridge: PluginBridge = {
    send(topic, payload) {
      sent.push({ topic, payload });
      return true;
    },
    async request(topic, payload) {
      const answer = answers.get(topic);
      if (!answer) throw new Error("the plugin bridge disconnected");
      return answer(payload);
    },
    on(topic, handler) {
      handlers.set(topic, [...(handlers.get(topic) ?? []), handler]);
      return () => {};
    },
  };
  const fromPlugin = (topic: string, payload: unknown) => handlers.get(topic)?.forEach((handler) => handler(payload));
  return { bridge, sent, answers, fromPlugin };
}

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

function setup(heartbeatMs = 60_000) {
  const fake = fakeBridge();
  fake.answers.set(TOPICS.ping, () => ({ instance: "one" }));
  const plugin = pluginBridge(fake.bridge, { heartbeatMs });
  stops.push(() => plugin.stop());
  return { ...fake, plugin };
}

describe("pluginBridge", () => {
  test("a port's messages reach the plugin in chunks that join back, and the plugin's reach the port", () => {
    const { plugin, sent, fromPlugin } = setup();
    const port = plugin.connect();
    const got: unknown[] = [];
    port.onMessage.addListener((message) => got.push(message));
    const open = sent.find((s) => s.topic === TOPICS.open)!.payload as { channel: string };
    const big = { type: "prompt", text: "😀é".repeat(300_000) };
    port.postMessage(big);
    const frames = sent.filter((s) => s.topic === TOPICS.data).map((s) => s.payload as DataFrame);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.every((f) => f.channel === open.channel && JSON.stringify(f).length < 1024 * 1024 / 3)).toBe(true);
    expect(frames.map((f) => f.last)).toEqual([...frames.slice(1).map(() => false), true]);
    expect(JSON.parse(frames.map((f) => f.data).join(""))).toEqual(big);
    fromPlugin(TOPICS.message, { channel: open.channel, message: { type: "ready" } });
    fromPlugin(TOPICS.message, { channel: "someone-else", message: { type: "fatal" } });
    expect(got).toEqual([{ type: "ready" }]);
  });

  test("a bridge the plugin closed disconnects its port with the plugin's reason", () => {
    const { plugin, sent, fromPlugin } = setup();
    const port = plugin.connect();
    let disconnected = 0;
    port.onDisconnect.addListener(() => disconnected++);
    const { channel } = sent[0].payload as { channel: string };
    fromPlugin(TOPICS.closed, { channel, error: "pi not found" });
    expect(disconnected).toBe(1);
    expect(port.lastError).toBe("pi not found");
  });

  test("disconnecting a port stops its bridge, without reporting its own disconnect", () => {
    const { plugin, sent } = setup();
    const port = plugin.connect();
    let disconnected = 0;
    port.onDisconnect.addListener(() => disconnected++);
    port.disconnect();
    expect(sent.at(-1)).toEqual({ topic: TOPICS.close, payload: { channel: (sent[0].payload as { channel: string }).channel } });
    expect(disconnected).toBe(0);
  });

  test("keeps the worker alive while a port is open, and closes ports when the plugin is gone or restarted", async () => {
    const { plugin, answers } = setup(5);
    const first = plugin.connect();
    const told: unknown[] = [];
    first.onMessage.addListener((message) => told.push(message));
    let firstGone = "";
    first.onDisconnect.addListener(() => (firstGone = first.lastError ?? "?"));
    await Bun.sleep(30);
    expect(firstGone).toBe("");
    answers.set(TOPICS.ping, () => ({ instance: "two" }));
    await Bun.sleep(30);
    expect(firstGone).toContain("restarted");
    // The chat says why, as for a bridge's own fatal error.
    expect(told).toEqual([{ type: "fatal", message: firstGone }]);

    const second = plugin.connect();
    let secondGone = "";
    second.onDisconnect.addListener(() => (secondGone = second.lastError ?? "?"));
    answers.delete(TOPICS.ping);
    await Bun.sleep(30);
    expect(secondGone).toContain("disconnected");
  });

  test("keeps durable values in the plugin's storage", async () => {
    const { plugin, answers } = setup();
    const stored = new Map<string, unknown>();
    answers.set(TOPICS.set, ({ key, value }) => void stored.set(key, value));
    answers.set(TOPICS.get, ({ key }) => ({ value: stored.get(key) }));
    await plugin.storage.set("settings", { piPath: "/bin/pi" });
    expect(await plugin.storage.get("settings")).toEqual({ piPath: "/bin/pi" });
    expect(await plugin.storage.get("missing")).toBeUndefined();
    // A write the plugin couldn't keep isn't taken as kept.
    answers.set(TOPICS.set, () => ({ error: "disk full" }));
    await expect(plugin.storage.set("settings", {})).rejects.toThrow("disk full");
  });
});
