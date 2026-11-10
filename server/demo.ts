import { DateTime } from "luxon";
import type { AiLabels, Issue } from "../shared/model.ts";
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
  labels: AiLabels,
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
    const ai = rand() < (age < 45 ? 0.59 : age < 90 ? 0.42 : 0.24);
    const otherLabels = labels.ai.filter(
      (label) => !labels.sdd.includes(label) && !labels.hgsdlc.includes(label),
    );
    const methodLabels =
      n % 7 === 0
        ? otherLabels.slice(0, 1)
        : [
            ...(n % 2 === 0 || n % 5 === 0 ? labels.sdd : []),
            ...(n % 2 !== 0 || n % 5 === 0 ? labels.hgsdlc : []),
          ];
    // Fallback keeps the demo usable even if a method group is disabled.
    const aiLabels = methodLabels.length ? methodLabels : labels.ai.slice(0, 1);
    return {
      id: String(10000 + n),
      key: `${project}-${101 + n}`,
      summary: summaries[n % summaries.length],
      project,
      type: ["Задача", "История", "Ошибка"][n % 3],
      team: teams[team],
      assignee: people[Math.floor(rand() * people.length)],
      labels: ai ? [...new Set([...aiLabels, "demo"])] : ["demo"],
      created: created.toISO()!,
      resolved: done ? created.plus({ days: lag }).toISO()! : null,
      status: done ? "Закрыто" : n % 2 ? "В работе" : "Открыто",
      url: `https://jira.example.com/browse/${project}-${101 + n}`,
    };
  });
}
