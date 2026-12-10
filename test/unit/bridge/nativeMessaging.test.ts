import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { PassThrough } from "node:stream";

import { onExtensionMessage, sendToExtension } from "../../../src/bridge/nativeMessaging";
import { BRIDGE_FRAMING_ENV, type BridgeEvent } from "../../../src/bridge/protocol";
import { joinParts, type Part } from "../../../src/parts";

// Chrome's limit for one host -> extension message.
const CHROME_MAX_BYTES = 1024 * 1024;

let frames: Buffer[];
let writeSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  frames = [];
  writeSpy = spyOn(process.stdout, "write").mockImplementation((data: Buffer | string) => {
    frames.push(Buffer.from(data));
    return true;
  });
});

afterEach(() => writeSpy.mockRestore());

// What the extension sees: each frame's JSON, after the 4-byte length.
function messages(): (BridgeEvent | Part)[] {
  return frames.map((frame) => {
    expect(frame.readUInt32LE(0)).toBe(frame.length - 4);
    return JSON.parse(frame.subarray(4).toString("utf8"));
  });
}

function received(): BridgeEvent[] {
  const events: BridgeEvent[] = [];
  const listen = joinParts<BridgeEvent>((event) => events.push(event));
  for (const message of messages()) listen(message);
  return events;
}

describe("sendToExtension", () => {
  test("sends a small event as one length-prefixed message", () => {
    const event: BridgeEvent = { type: "fatal", message: "pi exited" };
    sendToExtension(event);
    expect(messages()).toEqual([event]);
  });

  test("splits an event over Chrome's 1 MB limit into parts that join back", () => {
    const event: BridgeEvent = { type: "fatal", message: "é漢x😀\n\"".repeat(400_000) };
    sendToExtension(event);
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) expect(frame.length).toBeLessThan(CHROME_MAX_BYTES);
    expect(received()).toEqual([event]);
  });

  // Joining parts here would repair a split pair either way, but Chrome's own
  // JSON parser doesn't accept the lone surrogate a split part would carry.
  test("never ends a part in the middle of an emoji", () => {
    // Offsets the emoji so a plain fixed-size cut would land inside one.
    for (const pad of ["", "a", "ab", "abc"]) {
      frames = [];
      sendToExtension({ type: "fatal", message: pad + "😀".repeat(300_000) });
      for (const message of messages()) {
        if (message.type !== "part") continue;
        const last = message.data.charCodeAt(message.data.length - 1);
        expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      }
    }
  });

  test("keeps events in order when big and small ones mix", () => {
    const big: BridgeEvent = { type: "fatal", message: "x".repeat(600_000) };
    const small: BridgeEvent = { type: "chunk", chunk: { type: "text", content: "hi" } };
    sendToExtension(small);
    sendToExtension(big);
    sendToExtension(small);
    expect(received()).toEqual([small, big, small]);
  });
});

// Ardia's plugin runs the bridge and reads its output as text, which a
// binary length prefix doesn't survive, so it asks for one message per line.
describe("line framing (ARDI_BRIDGE_FRAMING=lines)", () => {
  beforeEach(() => void (process.env[BRIDGE_FRAMING_ENV] = "lines"));
  afterEach(() => void delete process.env[BRIDGE_FRAMING_ENV]);

  test("sends each message as one line of JSON, big events in parts", () => {
    const small: BridgeEvent = { type: "chunk", chunk: { type: "text", content: "two\nlines" } };
    const big: BridgeEvent = { type: "fatal", message: "é漢😀".repeat(200_000) };
    sendToExtension(small);
    sendToExtension(big);
    const text = Buffer.concat(frames).toString("utf8");
    expect(text.endsWith("\n")).toBe(true);
    const lines = text.slice(0, -1).split("\n");
    expect(lines.length).toBeGreaterThan(2);
    const events: BridgeEvent[] = [];
    const listen = joinParts<BridgeEvent>((event) => events.push(event));
    for (const line of lines) listen(JSON.parse(line));
    expect(events).toEqual([small, big]);
  });

  test("reads one message per line, however the input is cut", async () => {
    const input = new PassThrough();
    const got: unknown[] = [];
    let ended = false;
    onExtensionMessage((message) => got.push(message), () => void (ended = true), input);
    const bytes = Buffer.from(`${JSON.stringify({ type: "prompt", text: "héllo 😀" })}\n${JSON.stringify({ type: "abort" })}\n`, "utf8");
    // Byte by byte, so lines and characters are split across reads.
    for (const byte of bytes) input.write(Buffer.from([byte]));
    input.end();
    await new Promise((resolve) => setImmediate(resolve));
    expect(got).toEqual([{ type: "prompt", text: "héllo 😀" }, { type: "abort" }]);
    expect(ended).toBe(true);
  });
});
