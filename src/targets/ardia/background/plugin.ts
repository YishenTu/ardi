// Bridges and storage through Ardi's Ardia plugin, which bundles this
// extension. Each port is a channel to a bridge the plugin runs, as a
// connectNative port is to a native host Chrome runs.
//
// Ardia stops the worker 30 s after the last message on the plugin bridge,
// and nothing the plugin sends wakes it, so while a port is open a heartbeat
// keeps it alive. The heartbeat also notices the plugin going away or
// restarting (its bridges with it) and closes every port.
import type { BridgePort, KeyValueStorage } from "../../../background/target";
import { chunks, TOPICS, type ClosedFrame, type MessageFrame } from "../protocol";

// What Ardia gives the extension's worker as `globalThis.ardiaPluginBridge`.
export interface PluginBridge {
  send(topic: string, payload: unknown): boolean;
  request(topic: string, payload: unknown): Promise<unknown>;
  on(topic: string, handler: (payload: any) => void): () => void;
}

const HEARTBEAT_MS = 20_000;

// `report`: the chat shows why, as it shows a bridge's own `fatal` report;
// a bridge the plugin closed has already sent its own.
type Port = BridgePort & { deliver(message: unknown): void; close(error: string, report?: boolean): void };

export function pluginBridge(bridge: PluginBridge, { heartbeatMs = HEARTBEAT_MS } = {}) {
  const ports = new Map<string, Port>();
  let instance: string | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  bridge.on(TOPICS.message, ({ channel, message }: MessageFrame) => ports.get(channel)?.deliver(message));
  bridge.on(TOPICS.closed, ({ channel, error }: ClosedFrame) => ports.get(channel)?.close(error ?? "The bridge closed"));

  const closeAll = (error: string) => {
    for (const port of ports.values()) port.close(error, true);
  };
  const beat = () => {
    bridge.request(TOPICS.ping, null).then(
      (answer) => {
        const now = (answer as { instance?: string } | null)?.instance;
        if (instance && now !== instance) closeAll("Ardi's plugin restarted.");
        instance = now;
      },
      (error: unknown) => closeAll(`Ardi's plugin can't be reached (${error instanceof Error ? error.message : String(error)}). Is it turned on in Settings › Plugins?`),
    );
  };
  const watch = () => {
    if (ports.size && !timer) {
      beat();
      timer = setInterval(beat, heartbeatMs);
    } else if (!ports.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  function connect(): BridgePort {
    const channel = crypto.randomUUID();
    const messages: ((message: unknown) => void)[] = [];
    const disconnects: (() => void)[] = [];
    let open = true;
    const forget = () => {
      open = false;
      ports.delete(channel);
      watch();
    };
    const port: Port = {
      postMessage(message) {
        if (!open) return;
        const parts = chunks(JSON.stringify(message));
        parts.forEach((data, index) => {
          if (open && !bridge.send(TOPICS.data, { channel, data, last: index === parts.length - 1 })) port.close("Ardi's plugin isn't keeping up.", true);
        });
      },
      disconnect() {
        if (!open) return;
        forget();
        bridge.send(TOPICS.close, { channel });
      },
      onMessage: { addListener: (listener) => void messages.push(listener) },
      onDisconnect: { addListener: (listener) => void disconnects.push(listener) },
      deliver(message) {
        for (const listener of messages) listener(message);
      },
      close(error, report = false) {
        if (!open) return;
        if (report) port.deliver({ type: "fatal", message: error });
        forget();
        port.lastError = error;
        for (const listener of disconnects) listener();
      },
    };
    ports.set(channel, port);
    if (!bridge.send(TOPICS.open, { channel })) queueMicrotask(() => port.close("Ardi's plugin can't be reached.", true));
    watch();
    return port;
  }

  // The plugin answers `{ error }` when its storage fails.
  const ask = async (topic: string, payload: unknown) => {
    const answer = (await bridge.request(topic, payload)) as { value?: unknown; error?: string } | null;
    if (answer?.error) throw new Error(answer.error);
    return answer;
  };
  const storage: KeyValueStorage = {
    get: async (key) => (await ask(TOPICS.get, { key }))?.value,
    set: async (key, value) => void (await ask(TOPICS.set, { key, value })),
  };

  return {
    connect,
    storage,
    stop() {
      closeAll("Stopped.");
      watch();
    },
  };
}
