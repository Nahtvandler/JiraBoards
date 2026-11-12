import type { BitbucketSettings, GitRepository } from "../shared/git.ts";
import {
  bitbucketSettingsSchema,
  defaultOpenSpecRule,
  gitRepositorySchema,
} from "../shared/git.ts";
import { useEffect, useState } from "react";

export function BitbucketEditor({
  value,
  onChange,
  disabled,
  onError,
}: {
  value?: BitbucketSettings;
  onChange: (value?: BitbucketSettings) => void;
  disabled: boolean;
  onError: (error: string) => void;
}) {
  const repositories = value?.repositories ?? [];
  const [advanced, setAdvanced] = useState<Record<number, string>>({});
  const [errors, setErrors] = useState<Record<number, string>>({});
  useEffect(
    () => onError(Object.values(errors).find(Boolean) ?? ""),
    [errors, onError],
  );
  const update = (index: number, patch: Partial<GitRepository>) =>
    onChange({
      months: value?.months ?? 3,
      repositories: repositories.map((repo, i) =>
        i === index ? { ...repo, ...patch } : repo,
      ),
    });
  return (
    <fieldset
      className="category-editor-list bitbucket-editor"
      disabled={disabled}
    >
      <legend>Bitbucket Data Center</legend>
      <p className="muted">
        Выберите репозитории для поиска признаков OpenSpec. Адрес сервера и
        токен настраиваются администратором. Анализ начинается до слияния веток.
      </p>
      <label className="field">
        Глубина анализа
        <select
          aria-label="Глубина анализа Git"
          value={value?.months ?? 3}
          onChange={(e) =>
            onChange({
              months: Number(e.target.value) as 3 | 6 | 12,
              repositories,
            })
          }
        >
          <option value={3}>Последние 3 месяца</option>
          <option value={6}>Последние 6 месяцев</option>
          <option value={12}>Последний год</option>
        </select>
      </label>
      {repositories.map((repo, index) => (
        <section
          className="category-editor-card"
          key={index}
          aria-label={`Репозиторий ${index + 1}`}
        >
          <div className="category-editor-heading">
            <strong>Репозиторий {index + 1}</strong>
            <button
              type="button"
              className="text-button danger"
              onClick={() => {
                onChange({
                  months: value?.months ?? 3,
                  repositories: repositories.filter((_, i) => i !== index),
                });
                setAdvanced({});
                setErrors({});
              }}
            >
              Удалить репозиторий
            </button>
          </div>
          <label className="field">
            Ключ проекта Bitbucket
            <input
              aria-label={`Проект Bitbucket ${index + 1}`}
              required
              value={repo.project}
              placeholder="PROJ"
              maxLength={100}
              onChange={(e) => update(index, { project: e.target.value })}
            />
          </label>
          <label className="field">
            Slug репозитория
            <input
              aria-label={`Репозиторий Bitbucket ${index + 1}`}
              required
              value={repo.slug}
              placeholder="backend"
              maxLength={100}
              onChange={(e) => update(index, { slug: e.target.value })}
            />
          </label>
          <label className="field">
            Базовая ветка
            <input
              aria-label={`Базовая ветка ${index + 1}`}
              required
              value={repo.baseBranch}
              onChange={(e) => update(index, { baseBranch: e.target.value })}
            />
          </label>
          <label className="field">
            Ветки через запятую
            <input
              aria-label={`Ветки для анализа ${index + 1}`}
              value={repo.branches.join(", ")}
              onChange={(e) =>
                update(index, {
                  branches: e.target.value.split(",").map((s) => s.trim()),
                })
              }
            />
          </label>
          <p className="muted small-note">
            ** — все ветки. Ключ задачи берётся из сообщения коммита и имени
            ветки. Базовая ветка отделяет изменения задачи от унаследованной
            истории.
          </p>
          <details>
            <summary>Правила обнаружения</summary>
            <p className="muted small-note">
              По умолчанию учитываются changes, архивы и specs. ID правила
              становится признаком задачи. Маски include/exclude поддерживают *
              и **; contains — необязательный текст в актуальном файле.
            </p>
            <label className="field">
              Правила в JSON
              <textarea
                aria-label={`Правила Git ${index + 1}`}
                rows={12}
                spellCheck={false}
                value={advanced[index] ?? JSON.stringify(repo.rules, null, 2)}
                onChange={(e) => {
                  const raw = e.target.value;
                  setAdvanced((old) => ({ ...old, [index]: raw }));
                  try {
                    const rules = gitRepositorySchema.shape.rules.parse(
                      JSON.parse(raw),
                    );
                    update(index, { rules });
                    setErrors((old) => ({ ...old, [index]: "" }));
                  } catch {
                    setErrors((old) => ({
                      ...old,
                      [index]:
                        "Укажите корректный JSON правил. Для сохранения исправьте или сбросьте правила.",
                    }));
                  }
                }}
              />
            </label>
            {errors[index] && (
              <>
                <p role="alert">{errors[index]}</p>
              </>
            )}
            <button
              type="button"
              className="text-button"
              onClick={() => {
                update(index, { rules: [{ ...defaultOpenSpecRule }] });
                setAdvanced((old) => {
                  const next = { ...old };
                  delete next[index];
                  return next;
                });
                setErrors((old) => ({ ...old, [index]: "" }));
              }}
            >
              Сбросить правила OpenSpec
            </button>
          </details>
        </section>
      ))}
      <button
        type="button"
        className="button"
        disabled={repositories.length >= 20}
        onClick={() =>
          onChange({
            months: value?.months ?? 3,
            repositories: [
              ...repositories,
              {
                project: "",
                slug: "",
                baseBranch: "main",
                branches: ["**"],
                rules: [{ ...defaultOpenSpecRule }],
              },
            ],
          })
        }
      >
        Добавить репозиторий
      </button>
      {value && !bitbucketSettingsSchema.safeParse(value).success && (
        <p className="muted small-note">
          Заполните настройки репозиториев перед сохранением.
        </p>
      )}
    </fieldset>
  );
}
