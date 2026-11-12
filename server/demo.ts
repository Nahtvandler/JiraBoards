import { DateTime } from "luxon";
import type { Category, Issue } from "../shared/model.ts";
const summaries = [
  "Улучшить поиск в каталоге",
  "Добавить валидацию формы",
  "Обновить API профиля",
  "Оптимизировать загрузку данных",
  "Настроить мониторинг сервиса",
  "Реализовать экспорт отчёта",
  "Добавить интеграционные тесты",
  "Исправить обработку ошибок",
  "Обновить дизайн карточки",
  "Рефакторинг слоя авторизации",
  "Автоматизировать проверку релиза",
  "Добавить кеширование запросов",
];
const people = [
  "Анна Смирнова",
  "Михаил Козлов",
  "Мария Волкова",
  "Алексей Петров",
  "Екатерина Орлова",
  "Дмитрий Соколов",
  "Без исполнителя",
];
const teams = ["Платформа", "Продукт", "Данные", "Без команды"];
export function demoIssues(
  zone: string,
  categories: Category[],
  now = DateTime.now(),
): Issue[] {
  // Seeded deterministic distribution, relative dates keep the demo useful over time.
  let seed = 4226;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const today = now.setZone(zone).startOf("day");
  return Array.from({ length: 440 }, (_, n) => {
    const age = Math.floor(rand() * 175);
    const created = today
      .minus({ days: age })
      .plus({ hours: 9 + Math.floor(rand() * 10) });
    const lag = 1 + Math.floor(rand() * 32);
    const done = rand() > 0.17 && lag <= age;
    const team = Math.floor(rand() * 100) < 4 ? 3 : n % 3;
    const project = ["PLAT", "APP", "DATA", "OPS"][team];
    const categorized = rand() < (age < 45 ? 0.59 : age < 90 ? 0.42 : 0.24);
    const matching = categories.filter(
      (_category, index) =>
        categorized && (n % (index + 2) === 0 || n % 5 === 0),
    );
    const categoryLabels = matching
      .filter((c) => c.field === "labels")
      .flatMap((c) => c.values);
    const components = matching
      .filter((c) => c.field === "components")
      .flatMap((c) => c.values.map((id) => ({ id, name: `Компонент ${id}` })));
    return {
      id: String(10000 + n),
      key: `${project}-${101 + n}`,
      summary: summaries[n % summaries.length],
      project,
      type: ["Задача", "История", "Ошибка"][n % 3],
      team: teams[team],
      assignee: people[Math.floor(rand() * people.length)],
      labels: [...new Set([...categoryLabels, "demo"])],
      components,
      signals: [
        ...new Set(
          matching
            .filter((c) => c.field === "signals")
            .flatMap((c) => c.values),
        ),
      ],
      created: created.toISO()!,
      resolved: done ? created.plus({ days: lag }).toISO()! : null,
      status: done ? "Закрыто" : n % 2 ? "В работе" : "Открыто",
      url: `https://jira.example.com/browse/${project}-${101 + n}`,
    };
  });
}
