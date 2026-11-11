import type { Group, Widget } from "./model.ts";

const names = new Intl.Collator("ru", { numeric: true });

/** Presentation only: keep the original denominators and task selections intact. */
export function tableGroups(groups: Group[], widget: Widget): Group[] {
  const direction = widget.sortDirection === "asc" ? 1 : -1;
  return groups
    .filter((group) => !widget.hideZeroRows || group.matched > 0)
    .sort((a, b) => {
      const left = a[widget.sortBy],
        right = b[widget.sortBy];
      // An undefined percentage always comes last, in either direction.
      if (left === null || right === null) {
        if (left !== right) return left === null ? 1 : -1;
      } else {
        const compared =
          typeof left === "string" && typeof right === "string"
            ? names.compare(left, right)
            : Number(left) - Number(right);
        if (compared) return compared * direction;
      }
      return names.compare(a.name, b.name);
    });
}

export function tableColumnName(
  widget: Widget,
  column: Widget["sortBy"],
  categoryName: string,
): string {
  return {
    name: widget.groupBy === "team" ? "Команда" : "Исполнитель",
    matched: categoryName,
    total: "Всего",
    coverage: "Покрытие",
  }[column];
}
