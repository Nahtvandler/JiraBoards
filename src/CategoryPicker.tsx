import { ChevronDown } from "lucide-react";
import { useEffect, useRef } from "react";
import type { Category, Widget } from "../shared/model.ts";
import { categorySelectionName } from "../shared/categories.ts";

export function CategoryPicker({
  categories,
  value,
  onChange,
  label,
  inline = false,
}: {
  categories: Category[];
  value: Widget["categoryIds"];
  onChange: (ids: Widget["categoryIds"]) => void;
  label: string;
  inline?: boolean;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (inline) return;
    const outside = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node))
        ref.current.open = false;
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && ref.current?.open) {
        ref.current.open = false;
        ref.current.querySelector("summary")?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [inline]);
  const content = (
    <fieldset className="category-choices" aria-label={label}>
      <label className="category-choice">
        <input
          type="checkbox"
          checked={value === null}
          onChange={(e) => onChange(e.target.checked ? null : [])}
        />
        Все категории
      </label>
      <p className="muted">Совпадение хотя бы с одной из выбранных.</p>
      {categories.map((category) => (
        <label className="category-choice" key={category.id}>
          <input
            type="checkbox"
            checked={value === null || value.includes(category.id)}
            onChange={(e) => {
              const current = value ?? categories.map((c) => c.id);
              onChange(
                e.target.checked
                  ? [...new Set([...current, category.id])]
                  : current.filter((id) => id !== category.id),
              );
            }}
          />
          {category.name}
        </label>
      ))}
      {!categories.length && (
        <p className="muted">
          Добавьте категории в настройках дашборда. Поток всей выборки доступен
          без категорий.
        </p>
      )}
    </fieldset>
  );
  return inline ? (
    content
  ) : (
    <details className="category-picker" ref={ref}>
      <summary
        aria-label={label}
        title={categorySelectionName(categories, value)}
      >
        <span>{categorySelectionName(categories, value)}</span>
        <ChevronDown size={12} />
      </summary>
      <div className="category-popover">{content}</div>
    </details>
  );
}
