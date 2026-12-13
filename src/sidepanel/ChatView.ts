import DOMPurify from "dompurify";
import { marked } from "marked";
import type { ChatChunk, ChatMessage, ImageAttachment, NoticeLevel, ToolCall } from "../chat";
import { splitMentions, type TabMention } from "../mention";
import { parseRunMessage } from "../schedule";
import { el, imageUrl, opensTab, step, tabChip } from "./dom";
import { openLightbox } from "./lightbox";
import { toolCard, updateToolCard, type ToolState } from "./ToolCard";

// Links in answers open in a new tab instead of navigating the panel.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noreferrer");
  }
});

// Answers can quote page content, so the HTML is always sanitized.
// An answer's HTML, sanitized. Each table sits in a box of its own that
// scrolls sideways when the table is wider than the panel.
function markdown(text: string): DocumentFragment {
  const html = DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true }), { RETURN_DOM_FRAGMENT: true });
  for (const table of html.querySelectorAll("table")) {
    const scroll = el("div", "table-scroll");
    table.replaceWith(scroll);
    scroll.append(table);
  }
  return html;
}

// Renders the conversation: history messages from pi's session file, then
// live chunks. A run renders as one assistant message, like history does.
export class ChatView {
  // The streaming run, null between runs: its reply message (the latest
  // part, if a user message split it), the "Working…" line at the bottom of
  // that message and its clock, when the run started and the output tokens
  // reported so far.
  private run: { msg: HTMLElement; working: HTMLElement; timer: number; start: number; tokens: number } | null = null;
  // The most recent live prompt limits how far we follow its reply.
  private prompt: HTMLElement | null = null;
  // Text or thinking block the next delta of the same kind appends to.
  private tail: { type: "text" | "thinking"; el: HTMLElement; raw: string } | null = null;
  // Tool calls of the live run, which later tool chunks update. History's
  // and earlier runs' are finished, so they aren't kept.
  private readonly tools = new Map<string, { card: HTMLElement; call: ToolState }>();

  constructor(
    private readonly root: HTMLElement,
    private readonly empty: HTMLElement,
  ) {}

  // A run is on screen ("Working…"): from its run_start to its run_end.
  get running(): boolean {
    return this.run !== null;
  }

  // `loading`: a saved chat whose messages are on their way, so the empty
  // state stays hidden instead of flashing before them.
  clear(loading = false) {
    this.endRun();
    this.prompt = null;
    this.root.replaceChildren(this.empty);
    this.empty.hidden = loading;
    this.tail = null;
    this.tools.clear();
  }

  renderHistory(messages: ChatMessage[], live: ChatChunk[] = []) {
    for (const message of messages) {
      if (message.role === "user") this.addUser(message.content, message.timestamp, message.images);
      else if (message.role === "notice") this.addNotice(message.content, message.level);
      else this.addAssistant(message);
    }
    // Reopening a chat shows the latest output, including any buffered chunks.
    for (const chunk of live) this.renderChunk(chunk);
    this.root.scrollTop = this.root.scrollHeight;
  }

  // During a run (pi took a queued message), the reply splits around it and
  // carries on below.
  addUser(text: string, at: number, images: ImageAttachment[] = []) {
    const { run } = this;
    if (run) this.endTail();
    const scheduled = parseRunMessage(text);
    const entry = this.append(el("div", scheduled ? "entry user scheduled-run" : "entry user"));
    if (images.length) {
      const row = entry.appendChild(el("div", "msg-attachments"));
      for (const image of images) {
        const tile = row.appendChild(el("div", "attachment"));
        const img = tile.appendChild(el("img"));
        img.src = imageUrl(image);
        img.alt = "";
        tile.title = "View full size";
        tile.addEventListener("click", () => openLightbox(img.src));
      }
    }
    if (scheduled) {
      // Sent by a check-back or a job, not typed by the user: a card, like a tool call's.
      const card = entry.appendChild(step("scheduled", scheduled.kind === "job" ? "Scheduled job" : "Check-back"));
      card.querySelector(".glyph")!.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" /><path d="M8 5v3l2 1.5" /></svg>';
      card.querySelector(".step-arg")!.textContent = scheduled.kind === "job" ? scheduled.title : scheduled.note;
      card.querySelector(".step-body")!.textContent = scheduled.kind === "job" ? scheduled.prompt : scheduled.note;
    } else if (text.trim()) {
      // An image-only message reaches pi with a space for text.
      const msg = entry.appendChild(el("div", "msg user"));
      for (const part of splitMentions(text)) msg.append(typeof part === "string" ? part : mentionLink(part));
    }
    entry.append(footer({ copy: () => text, at }));
    if (!run) return entry;
    const before = run.msg;
    run.msg = this.append(el("div", "msg assistant"));
    run.msg.append(run.working);
    if (!before.childElementCount) before.remove();
    return entry;
  }

