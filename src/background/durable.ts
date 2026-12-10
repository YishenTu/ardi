import { target, type KeyValueStorage } from "./target";

// The target's storage for what must outlast the extension, or
// chrome.storage.local when the target has none.
const chromeLocal: KeyValueStorage = {
  get: async (key) => (await chrome.storage.local.get(key))[key],
  set: (key, value) => chrome.storage.local.set({ [key]: value }),
};

export function durable(): KeyValueStorage {
  return target().storage ?? chromeLocal;
}
