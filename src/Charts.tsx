import { useState } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ChevronDown } from "lucide-react";
import { aiKindNames, widgetAiKind } from "../shared/ai.ts";
import type { Bucket, Drill, Widget } from "../shared/model.ts";
export const pct = (n: number | null) =>
  n === null
    ? "—"
    : `${new Intl.NumberFormat("ru", { maximumFractionDigits: 1 }).format(n)}%`;
export function Charts({
  widget,
  buckets,
  onDrill,
}: {
  widget: Widget;
  buckets: Bucket[];
  onDrill: (d: Partial<Drill>, title: string) => void;
}) {
  const [dataOpen, setDataOpen] = useState(false);
  const coverage = widget.type === "coverage";
  const aiName = aiKindNames[widgetAiKind(widget)];
  const open = (b: Bucket, kind: "created" | "closed", ai = false) =>
    onDrill(
      { bucket: b.key, kind, aiOnly: ai },
      `${kind === "created" ? "Заведено" : "Закрыто"} · ${b.label}${ai ? ` · ${aiName}` : ""}`,
    );
  const dot = (p: { cx?: number; cy?: number; payload?: Bucket }) => {
    if (!p.payload || p.payload.coverage === null) return <g />;
    const b = p.payload;
    return (
      <circle
        cx={p.cx}
        cy={p.cy}
        r={4}
        fill="#fff"
        stroke="#3566eb"
        strokeWidth={2}
        className="chart-point"
        role="button"
        tabIndex={0}
        aria-label={`${b.label}: ${pct(b.coverage)}, ${b.ai} из ${b.total}. Показать закрытые задачи`}
        onClick={() => open(b, "closed")}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            open(b, "closed");
          }
        }}
      >
        <title>
          {b.label}: {pct(b.coverage)}
        </title>
      </circle>
    );
  };
  const bar =
    (kind: "created" | "closed") =>
    (p: {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      payload?: Bucket;
    }) => {
      const b = p.payload;
      return (
        <rect
          x={p.x}
          y={p.y}
          width={p.width}
          height={p.height}
          rx={3}
          fill={kind === "created" ? "#b8cafb" : "#3566eb"}
          className="chart-point"
          role="button"
          tabIndex={0}
          aria-label={`${b?.label}: ${kind === "created" ? "заведено" : "закрыто"} ${b?.[kind] ?? 0}`}
          onClick={() => b && open(b, kind, widget.scope !== "all")}
          onKeyDown={(e) => {
            if (b && (e.key === "Enter" || e.key === " ")) {
              e.preventDefault();
              open(b, kind, widget.scope !== "all");
            }
          }}
        />
      );
    };
  return (
    <>
      <div className="chart" style={{ height: coverage ? 204 : 230 }}>
        <ResponsiveContainer width="100%" height="100%" minWidth={0}>
          {coverage ? (
            <AreaChart
              data={buckets}
              margin={{ top: 14, right: 16, left: -16, bottom: 0 }}
            >
              <defs>
                <linearGradient
                  id={`fill-${widget.id}`}
                  x1="0"
                  y1="0"
                  x2="0"
                  y2="1"
                >
                  <stop offset="0%" stopColor="#3566eb" stopOpacity={0.16} />
                  <stop offset="100%" stopColor="#3566eb" stopOpacity={0.01} />
                </linearGradient>
              </defs>
              <CartesianGrid
                stroke="#edf0f5"
                vertical={false}
                strokeDasharray="3 4"
              />
              <XAxis
                dataKey="label"
                tickLine={false}
                axisLine={false}
                tick={{ fill: "#8993a6", fontSize: 11 }}
                minTickGap={24}
                dy={8}
              />
              <YAxis
                domain={[0, 100]}
                tickFormatter={(v) => `${v}%`}
                tickLine={false}
                axisLine={false}
                tick={{ fill: "#8993a6", fontSize: 11 }}
              />
              <Tooltip
                formatter={(v) => [
                  pct(v === undefined ? null : Number(v)),
                  "Покрытие",
                ]}
                contentStyle={{
                  borderRadius: 10,
                  borderColor: "#e5e9f1",
                  fontSize: 12,
                }}
              />
              <Area
                type="monotone"
                dataKey="coverage"
                stroke="#3566eb"
                strokeWidth={2.5}
                fill={`url(#fill-${widget.id})`}
                dot={dot}
                activeDot={dot}
                connectNulls={false}
                isAnimationActive={false}
              />
            </AreaChart>
          ) : (
            <BarChart
              data={buckets}
              barGap={3}
              margin={{ top: 10, right: 8, left: -16, bottom: 0 }}
            >
              <CartesianGrid
                stroke="#edf0f5"
                vertical={false}
                strokeDasharray="3 4"
              />
              <XAxis
                dataKey="label"
                tickLine={false}
                axisLine={false}
                tick={{ fill: "#8993a6", fontSize: 11 }}
                minTickGap={25}
                dy={8}
              />
              <YAxis
                allowDecimals={false}
                tickLine={false}
                axisLine={false}
                tick={{ fill: "#8993a6", fontSize: 11 }}
              />
              <Tooltip
                formatter={(v, name) => [
                  v,
                  name === "created" ? "Заведено" : "Закрыто",
                ]}
                cursor={{ fill: "#f4f6fc" }}
                contentStyle={{
                  borderRadius: 10,
                  borderColor: "#e5e9f1",
                  fontSize: 12,
                }}
              />
              <Bar
                dataKey="created"
                shape={bar("created")}
                maxBarSize={22}
                isAnimationActive={false}
              />
              <Bar
                dataKey="closed"
                shape={bar("closed")}
                maxBarSize={22}
                isAnimationActive={false}
              />
            </BarChart>
          )}
        </ResponsiveContainer>
      </div>
      <div className="chart-bottom">
        <span className="muted">
          {widget.interval === "week" ? "По неделям" : "По месяцам"} · нажмите
          на {coverage ? "точку" : "столбец"}
        </span>
        <button
          className="text-button muted"
          onClick={() => setDataOpen((v) => !v)}
          aria-expanded={dataOpen}
        >
          Данные графика <ChevronDown size={13} />
        </button>
      </div>
      {dataOpen && (
        <div className="chart-data table-scroll">
          <table>
            <thead>
              <tr>
                <th>Период</th>
                <th>{coverage ? aiName : "Заведено"}</th>
                <th>{coverage ? "Всего закрыто" : "Закрыто"}</th>
                {coverage && <th>Доля</th>}
              </tr>
            </thead>
            <tbody>
              {buckets.map((b) => (
                <tr key={b.key}>
                  <td>{b.label}</td>
                  <td>
                    <button
                      className="number-link"
                      onClick={() =>
                        open(
                          b,
                          coverage ? "closed" : "created",
                          coverage || widget.scope !== "all",
                        )
                      }
                    >
                      {coverage ? b.ai : b.created}
                    </button>
                  </td>
                  <td>
                    <button
                      className="number-link"
                      onClick={() =>
                        open(b, "closed", !coverage && widget.scope !== "all")
                      }
                    >
                      {coverage ? b.total : b.closed}
                    </button>
                  </td>
                  {coverage && <td>{pct(b.coverage)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
