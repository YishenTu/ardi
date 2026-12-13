// One pi process on one session for its life (each chat has its own bridge).
// Starts pi, proves it resumed the requested session, reads that session's
// history, and turns pi's events into chat chunks. What the user sends goes
// through PiInput, in order with starting pi.

import { existsSync } from "node:fs";
import { resolve } from "node:path";

import type { ImageAttachment, ModelInfo, ModelState, PiCommand, QueueAction, ThinkingLevel } from "../chat";
import { readPiHistory } from "./history/piHistory";
import { PiInput } from "./PiInput";
import { buildPiLaunchSpec, prepareWorkDir, type PiTarget } from "./launch";
import { toModelInfo } from "./models";
import { createPiEventNormalizationState, normalizePiRPCEvent } from "./normalization/piEventNormalization";
import { SCHEDULE_DIALOG, type BridgeEvent, type ScheduleReply } from "./protocol";
import { PiProcess } from "./runtime/PiProcess";
import { PiRPCResponseError, PiRPCTransport } from "./runtime/PiRPCTransport";

type PiState = {
  sessionFile?: string;
  model?: { provider: string; id: string };
  thinkingLevel?: ThinkingLevel;
};

// The part of pi's `get_session_stats` the chat shows.
type PiStats = { contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null } };

// Not started; starting (its launch is the first step in line); pi's
// process; then stopped for good (shut down, or a fatal error), after which
// nothing more is started, sent or reported.
type Phase =
  | { state: "idle" }
  | { state: "starting" }
  | { state: "running"; process: PiProcess; transport: PiRPCTransport }
  | { state: "stopped" };

export class PiSession {
  private phase: Phase = { state: "idle" };
  private models: ModelInfo[] = [];
  private commands: PiCommand[] = [];
  private readonly input: PiInput;

  constructor(
    private readonly target: PiTarget,
    private readonly send: (event: BridgeEvent) => void,
    // Called after a fatal error is sent: the bridge can't go on.
    private readonly exit: (code: number) => void = (code) => process.exit(code),
  ) {
    this.input = new PiInput(send);
  }

  start(sessionFile: string | undefined, piPath?: string, preferredModel?: ModelState["current"]): void {
    if (this.phase.state !== "idle") return;
    this.phase = { state: "starting" };
    this.preview(sessionFile);
    this.input.exclusive(() => this.launch(sessionFile, piPath, preferredModel)).catch((error: unknown) => this.fail(error));
  }

  // The extension sent a request; counted in `busy` reports.
  received(): void {
    this.input.received();
  }

  prompt(text: string, options: { promptId?: string; images?: ImageAttachment[]; steer?: boolean } = {}): Promise<void> {
    return this.input.prompt(text, options);
  }

  queueAction(action: QueueAction): Promise<void> {
    return this.input.queueAction(action);
  }

  abort(): Promise<void> {
    return this.input.stop();
  }

  // Summarizes the conversation to free up context. Progress (and failure)
  // arrives as compaction events, so it doesn't hold up input meanwhile.
  compact(): Promise<void> {
    return this.input.exclusive(async () => {
      const compacting = this.transport?.request("compact", {}, 10 * 60_000).catch(() => undefined);
      if (compacting) this.input.track(compacting);
    });
  }

  setModel(provider: string, modelId: string): Promise<void> {
    return this.input.exclusive(async () => {
      await this.transport?.request("set_model", { provider, modelId }).catch((error: unknown) => this.notice(error));
      await this.emitModel();
    });
  }

  setThinkingLevel(level: ThinkingLevel): Promise<void> {
    return this.input.exclusive(async () => {
      await this.transport?.request("set_thinking_level", { level }).catch((error: unknown) => this.notice(error));
      await this.emitModel();
    });
  }

  // The extension's answer to a `schedule_request`, back to pi's tool.
  scheduleReply({ id, result, error }: ScheduleReply): void {
    this.transport?.send({ type: "extension_ui_response", id, value: JSON.stringify(error === undefined ? { result } : { error }) });
  }

  shutdown(): Promise<void> {
    const { phase } = this;
    this.phase = { state: "stopped" };
    return phase.state === "running" ? phase.process.shutdown() : Promise.resolve();
  }

  private get transport(): PiRPCTransport | undefined {
    return this.phase.state === "running" ? this.phase.transport : undefined;
  }

  // Sends a saved session's history straight from its file, without waiting
  // for pi; `ready` brings it again once pi is on the session.
  private preview(sessionFile: string | undefined): void {
    const file = saved(sessionFile);
    if (!file) return;
    readPiHistory(file).then(
      (history) => this.send({ type: "history", sessionFile: file, history }),
      () => undefined,
    );
  }

