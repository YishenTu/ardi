import type { SessionMeta } from "../panel-protocol";
import { target, type KeyValueStorage } from "./target";

// Ardi's chat list: in the target's storage if it has one, else IndexedDB
// in the service worker. Only metadata: the conversation itself is in pi's
// session file.
//
//   IndexedDB sessions: SessionMeta, keyed by an auto-increment id
const DB_NAME = "ardi";
const DB_VERSION = 3;

let dbPromise: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      // Pre-release: drop older layouts instead of migrating them.
      for (const name of Array.from(d.objectStoreNames)) d.deleteObjectStore(name);
      d.createObjectStore("sessions", { keyPath: "id", autoIncrement: true }).createIndex("updatedAt", "updatedAt");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

function result<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

type Sessions = {
  list(): Promise<SessionMeta[]>;
  get(id: number): Promise<SessionMeta | undefined>;
  put(meta: SessionMeta): Promise<void>;
  add(meta: Omit<SessionMeta, "id">): Promise<SessionMeta>;
  delete(id: number): Promise<void>;
};

const indexedDb: Sessions = {
  async list() {
    const tx = (await db()).transaction("sessions");
    return (await result(tx.objectStore("sessions").index("updatedAt").getAll())) as SessionMeta[];
  },
  async get(id) {
    const tx = (await db()).transaction("sessions");
    return result(tx.objectStore("sessions").get(id));
  },
  async put(meta) {
    const tx = (await db()).transaction("sessions", "readwrite");
    tx.objectStore("sessions").put(meta);
    await done(tx);
  },
  async add(meta) {
    const tx = (await db()).transaction("sessions", "readwrite");
    const id = (await result(tx.objectStore("sessions").add(meta))) as number;
    await done(tx);
    return { ...meta, id };
  },
  async delete(id) {
    const tx = (await db()).transaction("sessions", "readwrite");
    tx.objectStore("sessions").delete(id);
    await done(tx);
  },
};

// The list as one value under one key, with the next id. Changes run one at
// a time, so two can't overwrite each other's.
const KEY = "sessions";
type Stored = { nextId: number; sessions: SessionMeta[] };
let changes: Promise<unknown> = Promise.resolve();

function keyValue(storage: KeyValueStorage): Sessions {
  const read = async (): Promise<Stored> => {
    const stored = (await storage.get(KEY)) as Stored | undefined;
    return stored && Array.isArray(stored.sessions) ? stored : { nextId: 1, sessions: [] };
  };
  const change = <T>(run: (stored: Stored) => [Stored, T]): Promise<T> => {
    const done = changes.then(async () => {
      const [next, value] = run(await read());
      await storage.set(KEY, next);
      return value;
    });
    changes = done.catch(() => undefined);
    return done;
  };
  return {
    list: async () => [...(await read()).sessions].sort((a, b) => a.updatedAt - b.updatedAt),
    get: async (id) => (await read()).sessions.find((meta) => meta.id === id),
    put: (meta) => change((stored) => [{ ...stored, sessions: [...stored.sessions.filter((m) => m.id !== meta.id), meta] }, undefined]),
    add: (meta) => change((stored) => {
      const added = { ...meta, id: stored.nextId };
      return [{ nextId: stored.nextId + 1, sessions: [...stored.sessions, added] }, added];
    }),
    delete: (id) => change((stored) => [{ ...stored, sessions: stored.sessions.filter((m) => m.id !== id) }, undefined]),
  };
}

function sessions(): Sessions {
  const storage = target().storage;
  return storage ? keyValue(storage) : indexedDb;
}

// Newest first.
export async function listSessions(): Promise<SessionMeta[]> {
  return (await sessions().list()).reverse();
}

export function getSession(id: number): Promise<SessionMeta | undefined> {
  return sessions().get(id);
}

export function putSession(meta: SessionMeta): Promise<void> {
  return sessions().put(meta);
}

// Inserts a new session and returns it with its assigned id.
export function addSession(meta: Omit<SessionMeta, "id">): Promise<SessionMeta> {
  return sessions().add(meta);
}

// Removes Ardi's entry only; pi's session file stays.
export function deleteSession(id: number): Promise<void> {
  return sessions().delete(id);
}
