import type { BrowserRelayEvent, BrowserReply } from "../bridge/protocol";

// Browser control a target performs in the extension for one native
// connection, answering the bridge's relay requests.
export interface BrowserLink {
  receive(event: BrowserRelayEvent): void;
  // Called when the user sends a prompt; the returned callback runs only if
  // pi starts a new run for it.
  preparePrompt(): () => void;
  // The user pressed Stop.
  cancel(): void;
  dispose(): Promise<void>;
}

// A connection to a bridge: what the background uses of the port
// chrome.runtime.connectNative gives. A bridge that isn't a native host may
// say why it closed in `lastError`, where a native port leaves it in
// chrome.runtime.lastError.
export interface BridgePort {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
  lastError?: string;
}

// Where the background keeps what must outlast the extension: the chat
// list, settings, jobs and the open chat. Values are JSON.
export interface KeyValueStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

// What the shared background needs from its browser target. The target's
// background entry sets it before anything else runs.
export interface BackgroundTarget {
  // Starts a bridge: one per chat, and one for each one-off question.
  connectBridge(): BridgePort;
  // Without it, chrome.storage.local and IndexedDB, which go with the
  // extension when it's uninstalled.
  storage?: KeyValueStorage;
  // The browser shows the extension tabs the user can't mean (Ardia: other
  // profiles' and unloaded ones), so the @ menu asks the bridge which to list.
  narrowsTabs?: boolean;
  connectBrowser?(reply: (reply: BrowserReply) => void): BrowserLink;
}

let current: BackgroundTarget | undefined;

export function setTarget(target: BackgroundTarget): void {
  current = target;
}

export function target(): BackgroundTarget {
  if (!current) throw new Error("The background's browser target is not set");
  return current;
}