  addNotice(text: string, level: NoticeLevel) {
    this.append(el("div", `msg notice ${level}`, text));
  }

  applyChunk(chunk: ChatChunk) {
    const { root } = this;
    // Check before rendering: a single chunk can grow the reply by a whole screen.
    const follow = chunk.type === "user" || root.scrollHeight - root.clientHeight - root.scrollTop <= 1;
    this.renderChunk(chunk);
    if (!follow) return;

    // Keep the same top padding as the first message. The browser clamps
    // scrollTop to the bottom until there is enough content below the prompt.
    const first = this.empty.nextElementSibling as HTMLElement;
    const limit = this.prompt ? this.prompt.offsetTop - first.offsetTop : root.scrollHeight;
    if (root.scrollTop < limit) root.scrollTop = limit;
  }

  private renderChunk(chunk: ChatChunk) {
    switch (chunk.type) {
      case "run_start":
        this.endTail();
        this.startRun(chunk.at);
        break;
      case "usage":
        if (this.run) this.run.tokens += chunk.outputTokens;
        break;
      case "run_end": {
        this.endTail();
        this.settleTools();
        const run = this.endRun();
        if (!run) break;
        // A stopped run keeps its message, even empty, for the indicator.
        if (!run.msg.childElementCount && !chunk.interrupted) run.msg.remove();
        else finishRun(run.msg, { completedAt: chunk.at, durationMs: chunk.at - run.start, outputTokens: run.tokens, interrupted: chunk.interrupted });
        break;
      }
      case "text":
      case "thinking":
        this.appendDelta(chunk.type, chunk.content);
        break;
      case "tool_use":
        this.endTail();
        this.add(this.trackTool({ id: chunk.id, name: chunk.name, input: chunk.input, status: "running" }));
        break;
      case "tool_output":
        this.updateTool(chunk.id, (call) => ({ ...call, output: (call.output ?? "") + chunk.content }));
        break;
      case "tool_result":
        this.updateTool(chunk.id, (call) => ({
          ...call,
          status: chunk.isError ? "error" : "completed",
          result: chunk.content,
          details: chunk.details,
        }));
        break;
      case "notice":
        this.addNotice(chunk.content, chunk.level);
        break;
      case "user":
        this.prompt = this.addUser(chunk.text, chunk.at, chunk.images);
        break;
    }
  }

  private addAssistant(message: Extract<ChatMessage, { role: "assistant" }>) {
    const { blocks, toolCalls } = message;
    const msg = this.append(el("div", "msg assistant"));
    for (const block of blocks) {
      if (block.type === "tool_use") {
        const call = toolCalls.find((c) => c.id === block.toolId);
        // A saved call with no result never finished.
        if (call) msg.append(toolCard(call.status === "running" ? { ...call, status: "error" } : call));
      } else if (block.type === "text") {
        msg.append(textBlock(block.content));
      } else {
        msg.append(thinkingBlock(block.content));
      }
    }
    if (msg.childElementCount || message.interrupted) finishRun(msg, message);
  }

  private startRun(start: number) {
    this.endRun();
    const msg = this.append(el("div", "msg assistant"));
    const working = msg.appendChild(el("div", "working"));
    const hint = el("span", "working-hint");
    working.append(el("span", "working-label", "Working…"), hint);
    const tick = () => (hint.textContent = ` (esc to interrupt · ${formatDuration(Math.max(0, Math.floor((Date.now() - start) / 1000)))})`);
    tick();
    this.run = { msg, working, timer: window.setInterval(tick, 1000), start, tokens: 0 };
  }

  // Stops the clock and removes the Working line; returns the run that ended.
  private endRun() {
    const { run } = this;
    if (!run) return null;
    clearInterval(run.timer);
    run.working.remove();
    this.run = null;
    return run;
  }

  // Adds a block to the running reply, above the "Working…" line. pi sends
  // reply content only during a run; anything else gets its own message.
  private add(node: HTMLElement): HTMLElement {
    if (this.run) this.run.msg.insertBefore(node, this.run.working);
    else this.append(el("div", "msg assistant")).append(node);
    return node;
  }

  private appendDelta(type: "text" | "thinking", content: string) {
    if (this.tail?.type !== type) {
      this.endTail();
      const node = type === "text" ? textBlock("") : thinkingBlock("", true);
      this.tail = { type, el: this.add(node), raw: "" };
    }
    this.tail.raw += content;
    if (type === "text") {
      this.tail.el.replaceChildren(markdown(this.tail.raw));
      this.tail.el.dataset.raw = this.tail.raw;
    }
    else this.tail.el.querySelector(".step-body")!.textContent = this.tail.raw;
  }

  // The streaming block is complete once something else follows it.
  private endTail() {
    this.tail?.el.classList.remove("live");
    this.tail = null;
  }

