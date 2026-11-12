import { categoryFieldName } from "../shared/git.ts";
import { renderToStaticMarkup } from "react-dom/server";
import { categorySelectionName } from "../shared/categories.ts";
import { tableColumnName } from "../shared/table.ts";
import type {
  Bucket,
  Category,
  Dashboard,
  DimensionFilters,
  Report,
  SyncStatus,
  Widget,
  WidgetReport,
} from "../shared/model.ts";

export type PdfSnapshot = {
  dashboard: Dashboard;
  report: Report;
  status: SyncStatus;
  generatedAt: string;
};
const number = (n: number) =>
  new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 }).format(n);
const percent = (n: number | null) => (n === null ? "—" : `${number(n)}%`);
const date = (iso: string) => iso.slice(0, 10).split("-").reverse().join(".");
const timestamp = (iso: string, zone: string) =>
  new Intl.DateTimeFormat("ru-RU", {
    timeZone: zone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(iso));
const dimensions = (filters: DimensionFilters) =>
  [
    filters.team && `Команда: ${filters.team}`,
    filters.assignee && `Исполнитель: ${filters.assignee}`,
    filters.issueType && `Тип: ${filters.issueType}`,
  ]
    .filter(Boolean)
    .join(" · ");

const styles = `
@page { size: A4 portrait; margin: 15mm 14mm 18mm; @bottom-left { content: "JIRA BOARDS / АНАЛИТИКА ЗАДАЧ"; font: 8pt Arial; color: #7b869b; } @bottom-right { content: counter(page); font: 9pt Arial; color: #7b869b; } }
* { box-sizing: border-box; } html { color-scheme: light; } body { margin: 0; color: #23334e; background: #fff; font: 10pt/1.55 "Segoe UI", Arial, sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
h1,h2,h3,p { margin: 0; } .cover { border-top: 5px solid #3566eb; padding-top: 22px; margin-bottom: 24px; } .masthead { display: flex; justify-content: space-between; align-items: center; margin-bottom: 30px; } .brand { letter-spacing: 2px; color: #3566eb; font-size: 10pt; font-weight: 800; } .tag { background: #edf2ff; color: #3566eb; padding: 5px 11px; border-radius: 5px; font-size: 8pt; font-weight: 700; } .eyebrow { font-size: 8pt; color: #78869c; text-transform: uppercase; letter-spacing: 1.8px; margin-bottom: 8px; } h1 { font-size: 27pt; line-height: 1.18; letter-spacing: -1px; font-weight: 750; overflow-wrap: anywhere; } .period { font-size: 15pt; margin-top: 15px; color: #3566eb; font-weight: 600; } .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 16px; } .chip { border: 1px solid #e0e6f0; border-radius: 5px; padding: 4px 9px; font-size: 8pt; overflow-wrap: anywhere; max-width: 100%; } .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 12px 20px; margin-top: 22px; padding: 15px 0; border-top: 1px solid #e4e9f2; border-bottom: 1px solid #e4e9f2; } .meta small { display: block; color: #8290a5; font-size: 8pt; } .meta strong { font-size: 9pt; font-weight: 600; } .notice { padding: 10px 13px; margin-top: 12px; border-left: 3px solid #d6a33d; background: #fff8e9; color: #7e6024; font-size: 9pt; } .section { margin: 0 0 22px; } .section-heading { display: flex; gap: 12px; align-items: flex-start; margin-bottom: 13px; break-after: avoid; } .index { background: #edf2ff; color: #3566eb; font-size: 10pt; font-weight: 700; min-width: 30px; height: 30px; display: flex; align-items: center; justify-content: center; border-radius: 7px; } h2 { font-size: 14pt; line-height: 1.35; overflow-wrap: anywhere; } .caption { color: #7b889d; font-size: 8pt; margin-top: 3px; overflow-wrap: anywhere; } .kpi-card { border: 1px solid #dfe6f2; border-radius: 10px; padding: 20px; background: #f8faff; break-inside: avoid; } .kpi-top { display: flex; align-items: center; gap: 28px; } .kpi-value { font-size: 44pt; color: #3566eb; letter-spacing: -2px; line-height: 1.15; font-weight: 750; } .kpi-sub { font-size: 10pt; color: #697991; } .track { height: 5px; background: #e3eafa; border-radius: 5px; margin: 16px 0; overflow: hidden; } .track span { display: block; height: 100%; background: #3566eb; } .breakdown { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px 22px; border-top: 1px solid #e0e7f3; padding-top: 13px; } .breakdown > div { min-width: 0; overflow-wrap: anywhere; } .breakdown small { display: block; color: #7b889d; font-size: 8pt; } .breakdown strong { font-size: 13pt; } .chart-panel { border: 1px solid #e0e6f0; border-radius: 9px; padding: 13px 10px 8px; margin-bottom: 10px; break-inside: avoid; } svg { display: block; width: 100%; height: auto; } svg text { font: 10px "Segoe UI", Arial, sans-serif; fill: #7b889d; } .chart-summary { display: flex; gap: 24px; margin-bottom: 12px; font-size: 9pt; } .chart-summary strong { color: #23334e; } .legend { display: flex; justify-content: flex-end; gap: 15px; color: #6f7e94; font-size: 8pt; } .legend span::before { content: ""; display: inline-block; width: 8px; height: 8px; background: #3566eb; border-radius: 2px; margin-right: 5px; } .legend span:first-child::before { background: #b8cafb; } .chart-range { font-size: 8pt; color: #8290a5; margin-left: 8px; } table { border-collapse: collapse; width: 100%; font-size: 9pt; } thead { display: table-header-group; } tr { break-inside: avoid; } th { color: #728099; text-align: right; font-size: 8pt; padding: 9px 10px; border-bottom: 1px solid #d5dfef; background: #f3f6fc; } th:first-child,td:first-child { text-align: left; } td { text-align: right; padding: 9px 10px; border-bottom: 1px solid #e9edf5; vertical-align: top; } td:first-child { overflow-wrap: anywhere; width: 46%; } tbody tr:nth-child(even) { background: #fafbfe; } .share { color: #3566eb; font-weight: 700; } .empty { border: 1px dashed #d9e2f0; padding: 25px; border-radius: 8px; color: #8290a5; text-align: center; } .methodology { margin-top: 28px; padding-top: 18px; border-top: 2px solid #3566eb; } .methodology h2 { font-size: 12pt; margin-bottom: 10px; } .methodology p { font-size: 8pt; color: #718096; margin: 6px 0; } .query { white-space: pre-wrap; overflow-wrap: anywhere; background: #f5f7fb; padding: 10px 12px; border-radius: 5px; color: #4f607a; font: 8pt/1.6 Consolas, monospace; } .footer { border-top: 1px solid #e4e9f2; margin-top: 20px; padding-top: 10px; color: #8290a5; font-size: 8pt; display: flex; justify-content: space-between; gap: 12px; }
@media screen { body { max-width: 794px; padding: 48px 52px; margin: auto; } }
@media print { .cover, .section-heading, .methodology h2 { break-inside: avoid; } h2,h3 { break-after: avoid; } p { orphans: 3; widows: 3; } }
`;

function Chart({
  buckets,
  coverage,
}: {
  buckets: Bucket[];
  coverage: boolean;
}) {
  const width = 640,
    height = 220,
    left = 43,
    top = 18,
    right = 14,
    bottom = 34;
  const plotWidth = width - left - right,
    plotHeight = height - top - bottom;
  const maximum = coverage
    ? 100
    : Math.max(
        1,
        Math.ceil(
          Math.max(0, ...buckets.flatMap((b) => [b.created, b.closed])) / 4,
        ),
      ) * 4;
  const x = (index: number) =>
    left + (plotWidth * (index + 0.5)) / buckets.length;
  const y = (value: number) => top + plotHeight * (1 - value / maximum);
  // Separate paths preserve gaps where the denominator is zero.
  const segments: string[] = [];
  let segment = "";
  buckets.forEach((b, i) => {
    if (b.coverage === null) {
      if (segment) segments.push(segment);
      segment = "";
    } else segment += `${segment ? " L" : "M"}${x(i)},${y(b.coverage)}`;
  });
  if (segment) segments.push(segment);
  const labelStep = Math.max(1, Math.ceil(buckets.length / 7));
  const barWidth = Math.min(19, (plotWidth / buckets.length) * 0.31);
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={
        coverage ? "Динамика покрытия категорий" : "Заведено и закрыто задач"
      }
    >
      {[0, 1, 2, 3, 4].map((i) => {
        const value = (maximum * i) / 4;
        return (
          <g key={i}>
            <line
              x1={left}
              x2={width - right}
              y1={y(value)}
              y2={y(value)}
              stroke="#e8edf5"
              strokeDasharray="3 4"
            />
            <text x={left - 9} y={y(value) + 4} textAnchor="end">
              {coverage ? `${value}%` : number(Math.round(value))}
            </text>
          </g>
        );
      })}
      {coverage ? (
        <>
          {segments.map((d, i) => (
            <path
              key={i}
              d={d}
              fill="none"
              stroke="#3566eb"
              strokeWidth={2.5}
              strokeLinejoin="round"
            />
          ))}
          {buckets.map((b, i) =>
            b.coverage === null ? null : (
              <g key={b.key}>
                <circle
                  cx={x(i)}
                  cy={y(b.coverage)}
                  r={3.5}
                  fill="#fff"
                  stroke="#3566eb"
                  strokeWidth={2}
                />
                <title>{`${b.label}: ${percent(b.coverage)} · ${b.matched} / ${b.total}`}</title>
                {buckets.length <= 9 && (
                  <text x={x(i)} y={y(b.coverage) - 9} textAnchor="middle">
                    {percent(b.coverage)}
                  </text>
                )}
              </g>
            ),
          )}
        </>
      ) : (
        buckets.map((b, i) => (
          <g key={b.key}>
            {(["created", "closed"] as const).map((kind, j) => (
              <g key={kind}>
                <rect
                  x={x(i) + (j ? 1.5 : -barWidth - 1.5)}
                  y={y(b[kind])}
                  width={barWidth}
                  height={Math.max(0, y(0) - y(b[kind]))}
                  rx={2}
                  fill={j ? "#3566eb" : "#b8cafb"}
                />
                <title>{`${b.label}: ${kind === "created" ? "Заведено" : "Закрыто"} ${b[kind]}`}</title>
                {buckets.length <= 9 && (
                  <text
                    x={x(i) + (j ? barWidth / 2 + 1.5 : -barWidth / 2 - 1.5)}
                    y={y(b[kind]) - 6}
                    textAnchor="middle"
                  >
                    {number(b[kind])}
                  </text>
                )}
              </g>
            ))}
          </g>
        ))
      )}
      {buckets.map((b, i) =>
        i % labelStep === 0 || i === buckets.length - 1 ? (
          <text key={b.key} x={x(i)} y={height - 9} textAnchor="middle">
            {date(b.key)}
          </text>
        ) : null,
      )}
    </svg>
  );
}

