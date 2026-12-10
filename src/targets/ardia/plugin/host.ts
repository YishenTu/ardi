// Ardi's Ardia plugin: runs a bridge for each channel the bundled extension
// opens, as Chrome runs a native host for each connectNative port, and keeps
// the extension's durable data (Ardia wipes the extension's own storage when
// the plugin is turned off).
//
// The bridge speaks JSON lines here: `ardia/process` streams its output as
// text, which a binary length prefix wouldn't survive.
import { LineBuffer } from "../../../bridge/runtime/LineBuffer";
import { BRIDGE_FRAMING_ENV } from "../../../bridge/protocol";
import { TOPICS, type DataFrame } from "../protocol";

type On<T> = { on(handler: (event: T) => void): unknown };

// The parts of `ardia/extensions`, `ardia/process` and `ardia/storage` used.
export interface Ardia {
  extensions: {
    message: On<{ client: number; topic: string; payload: any; requestId: number | null }>;
    disconnected: On<{ client: number }>;
    // Throws when the extension isn't keeping up (or is gone).
    send(client: number, topic: string, payload: unknown): void;
    reply(client: number, requestId: number, payload: unknown): void;
  };
  process: {
    spawn(command: string, args: string[], options: { cwd?: string; env?: Record<string, string> }): Promise<{ id: number; pid: number }>;
    write(id: number, data: string): Promise<void>;
    closeStdin(id: number): boolean;
    kill(id: number, signal: "term" | "kill"): Promise<void>;
    output: On<{ id: number; stream: "stdout" | "stderr"; data: string }>;
    exit: On<{ id: number; code: number | null; signal: number | null }>;
  };
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> };
}

export type Launch = { command: string; args: string[] };

const NOT_INSTALLED = "Ardi's bridge isn't installed. Run Ardi's installer (node install-host.mjs ardia), then try again.";
// What a shell exits with when it can't find the command.
const NOT_FOUND = 127;
const STDERR_KEEP = 4000;

type Bridge = {
  client: number;
  channel: string;
  id?: number;
  partial: string[];
  pending: string[]; // Lines written once the process starts.
  writing: Promise<void>;
  stdout: LineBuffer;
  stderr: string;
  reported: boolean;
  closing: boolean;
};

