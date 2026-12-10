// Messages between Ardia's extension (its background) and Ardi's plugin,
// over Ardia's private plugin bridge (`ardiaPluginBridge` in the extension,
// `ardia/extensions` in the plugin). The plugin runs a bridge for each
// channel, as Chrome runs a native host for each connectNative port.

export const TOPICS = {
  // Extension -> plugin.
  open: "ardi.open", // { channel }: start a bridge.
  data: "ardi.data", // DataFrame: a message for the bridge, in chunks.
  close: "ardi.close", // { channel }: stop that bridge.
  ping: "ardi.ping", // request -> { instance }: keeps the worker alive.
  get: "ardi.storage.get", // request { key } -> { value }
  set: "ardi.storage.set", // request { key, value } -> null
  // Plugin -> extension.
  message: "ardi.message", // { channel, message }: one bridge message.
  closed: "ardi.closed", // { channel, error? }: the bridge is gone.
} as const;

// One message's JSON, split so each frame stays under the plugin bridge's
// 1 MB; the plugin joins a channel's chunks until `last`.
export type DataFrame = { channel: string; data: string; last: boolean };
export type MessageFrame = { channel: string; message: unknown };
export type ClosedFrame = { channel: string; error?: string };

// Characters per chunk. A UTF-16 code unit is at most 3 UTF-8 bytes.
export const CHUNK_CHARS = 256 * 1024;

// Splits `text` into chunks of at most `size` characters, never between the
// two halves of a surrogate pair.
export function chunks(text: string, size = CHUNK_CHARS): string[] {
  const out: string[] = [];
  for (let start = 0; start < text.length || !out.length; ) {
    let end = Math.min(start + size, text.length);
    const code = text.charCodeAt(end - 1);
    if (end < text.length && code >= 0xd800 && code <= 0xdbff) end--;
    out.push(text.slice(start, end));
    start = end;
  }
  return out;
}