  private async launch(sessionFile?: string, piPath?: string, preferredModel?: ModelState["current"]): Promise<void> {
    // Shut down before its turn came.
    if (this.phase.state !== "starting") return;
    prepareWorkDir();
    const resumeFile = saved(sessionFile);
    const proc = new PiProcess(buildPiLaunchSpec(this.target, resumeFile, piPath));
    const normalization = createPiEventNormalizationState();
    const transport = new PiRPCTransport({ input: proc.stdout, output: proc.stdin }, (event) => {
      if (this.forwardSchedule(event)) return;
      this.input.observe(event, () => {
        for (const chunk of normalizePiRPCEvent(event, normalization)) this.send({ type: "chunk", chunk });
      });
      // A reply or a compaction changes how full the context window is.
      if (event.type === "agent_end" || event.type === "compaction_end") void this.emitModel();
    });
    proc.onClose((error) => this.fail(error ?? new Error("pi exited"), proc.stderrSnapshot));
    this.phase = { state: "running", process: proc, transport };

    const { models } = await transport.request<{ models: Parameters<typeof toModelInfo>[0] }>("get_available_models");
    this.models = toModelInfo(models);
    if (!resumeFile && preferredModel && this.models.some((m) => m.provider === preferredModel.provider && m.id === preferredModel.id)) {
      const { provider, id: modelId } = preferredModel;
      try {
        await transport.request("set_model", { provider, modelId });
      } catch (error) {
        // A rejected model leaves pi on its default. A broken connection
        // fails startup just like any other request during launch.
        if (!(error instanceof PiRPCResponseError)) throw error;
        this.notice(error);
      }
    }
    const { commands } = await transport.request<{ commands: PiCommand[] }>("get_commands");
    this.commands = commands.map(({ name, description }) => ({ name, description }));
    await this.reportSession(resumeFile);
    this.input.connect(transport);
  }

  // A check_back or schedule_job request (see SCHEDULE_DIALOG) goes to the extension.
  private forwardSchedule(event: Record<string, unknown>): boolean {
    if (event.type !== "extension_ui_request" || event.method !== "editor" || event.title !== SCHEDULE_DIALOG) return false;
    const id = String(event.id);
    try {
      this.send({ type: "schedule_request", id, request: JSON.parse(String(event.prefill)) });
    } catch {
      this.scheduleReply({ type: "schedule_reply", id, error: "Invalid schedule request" });
    }
    return true;
  }

  // Proves pi is on the requested session, then reports it with its history.
  private async reportSession(resumeFile?: string): Promise<void> {
    const state = await this.transport!.request<PiState>("get_state");
    if (resumeFile && (!state.sessionFile || resolve(state.sessionFile) !== resolve(resumeFile))) {
      throw new Error(`pi opened ${state.sessionFile ?? "no session file"} instead of ${resumeFile}`);
    }
    const history = state.sessionFile && existsSync(state.sessionFile) ? await readPiHistory(state.sessionFile) : [];
    this.send({ type: "ready", sessionFile: state.sessionFile, history, model: this.modelState(state, await this.context()), commands: this.commands });
  }

  // Reads back what pi settled on: setting a model can also change the
  // thinking level, and the context window with it.
  private async emitModel(): Promise<void> {
    const [state, context] = await Promise.all([this.transport?.request<PiState>("get_state").catch(() => undefined), this.context()]);
    if (state) this.send({ type: "model", model: this.modelState(state, context) });
  }

  private async context(): Promise<ModelState["context"]> {
    const usage = (await this.transport?.request<PiStats>("get_session_stats").catch(() => undefined))?.contextUsage;
    if (typeof usage?.percent !== "number" || typeof usage.tokens !== "number") return undefined;
    return { percent: usage.percent, tokens: usage.tokens, window: usage.contextWindow };
  }

  private modelState(state: PiState, context: ModelState["context"]): ModelState {
    const current = state.model && { provider: state.model.provider, id: state.model.id };
    return { models: this.models, current, thinkingLevel: state.thinkingLevel, ...(context && { context }) };
  }

  private notice(error: unknown): void {
    if (this.phase.state === "stopped") return;
    this.send({ type: "chunk", chunk: { type: "notice", content: errorMessage(error), level: "error" } });
  }

  private fail(error: unknown, stderr?: string): void {
    if (this.phase.state === "stopped") return;
    this.phase = { state: "stopped" };
    this.send({ type: "fatal", message: [errorMessage(error), stderr].filter(Boolean).join("\n") });
    this.exit(1);
  }
}

// pi only saves a session after its first message and exits when asked to
// resume one it never saved, so resume only files that exist.
function saved(sessionFile?: string): string | undefined {
  return sessionFile && existsSync(sessionFile) ? sessionFile : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
