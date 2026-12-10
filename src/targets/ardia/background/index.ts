// Ardia's service worker. Ardi's Ardia plugin bundles this extension and
// runs its bridges; pi drives Ardia itself, so the extension serves no
// browser requests.
import { startBackground } from "../../../background";
import type { BridgePort } from "../../../background/target";
import { pluginBridge, type PluginBridge } from "./plugin";

const bridge = (globalThis as { ardiaPluginBridge?: PluginBridge }).ardiaPluginBridge;

// Loaded on its own (unpacked), the extension has no plugin to run pi.
const MISSING = "Ardi needs its Ardia plugin: install it and turn it on in Settings › Plugins.";
const missing = (): BridgePort => {
  const messages: ((message: unknown) => void)[] = [];
  const disconnects: (() => void)[] = [];
  setTimeout(() => {
    messages.forEach((listener) => listener({ type: "fatal", message: MISSING }));
    disconnects.forEach((listener) => listener());
  });
  return {
    lastError: MISSING,
    postMessage() {},
    disconnect() {},
    onMessage: { addListener: (listener) => void messages.push(listener) },
    onDisconnect: { addListener: (listener) => void disconnects.push(listener) },
  };
};

const plugin = bridge && pluginBridge(bridge);
startBackground({ connectBridge: plugin ? plugin.connect : missing, storage: plugin?.storage, narrowsTabs: true });
