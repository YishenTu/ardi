// The Ardia plugin modules Ardi's plugin uses, as Ardia's plugin host
// declares them.
type ArdiaEvent<T> = { on(handler: (event: T) => void): () => void };

declare module "ardia/extensions" {
  export const message: ArdiaEvent<{ client: number; topic: string; payload: unknown; source: "background" | "content" | "main"; requestId: number | null }>;
  export const connected: ArdiaEvent<{ client: number; extension: string }>;
  export const disconnected: ArdiaEvent<{ client: number }>;
  export function send(client: number, topic: string, payload: unknown): void;
  export function reply(client: number, requestId: number, payload: unknown): void;
}

declare module "ardia/process" {
  export function spawn(command: string, args: string[], options: { cwd?: string; env?: Record<string, string>; pty?: boolean }): Promise<{ id: number; pid: number }>;
  export function write(id: number, data: string): Promise<void>;
  export function closeStdin(id: number): boolean;
  export function kill(id: number, signal: "term" | "kill"): Promise<void>;
  export const output: ArdiaEvent<{ id: number; stream: "stdout" | "stderr"; data: string }>;
  export const exit: ArdiaEvent<{ id: number; code: number | null; signal: number | null }>;
}

declare module "ardia/storage" {
  export function get(key: string): Promise<unknown>;
  export function set(key: string, value: unknown): Promise<void>;
}
