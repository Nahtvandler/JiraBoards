import { DateTime } from "luxon";
import type {
  Category,
  Bucket,
  Counts,
  DimensionFilters,
  Drill,
  Filters,
  Issue,
  Widget,
  WidgetReport,
} from "../shared/model.ts";
import {
  selectedCategories,
  createCategoryMatcher,
  categoryDataMessage,
  CategorySelectionError,
} from "../shared/categories.ts";
import { tableGroups } from "../shared/table.ts";

export function range(
  filters: Filters,
  timezone: string,
  now: DateTime = DateTime.now(),
) {
  const today = now.setZone(timezone).startOf("day");
  let from = today,
    to = today;
  if (filters.preset === "30d") from = today.minus({ days: 29 });
  if (filters.preset === "90d") from = today.minus({ days: 89 });
  if (filters.preset === "month") from = today.startOf("month");
  if (filters.preset === "year") from = today.startOf("year");
  if (filters.preset === "custom") {
    from = DateTime.fromISO(filters.from ?? "", { zone: timezone });
    to = DateTime.fromISO(filters.to ?? "", { zone: timezone });
  }
  if (
    !from.isValid ||
    !to.isValid ||
    from > to ||
    to.diff(from, "days").days > 3660
  )
    throw new Error("Укажите корректный период: от 1 дня до 10 лет.");
  return { from: from.toISODate()!, to: to.toISODate()! };
}
export function matches(issue: Issue, f: DimensionFilters) {
  return (
    (!f.team || issue.team === f.team) &&
    (!f.assignee || issue.assignee === f.assignee) &&
    (!f.issueType || issue.type === f.issueType)
  );
}
export function dateInZone(
  timestamp: string | null,
  zone: string,
): string | null {
  return timestamp
    ? DateTime.fromISO(timestamp, { zone }).setZone(zone).toISODate()
    : null;
}
export function inPeriod(
  timestamp: string | null,
  from: string,
  to: string,
  zone: string,
) {
  const date = dateInZone(timestamp, zone);
  return date !== null && date >= from && date <= to;
}
function countsMatching(
  issues: Issue[],
  matches: (issue: Issue) => boolean,
): Counts {
  const total = issues.length,
    matched = issues.filter(matches).length;
  return { total, matched, coverage: total ? (matched / total) * 100 : null };
}
export function count(
  issues: Issue[],
  categories: Category[],
  categoryIds: string[] | null = null,
): Counts {
  return countsMatching(
    issues,
    createCategoryMatcher(selectedCategories(categories, categoryIds)),
  );
}
export function filtered(issues: Issue[], f: Filters, widget: Widget) {
  // Separate predicates deliberately intersect, rather than replace, global filters.
  return issues.filter((i) => matches(i, f) && matches(i, widget.filters));
}
export function bucketKey(
  timestamp: string,
  interval: Widget["interval"],
  zone: string,
) {
  return DateTime.fromISO(timestamp, { zone })
    .setZone(zone)
    .startOf(interval)
    .toISODate()!;
}
export function reportWidget(
  issues: Issue[],
  filters: Filters,
  widget: Widget,
  zone: string,
  categories: Category[],
  now?: DateTime,
): WidgetReport {
  const { from, to } = range(filters, zone, now);
  const selected = filtered(issues, filters, widget);
  const rules = selectedCategories(categories, widget.categoryIds);
  const matchesRule = createCategoryMatcher(rules);
  const wholeSourceFlow = widget.type === "flow" && widget.scope === "all";
  const countSelection = (items: Issue[]) =>
    countsMatching(items, wholeSourceFlow ? () => true : matchesRule);
  const closed = selected.filter((i) => inPeriod(i.resolved, from, to, zone));
  const created = selected.filter((i) => inPeriod(i.created, from, to, zone));
  const needsCategoryData = !wholeSourceFlow;
  const unavailableReason = needsCategoryData
    ? categoryDataMessage(
        widget.type === "flow" ? [...closed, ...created] : closed,
        rules,
      )
    : undefined;
  if (unavailableReason)
    return {
      id: widget.id,
      counts: { matched: 0, total: closed.length, coverage: null },
      breakdown: {},
      buckets: [],
      groups: [],
      created: created.length,
      unavailableReason,
    };
  const groups = [...new Set(closed.map((i) => i[widget.groupBy]))].map(
    (name) => ({
      name,
      ...countSelection(closed.filter((i) => i[widget.groupBy] === name)),
    }),
  );
  const buckets: Bucket[] = [];
  let cursor = DateTime.fromISO(from, { zone }).startOf(widget.interval);
  const end = DateTime.fromISO(to, { zone });
  while (cursor <= end) {
    const key = cursor.toISODate()!;
    const bClosed = closed.filter(
      (i) => bucketKey(i.resolved!, widget.interval, zone) === key,
    );
    const bCreated = created.filter(
      (i) => bucketKey(i.created, widget.interval, zone) === key,
    );
    buckets.push({
      key,
      end: cursor.endOf(widget.interval).toISODate()!,
      label: cursor
        .setLocale("ru")
        .toFormat(widget.interval === "week" ? "d MMM" : "LLL yy"),
      ...countSelection(bClosed),
      created: bCreated.filter((i) => widget.scope === "all" || matchesRule(i))
        .length,
      closed: bClosed.filter((i) => widget.scope === "all" || matchesRule(i))
        .length,
    });
    cursor = cursor.plus(
      widget.interval === "week" ? { weeks: 1 } : { months: 1 },
    );
  }
  return {
    id: widget.id,
    counts: countSelection(closed),
    breakdown: wholeSourceFlow
      ? {}
      : Object.fromEntries(
          rules.map((category) => [category.id, count(closed, [category])]),
        ),
    buckets,
    groups:
      widget.type === "table"
        ? tableGroups(groups, widget)
        : groups.sort(
            (a, b) => b.total - a.total || a.name.localeCompare(b.name, "ru"),
          ),
    created: created.length,
  };
}
export function drillIssues(
  issues: Issue[],
  filters: Filters,
  widget: Widget,
  drill: Drill,
  zone: string,
  categories: Category[],
  now?: DateTime,
) {
  const { from, to } = range(filters, zone, now);
  const rules = selectedCategories(
    categories,
    drill.categoryIds ?? widget.categoryIds,
  );
  const matchesRule = createCategoryMatcher(rules);
  const candidates = filtered(issues, filters, widget);
  const unavailableReason = drill.matchedOnly
    ? categoryDataMessage(
        candidates.filter((i) =>
          inPeriod(
            drill.kind === "created" ? i.created : i.resolved,
            from,
            to,
            zone,
          ),
        ),
        rules,
      )
    : undefined;
  if (unavailableReason) throw new CategorySelectionError(unavailableReason);
  return candidates
    .filter((i) => {
      const timestamp = drill.kind === "created" ? i.created : i.resolved;
      return (
        inPeriod(timestamp, from, to, zone) &&
        (!drill.matchedOnly || matchesRule(i)) &&
        (drill.group === undefined || i[widget.groupBy] === drill.group) &&
        (!drill.bucket ||
          (timestamp &&
            bucketKey(timestamp, widget.interval, zone) === drill.bucket))
      );
    })
    .sort(
      (a, b) =>
        (drill.kind === "created"
          ? b.created.localeCompare(a.created)
          : b.resolved!.localeCompare(a.resolved!)) ||
        a.key.localeCompare(b.key),
    );
}