  // A card for `call` that later tool chunks update.
  private trackTool(call: ToolCall): HTMLElement {
    const card = toolCard(call);
    this.tools.set(call.id, { card, call });
    return card;
  }

  // Tools end with their run: one still running then never finished (the
  // bridge went away mid-tool), so it shows as failed rather than spinning.
  private settleTools() {
    for (const [id, tool] of this.tools) if (tool.call.status === "running") this.updateTool(id, (call) => ({ ...call, status: "error" }));
    // Nothing updates them after their run.
    this.tools.clear();
  }

  private updateTool(id: string, change: (call: ToolState) => ToolState) {
    const tool = this.tools.get(id);
    if (!tool) return;
    tool.call = change(tool.call);
    updateToolCard(tool.card, tool.call);
  }

  private append(node: HTMLElement): HTMLElement {
    this.empty.hidden = true;
    this.root.append(node);
    return node;
  }
}

// Claudian's format: "45s", "1m 5s".
function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

type RunStats = { completedAt?: number; durationMs?: number; outputTokens?: number; interrupted?: boolean };

function mentionLink(tab: TabMention): HTMLAnchorElement {
  const link = tabChip("a", tab);
  opensTab(link, tab.url);
  return link;
}

// A finished run: steps fold away and a footer copies the answer.
// A stopped run has no answer: everything folds under "Interrupted".
function finishRun(msg: HTMLElement, stats: RunStats) {
  if (stats.interrupted) {
    foldWork(msg, [el("span", "interrupted", "Interrupted")], true);
    // Also mark where the run stopped, at the end of its steps.
    msg.querySelector(".work-body")?.append(el("div", "interrupted-end", "Interrupted"));
    if (stats.completedAt) msg.append(footer({ at: stats.completedAt }));
    return;
  }
  if (stats.durationMs !== undefined) foldWork(msg, [`Worked for ${formatDuration(Math.round(stats.durationMs / 1000))}`]);
  // The answer is the text left outside the fold.
  const answer = () => [...msg.querySelectorAll<HTMLElement>(":scope > .md")].map((md) => md.dataset.raw ?? md.innerText).join("\n\n");
  const seconds = (stats.durationMs ?? 0) / 1000;
  const rate = stats.outputTokens && seconds > 0 ? { tokens: stats.outputTokens, perSecond: stats.outputTokens / seconds, seconds } : undefined;
  msg.append(footer({ copy: answer, at: stats.completedAt, rate }));
}

const clockFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const COPY_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" /><path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" /></svg>';
const CHECK_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg>';

// The row under a message: copy, then tok/s for replies, then the time.
function footer(opts: { copy?: () => string; at?: number; rate?: { tokens: number; perSecond: number; seconds: number } }): HTMLElement {
  const row = el("div", "msg-footer");
  const { copy: text } = opts;
  if (text) {
    const copy = row.appendChild(el("button", "msg-copy"));
    copy.type = "button";
    copy.title = "Copy";
    copy.innerHTML = COPY_ICON;
    copy.addEventListener("click", () => {
      void navigator.clipboard.writeText(text()).then(() => {
        copy.innerHTML = CHECK_ICON;
        setTimeout(() => (copy.innerHTML = COPY_ICON), 1500);
      });
    });
  }
  if (opts.rate) {
    const rate = row.appendChild(el("span", "msg-rate", `${opts.rate.perSecond.toFixed(1)} tok/s`));
    rate.title = `${opts.rate.tokens.toLocaleString()} tokens · ${formatDuration(Math.round(opts.rate.seconds))}`;
  }
  if (opts.at) {
    const time = row.appendChild(el("time", "msg-time", clockFormat.format(opts.at)));
    time.title = new Date(opts.at).toLocaleString();
  }
  return row;
}

// Once a run ends, its steps (thinking, tools and any text between them) fold
// under `label` above the final answer; with `all`, everything folds.
function foldWork(msg: HTMLElement, label: (Node | string)[], all = false) {
  const children = [...msg.children] as HTMLElement[];
  const end = all ? children.length - 1 : children.findLastIndex((child) => child.classList.contains("step"));
  if (end < 0) {
    const line = el("div", "work");
    line.append(...label);
    msg.prepend(line);
    return;
  }
  const work = el("details", "work");
  work.appendChild(el("summary")).append(...label);
  const body = work.appendChild(el("div", "work-body"));
  body.append(...children.slice(0, end + 1));
  msg.prepend(work);
}

function textBlock(content: string): HTMLElement {
  const node = el("div", "md");
  node.replaceChildren(markdown(content));
  node.dataset.raw = content;
  return node;
}

function thinkingBlock(content: string, live = false): HTMLElement {
  const details = step(`thinking${live ? " live" : ""}`, "Thinking");
  details.querySelector(".step-body")!.textContent = content;
  return details;
}
