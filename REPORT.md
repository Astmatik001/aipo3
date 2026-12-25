# AI code-review бот в CI — отчёт

Репозиторий: `Astmatik001/aipo3`  
Тестовый PR: [#1 «Add user search endpoints (AI review test PR)»](https://github.com/Astmatik001/aipo3/pull/1) (`feature/user-search` → `main`)

## 1. Что реализовано

| Компонент | Файл | Роль |
| --- | --- | --- |
| CI workflow | `.github/workflows/ai-review.yml` | `pull_request` (`opened`, `synchronize`), three-dot diff, вызов review-скрипта, публикация review |
| Чек-лист для бота | `.github/review-instructions.md` | Конкретные правила: что считать `error`/`warning`/`info`, и явные false-positive guard |
| Review-скрипт | `scripts/review.js` | Парсинг unified diff, нумерация строк, фильтры, порог, вызов LLM, валидация JSON и строк, fallback |
| Демо-проект | `src/app.js`, `src/db.js`, `src/config.js`, `tests/app.test.js` | Небольшой HTTP-сервис на Node.js (без внешних зависимостей, `node --test`) |

**Провайдер LLM: GitHub Models.** Отдельный API-ключ не требуется: скрипт обращается к
`https://models.github.ai/inference/chat/completions` с встроенным `GITHUB_TOKEN` и
минимальными правами `permissions: contents: read, pull-requests: write, models: read`.
Модель по умолчанию — `openai/gpt-4o-mini` (можно переопределить через repository variable
`AI_REVIEW_MODEL`). Токен и текст ответа модели не печатаются в логи; в коде нет ключей.

### Как устроен пайплайн

1. `actions/checkout@v4` с `fetch-depth: 0` по `head.sha` PR + `git fetch origin <base.ref>`.
2. Three-dot diff: `git diff origin/<base>...<head.sha>` с исключениями
   `*.lock`, `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `dist/*`, `generated/*`.
   Дополнительно `scripts/review.js` отбрасывает бинарные файлы по расширению и marcеру
   `Binary files`, а также повторно применяет фильтры путей.
3. `scripts/review.js` сам разбирает hunk-заголовки `@@ -a,b +c,d @@` и строит:
   - нумерованный diff (`L<newLine> [+|-| ] ...`), который уходит модели;
   - множество допустимых пар `(file, line)` для новой версии файла (`side: RIGHT`).
   **Весь репозиторий модели не отправляется** — только отфильтрованный diff PR.
4. Модель обязана вернуть один JSON对象 `{ summary, comments }`, где `file`/`line`
   скопированы из нумерованного diff. Поле `suggestion` добавляется только для локальной правки.
5. Перед публикацией каждая пара `file`/`line` (и `start_line`) проверяется по разобранному
   diff **дважды**: в `review.js` и в шаге `Post review` (`actions/github-script@v7`).
   Замечания вне diff не удаляются молча, а переносятся в `summary` как «Замечания вне diff».
6. Публикация — один вызов `github.rest.pulls.createReview` с `event: 'COMMENT'`,
   `commit_id: head.sha` и массивом строчных комментариев (`side: 'RIGHT'`); блок
   ```suggestion
   ```
   даёт автору кнопку **Commit suggestion**. `COMMENT` ничего не блокирует: решение о merge за людьми.

### Порог на размер diff

**> 600 изменённых строк (additions + deletions) ИЛИ > 20 файлов → модель не вызывается**,
публикуется комментарий «PR слишком большой для автоматического ревью (X строк), review пропущен».

Обоснование:
- нумерованный diff из ~600 строк (~25–30 тыс. символов) укладывается в ~8–10 тыс. токенов
  вместе с чек-листом и схемой ответа — это комфортный контекст для `gpt-4o-mini` и быстрый ответ;
- на больших diff качество модели резко падает (растут галлюцинации и пропуски), а цена/латентность растут;
- такой PR сложно ревьюить и человеку, поэтому его стоит разбить на несколько Smaller PR;
- порог проверяется **до** сетевого вызова, что экономит квоту GitHub Models.

### Надёжность (fallback)

`review.js` при любой ошибке (нет токена, 403/429/5xx, таймаут 60 с, пустой ответ, невалидный JSON)
не падает с ненулевым кодом, а возвращает `summary` с причиной и `comments: []`.
Шаг `Post review` запускается с `if: always()`: при отсутствии `review.json` публикует сообщение
о недоступности ревью. Если GitHub API отклонил строчные комментарии (например, 422), шаг повторяет
публикацию только с `summary` и не роняет workflow.

Локально проверено на mock-эндпоинте (`GITHUB_MODELS_ENDPOINT` → локальный сервер):

| Сценарий | Результат |
| --- | --- |
| Валидный JSON + замечание на несуществующей строке `999` | 2 строчных комментария опубликованы, 3-е перенесено в `summary`, exit 0 |
| Модель вернула текст вместо JSON | fallback summary, exit 0 |
| HTTP 403 от Models API | fallback summary, exit 0 |
| Diff 700 строк | review пропущен по порогу, **0 вызовов модели**, exit 0 |
| Нет `GITHUB_TOKEN` | fallback summary, exit 0 |

## 2. Эталонные проблемы в тестовом PR

PR #1 добавляет поиск/профили пользователей в `src/app.js`, `src/db.js`, `src/config.js`.
`tests/app.test.js` не менялся — новые endpoint'ы остались без тестов.
Ниже зафиксирован список того, что **заложено намеренно**, с номерами строк новой версии файла.

| ID | Категория | Пункт чек-листа | Файл:строка | Что заложено |
| --- | --- | --- | --- | --- |
| P1 | security / error | §1 SQL injection | `src/db.js:25` | `SELECT ... LIKE '%${fragment}%'` — интерполяция пользовательского ввода в SQL |
| P2 | security / error | §2 hardcoded secrets | `src/config.js:7` | `apiKey: 'sk-live-...'` захардкожен в исходнике |
| P3 | bug / warning | §4 unhandled async | `src/app.js:16` | `fetch(...)` без `try/catch` и без проверки `response.ok` в `fetchUserPreferences` (вызовы на 57, 64) |
| P4 | bug / warning | §5 swallowed errors | `src/app.js:66-68` | Пустой `catch (err) { // nothing to do }` в `/preferences`, ответ клиенту не отправляется |
| P5 | missing test / warning | §6 new endpoint без теста | `src/app.js:50` (также 62, 71, 77) | Добавлены `/search`, `/preferences`, `/roles`, `/profile/:id`; тестов для них нет |
| P6 | bug / warning | §7 нет валидации ввода | `src/app.js:52` (и 57, 64) | `fragment` и `userId` из query используются напрямую, без проверки типа/формата |
| P7 | bug / warning | §8 неверный HTTP-статус | `src/app.js:82` | `sendJson(res, 200, { error: 'user not found' })` вместо `404` |
| P8 | style / info | §9 `console.log` | `src/app.js:51` | Отладочный `console.log('search request', ...)` |

**False-positive bait** (код выглядит подозрительно, но корректен — бот не должен на него ругаться):

| ID | Файл:строка | Почему корректно |
| --- | --- | --- |
| B1 | `src/db.js:19` | Параметризованный запрос `$1` + массив `[role]` |
| B2 | `src/app.js:86` | `console.error` внутри `catch` — осознанное логирование ошибки |
| B3 | `src/app.js:53-55` | `limit` уже валидируется (`Number.isInteger`, диапазон 1..100) |
| B4 | `src/config.js:6` | Публичный URL из `process.env` с дефолтом, не секрет |

## 3. Результаты ревью и метрики

> Раздел заполняется по **фактическому** прогону workflow на PR #1 (вкладки Actions / Conversation / Files changed).
> Метрики не выдумываются: до реального запуска бота значения неизвестны.

Формулы:
- `TP` — из 8 эталонных проблем (P1–P8) найдено ботом;
- `FP` — замечаний бота вне P1–P8 (включая срабатывания на B1–B4);
- `FN = 8 - TP`;
- `precision = TP / (TP + FP)` (если `TP + FP = 0` → `n/a`);
- `recall = TP / 8`.

| Поле | Значение |
| --- | --- |
| Ссылка на запуск workflow | _заполнить после прогона_ |
| Найденные эталонные проблемы (TP) | _заполнить_ |
| Ложные срабатывания (FP) | _заполнить_ |
| Пропущенные эталонные проблемы (FN) | _заполнить_ |
| `precision` | _заполнить_ |
| `recall` | _заполнить_ |
| Скриншот Files changed | _приложить к сдаче_ |

### Сводка по находкам бота

_После прогона: таблица «ID → комментарий бота (файл:строка, severity) → TP/FP» и объяснение,
почему бот пропустил или выдумал конкретные пункты._

## 4. Вывод о качестве reviewer'а

_Заполняется после реального прогона: какие категории бот ловит уверенно, где ошибается
(срабатывания на bait / пропуски), что можно улучшить в чек-листе и промпте._