type Output = { stream: "stdout" | "stderr"; data: string } | { exit: number | null };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function startHost(ardia: Ardia, launch: Launch, { retryMs = 50, killAfterMs = 5000 } = {}) {
  const { extensions, process, storage } = ardia;
  // Tells a restarted plugin from the one the extension knew.
  const instance = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const bridges = new Map<string, Bridge>(); // By channel.
  const running = new Map<number, Bridge>(); // By process id, until it exits.
  // Output from a process whose spawn hasn't resolved yet.
  const early = new Map<number, Output[]>();

  // Messages for each connected extension client, sent in order; what it
  // refuses is sent again shortly.
  const queues = new Map<number, { topic: string; payload: unknown }[]>();
  const flush = (client: number) => {
    const queue = queues.get(client);
    while (queue?.length) {
      try {
        extensions.send(client, queue[0].topic, queue[0].payload);
      } catch {
        return void setTimeout(() => queues.get(client) === queue && flush(client), retryMs);
      }
      queue.shift();
    }
  };
  const send = (client: number, topic: string, payload: unknown) => {
    const queue = queues.get(client);
    if (!queue) return; // Disconnected.
    queue.push({ topic, payload });
    if (queue.length === 1) flush(client);
  };

  // A bridge that ended, unless the extension closed it: the extension is
  // told why, unless the bridge already told it.
  const ended = (bridge: Bridge, error: string) => {
    bridges.delete(bridge.channel);
    if (bridge.closing) return;
    if (!bridge.reported) send(bridge.client, TOPICS.message, { channel: bridge.channel, message: { type: "fatal", message: error } });
    send(bridge.client, TOPICS.closed, { channel: bridge.channel, error });
  };

  const handle = (bridge: Bridge, output: Output) => {
    if ("exit" in output) {
      running.delete(bridge.id!);
      const tail = bridge.stdout.take();
      if (tail) line(bridge, tail);
      if (output.exit === 0) bridge.reported = true;
      if (output.exit === NOT_FOUND) return ended(bridge, NOT_INSTALLED);
      return ended(bridge, [`Ardi's bridge stopped (${output.exit ?? "killed"}).`, bridge.stderr.trim()].filter(Boolean).join("\n"));
    }
    if (output.stream === "stderr") {
      console.warn(`ardi bridge ${bridge.channel}:`, output.data);
      bridge.stderr = (bridge.stderr + output.data).slice(-STDERR_KEEP);
      return;
    }
    bridge.stdout.push(output.data, (text) => line(bridge, text));
  };
  const line = (bridge: Bridge, text: string) => {
    if (!text.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      console.warn("ardi bridge wrote a line that isn't JSON:", text.slice(0, 200));
      return;
    }
    if ((parsed as { type?: string }).type === "fatal") bridge.reported = true;
    if (!bridge.closing) send(bridge.client, TOPICS.message, { channel: bridge.channel, message: parsed });
  };
  const write = (bridge: Bridge, text: string) => {
    const id = bridge.id;
    if (id === undefined) return void bridge.pending.push(text);
    bridge.writing = bridge.writing.then(() => process.write(id, text)).catch((error) => console.warn("ardi bridge write failed:", message(error)));
  };
  // As Chrome stops a native host: its input ends, and it's killed if it
  // hasn't exited soon after.
  const stop = (bridge: Bridge) => {
    bridge.closing = true;
    bridges.delete(bridge.channel);
    if (bridge.id === undefined) return; // Stopped once it starts.
    const id = bridge.id;
    // After what's still being written.
    void bridge.writing.then(() => process.closeStdin(id));
    setTimeout(() => running.get(id) === bridge && void process.kill(id, "kill").catch(() => {}), killAfterMs);
  };

  const open = (client: number, channel: string) => {
    const bridge: Bridge = { client, channel, partial: [], pending: [], writing: Promise.resolve(), stdout: new LineBuffer(), stderr: "", reported: false, closing: false };
    bridges.set(channel, bridge);
    process.spawn(launch.command, launch.args, { env: { [BRIDGE_FRAMING_ENV]: "lines" } }).then(
      ({ id }) => {
        bridge.id = id;
        running.set(id, bridge);
        for (const text of bridge.pending.splice(0)) write(bridge, text);
        if (bridge.closing) stop(bridge);
        const seen = early.get(id) ?? [];
        early.delete(id);
        for (const output of seen) if (running.get(id) === bridge) handle(bridge, output);
      },
      (error) => ended(bridge, `Ardi's bridge couldn't start: ${message(error)}`),
    );
  };

  const routed = (id: number, output: Output) => {
    const bridge = running.get(id);
    if (bridge) return handle(bridge, output);
    const seen = early.get(id) ?? [];
    seen.push(output);
    early.set(id, seen);
  };
  process.output.on(({ id, stream, data }) => routed(id, { stream, data }));
  process.exit.on(({ id, code }) => routed(id, { exit: code }));

  extensions.message.on(({ client, topic, payload, requestId }) => {
    if (!queues.has(client)) queues.set(client, []);
    const answer = (work: () => Promise<unknown>) => {
      if (requestId === null) return;
      work().then(
        (value) => extensions.reply(client, requestId, value ?? null),
        (error) => extensions.reply(client, requestId, { error: message(error) }),
      );
    };
    switch (topic) {
      case TOPICS.ping:
        return answer(async () => ({ instance }));
      case TOPICS.get:
        return answer(async () => ({ value: await storage.get(payload.key) }));
      case TOPICS.set:
        return answer(async () => {
          await storage.set(payload.key, payload.value);
        });
      case TOPICS.open:
        return open(client, payload.channel);
    }
    const bridge = bridges.get(payload?.channel);
    if (!bridge || bridge.client !== client) {
      if (topic === TOPICS.data) send(client, TOPICS.closed, { channel: payload?.channel, error: "Ardi's bridge is gone." });
      return;
    }
    if (topic === TOPICS.data) {
      const frame = payload as DataFrame;
      bridge.partial.push(frame.data);
      if (frame.last) write(bridge, `${bridge.partial.splice(0).join("")}\n`);
    } else if (topic === TOPICS.close) {
      stop(bridge);
    }
  });

  extensions.disconnected.on(({ client }) => {
    queues.delete(client);
    for (const bridge of bridges.values()) if (bridge.client === client) stop(bridge);
  });
}
