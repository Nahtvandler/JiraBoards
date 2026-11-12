import { BitbucketEditor } from "./BitbucketEditor.tsx";
import { categoryFieldName, type BitbucketSettings } from "../shared/git.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  BarChart3,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Copy,
  Database,
  FileDown,
  GripVertical,
  Layers3,
  LayoutDashboard,
  LineChart,
  LoaderCircle,
  PanelLeftClose,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Table2,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import {
  defaultFilters,
  emptyDimensions,
  newWidget,
  sourceSettingsSchema,
  type SourceSettings,
  type Category,
  type Dashboard,
  type DeletedDashboard,
  type DimensionFilters,
  type Drill,
  type Filters,
  type Issue,
  type Options,
  type Report,
  type SyncStatus,
  type Widget,
  type WidgetReport,
} from "../shared/model.ts";
import {
  categorySelectionName,
  matchesCategory,
} from "../shared/categories.ts";
import { CategoryPicker } from "./CategoryPicker.tsx";
import { createMetadataLoader, metadataPollDelay } from "./metadata.ts";
import { tableColumnName } from "../shared/table.ts";
import { api } from "./api.ts";
import { Charts, pct } from "./Charts.tsx";

const icons: Record<Widget["type"], LucideIcon> = {
  kpi: Sparkles,
  coverage: LineChart,
  flow: BarChart3,
  table: Table2,
};
const kinds: { type: Widget["type"]; title: string; desc: string }[] = [
  {
    type: "kpi",
    title: "KPI покрытия",
    desc: "Доля выбранных категорий и число закрытых задач",
  },
  {
    type: "coverage",
    title: "Тренд покрытия",
    desc: "Динамика доли по неделям или месяцам",
  },
  {
    type: "table",
    title: "Таблица",
    desc: "Сравнение команд или исполнителей",
  },
  {
    type: "flow",
    title: "Заведено / Закрыто",
    desc: "Поток всей выборки или выбранных категорий",
  },
];
const presets = [
  { value: "30d", label: "30 дней" },
  { value: "90d", label: "90 дней" },
  { value: "month", label: "Этот месяц" },
  { value: "year", label: "Этот год" },
  { value: "custom", label: "Свой период" },
];
const formatDate = (v: string | null, zone: string, time = false) =>
  v
    ? new Intl.DateTimeFormat("ru", {
        timeZone: zone,
        day: "2-digit",
        month: "short",
        ...(time
          ? { hour: "2-digit", minute: "2-digit" }
          : { year: "numeric" }),
      }).format(new Date(v))
    : "—";
