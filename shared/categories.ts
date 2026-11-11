import type { Category, Issue, Widget } from "./model.ts";

export class CategorySelectionError extends Error {}
export const componentDataMessage =
  "Сохранённый набор не содержит данных о компонентах. Обновите данные Jira; если сообщение остаётся, проверьте доступность поля components.";
export function selectedCategories(
  categories: Category[],
  ids: string[] | null = null,
): Category[] {
  if (ids === null) return categories;
  const known = new Set(categories.map((c) => c.id));
  if (ids.some((id) => !known.has(id)))
    throw new CategorySelectionError(
      "Выбрана удалённая или неизвестная категория. Измените настройки виджета.",
    );
  const wanted = new Set(ids);
  return categories.filter((c) => wanted.has(c.id));
}
export function matchesCategory(
  issue: Pick<Issue, "labels" | "components">,
  category: Category,
): boolean {
  return category.field === "labels"
    ? category.values.some((value) => issue.labels.includes(value))
    : (issue.components ?? []).some((component) =>
        category.values.includes(component.id),
      );
}
export function createCategoryMatcher(
  categories: Category[],
): (issue: Pick<Issue, "labels" | "components">) => boolean {
  const labels = new Set(
    categories.filter((c) => c.field === "labels").flatMap((c) => c.values),
  );
  const components = new Set(
    categories.filter((c) => c.field === "components").flatMap((c) => c.values),
  );
  return (issue) =>
    issue.labels.some((label) => labels.has(label)) ||
    (issue.components ?? []).some((component) => components.has(component.id));
}
export function matchesCategories(
  issue: Pick<Issue, "labels" | "components">,
  categories: Category[],
): boolean {
  return categories.some((category) => matchesCategory(issue, category));
}
export function missingComponentData(
  issues: Issue[],
  categories: Category[],
): boolean {
  return (
    categories.some((c) => c.field === "components") &&
    issues.some((i) => !Array.isArray(i.components))
  );
}
export function categorySelectionName(
  categories: Category[],
  ids: Widget["categoryIds"],
): string {
  if (ids === null) return "Все категории";
  if (!ids.length) return "Категории не выбраны";
  const selected = categories.filter((c) => ids.includes(c.id));
  if (selected.length !== ids.length) return "Категория недоступна";
  return selected.map((c) => c.name).join(", ");
}
