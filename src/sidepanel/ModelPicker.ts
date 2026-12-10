import type { ModelInfo, ModelState, ThinkingLevel } from "../chat";
import { el } from "./dom";

export const LEVEL_NAMES: Record<ThinkingLevel, string> = {
  off: "Off",
  minimal: "Min",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

// The composer button, labelled with the current model and effort, and the
// panel it opens (a popover, via `popovertarget`) for choosing them. Picking
// sends the change to pi; the panel stays open and updates when pi reports back.
// Beside the button, a meter of how full the context window is.
export class ModelPicker {
  private state: ModelState = { models: [] };

  constructor(
    private readonly toggle: HTMLElement,
    private readonly panel: HTMLElement,
    private readonly meter: HTMLElement,
    private readonly on: { setModel: (provider: string, id: string) => void; setThinkingLevel: (level: ThinkingLevel) => void },
  ) {
    // Open above the composer, lined up with its left edge.
    panel.addEventListener("beforetoggle", (e) => {
      if (e.newState !== "open") return;
      const field = toggle.closest(".field")!.getBoundingClientRect();
      panel.style.left = `${field.left}px`;
      panel.style.bottom = `${window.innerHeight - field.top + 6}px`;
    });
    panel.addEventListener("toggle", (e) => {
      if (e.newState === "open") panel.querySelector('.models [aria-checked="true"]')?.scrollIntoView({ block: "nearest" });
    });
  }

  render(state: ModelState) {
    this.state = state;
    const model = this.currentModel();
    const levels = model?.thinkingLevels.some((l) => l !== "off") ? model.thinkingLevels : [];
    this.toggle.hidden = !state.models.length;
    this.toggle.replaceChildren(
      ...(model
        ? [el("span", "model-name", model.name), ...(levels.length ? [el("span", "model-level", ` · ${LEVEL_NAMES[state.thinkingLevel ?? "off"]}`)] : [])]
        : [el("span", "model-name", "Choose a model")]),
    );
    this.renderMeter(state.context);

    this.panel.replaceChildren(el("h2", "", "Model"), this.models());
    if (levels.length) this.panel.append(el("div", "options-sep"), el("h2", "", "Effort"), this.effort(levels));
  }

  // Hidden until the chat has used any of the window (a new chat, or just
  // after a compaction, when pi doesn't know yet).
  private renderMeter(context: ModelState["context"]) {
    const percent = Math.round(context?.percent ?? 0);
    this.meter.hidden = !percent;
    if (!context || !percent) return;
    this.meter.textContent = `${percent}%`;
    this.meter.title = `Context: ${thousands(context.tokens)} of ${thousands(context.window)} tokens`;
    this.meter.dataset.level = percent >= 80 ? "high" : "";
  }

  private currentModel(): ModelInfo | undefined {
    const { current, models } = this.state;
    return models.find((m) => m.provider === current?.provider && m.id === current?.id);
  }

  private models(): HTMLElement {
    const byProvider = new Map<string, ModelInfo[]>();
    for (const m of this.state.models) byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), m]);
    const current = this.state.current;
    const list = el("div", "models");
    for (const [provider, models] of byProvider) {
      if (byProvider.size > 1) list.append(el("h2", "", provider));
      for (const m of models) {
        const isCurrent = m.provider === current?.provider && m.id === current?.id;
        list.append(this.choice(m.name, isCurrent, () => this.on.setModel(m.provider, m.id)));
      }
    }
    return list;
  }

  // Lowest effort first, left to right.
  private effort(levels: ThinkingLevel[]): HTMLElement {
    const row = el("div", "effort");
    row.setAttribute("role", "radiogroup");
    row.setAttribute("aria-label", "Effort");
    for (const level of levels) {
      row.append(this.choice(LEVEL_NAMES[level], level === this.state.thinkingLevel, () => this.on.setThinkingLevel(level)));
    }
    return row;
  }

  private choice(label: string, checked: boolean, pick: () => void): HTMLButtonElement {
    const button = el("button", "", label);
    button.type = "button";
    button.setAttribute("role", "radio");
    button.setAttribute("aria-checked", String(checked));
    button.addEventListener("click", () => {
      if (!checked) pick();
    });
    return button;
  }
}

function thousands(tokens: number): string {
  if (tokens >= 1e6) return `${Number((tokens / 1e6).toFixed(1))}M`;
  return tokens < 1000 ? String(tokens) : `${Math.round(tokens / 1000)}k`;
}