function Select({
  label,
  value,
  options,
  onChange,
  all,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (v: string) => void;
  all: string;
}) {
  return (
    <label className="select-label">
      <span>{label}</span>
      <span className="select-wrap">
        <select
          aria-label={label}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">{all}</option>
          {options.map((o) => (
            <option key={o}>{o}</option>
          ))}
        </select>
        <ChevronDown size={14} />
      </span>
    </label>
  );
}
function DimensionFields({
  value,
  options,
  onChange,
  prefix = "",
}: {
  value: DimensionFilters;
  options: Options;
  onChange: (f: DimensionFilters) => void;
  prefix?: string;
}) {
  return (
    <>
      <Select
        label={`${prefix}Команда`}
        value={value.team}
        options={options.teams}
        all="Все команды"
        onChange={(team) => onChange({ ...value, team })}
      />
      <Select
        label={`${prefix}Исполнитель`}
        value={value.assignee}
        options={options.assignees}
        all="Все исполнители"
        onChange={(assignee) => onChange({ ...value, assignee })}
      />
      <Select
        label={`${prefix}Тип задачи`}
        value={value.issueType}
        options={options.issueTypes}
        all="Все типы"
        onChange={(issueType) => onChange({ ...value, issueType })}
      />
    </>
  );
}
function DialogFrame({
  title,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  children: React.ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement;
    const oldOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    ref.current?.focus();
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "Tab") {
        const items = Array.from(
          ref.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]',
          ) ?? [],
        );
        const first = items[0],
          last = items[items.length - 1];
        if (
          e.shiftKey &&
          (document.activeElement === first ||
            document.activeElement === ref.current)
        ) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener("keydown", handler);
    return () => {
      document.body.style.overflow = oldOverflow;
      document.removeEventListener("keydown", handler);
      previous?.focus();
    };
  }, [onClose]);
  return (
    <div
      className="backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`drawer ${wide ? "drawer-wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        ref={ref}
        tabIndex={-1}
      >
        <div className="drawer-heading">
          <div>
            <span className="eyebrow">JIRA BOARDS / ДАШБОРД</span>
            <h2>{title}</h2>
          </div>
          <button
            className="icon-button"
            onClick={onClose}
            aria-label="Закрыть панель"
          >
            <X size={20} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
function TableSortHeader({
  widget,
  column,
  onSort,
  categories,
}: {
  widget: Widget;
  column: Widget["sortBy"];
  categories: Category[];
  onSort: (column: Widget["sortBy"]) => void;
}) {
  const active = widget.sortBy === column;
  const nextDirection = active
    ? widget.sortDirection === "asc"
      ? "desc"
      : "asc"
    : column === "name"
      ? "asc"
      : "desc";
  const label = tableColumnName(
    widget,
    column,
    categorySelectionName(categories, widget.categoryIds),
  );
  const title = `${label}: сортировать по ${nextDirection === "asc" ? "возрастанию" : "убыванию"}`;
  return (
    <th
      aria-sort={
        active
          ? widget.sortDirection === "asc"
            ? "ascending"
            : "descending"
          : "none"
      }
    >
      <button
        className={`table-sort ${active ? "active" : ""}`}
        title={title}
        aria-label={title}
        onClick={() => onSort(column)}
      >
        {label}
        {active ? (
          widget.sortDirection === "asc" ? (
            <ArrowUp size={12} aria-hidden="true" />
          ) : (
            <ArrowDown size={12} aria-hidden="true" />
          )
        ) : (
          <ArrowUpDown size={12} aria-hidden="true" />
        )}
      </button>
    </th>
  );
}
function WidgetCard({
  widget,
  data,
  edit,
  index,
  count,
  onEdit,
  onRemove,
  onMove,
  onDrop,
  onDrill,
  onScope,
  onCategories,
  categories,
  onSort,
}: {
  widget: Widget;
  data?: WidgetReport;
  edit: boolean;
  index: number;
  count: number;
  onEdit: () => void;
  onRemove: () => void;
  onMove: (delta: number) => void;
  onDrop: (id: string) => void;
  onDrill: (drill: Partial<Drill>, title: string) => void;
  onScope: (scope: Widget["scope"]) => void;
  onCategories: (ids: Widget["categoryIds"]) => void;
  categories: Category[];
  onSort: (column: Widget["sortBy"]) => void;
}) {
  const Icon = icons[widget.type];
  const hasFilter = Object.values(widget.filters).some(Boolean);
  const categoryName = categorySelectionName(categories, widget.categoryIds);
  return (
    <section
      className={`card widget widget-${widget.type} ${edit ? "editable" : ""}`}
      onDragOver={(e) => {
        if (edit) e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        const id = e.dataTransfer.getData("text/plain");
        if (edit && id) onDrop(id);
      }}
    >
      {edit && (
        <div className="widget-controls">
          <span
            draggable
            onDragStart={(e) => e.dataTransfer.setData("text/plain", widget.id)}
            className="drag-handle"
            title="Перетащить виджет"
          >
            <GripVertical size={16} />
          </span>
          <span className="muted">Виджет {index + 1}</span>
          <div className="spacer" />
          <button
            className="icon-button small"
            aria-label={`Переместить вверх: ${widget.title}`}
            disabled={index === 0}
            onClick={() => onMove(-1)}
          >
            <ArrowUp size={14} />
          </button>
          <button
            className="icon-button small"
            aria-label={`Переместить вниз: ${widget.title}`}
            disabled={index === count - 1}
            onClick={() => onMove(1)}
          >
            <ArrowDown size={14} />
          </button>
          <button
            className="icon-button small"
            aria-label={`Настроить: ${widget.title}`}
            onClick={onEdit}
          >
            <Settings2 size={15} />
          </button>
          <button
            className="icon-button small danger"
            aria-label={`Удалить: ${widget.title}`}
            onClick={onRemove}
          >
            <Trash2 size={14} />
          </button>
        </div>
      )}
      <div className="card-heading">
        <h2>
          <Icon size={16} />
          {widget.title}
        </h2>
        {hasFilter && (
          <span className="filter-dot" title="Применены дополнительные фильтры">
            <SlidersHorizontal size={13} />
          </span>
        )}
        {widget.type === "kpi" && (
          <span className="help" tabIndex={0} aria-label="Методика расчёта">
            <CircleHelp size={16} />
            <span className="help-tip">
              Задачи выбранных категорий / все закрытые за период. Используются
              текущие значения полей, команда и исполнитель, дата закрытия —
              resolutiondate. При отсутствии закрытых задач доля не определена.
              Категории объединяются без повторного счёта задач. Задача может
              входить в несколько категорий, поэтому сумма категорий может
              превышать общий итог.
            </span>
          </span>
        )}
        {widget.type === "flow" && (
          <select
            className="method-select"
            aria-label={`Выборка: ${widget.title}`}
            value={widget.scope}
            onChange={(e) => onScope(e.target.value as Widget["scope"])}
          >
            <option value="all">Вся выборка</option>
            <option value="categories">По категориям</option>
          </select>
        )}
        {(widget.type !== "flow" || widget.scope === "categories") && (
          <CategoryPicker
            categories={categories}
            value={widget.categoryIds}
            onChange={onCategories}
            label={`Категории: ${widget.title}`}
          />
        )}
      </div>
      {data?.unavailableReason ? (
        <div className="widget-unavailable" role="status">
          <CircleHelp size={21} />
          <p>{data.unavailableReason}</p>
        </div>
      ) : !data && widget.type !== "table" ? (
        <div className="widget-loading">
          <LoaderCircle className="spin" size={22} /> Загружаем данные
        </div>
      ) : (
        <>
          {data && widget.type === "kpi" && (
            <div className="kpi">
              <button
                className="kpi-value"
                onClick={() =>
                  onDrill(
                    { matchedOnly: true },
                    `Закрытые задачи · ${categoryName}`,
                  )
                }
              >
                {pct(data.counts.coverage)}
                <ArrowUpRight size={25} />
              </button>
              <div className="kpi-sub">
                <button
                  onClick={() =>
                    onDrill(
                      { matchedOnly: true },
                      `Закрытые задачи · ${categoryName}`,
                    )
                  }
                >
                  <strong>{data.counts.matched}</strong>{" "}
                  {`задач · ${categoryName}`}
                </button>
                <span>из</span>
                <button onClick={() => onDrill({}, "Все закрытые задачи")}>
                  <strong>{data.counts.total}</strong> закрытых
                </button>
              </div>
              <div className="progress-track">
                <div style={{ width: `${data.counts.coverage ?? 0}%` }} />
              </div>
              <p className="muted">
                {data.counts.total
                  ? `Доля ${categoryName} среди всех закрытых задач`
                  : "За выбранный период нет закрытых задач"}
              </p>
              <div
                className="category-breakdown"
                aria-label="Разбивка по категориям"
              >
                {categories
                  .filter((c) => data.breakdown[c.id])
                  .map((category) => (
                    <button
                      key={category.id}
                      onClick={() =>
                        onDrill(
                          { matchedOnly: true, categoryIds: [category.id] },
                          `Закрытые задачи · ${category.name}`,
                        )
                      }
                    >
                      <span>
                        <strong>{category.name}</strong>
                        <small>{categoryFieldName(category.field)}</small>
                      </span>
                      <span className="breakdown-numbers">
                        <strong>{data.breakdown[category.id].matched}</strong>
                        <small>
                          {pct(data.breakdown[category.id].coverage)}
                        </small>
                      </span>
                    </button>
                  ))}
                <small className="muted">
                  Доли от всех закрытых задач. Категории могут пересекаться.
                  {!categories.length &&
                    " Добавьте категории в настройках дашборда."}
                  {widget.categoryIds?.length === 0 && " Категории не выбраны."}
                </small>
              </div>
              <div className="kpi-footer">
                <span className="dot blue" /> По дате закрытия{" "}
                <span className="spacer" />
                <span className="tag">{categoryName}</span>
              </div>
            </div>
          )}
          {data && (widget.type === "coverage" || widget.type === "flow") && (
            <>
              {widget.type === "flow" && (
                <div className="chart-legend">
                  <span>
                    <i className="legend-created" />
                    Заведено
                  </span>
                  <span>
                    <i className="legend-closed" />
                    Закрыто
                  </span>
                  <span className="spacer" />
                  <span className="muted">
                    {widget.scope !== "all"
                      ? `Выборка: ${categoryName}`
                      : "Все задачи в выборке"}
                  </span>
                </div>
              )}
              {(
                widget.type === "flow"
                  ? !data.buckets.some((b) => b.created || b.closed)
                  : !data.counts.total
              ) ? (
                <div className="empty-chart">
                  <BarChart3 size={25} />
                  <strong>Нет данных за этот период</strong>
                  <span>Попробуйте изменить даты или фильтры</span>
                </div>
              ) : (
                <Charts
                  widget={widget}
                  buckets={data.buckets}
                  categoryName={categoryName}
                  onDrill={onDrill}
                />
              )}
            </>
          )}
          {widget.type === "table" && (
            <>
              <div className="table-scroll group-table">
                <table aria-busy={!data}>
                  <thead>
                    <tr>
                      {(["name", "matched", "total", "coverage"] as const).map(
                        (column) => (
                          <TableSortHeader
                            key={column}
                            widget={widget}
                            categories={categories}
                            column={column}
                            onSort={onSort}
                          />
                        ),
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {!data && (
                      <tr>
                        <td colSpan={4}>
                          <div className="widget-loading" role="status">
                            <LoaderCircle className="spin" size={22} />
                            Загружаем данные
                          </div>
                        </td>
                      </tr>
                    )}
                    {data?.groups.map((g, i) => (
                      <tr key={g.name}>
                        <td>
                          <button
                            className="group-name"
                            onClick={() => onDrill({ group: g.name }, g.name)}
                          >
                            <span className={`avatar tone-${i % 3}`}>
                              {g.name
                                .split(" ")
                                .slice(0, 2)
                                .map((s) => s[0])
                                .join("")}
                            </span>
                            <span>{g.name}</span>
                          </button>
                        </td>
                        <td>
                          <button
                            className="number-link"
                            aria-label={`${g.name}: ${g.matched} задач · ${categoryName}`}
                            onClick={() =>
                              onDrill(
                                { group: g.name, matchedOnly: true },
                                `${g.name} · ${categoryName}`,
                              )
                            }
                          >
                            {g.matched}
                          </button>
                        </td>
                        <td>
                          <button
                            className="number-link neutral"
                            aria-label={`${g.name}: всего ${g.total}`}
                            onClick={() => onDrill({ group: g.name }, g.name)}
                          >
                            {g.total}
                          </button>
                        </td>
                        <td>
                          <button
                            className="table-percent"
                            onClick={() =>
                              onDrill(
                                { group: g.name, matchedOnly: true },
                                `${g.name} · ${categoryName}`,
                              )
                            }
                          >
                            {pct(g.coverage)}
                            <span className="mini-track">
                              <i style={{ width: `${g.coverage ?? 0}%` }} />
                            </span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {data && !data.groups.length && (
                <div className="empty-chart">
                  <Table2 size={24} />
                  <strong>
                    {widget.hideZeroRows
                      ? `Нет закрытых задач · ${categoryName}`
                      : "Нет закрытых задач"}
                  </strong>
                  <span>
                    {widget.hideZeroRows
                      ? "Измените фильтры или включите нулевые строки в настройках виджета"
                      : "Измените период или сбросьте фильтры"}
                  </span>
                </div>
              )}
              <div className="table-footer">
                Текущие {widget.groupBy === "team" ? "команды" : "исполнители"}{" "}
                · по закрытым задачам
                {widget.hideZeroRows && ` · строки с 0 ${categoryName} скрыты`}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
function WidgetEditor({
  widget,
  options,
  categories,
  onSave,
  onClose,
}: {
  widget: Widget;
  options: Options;
  categories: Category[];
  onSave: (w: Widget) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(widget);
  return (
    <DialogFrame title="Настройки виджета" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSave(value);
        }}
        className="drawer-content"
      >
        <label className="field">
          Заголовок
          <input
            value={value.title}
            maxLength={100}
            required
            onChange={(e) => setValue({ ...value, title: e.target.value })}
          />
        </label>
        {value.type === "table" && (
          <label className="field">
            Группировка
            <select
              value={value.groupBy}
              onChange={(e) =>
                setValue({
                  ...value,
                  groupBy: e.target.value as Widget["groupBy"],
                })
              }
            >
              <option value="team">По командам</option>
              <option value="assignee">По исполнителям</option>
            </select>
          </label>
        )}
        {(value.type === "coverage" || value.type === "flow") && (
          <label className="field">
            Детализация
            <select
              value={value.interval}
              onChange={(e) =>
                setValue({
                  ...value,
                  interval: e.target.value as Widget["interval"],
                })
              }
            >
              <option value="week">По неделям</option>
              <option value="month">По месяцам</option>
            </select>
          </label>
        )}
        {value.type === "flow" && (
          <label className="field">
            Выборка
            <select
              value={value.scope}
              onChange={(e) =>
                setValue({ ...value, scope: e.target.value as Widget["scope"] })
              }
            >
              <option value="all">Вся выборка</option>
              <option value="categories">По категориям</option>
            </select>
          </label>
        )}
        {(value.type !== "flow" || value.scope === "categories") && (
          <>
            <h3>Категории задач</h3>
            <CategoryPicker
              inline
              categories={categories}
              value={value.categoryIds}
              onChange={(categoryIds) => setValue({ ...value, categoryIds })}
              label="Категории виджета"
            />
          </>
        )}
        {value.type === "table" && (
          <>
            <div className="divider" />
            <h3>Отображение таблицы</h3>
            <label className="checkbox-field">
              <input
                type="checkbox"
                checked={value.hideZeroRows}
                onChange={(e) =>
                  setValue({ ...value, hideZeroRows: e.target.checked })
                }
              />
              <span>Скрывать строки без задач выбранных категорий</span>
            </label>
            <p className="muted table-settings-note">
              Выбрано: {categorySelectionName(categories, value.categoryIds)}.
              Расчёт покрытия использует все закрытые задачи выбранной команды
              или исполнителя.
            </p>
            <label className="field">
              Сортировка
              <select
                value={value.sortBy}
                onChange={(e) =>
                  setValue({
                    ...value,
                    sortBy: e.target.value as Widget["sortBy"],
                  })
                }
              >
                {(["name", "matched", "total", "coverage"] as const).map(
                  (column) => (
                    <option key={column} value={column}>
                      {tableColumnName(
                        value,
                        column,
                        categorySelectionName(categories, value.categoryIds),
                      )}
                    </option>
                  ),
                )}
              </select>
            </label>
            <label className="field">
              Порядок
              <select
                value={value.sortDirection}
                onChange={(e) =>
                  setValue({
                    ...value,
                    sortDirection: e.target.value as Widget["sortDirection"],
                  })
                }
              >
                <option value="asc">По возрастанию</option>
                <option value="desc">По убыванию</option>
              </select>
            </label>
            <p className="muted table-settings-note">
              Порядок также можно менять нажатием на заголовки колонок таблицы.
            </p>
          </>
        )}
        <div className="divider" />
        <h3>Дополнительные фильтры</h3>
        <p className="muted">
          Сужают общую выборку дашборда. Противоречащие фильтры дадут пустой
          результат.
        </p>
        <div className="vertical-fields">
          <DimensionFields
            value={value.filters}
            options={options}
            prefix="Виджет · "
            onChange={(filters) => setValue({ ...value, filters })}
          />
        </div>
        <button
          type="button"
          className="text-button"
          onClick={() =>
            setValue({ ...value, filters: { ...emptyDimensions } })
          }
        >
          Сбросить фильтры виджета
        </button>
        <div className="drawer-actions">
          <button type="button" className="button" onClick={onClose}>
            Отмена
          </button>
          <button className="button primary" disabled={!value.title.trim()}>
            <Check size={16} />
            Применить
          </button>
        </div>
      </form>
    </DialogFrame>
  );
}
function IssueDrawer({
  dashboardId,
  selection,
  filters,
  zone,
  categories,
  onClose,
}: {
  dashboardId: string;
  selection: { widget: Widget; drill: Partial<Drill>; title: string };
  filters: Filters;
  zone: string;
  categories: Category[];
  onClose: () => void;
}) {
  const [result, setResult] = useState<{
    issues: Issue[];
    total: number;
    selectionTotal: number;
    pageSize: number;
  }>();
  const [page, setPage] = useState(1),
    [search, setSearch] = useState(""),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true);
  useEffect(() => {
    const c = new AbortController();
    setLoading(true);
    setError("");
    const timer = setTimeout(
      () =>
        api<typeof result>(
          "/issues",
          {
            dashboardId,
            filters,
            widget: selection.widget,
            drill: selection.drill,
            page,
            search,
          },
          "POST",
          c.signal,
        )
          .then(setResult)
          .catch((e) => {
            if (e.name !== "AbortError") setError(e.message);
          })
          .finally(() => {
            if (!c.signal.aborted) setLoading(false);
          }),
      150,
    );
    return () => {
      clearTimeout(timer);
      c.abort();
    };
  }, [dashboardId, selection, filters, page, search]);
  return (
    <DialogFrame title={selection.title} onClose={onClose} wide>
      <div className="drawer-content issue-content">
        <div className="issue-summary">
          <span>
            <strong>{result?.selectionTotal ?? "…"}</strong> задач в выборке
          </span>
          <span className="tag">
            {selection.drill.kind === "created"
              ? "По дате создания"
              : "По дате закрытия"}
          </span>
        </div>
        <label className="search-box">
          <Search size={17} />
          <input
            aria-label="Поиск задач"
            placeholder="Найти по ключу, названию или исполнителю"
            value={search}
            onChange={(e) => {
              setPage(1);
              setSearch(e.target.value);
            }}
          />
        </label>
        {error && (
          <div className="error-banner" role="alert">
            {error}
          </div>
        )}
        {loading ? (
          <div className="loading-area">
            <LoaderCircle size={24} className="spin" />
            Загружаем задачи
          </div>
        ) : (
          result && (
            <>
              <div className="table-scroll issue-table">
                <table>
                  <thead>
                    <tr>
                      <th>Задача</th>
                      <th>Команда / Исполнитель</th>
                      <th>
                        {selection.drill.kind === "created"
                          ? "Создана"
                          : "Закрыта"}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.issues.map((i) => (
                      <tr key={i.id}>
                        <td>
                          <div className="issue-key">
                            <a href={i.url} target="_blank" rel="noreferrer">
                              {i.key}
                              <ArrowUpRight size={12} />
                            </a>
                            {categories
                              .filter((category) =>
                                matchesCategory(i, category),
                              )
                              .map((category) => (
                                <span
                                  key={category.id}
                                  className="tag blue-tag"
                                  title={`${categoryFieldName(category.field)}: ${category.values.join(", ")}`}
                                >
                                  {category.name}
                                </span>
                              ))}
                          </div>
                          <div className="issue-title">{i.summary}</div>
                          {!!i.signalEvidence?.length && (
                            <details className="muted small-note">
                              <summary>Основания признаков Git</summary>
                              {i.signalEvidence.map((e) => (
                                <p key={`${e.repository}:${e.signal}`}>
                                  {e.signal} · {e.repository} · {e.branch}
                                  <br />
                                  {e.path} · {e.commit.slice(0, 12)} ·{" "}
                                  {e.linkedBy === "commit"
                                    ? "ключ в коммите"
                                    : "ключ в ветке"}
                                </p>
                              ))}
                            </details>
                          )}
                          <span className="muted">
                            {i.type} · {i.status}
                          </span>
                        </td>
                        <td>
                          {i.team}
                          <div className="muted issue-assignee">
                            {i.assignee}
                          </div>
                        </td>
                        <td className="nowrap">
                          {formatDate(
                            selection.drill.kind === "created"
                              ? i.created
                              : i.resolved,
                            zone,
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!result.total && (
                  <div className="empty-chart">
                    <Search size={24} />
                    <strong>Задач не найдено</strong>
                    <span>
                      {search
                        ? "Попробуйте другой запрос"
                        : "В этой выборке пока нет задач"}
                    </span>
                  </div>
                )}
              </div>
              <div className="pagination">
                <span className="muted">
                  Найдено: {result.total} · страница {page} из{" "}
                  {Math.max(1, Math.ceil(result.total / result.pageSize))}
                </span>
                <button
                  className="icon-button"
                  disabled={page === 1}
                  onClick={() => setPage((p) => p - 1)}
                  aria-label="Предыдущая страница"
                >
                  <ChevronLeft size={17} />
                </button>
                <button
                  className="icon-button"
                  disabled={page * result.pageSize >= result.total}
                  onClick={() => setPage((p) => p + 1)}
                  aria-label="Следующая страница"
                >
                  <ChevronRight size={17} />
                </button>
              </div>
            </>
          )
        )}
        <p className="muted small-note">
          Часовой пояс: {zone}. Используются текущие метки, команда и
          исполнитель.
        </p>
      </div>
    </DialogFrame>
  );
}

function SourceEditor({
  source,
  options,
  widgets,
  demo,
  onSave,
  onClose,
}: {
  source: SourceSettings;
  options: Options;
  widgets: Widget[];
  demo: boolean;
  onSave: (source: SourceSettings) => Promise<void>;
  onClose: () => void;
}) {
  const [jql, setJql] = useState(source.jql);
  const [bitbucket, setBitbucket] = useState<BitbucketSettings | undefined>(
    source.bitbucket,
  );
  const [rulesError, setRulesError] = useState("");
  const [categories, setCategories] = useState<Category[]>(
    structuredClone(source.categories),
  );
  const [draftValues, setDraftValues] = useState<Record<string, string>>(
    Object.fromEntries(
      source.categories.map((c) => [c.id, c.values.join(", ")]),
    ),
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const close = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);
  const change = (id: string, patch: Partial<Category>) => {
    setCategories((current) =>
      current.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    );
    if (patch.values)
      setDraftValues((current) => ({
        ...current,
        [id]: patch.values!.join(", "),
      }));
  };
  const split = (value: string) => [
    ...new Set(
      value
        .split(/[,\n]/)
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ];
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setError("");
    if (rulesError) {
      setError(rulesError);
      return;
    }
    const parsed = sourceSettingsSchema.safeParse({
      jql,
      ...(bitbucket ? { bitbucket } : {}),
      categories: categories.map((c) => ({
        ...c,
        values: split(draftValues[c.id] ?? c.values.join(",")),
      })),
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0].message);
      return;
    }
    setBusy(true);
    try {
      await onSave(parsed.data);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <DialogFrame title="Настройки дашборда" onClose={close}>
      <form className="drawer-content source-editor" onSubmit={save}>
        <p className="muted">
          JQL и категории сохраняются для этого дашборда. Адрес Jira и учётные
          данные задаются в .env на сервере.
        </p>
        <label className="field">
          Базовый JQL
          <textarea
            aria-label="Базовый JQL"
            value={jql}
            onChange={(e) => setJql(e.target.value)}
            rows={5}
            maxLength={20000}
            required
            disabled={busy}
            spellCheck={false}
          />
        </label>
        <div className="info-note">
          <CircleHelp size={17} />
          <span>
            JQL задаёт всю выборку. Для расчёта долей включите задачи как
            входящие, так и не входящие в категории. Период и фильтры виджетов
            применяются к сохранённому набору.
          </span>
        </div>
        <div className="divider" />
        <BitbucketEditor
          value={bitbucket}
          onChange={setBitbucket}
          disabled={busy}
          onError={setRulesError}
        />
        <div className="divider" />
        <h3>Категории задач</h3>
        <p className="muted">
          Дайте категории имя, выберите источник признака и укажите значения.
          Задача подходит при точном совпадении хотя бы одного значения. В
          виджетах можно объединять несколько категорий без повторного счёта
          задач.
        </p>
        <fieldset className="category-editor-list" disabled={busy}>
          {categories.map((category, index) => {
            const usedBy = widgets.filter((w) =>
              w.categoryIds?.includes(category.id),
            );
            return (
              <section
                className="category-editor-card"
                key={category.id}
                aria-label={`Категория ${index + 1}`}
              >
                <div className="category-editor-heading">
                  <strong>Категория {index + 1}</strong>
                  <button
                    type="button"
                    className="icon-button danger"
                    disabled={usedBy.length > 0}
                    aria-label={`Удалить категорию ${index + 1}`}
                    title={
                      usedBy.length
                        ? "Сначала уберите категорию из выбора виджетов"
                        : "Удалить категорию"
                    }
                    onClick={() =>
                      setCategories((current) =>
                        current.filter((c) => c.id !== category.id),
                      )
                    }
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
                <label className="field">
                  Название
                  <input
                    aria-label={`Название категории ${index + 1}`}
                    value={category.name}
                    maxLength={80}
                    required
                    placeholder="Например, SDD"
                    onChange={(e) =>
                      change(category.id, { name: e.target.value })
                    }
                  />
                </label>
                <label className="field">
                  Источник категории
                  <select
                    aria-label={`Поле категории ${index + 1}`}
                    value={category.field}
                    onChange={(e) =>
                      change(category.id, {
                        field: e.target.value as Category["field"],
                        values:
                          e.target.value === "signals" ? ["openspec"] : [],
                      })
                    }
                  >
                    <option value="labels">Метки (labels)</option>
                    <option value="components">Компоненты (components)</option>
                    <option value="signals">Признаки Git (OpenSpec)</option>
                  </select>
                </label>
                {category.field === "components" && (
                  <label className="field">
                    Компоненты из сохранённой выборки
                    <select
                      multiple
                      size={Math.min(5, Math.max(2, options.components.length))}
                      aria-label={`Компоненты категории ${index + 1}`}
                      value={category.values}
                      onChange={(e) =>
                        change(category.id, {
                          values: [
                            ...new Set(
                              Array.from(
                                e.target.selectedOptions,
                                (option) => option.value,
                              ),
                            ),
                          ],
                        })
                      }
                    >
                      {category.values
                        .filter(
                          (id) => !options.components.some((c) => c.id === id),
                        )
                        .map((id) => (
                          <option key={id} value={id}>
                            ID {id} · нет в текущем кеше
                          </option>
                        ))}
                      {options.components.map((component) => (
                        <option
                          key={`${component.project}:${component.id}`}
                          value={component.id}
                        >
                          {component.name} · {component.project} · ID{" "}
                          {component.id}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label className="field">
                  {category.field === "labels"
                    ? "Значения меток через запятую"
                    : category.field === "signals"
                      ? "ID признаков через запятую"
                      : "ID компонентов через запятую"}
                  <input
                    aria-label={`Значения категории ${index + 1}`}
                    value={
                      draftValues[category.id] ?? category.values.join(", ")
                    }
                    onChange={(e) => {
                      const raw = e.target.value;
                      setDraftValues((current) => ({
                        ...current,
                        [category.id]: raw,
                      }));
                      setCategories((current) =>
                        current.map((c) =>
                          c.id === category.id
                            ? { ...c, values: split(raw) }
                            : c,
                        ),
                      );
                    }}
                    placeholder={
                      category.field === "labels"
                        ? "FD_SDD, another-label"
                        : category.field === "signals"
                          ? "openspec"
                          : "10001, 10002"
                    }
                  />
                </label>
                <p className="muted small-note">
                  {category.field === "labels"
                    ? "Регистр учитывается: FD_SDD и SDD — разные значения."
                    : category.field === "signals"
                      ? "Укажите ID правила анализа, например openspec. Для расчёта настройте репозитории Bitbucket выше."
                      : "Компонент хранится по ID, чтобы одинаковые названия в разных проектах не смешивались. Для первого расчёта может понадобиться обновление данных."}
                </p>
                {!!usedBy.length && (
                  <p className="muted small-note">
                    Используется в виджетах:{" "}
                    {usedBy.map((w) => w.title).join(", ")}. Для удаления
                    сначала измените их выбор категорий.
                  </p>
                )}
              </section>
            );
          })}
          {!categories.length && (
            <p className="category-empty">
              Категорий пока нет. Поток всей выборки работает без них.
            </p>
          )}
          <button
            className="button"
            type="button"
            disabled={categories.length >= 30}
            onClick={() =>
              setCategories((current) => [
                ...current,
                {
                  id: crypto.randomUUID(),
                  name: "",
                  field: "labels",
                  values: [],
                },
              ])
            }
          >
            <Plus size={16} />
            Добавить категорию
          </button>
        </fieldset>
        {demo && (
          <div className="info-note">
            <Database size={17} />
            <span>
              Демо использует синтетические задачи, компоненты и признаки Git.
              Настройки сохраняются; запросы в Jira и Bitbucket не выполняются.
            </span>
          </div>
        )}
        {error && (
          <div className="error-banner" role="alert">
            {error}
          </div>
        )}
        <div className="drawer-actions">
          <button
            className="button"
            type="button"
            disabled={busy}
            onClick={close}
          >
            Отмена
          </button>
          <button className="button primary" disabled={busy || !jql.trim()}>
            {busy ? (
              <LoaderCircle size={16} className="spin" />
            ) : (
              <Check size={16} />
            )}
            Сохранить и обновить
          </button>
        </div>
      </form>
    </DialogFrame>
  );
}

export default function App() {
  const [dashboards, setDashboards] = useState<Dashboard[]>([]),
    [dashboard, setDashboard] = useState<Dashboard>();
  const [status, setStatus] = useState<SyncStatus>(),
    [options, setOptions] = useState<Options>({
      teams: [],
      assignees: [],
      issueTypes: [],
      components: [],
    });
  const [reportFor, setReportFor] = useState("");
  const [report, setReport] = useState<Report>(),
    [error, setError] = useState(""),
    [reportError, setReportError] = useState(""),
    [saving, setSaving] = useState(false),
    [dirty, setDirty] = useState(false),
    [refreshing, setRefreshing] = useState(false);
  const [edit, setEdit] = useState(false),
    [catalog, setCatalog] = useState(false),
    [editing, setEditing] = useState<Widget>();
  const [selection, setSelection] = useState<{
    widget: Widget;
    drill: Partial<Drill>;
    title: string;
  }>();
  const [nameModal, setNameModal] = useState<"new" | "rename" | "duplicate">(),
    [name, setName] = useState(""),
    [nameBusy, setNameBusy] = useState(false);
  const [revision, setRevision] = useState(0),
    [initialLoading, setInitialLoading] = useState(true),
    [sidebar, setSidebar] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false),
    [deleteBusy, setDeleteBusy] = useState(false),
    [trashOpen, setTrashOpen] = useState(false),
    [trashLoading, setTrashLoading] = useState(false),
    [deletedDashboards, setDeletedDashboards] = useState<DeletedDashboard[]>(
      [],
    ),
    [restoring, setRestoring] = useState<string>(),
    [actionError, setActionError] = useState(""),
    [pdfBusy, setPdfBusy] = useState(false);
  const activeDashboardId = useRef<string | undefined>(undefined);
  const reportKey = (d: Dashboard) =>
    JSON.stringify([d.id, d.source, d.filters, d.widgets, revision]);
  const reportFingerprint = dashboard ? reportKey(dashboard) : "";
  const reportCurrent = reportFor === reportFingerprint;
  const dashboardCategories = dashboard?.source.categories ?? [];
  const sourceFingerprint = JSON.stringify(dashboard?.source);
  const lastSync = useRef<string | null>(null);
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const version = useRef(0);
  const metaRequest = useRef(0);
  const metadata = useRef<ReturnType<typeof createMetadataLoader> | null>(null);
  if (!metadata.current) metadata.current = createMetadataLoader();
  const loadMeta = useCallback(async (id: string) => {
    const request = ++metaRequest.current;
    const { status: s, options: o } = await metadata.current!.load(id);
    if (activeDashboardId.current !== id || request !== metaRequest.current)
      return s;
    setStatus(s);
    setOptions(o);
    const syncVersion = JSON.stringify([id, s.dataVersion, s.stale]);
    if (syncVersion !== lastSync.current) {
      lastSync.current = syncVersion;
      setRevision((r) => r + 1);
    }
    return s;
  }, []);
  const activate = (d: Dashboard) => {
    activeDashboardId.current = d.id;
    lastSync.current = null;
    setDashboard(d);
    setStatus(undefined);
    setOptions({ teams: [], assignees: [], issueTypes: [], components: [] });
    setReport(undefined);
  };
  useEffect(() => {
    const controller = new AbortController();
    api<Dashboard[]>("/dashboards", undefined, "GET", controller.signal)
      .then((ds) => {
        if (controller.signal.aborted) return;
        setDashboards(ds);
        const id = localStorage.getItem("ai-pdlc-dashboard");
        const selected = ds.find((d) => d.id === id) ?? ds[0];
        if (selected) activate(selected);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setError(error.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setInitialLoading(false);
      });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    const id = dashboard?.id;
    if (!id) return;
    let cancelled = false,
      polling = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (cancelled || polling || document.hidden) return;
      polling = true;
      let delay = metadataPollDelay(false);
      try {
        const result = await loadMeta(id);
        delay = metadataPollDelay(result.running || !!result.git?.running);
      } catch (error) {
        if (!cancelled && (error as Error).name !== "AbortError")
          setError((error as Error).message);
      } finally {
        polling = false;
        if (!cancelled && !document.hidden)
          timer = setTimeout(() => void poll(), delay);
      }
    };
    const visibility = () => {
      clearTimeout(timer);
      if (!document.hidden) void poll();
    };
    void poll();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      metadata.current!.abort(id);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [dashboard?.id, sourceFingerprint, loadMeta]);
  useEffect(() => {
    if (!dashboard) return;
    const c = new AbortController();
    setReportError("");
    const timer = setTimeout(
      () =>
        api<Report>(
          "/report",
          {
            dashboardId: dashboard.id,
            filters: dashboard.filters,
            widgets: dashboard.widgets,
          },
          "POST",
          c.signal,
        )
          .then((r) => {
            setReport(r);
            setReportFor(reportKey(dashboard));
          })
          .catch((e) => {
            if (e.name !== "AbortError") setReportError(e.message);
          }),
      100,
    );
    return () => {
      c.abort();
      clearTimeout(timer);
    };
  }, [dashboard, revision]);
  const persist = (next: Dashboard) => {
    setDashboard(next);
    setDashboards((ds) => ds.map((d) => (d.id === next.id ? next : d)));
    setDirty(true);
    setSaving(true);
    setError("");
    const currentVersion = ++version.current;
    saveQueue.current = saveQueue.current
      .catch(() => {})
      .then(async () => {
        const saved = await api<Dashboard>(
          `/dashboards/${next.id}`,
          next,
          "PUT",
        );
        if (currentVersion === version.current) {
          setDirty(false);
          setSaving(false);
          setDashboards((ds) => ds.map((d) => (d.id === saved.id ? saved : d)));
        }
      })
      .catch((e) => {
        if (currentVersion === version.current) {
          setSaving(false);
          setError(e.message);
        }
      });
  };
  useEffect(() => {
    if (!dirty) return;
    const prevent = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, [dirty]);
  const updateWidgets = (widgets: Widget[]) =>
    dashboard && persist({ ...dashboard, widgets });
  const updateWidget = (w: Widget) =>
    dashboard &&
    updateWidgets(dashboard.widgets.map((x) => (x.id === w.id ? w : x)));
  const setFilters = (filters: Filters) =>
    dashboard && persist({ ...dashboard, filters });
  const switchDashboard = async (d: Dashboard) => {
    if (dirty) {
      setError(
        "Дождитесь сохранения или повторите сохранение перед переключением.",
      );
      return;
    }
    activate(d);
    setEdit(false);
    setSidebar(false);
    localStorage.setItem("ai-pdlc-dashboard", d.id);
  };
  const syncNow = async () => {
    if (!dashboard) return;
    const id = dashboard.id;
    setRefreshing(true);
    setError("");
    try {
      await api<SyncStatus>("/sync", { dashboardId: id });
      metadata.current!.abort(id);
      await loadMeta(id);
      setRevision((r) => r + 1);
    } catch (e) {
      if (
        activeDashboardId.current === id &&
        (e as Error).name !== "AbortError"
      )
        setError((e as Error).message);
    } finally {
      setRefreshing(false);
    }
  };
  const openName = (kind: "new" | "rename" | "duplicate") => {
    setNameModal(kind);
    setName(
      kind === "new"
        ? "Новый дашборд"
        : kind === "duplicate"
          ? `${dashboard?.name} — копия`.slice(0, 80)
          : (dashboard?.name ?? ""),
    );
  };
  const saveName = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dashboard && nameModal !== "new") return;
    setNameBusy(true);
    setError("");
    try {
      await saveQueue.current;
      if (nameModal === "rename" && dashboard)
        persist({ ...dashboard, name: name.trim() });
      else {
        const created = await api<Dashboard>("/dashboards", {
          name: name.trim(),
          source: dashboard?.source,
          filters: nameModal === "new" ? defaultFilters : dashboard!.filters,
          widgets:
            nameModal === "new"
              ? []
              : dashboard!.widgets.map((w) => ({
                  ...w,
                  id: crypto.randomUUID(),
                })),
        });
        setDashboards((ds) => [...ds, created]);
        activate(created);
        setEdit(true);
        setDirty(false);
        localStorage.setItem("ai-pdlc-dashboard", created.id);
      }
      setNameModal(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setNameBusy(false);
    }
  };
  const saveSource = async (source: SourceSettings) => {
    if (!dashboard) return;
    await saveQueue.current;
    const saved = await api<Dashboard>(
      `/dashboards/${dashboard.id}`,
      { ...dashboard, source },
      "PUT",
    );
    ++version.current;
    ++metaRequest.current;
    metadata.current!.abort(saved.id);
    setDashboard(saved);
    setDashboards((ds) => ds.map((d) => (d.id === saved.id ? saved : d)));
    setDirty(false);
    setSaving(false);
    setError("");
    setSettingsOpen(false);
    setReport(undefined);
    lastSync.current = null;
    setRevision((r) => r + 1);
  };
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const closeSelection = useCallback(() => setSelection(undefined), []);
  const closeEditor = useCallback(() => setEditing(undefined), []);
  const closeCatalog = useCallback(() => setCatalog(false), []);
  const closeName = useCallback(() => setNameModal(undefined), []);
  const closeDelete = useCallback(() => {
    if (!deleteBusy) setDeleteOpen(false);
  }, [deleteBusy]);
  const closeTrash = useCallback(() => {
    if (!restoring) setTrashOpen(false);
  }, [restoring]);
  const deleteCurrent = async () => {
    if (!dashboard || dirty || deleteBusy) return;
    const id = dashboard.id;
    setDeleteBusy(true);
    setActionError("");
    try {
      await saveQueue.current;
      const result = await api<{ dashboards: Dashboard[] }>(
        `/dashboards/${id}`,
        {},
        "DELETE",
      );
      ++version.current;
      ++metaRequest.current;
      metadata.current!.abort(id);
      setDashboards(result.dashboards);
      const next = result.dashboards[0];
      if (next) {
        activate(next);
        localStorage.setItem("ai-pdlc-dashboard", next.id);
      } else {
        activeDashboardId.current = undefined;
        setDashboard(undefined);
        setReport(undefined);
        setStatus(undefined);
        setOptions({
          teams: [],
          assignees: [],
          issueTypes: [],
          components: [],
        });
        localStorage.removeItem("ai-pdlc-dashboard");
      }
      setSelection(undefined);
      setEditing(undefined);
      setEdit(false);
      setError("");
      setReportError("");
      setDeleteOpen(false);
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setDeleteBusy(false);
    }
  };
  const openTrash = async () => {
    setActionError("");
    setTrashOpen(true);
    setTrashLoading(true);
    try {
      setDeletedDashboards(
        await api<DeletedDashboard[]>("/dashboards/deleted"),
      );
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setTrashLoading(false);
    }
  };
  const restoreDashboard = async (id: string) => {
    if (dirty || restoring) return;
    setRestoring(id);
    setActionError("");
    try {
      const restored = await api<Dashboard>(`/dashboards/${id}/restore`, {});
      setDashboards((ds) => [...ds.filter((d) => d.id !== id), restored]);
      setDeletedDashboards((ds) => ds.filter((d) => d.id !== id));
      activate(restored);
      setEdit(false);
      setError("");
      setReportError("");
      localStorage.setItem("ai-pdlc-dashboard", restored.id);
      setTrashOpen(false);
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setRestoring(undefined);
    }
  };
  const exportPdf = async () => {
    if (!dashboard || !report || !status || !reportCurrent || dirty || pdfBusy)
      return;
    const snapshot = structuredClone({
      dashboard,
      report,
      status,
      generatedAt: new Date().toISOString(),
    });
    setPdfBusy(true);
    setError("");
    try {
      const { printPdfReport } = await import("./pdf-export.ts");
      await printPdfReport(snapshot);
    } catch (e) {
      setError(`Не удалось подготовить PDF: ${(e as Error).message}`);
    } finally {
      setPdfBusy(false);
    }
  };
  const activeFilters =
    dashboard &&
    (dashboard.filters.team ||
      dashboard.filters.assignee ||
      dashboard.filters.issueType ||
      dashboard.filters.preset !== "90d");
  const move = (from: number, to: number) => {
    if (!dashboard || from < 0 || to < 0 || to >= dashboard.widgets.length)
      return;
    const widgets = [...dashboard.widgets];
    widgets.splice(to, 0, widgets.splice(from, 1)[0]);
    updateWidgets(widgets);
  };
  return (
    <div className="app-shell">
      <aside className={`sidebar ${sidebar ? "sidebar-open" : ""}`}>
        <a className="brand" href="/" aria-label="Jira Boards, главная">
          <span className="brand-mark">
            <Layers3 size={22} />
          </span>
          <span>
            Jira Boards<span className="brand-sub">JIRA ANALYTICS</span>
          </span>
        </a>
        <div className="workspace">
          <span className="workspace-icon">W</span>
          <div>
            Рабочее пространство<span>Аналитика разработки</span>
          </div>
          <button
            className="icon-button mobile-only"
            onClick={() => setSidebar(false)}
            aria-label="Свернуть меню"
          >
            <PanelLeftClose size={16} />
          </button>
        </div>
        <div className="nav-label">
          ДАШБОРДЫ{" "}
          <button
            className="icon-button small"
            onClick={() => openName("new")}
            aria-label="Создать дашборд"
          >
            <Plus size={15} />
          </button>
        </div>
        <nav>
          {dashboards.map((d) => (
            <button
              key={d.id}
              className={`nav-item ${dashboard?.id === d.id ? "selected" : ""}`}
              onClick={() => void switchDashboard(d)}
            >
              <LayoutDashboard size={17} />
              <span>{d.name}</span>
              {dashboard?.id === d.id && <span className="nav-dot" />}
            </button>
          ))}
        </nav>
        <button className="new-dashboard" onClick={() => openName("new")}>
          <Plus size={16} />
          Новый дашборд
        </button>
        <button className="new-dashboard" onClick={() => void openTrash()}>
          <Trash2 size={16} />
          Удалённые
        </button>
        <div className="sidebar-bottom">
          <div className="source-info">
            <span className="source-icon">
              <Database size={17} />
            </span>
            <div>
              {status?.mode === "jira" ? "Jira подключена" : "Демо-источник"}
              <span>
                <i className={`dot ${status?.error ? "amber" : "green"}`} />
                {status?.error ? "Ошибка синхронизации" : "Данные доступны"}
              </span>
            </div>
          </div>
          <p>
            Следите за задачами.
            <br />
            Находите точки роста.
          </p>
          <div className="sidebar-version">
            Jira Boards <span>v0.1</span>
          </div>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <button
            className="icon-button mobile-only"
            onClick={() => setSidebar((s) => !s)}
            aria-label="Открыть меню"
          >
            <LayoutDashboard size={19} />
          </button>
          <span className="breadcrumb">
            Дашборды <ChevronRight size={13} />
            <strong>{dashboard?.name ?? "Обзор"}</strong>
          </span>
          <div className="topbar-right">
            {status?.mode === "demo" && (
              <span className="demo-badge">
                <span className="dot blue" />
                Демо-режим
              </span>
            )}
            <span className="topbar-divider" />
            <span className="user-avatar">А</span>
          </div>
        </header>
        <main>
          <div className="page-heading">
            <div>
              <div className="eyebrow">АНАЛИТИКА ЗАДАЧ</div>
              <h1>
                {dashboard?.name ?? "Jira Boards"}
                <button
                  className="icon-button title-edit"
                  onClick={() => openName("rename")}
                  aria-label="Переименовать дашборд"
                  disabled={!dashboard}
                >
                  <Pencil size={15} />
                </button>
              </h1>
              <p>Задачи, команды и процессы в одном месте</p>
            </div>
            <div className="heading-actions">
              <button
                className="button"
                onClick={() => void exportPdf()}
                disabled={
                  !dashboard ||
                  !report ||
                  !status ||
                  !reportCurrent ||
                  dirty ||
                  !!reportError ||
                  pdfBusy
                }
                title="Отчёт A4 · в диалоге печати выберите «Сохранить в PDF»"
                aria-label="Экспортировать дашборд в PDF"
              >
                {pdfBusy ? (
                  <LoaderCircle size={16} className="spin" />
                ) : (
                  <FileDown size={16} />
                )}
                PDF
              </button>
              <button
                className="button source-settings-button"
                onClick={() => setSettingsOpen(true)}
                disabled={!dashboard || dirty}
                aria-label="Настройки дашборда"
              >
                <Settings2 size={16} />
                Настройки
              </button>
              <button
                className="button icon-only"
                title="Дублировать дашборд"
                aria-label="Дублировать дашборд"
                onClick={() => openName("duplicate")}
                disabled={!dashboard || dirty}
              >
                <Copy size={16} />
              </button>
              <button
                className={`button ${edit ? "primary" : ""}`}
                onClick={() => setEdit((v) => !v)}
                disabled={!dashboard}
              >
                {edit ? <Check size={16} /> : <SlidersHorizontal size={16} />}
                {edit ? "Готово" : "Настроить"}
              </button>
              <button
                className="button danger dashboard-delete"
                title="Удалить дашборд"
                aria-label="Удалить дашборд"
                disabled={!dashboard || dirty || saving || deleteBusy}
                onClick={() => {
                  setActionError("");
                  setDeleteOpen(true);
                }}
              >
                <Trash2 size={16} />
                Удалить
              </button>
            </div>
          </div>
          <div className="status-line">
            <div className="sync-state">
              <span className={`dot ${status?.error ? "amber" : "green"}`} />
              {refreshing || status?.running
                ? status?.progress
                  ? `Загружено: ${status.progress.loadedIssues.toLocaleString("ru")}${status.progress.total !== null ? ` из ${status.progress.total.toLocaleString("ru")}` : " задач"} · страница ${status.progress.page}`
                  : "Синхронизация…"
                : status?.lastSuccess
                  ? `Обновлено ${formatDate(status.lastSuccess, status.timezone, true)}`
                  : "Ожидаем первую синхронизацию"}
              <span className="status-separator">·</span>
              <span>{status?.timezone ?? "Europe/Moscow"}</span>
              <button
                className="text-button"
                onClick={() => void syncNow()}
                disabled={!dashboard || refreshing || status?.running}
                aria-label="Обновить данные"
              >
                <RefreshCw
                  size={13}
                  className={refreshing || status?.running ? "spin" : ""}
                />
                Обновить
              </button>
            </div>
            <span className="save-state" aria-live="polite">
              {saving ? (
                <>
                  <LoaderCircle size={12} className="spin" />
                  Сохраняем…
                </>
              ) : dirty ? (
                <button
                  className="text-button danger"
                  onClick={() => dashboard && persist(dashboard)}
                >
                  Повторить сохранение
                </button>
              ) : (
                <>
                  <CheckCircle2 size={12} />
                  Сохранено
                </>
              )}
            </span>
          </div>
          {(error || status?.error) && (
            <div className="error-banner" role="alert">
              <Activity size={17} />
              <div>
                {error || status?.error}
                {status?.error && (
                  <small>
                    {status.lastSuccess
                      ? "Показан последний успешно загруженный набор."
                      : "Успешных загрузок ещё не было."}
                  </small>
                )}
              </div>
              <button className="text-button" onClick={() => void syncNow()}>
                Повторить
              </button>
            </div>
          )}
          {status?.git && (
            <div className="info-note" role="status">
              <Database size={17} />
              <div>
                Bitbucket · {status.git.repositories} репозиториев ·{" "}
                {status.git.months} мес.
                <p>
                  {status.git.running
                    ? "Выполняется анализ Git…"
                    : status.git.pending
                      ? "Первый анализ Git ещё не завершён."
                      : `Последний анализ: ${new Date(status.git.lastSuccess!).toLocaleString("ru-RU")}`}
                </p>
                {status.git.error && (
                  <p className="error-text">{status.git.error}</p>
                )}
                {status.git.pending && (
                  <p>
                    Показатели по признакам Git появятся после успешного анализа
                    всех выбранных репозиториев.
                  </p>
                )}
              </div>
            </div>
          )}
          {status?.fieldsPending && (
            <div className="error-banner" role="status">
              <Database size={17} />
              <div>
                В сохранённом наборе ещё нет компонентов.
                <small>
                  Обновите данные Jira. Виджеты по меткам продолжают работать,
                  расчёты по компонентам появятся после успешной выгрузки.
                </small>
              </div>
              <button
                className="text-button"
                disabled={refreshing || status.running}
                onClick={() => void syncNow()}
              >
                Обновить
              </button>
            </div>
          )}
          {status?.stale && (
            <div className="error-banner" role="status">
              <Database size={17} />
              <div>
                Новый JQL ещё не загружен.
                <small>
                  Показаны последние успешные данные этого дашборда по
                  предыдущему JQL. После успешной синхронизации выборка
                  обновится.
                </small>
              </div>
            </div>
          )}
          {dashboard && (
            <>
              <section
                className="filter-bar card"
                aria-label="Фильтры дашборда"
              >
                <label className="select-label period-select">
                  <span>
                    <CalendarDays size={12} />
                    Период
                  </span>
                  <span className="select-wrap">
                    <select
                      aria-label="Период"
                      value={dashboard.filters.preset}
                      onChange={(e) => {
                        const preset = e.target.value as Filters["preset"];
                        setFilters({
                          ...dashboard.filters,
                          preset,
                          ...(preset === "custom"
                            ? {
                                from:
                                  report?.from ??
                                  new Date().toISOString().slice(0, 10),
                                to:
                                  report?.to ??
                                  new Date().toISOString().slice(0, 10),
                              }
                            : {}),
                        });
                      }}
                    >
                      {presets.map((p) => (
                        <option key={p.value} value={p.value}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                    <ChevronDown size={14} />
                  </span>
                </label>
                <div className="filter-divider" />
                <DimensionFields
                  value={dashboard.filters}
                  options={options}
                  onChange={(f) => setFilters({ ...dashboard.filters, ...f })}
                />
                <button
                  className="icon-button reset-filter"
                  onClick={() => setFilters({ ...defaultFilters })}
                  disabled={!activeFilters}
                  aria-label="Сбросить фильтры"
                  title="Сбросить фильтры"
                >
                  <RefreshCw size={15} />
                </button>
                {dashboard.filters.preset === "custom" && (
                  <div className="date-range">
                    <label>
                      С{" "}
                      <input
                        type="date"
                        aria-label="Дата начала"
                        value={dashboard.filters.from ?? ""}
                        onChange={(e) =>
                          setFilters({
                            ...dashboard.filters,
                            from: e.target.value,
                          })
                        }
                      />
                    </label>
                    <span>—</span>
                    <label>
                      По{" "}
                      <input
                        type="date"
                        aria-label="Дата окончания"
                        value={dashboard.filters.to ?? ""}
                        onChange={(e) =>
                          setFilters({
                            ...dashboard.filters,
                            to: e.target.value,
                          })
                        }
                      />
                    </label>
                  </div>
                )}
              </section>
              <div className="section-caption">
                <span>
                  {report
                    ? `${formatDate(report.from, report.timezone)} — ${formatDate(report.to, report.timezone)}`
                    : "Выбранный период"}
                  <span className="status-separator">·</span>По закрытым задачам
                </span>
                <span className="label-caption">
                  Категории{" "}
                  <code>
                    {dashboardCategories.map((c) => c.name).join(", ") ||
                      "Не заданы"}
                  </code>
                </span>
              </div>
              {edit && (
                <div className="edit-banner">
                  <Settings2 size={17} />
                  <div>
                    <strong>Настройка дашборда</strong>
                    <span>
                      Добавляйте виджеты, меняйте настройки и порядок. Изменения
                      сохраняются автоматически.
                    </span>
                  </div>
                  <button
                    className="button primary"
                    onClick={() => setCatalog(true)}
                    disabled={dashboard.widgets.length >= 30}
                  >
                    <Plus size={16} />
                    Добавить виджет
                  </button>
                </div>
              )}
              {reportError ? (
                <div className="error-banner" role="alert">
                  {reportError}
                </div>
              ) : (
                <div className="widget-grid">
                  {dashboard.widgets.map((w, index) => (
                    <WidgetCard
                      key={w.id}
                      widget={w}
                      data={
                        reportCurrent
                          ? report?.widgets.find((r) => r.id === w.id)
                          : undefined
                      }
                      edit={edit}
                      index={index}
                      count={dashboard.widgets.length}
                      onEdit={() => setEditing(w)}
                      onRemove={() =>
                        updateWidgets(
                          dashboard.widgets.filter((x) => x.id !== w.id),
                        )
                      }
                      onMove={(delta) => move(index, index + delta)}
                      onDrop={(id) =>
                        move(
                          dashboard.widgets.findIndex((x) => x.id === id),
                          index,
                        )
                      }
                      onDrill={(drill, title) =>
                        setSelection({ widget: w, drill, title })
                      }
                      onScope={(scope) => updateWidget({ ...w, scope })}
                      categories={dashboardCategories}
                      onCategories={(categoryIds) =>
                        updateWidget({ ...w, categoryIds })
                      }
                      onSort={(sortBy) =>
                        updateWidget({
                          ...w,
                          sortBy,
                          sortDirection:
                            w.sortBy === sortBy
                              ? w.sortDirection === "asc"
                                ? "desc"
                                : "asc"
                              : sortBy === "name"
                                ? "asc"
                                : "desc",
                        })
                      }
                    />
                  ))}
                </div>
              )}
              {!dashboard.widgets.length && (
                <div className="dashboard-empty card">
                  <span className="empty-icon">
                    <LayoutDashboard size={30} />
                  </span>
                  <h2>Ваш дашборд начинается здесь</h2>
                  <p>
                    Добавьте первый виджет, чтобы увидеть данные по задачам.
                  </p>
                  <button
                    className="button primary"
                    onClick={() => {
                      setEdit(true);
                      setCatalog(true);
                    }}
                  >
                    <Plus size={16} />
                    Добавить виджет
                  </button>
                </div>
              )}
            </>
          )}
          {initialLoading && (
            <div className="loading-area">
              <LoaderCircle className="spin" size={25} />
              Загружаем дашборд…
            </div>
          )}
          {!initialLoading && !dashboard && (
            <div className="dashboard-empty card">
              <h2>
                {error ? "Не удалось загрузить дашборды" : "Пока нет дашбордов"}
              </h2>
              <p>
                {error
                  ? "Проверьте соединение с сервером."
                  : "Создайте новый или восстановите удалённый."}
              </p>
              <div className="empty-actions">
                {error ? (
                  <button
                    className="button"
                    onClick={() => window.location.reload()}
                  >
                    Повторить
                  </button>
                ) : (
                  <>
                    <button
                      className="button primary"
                      onClick={() => openName("new")}
                    >
                      <Plus size={16} />
                      Создать дашборд
                    </button>
                    <button className="button" onClick={() => void openTrash()}>
                      <Undo2 size={16} />
                      Восстановить
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
          <footer className="page-footer">
            <span>
              <Layers3 size={14} /> Jira Boards
            </span>
            <span>
              {status?.mode === "demo"
                ? "Синтетические данные · ссылки Jira демонстрационные"
                : "Источник: Jira · текущие атрибуты задач"}
              <span className="status-separator">·</span>Обновление{" "}
              {status?.intervalMinutes
                ? `каждые ${status.intervalMinutes} мин`
                : "вручную"}
            </span>
          </footer>
        </main>
      </div>
      {deleteOpen && dashboard && (
        <DialogFrame title="Удалить дашборд?" onClose={closeDelete}>
          <div className="drawer-content">
            <p className="delete-description">
              «{dashboard.name}» переместится в раздел «Удалённые». Его можно
              будет восстановить вместе с настройками и виджетами.
            </p>
            <div className="info-note">
              <CircleHelp size={17} />
              <span>
                Задачи в Jira останутся на месте. Неиспользуемая выгрузка этого
                дашборда остановится.
              </span>
            </div>
            {actionError && (
              <p className="action-error" role="alert">
                {actionError}
              </p>
            )}
            <div className="drawer-actions">
              <button
                className="button"
                disabled={deleteBusy}
                onClick={closeDelete}
              >
                Отмена
              </button>
              <button
                className="button destructive"
                disabled={deleteBusy}
                onClick={() => void deleteCurrent()}
              >
                {deleteBusy ? (
                  <LoaderCircle size={16} className="spin" />
                ) : (
                  <Trash2 size={16} />
                )}
                Удалить дашборд
              </button>
            </div>
          </div>
        </DialogFrame>
      )}
      {trashOpen && (
        <DialogFrame title="Удалённые дашборды" onClose={closeTrash}>
          <div className="drawer-content">
            <p className="muted">
              Восстановление возвращает название, виджеты, фильтры и настройки
              источника.
            </p>
            {actionError && (
              <p className="action-error" role="alert">
                {actionError}
                <button
                  className="text-button"
                  onClick={() => void openTrash()}
                >
                  Повторить
                </button>
              </p>
            )}
            {dirty && (
              <p className="action-error">
                Перед восстановлением дождитесь сохранения текущего дашборда.
              </p>
            )}
            {trashLoading ? (
              <p className="trash-loading">
                <LoaderCircle size={18} className="spin" />
                Загружаем…
              </p>
            ) : (
              <div className="trash-list">
                {!deletedDashboards.length && !actionError && (
                  <div className="trash-empty">
                    <Trash2 size={30} />
                    <h3>Здесь пока пусто</h3>
                    <p>Удалённые дашборды появятся в этом списке.</p>
                  </div>
                )}
                {deletedDashboards.map((d) => (
                  <div className="trash-item" key={d.id}>
                    <div>
                      <strong>{d.name}</strong>
                      <small>
                        Удалён{" "}
                        {formatDate(
                          d.deletedAt,
                          status?.timezone ?? "Europe/Moscow",
                          true,
                        )}
                      </small>
                    </div>
                    <button
                      className="button"
                      disabled={!!restoring || dirty}
                      onClick={() => void restoreDashboard(d.id)}
                    >
                      {restoring === d.id ? (
                        <LoaderCircle size={15} className="spin" />
                      ) : (
                        <Undo2 size={15} />
                      )}
                      Восстановить
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </DialogFrame>
      )}
      {catalog && dashboard && (
        <DialogFrame title="Добавить виджет" onClose={closeCatalog}>
          <div className="drawer-content">
            <p className="muted">Выберите способ посмотреть на ваши данные.</p>
            <div className="catalog">
              {kinds.map((k) => {
                const Icon = icons[k.type];
                return (
                  <button
                    className="catalog-item"
                    key={k.type}
                    onClick={() => {
                      const w = newWidget(k.type, crypto.randomUUID());
                      updateWidgets([...dashboard.widgets, w]);
                      setCatalog(false);
                      setEditing(w);
                    }}
                  >
                    <span className="catalog-icon">
                      <Icon size={23} />
                    </span>
                    <span>
                      <strong>{k.title}</strong>
                      <small>{k.desc}</small>
                    </span>
                    <Plus size={18} />
                  </button>
                );
              })}
            </div>
            <div className="info-note">
              <CircleHelp size={17} />
              <span>
                Каждый виджет учитывает общие фильтры. Дополнительные условия
                можно задать в настройках.
              </span>
            </div>
          </div>
        </DialogFrame>
      )}
      {settingsOpen && dashboard && (
        <SourceEditor
          source={dashboard.source}
          options={options}
          widgets={dashboard.widgets}
          demo={status?.mode !== "jira"}
          onSave={saveSource}
          onClose={closeSettings}
        />
      )}
      {editing && (
        <WidgetEditor
          widget={editing}
          options={options}
          categories={dashboardCategories}
          onSave={(w) => {
            updateWidget(w);
            setEditing(undefined);
          }}
          onClose={closeEditor}
        />
      )}
      {selection && dashboard && (
        <IssueDrawer
          dashboardId={dashboard.id}
          selection={selection}
          filters={dashboard.filters}
          zone={status?.timezone ?? "Europe/Moscow"}
          categories={dashboardCategories}
          onClose={closeSelection}
        />
      )}
      {nameModal && (
        <DialogFrame
          title={
            nameModal === "new"
              ? "Новый дашборд"
              : nameModal === "rename"
                ? "Переименовать дашборд"
                : "Дублировать дашборд"
          }
          onClose={closeName}
        >
          <form className="drawer-content" onSubmit={saveName}>
            <p className="muted">
              {nameModal === "duplicate"
                ? "Копия сохранит виджеты, их настройки и фильтры."
                : "Назовите дашборд так, чтобы его было легко найти."}
            </p>
            <label className="field">
              Название
              <input
                required
                autoFocus
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <div className="drawer-actions">
              <button className="button" type="button" onClick={closeName}>
                Отмена
              </button>
              <button
                className="button primary"
                disabled={nameBusy || !name.trim()}
              >
                {nameBusy && <LoaderCircle size={15} className="spin" />}
                {nameModal === "rename" ? "Сохранить" : "Создать"}
              </button>
            </div>
          </form>
        </DialogFrame>
      )}
    </div>
  );
}