function WidgetSection({
  widget,
  data,
  index,
  categories,
}: {
  widget: Widget;
  data: WidgetReport;
  index: number;
  categories: Category[];
}) {
  const categoryName = categorySelectionName(categories, widget.categoryIds);
  const coverage = widget.type === "coverage";
  const scope =
    widget.type === "flow" && widget.scope === "all"
      ? "Вся выборка"
      : categoryName;
  const filters = dimensions(widget.filters);
  return (
    <section className="section">
      <div className="section-heading">
        <span className="index">{String(index + 1).padStart(2, "0")}</span>
        <div>
          <h2>{widget.title}</h2>
          <p className="caption">
            {scope}
            {widget.type === "table"
              ? ` · По ${widget.groupBy === "team" ? "командам" : "исполнителям"}`
              : widget.type !== "kpi"
                ? ` · По ${widget.interval === "week" ? "неделям" : "месяцам"}`
                : " · Закрытые задачи"}
            {filters && ` · Дополнительно: ${filters}`}
            {widget.type === "table" && (
              <>
                {widget.hideZeroRows && ` · Строки с 0 ${categoryName} скрыты`}
                {` · Сортировка: ${tableColumnName(widget, widget.sortBy, categoryName)}, по ${widget.sortDirection === "asc" ? "возрастанию" : "убыванию"}`}
              </>
            )}
          </p>
        </div>
      </div>
      {data.unavailableReason ? (
        <p className="notice">{data.unavailableReason}</p>
      ) : widget.type === "kpi" ? (
        <div className="kpi-card">
          <div className="kpi-top">
            <div className="kpi-value">{percent(data.counts.coverage)}</div>
            <div className="kpi-sub">
              <strong>{number(data.counts.matched)}</strong> задач ·{" "}
              {categoryName}
              <br />
              из {number(data.counts.total)} закрытых за период
            </div>
          </div>
          <div className="track">
            <span style={{ width: `${data.counts.coverage ?? 0}%` }} />
          </div>
          <div className="breakdown">
            {categories
              .filter((category) => data.breakdown[category.id])
              .map((category) => (
                <div key={category.id}>
                  <small>{category.name}</small>
                  <strong>
                    {number(data.breakdown[category.id].matched)}
                  </strong>{" "}
                  <span className="caption">
                    / {percent(data.breakdown[category.id].coverage)}
                  </span>
                </div>
              ))}
          </div>
        </div>
      ) : widget.type === "table" ? (
        data.groups.length ? (
          <table>
            <thead>
              <tr>
                <th>{widget.groupBy === "team" ? "Команда" : "Исполнитель"}</th>
                <th>{categoryName}</th>
                <th>Всего закрыто</th>
                <th>Доля</th>
              </tr>
            </thead>
            <tbody>
              {data.groups.map((group) => (
                <tr key={group.name}>
                  <td>{group.name}</td>
                  <td>{number(group.matched)}</td>
                  <td>{number(group.total)}</td>
                  <td className="share">{percent(group.coverage)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="empty">
            {widget.hideZeroRows
              ? `За выбранный период нет закрытых задач · ${categoryName}. Строки с нулевым покрытием скрыты.`
              : "За выбранный период нет закрытых задач"}
          </div>
        )
      ) : (
        <>
          <div className="chart-summary">
            {coverage ? (
              <span>
                <strong>{percent(data.counts.coverage)}</strong> ·{" "}
                {number(data.counts.matched)} из {number(data.counts.total)}{" "}
                закрытых
              </span>
            ) : (
              <>
                <span>
                  Заведено{" "}
                  <strong>
                    {number(
                      data.buckets.reduce((sum, b) => sum + b.created, 0),
                    )}
                  </strong>
                </span>
                <span>
                  Закрыто{" "}
                  <strong>
                    {number(data.buckets.reduce((sum, b) => sum + b.closed, 0))}
                  </strong>
                </span>
              </>
            )}
          </div>
          {Array.from(
            { length: Math.ceil(data.buckets.length / 18) },
            (_, i) => {
              const chunk = data.buckets.slice(i * 18, (i + 1) * 18);
              return (
                <div className="chart-panel" key={i}>
                  {!coverage && (
                    <div className="legend">
                      <span>Заведено</span>
                      <span>Закрыто</span>
                    </div>
                  )}
                  <Chart buckets={chunk} coverage={coverage} />
                  <p className="chart-range">
                    {date(chunk[0].key)} — {date(chunk.at(-1)!.end)} · границы
                    периода ограничены фильтрами отчёта
                  </p>
                </div>
              );
            },
          )}
          {!data.buckets.length && (
            <div className="empty">Нет данных для графика</div>
          )}
        </>
      )}
    </section>
  );
}

export function pdfFilename(snapshot: PdfSnapshot): string {
  const safeName =
    snapshot.dashboard.name
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 90) || "Дашборд";
  return `${safeName} — ${snapshot.report.from}_${snapshot.report.to}`;
}

export function renderPdfReport({
  dashboard,
  report,
  status,
  generatedAt,
}: PdfSnapshot): string {
  const byId = new Map(report.widgets.map((widget) => [widget.id, widget]));
  if (dashboard.widgets.some((widget) => !byId.has(widget.id)))
    throw new Error("Дождитесь загрузки всех виджетов.");
  return (
    "<!doctype html>" +
    renderToStaticMarkup(
      <html lang="ru">
        <head>
          <meta charSet="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>{dashboard.name}</title>
          <style>{styles}</style>
        </head>
        <body>
          <header className="cover">
            <div className="masthead">
              <span className="brand">JIRA BOARDS / ANALYTICS</span>
              <span className="tag">
                {status.mode === "demo"
                  ? "ДЕМОНСТРАЦИОННЫЙ ОТЧЁТ"
                  : "ОТЧЁТ ПО ДАННЫМ JIRA"}
              </span>
            </div>
            <p className="eyebrow">Аналитика задач Jira</p>
            <h1>{dashboard.name}</h1>
            <p className="period">
              {date(report.from)} — {date(report.to)}
            </p>
            <div className="chips">
              <span className="chip">
                {dashboard.filters.team
                  ? `Команда: ${dashboard.filters.team}`
                  : "Все команды"}
              </span>
              <span className="chip">
                {dashboard.filters.assignee
                  ? `Исполнитель: ${dashboard.filters.assignee}`
                  : "Все исполнители"}
              </span>
              <span className="chip">
                {dashboard.filters.issueType
                  ? `Тип: ${dashboard.filters.issueType}`
                  : "Все типы задач"}
              </span>
              <span className="chip">{report.timezone}</span>
            </div>
            <div className="meta">
              <div>
                <small>Отчёт сформирован</small>
                <strong>{timestamp(generatedAt, report.timezone)}</strong>
              </div>
              <div>
                <small>Последняя успешная выгрузка</small>
                <strong>
                  {status.lastSuccess
                    ? timestamp(status.lastSuccess, report.timezone)
                    : "Ещё не завершена"}
                </strong>
              </div>
              <div>
                <small>Задач в исходном наборе до фильтров</small>
                <strong>{number(status.count)}</strong>
              </div>
              <div>
                <small>Источник</small>
                <strong>
                  {status.mode === "demo"
                    ? "Синтетические демонстрационные данные"
                    : "Jira · сохранённый срез"}
                </strong>
              </div>
            </div>
            {status.stale && (
              <p className="notice">
                Данные получены по предыдущему JQL. Текущий запрос ещё не
                применён к сохранённому набору.
              </p>
            )}
            {!status.lastSuccess && (
              <p className="notice">
                Первая выгрузка ещё не завершена. Нулевые показатели не означают
                отсутствие задач в Jira.
              </p>
            )}
            {status.git && (
              <p className="notice">
                Bitbucket: {status.git.repositories} репозиториев, глубина{" "}
                {status.git.months} мес.{" "}
                {status.git.pending
                  ? "Анализ не завершён."
                  : `Последний анализ: ${timestamp(status.git.lastSuccess!, report.timezone)}.`}{" "}
                {status.git.running && "Выполняется обновление Git."}{" "}
                {status.git.error && `Ошибка обновления: ${status.git.error}`}
              </p>
            )}
            {status.error && (
              <p className="notice">
                Последняя попытка обновления завершилась ошибкой. В отчёте
                используется доступный сохранённый срез.
              </p>
            )}
            {status.running && status.lastSuccess && (
              <p className="notice">
                В момент экспорта выполнялось обновление. Показатели относятся к
                последней завершённой выгрузке.
              </p>
            )}
          </header>
          {dashboard.widgets.map((widget, index) => (
            <WidgetSection
              key={widget.id}
              widget={widget}
              data={byId.get(widget.id)!}
              index={index}
              categories={dashboard.source.categories}
            />
          ))}
          {!dashboard.widgets.length && (
            <div className="empty">В дашборде пока нет виджетов.</div>
          )}
          <section className="methodology">
            <h2>Как читать отчёт</h2>
            <p>
              Покрытие = закрытые задачи, соответствующие хотя бы одной из
              выбранных категорий / все закрытые задачи за тот же период × 100%.
              При отсутствии закрытых задач доля обозначается «—».
            </p>
            <p>
              Категории могут пересекаться. В объединении каждая задача
              учитывается один раз; сумма отдельных категорий может превышать
              общий итог. Для меток используется точное совпадение с учётом
              регистра, для компонентов — ID; для признаков Git — ID правила
              анализа. Признаки отражают актуальные артефакты в выбранных ветках
              за настроенный период анализа Git.
            </p>
            <p>
              «Заведено» — по дате создания, «Закрыто» — по resolutiondate.
              Используются текущие атрибуты задач. Дополнительные фильтры
              виджетов пересекаются с общими фильтрами. Полная выборка задаётся
              JQL.
            </p>
            {dashboard.source.categories.map((category) => (
              <p key={category.id}>
                <strong>{category.name}</strong> ·{" "}
                {categoryFieldName(category.field)}:{" "}
                {category.values.join(", ")}
              </p>
            ))}
            <p>
              <strong>
                {status.stale
                  ? "Текущий JQL настроек (данные по предыдущему запросу)"
                  : "JQL источника"}
              </strong>
              {status.mode === "demo" && " · в демо не применяется"}
            </p>
            <pre className="query">{dashboard.source.jql}</pre>
          </section>
          <footer className="footer">
            <span>Jira Boards · Analytics</span>
            <span>{timestamp(generatedAt, report.timezone)}</span>
          </footer>
        </body>
      </html>,
    )
  );
}
