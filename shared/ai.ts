import type {
  AiKind,
  AiLabels,
  Issue,
  SourceSettings,
  Widget,
} from "./model.ts";

export const aiKindNames: Record<AiKind, string> = {
  ai: "Все AI",
  sdd: "SDD",
  hgsdlc: "HGSDLC",
};
export const aiKindDescriptions: Record<AiKind, string> = {
  ai: "Любой способ выполнения с AI",
  sdd: "Вручную с AI",
  hgsdlc: "Автономный флоу",
};
export const defaultAiLabels: AiLabels = {
  ai: ["ai-pdlc", "FD_SDD", "FD_HGSDLC"],
  sdd: ["FD_SDD"],
  hgsdlc: ["FD_HGSDLC"],
};

export function isAi(
  issue: Pick<Issue, "labels">,
  labels: AiLabels | string,
  kind: AiKind = "ai",
) {
  const accepted =
    typeof labels === "string" ? (kind === "ai" ? [labels] : []) : labels[kind];
  return accepted.some((label) => issue.labels.includes(label));
}

export function widgetAiKind(widget: Widget): AiKind {
  return widget.type === "flow"
    ? widget.scope === "all"
      ? "ai"
      : widget.scope
    : (widget.aiKind ?? "ai");
}

export function labelsFromSource(source: SourceSettings): AiLabels {
  return {
    ai: [
      ...new Set([
        ...source.aiLabels,
        ...source.sddLabels,
        ...source.hgsdlcLabels,
      ]),
    ],
    sdd: source.sddLabels,
    hgsdlc: source.hgsdlcLabels,
  };
}
