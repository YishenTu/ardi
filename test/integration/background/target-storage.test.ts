// A target with its own storage (Ardia's plugin, which outlives the
// extension's): what Ardi must keep goes there, and nothing of it to the
// browser's storage, which Ardia deletes along with the extension.
import "../../support/indexeddb";

import { beforeEach, expect, test } from "bun:test";

import { chromeFake, FakePort } from "../../support/chrome";
import * as store from "../../../src/background/store";
import * as schedules from "../../../src/background/schedules";
import { loadSettings } from "../../../src/background/settings";
import { setTarget } from "../../../src/background/target";
import type { PanelUpdate } from "../../../src/panel-protocol";

let kept: Map<string, unknown>;
let failReads = 0;

beforeEach(() => {
  kept = new Map();
  failReads = 0;
  setTarget({
    connectBridge: () => chrome.runtime.connectNative("com.ardi.test"),
    storage: {
      async get(key) {
        if (failReads > 0 && failReads--) throw new Error("the plugin bridge disconnected");
        return structuredClone(kept.get(key));
      },
      async set(key, value) {
        kept.set(key, structuredClone(value));
      },
    },
  });
});

const meta = (title: string, at: number) => ({ title, createdAt: at, updatedAt: at });

test("the chat list, settings and jobs live in the target's storage, none in the browser's", async () => {
  const first = await store.addSession(meta("first", 1));
  const second = await store.addSession(meta("second", 2));
  await store.putSession({ ...first, updatedAt: 3 });
  expect((await store.listSessions()).map((s) => s.title)).toEqual(["first", "second"]);
  expect(await store.getSession(second.id)).toEqual(second);

  await store.deleteSession(second.id);
  // Writes that overlap all land, each chat with its own id.
  await Promise.all(["a", "b", "c"].map((title, i) => store.addSession(meta(title, 10 + i))));
  const listed = await store.listSessions();
  expect(listed.map((s) => s.title)).toEqual(["c", "b", "a", "first"]);
  expect(new Set([second.id, ...listed.map((s) => s.id)]).size).toBe(5);

  kept.set("settings", { piPath: "/opt/pi" });
  expect((await loadSettings()).piPath).toBe("/opt/pi");
  await schedules.saveJob({ title: "Digest", prompt: "summarize", when: { kind: "daily", time: "09:00" } });
  expect((await schedules.scheduledJobs()).map((job) => job.title)).toEqual(["Digest"]);

  expect([...kept.keys()].sort()).toEqual(["scheduled", "sessions", "settings"]);
  expect([...chromeFake.storage.keys()]).toEqual([]);
});

test("a panel that opens before the target's storage answers gets the chat once it does", async () => {
  const pi = await import(`../../../src/background/pi-session.ts?storage=${Date.now()}`);
  const chat = await store.addSession(meta("kept", 1));
  kept.set("currentChat", chat.id);
  failReads = 1;
  const early = new FakePort("panel");
  await expect(pi.attachPanel(early.port)).rejects.toThrow("disconnected");

  const panel = new FakePort("panel");
  await pi.attachPanel(panel.port);
  const replay = (panel.sent as PanelUpdate[]).findLast((u) => u.kind === "replay") as Extract<PanelUpdate, { kind: "replay" }>;
  expect(replay.session.id).toBe(chat.id);
});
