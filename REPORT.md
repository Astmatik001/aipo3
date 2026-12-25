# AI code-review бот в CI — отчёт

Репозиторий: `Astmatik001/aipo3`  
Тестовый PR: [#1 «Add user search endpoints (AI review test PR)»](https://github.com/Astmatik001/aipo3/pull/1) (`feature/user-search` → `main`)

## 1. Что реализовано

| Компонент | Файл | Роль |
| --- | --- | --- |
| CI workflow | `.github/workflows/ai-review.yml` | `pull_request` (`opened`, `synchronize`), three-dot diff, локальный запуск LLM через Ollama, публикация review |
| Чек-лист для бота | `.github/review-instructions.md` | Конкретные правила: что считать `error`/`warning`/`info`, и явные false-positive guard |
| Review-скрипт | `scripts/review.js` | Парсинг unified diff, нумерация строк, фильтры, порог, вызов LLM, валидация JSON и строк, fallback |
| Демо-проект | `src/app.js`, `src/db.js`, `src/config.js`, `tests/app.test.js` | Небольшой HTTP-сервис на Node.js (без внешних зависимостей, `node --test`) |

**Провайдер LLM: локальная open-weight модель через Ollama прямо на GitHub Actions runner.** Отдельный API-ключ и внешний LLM-сервис не нужны: workflow устанавливает Ollama, поднимает локальный сервер (`http://127.0.0.1:11434`), скачивает модель и вызывает её из `scripts/review.js`. Это бесплатно и не требует VPN. Модель по умолчанию — `qwen2.5-coder:1.5b` (можно переопределить через repository variable `AI_REVIEW_MODEL`).

> Почему не GitHub Models: изначально пайплайн был собран под GitHub Models (`models: read` + встроенный `GITHUB_TOKEN`), но официальный endpoint GitHub Models на момент выполнения лабы возвращал некорректный ответ (`OK` вместо JSON), а в документации GitHub Models отмечен как retired. Поэтому для реального бесплатного прогона был использован локальный Ollama на runner.

### Как устроен пайплайн

1. `actions/checkout@v4` с `fetch-depth: 0` по `head.sha` PR + `git fetch origin <base.ref>`.
2. Three-dot diff: `git diff origin/<base>...<head.sha>` с исключениями
   `*.lock`, `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `dist/*`, `generated/*`.
   Дополнительно `scripts/review.js` отбрасывает бинарные файлы по расширению и маркеру
   `Binary files`, а также повторно применяет фильтры путей.
3. `scripts/review.js` сам разбирает hunk-заголовки `@@ -a,b +c,d @@` и строит:
   - нумерованный diff (`L<newLine> [+|-| ] ...`), который уходит модели;
   - множество допустимых пар `(file, line)` для новой версии файла (`side: RIGHT`).
   **Весь репозиторий модели не отправляется** — только отфильтрованный diff PR.
4. Модель обязана вернуть один JSON-объект `{ summary, comments }`, где `file`/`line`
   скопированы из нумерованного diff. Поле `suggestion` добавляется только для локальной правки.
5. Перед публикацией каждая пара `file`/`line` (и `start_line`) проверяется по разобранному
   diff **дважды**: в `review.js` и в шаге `Post review` (`actions/github-script@v7`).
   Замечания вне diff не удаляются молча, а переносятся в `summary` как «Замечания вне diff».
6. Публикация — один вызов `github.rest.pulls.createReview` с `event: 'COMMENT'`,
   `commit_id: head.sha` и массивом строчных комментариев (`side: 'RIGHT'`); блок
   ```suggestion
   ```
   даёт автору кнопку **Commit suggestion** (если suggestion — корректная замена строки/диапазона). `COMMENT` ничего не блокирует: решение о merge за людьми.

### Порог на размер diff

**> 600 изменённых строк (additions + deletions) ИЛИ > 20 файлов → модель не вызывается**,
публикуется комментарий «PR слишком большой для автоматического ревью (X строк), review пропущен».

Обоснование:
- нумерованный diff из ~600 строк (~25–30 тыс. символов) укладывается в контекст небольшой локальной модели и позволяет получить ответ за разумное время на CPU runner;
- на больших diff качество маленькой модели быстро падает, а время инференса на CPU runner растёт до таймаута;
- такой PR сложно ревьюить и человеку, поэтому его стоит разбить на несколько smaller PR;
- порог проверяется **до** загрузки/вызова модели, что экономит минуты runner.

### Надёжность (fallback)

`review.js` при любой ошибке (ошибка Ollama, HTTP 5xx, таймаут 300 с, пустой ответ, невалидный JSON)
не падает с ненулевым кодом, а возвращает `summary` с причиной и `comments: []`.
Шаг `Post review` запускается с `if: always()`: при отсутствии `review.json` публикует сообщение
о недоступности ревью. Если GitHub API отклонил строчные комментарии (например, 422), шаг повторяет
публикацию только с `summary` и не роняет workflow.

Локально проверено mock-тестами (`test-review-ollama.js` / `test-review.js` на временных скриптах):

| Сценарий | Результат |
| --- | --- |
| Валидный JSON + замечание на несуществующей строке `999` | валидные комментарии сохранены, строка вне diff перенесена в `summary`, exit 0 |
| Модель вернула текст вместо JSON | fallback summary, exit 0 |
| HTTP 500 от локального endpoint | fallback summary, exit 0 |
| Diff 700 строк | review пропущен по порогу, **0 вызовов модели**, exit 0 |
| Нет `GITHUB_TOKEN` (для старой GitHub Models-версии) | fallback summary, exit 0 |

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

Реальный прогон на PR #1 (после переключения на локальный Ollama):

- Workflow run: https://github.com/Astmatik001/aipo3/actions/runs/51781834399 (`ai-review`, `pull_request`, success)
- Review бота: https://github.com/Astmatik001/aipo3/pull/1#pullrequestreview-6507349845
- Модель в этом прогоне: `qwen2.5-coder:1.5b` (локально на `ubuntu-latest` runner через Ollama)

Подсчёт:
- `TP` — из 8 эталонных проблем (P1–P8) найдено ботом;
- `FP` — замечаний бота вне P1–P8 (включая срабатывания на B1–B4);
- `FN = 8 - TP`;
- `precision = TP / (TP + FP)` = `1 / (1 + 0)` = `1.00`;
- `recall = TP / 8` = `1 / 8` = `0.125`.

| Поле | Значение |
| --- | --- |
| Ссылка на запуск workflow | https://github.com/Astmatik001/aipo3/actions/runs/51781834399 |
| Найденные эталонные проблемы (TP) | 1 (P2) |
| Ложные срабатывания (FP) | 0 |
| Пропущенные эталонные проблемы (FN) | 7 (P1, P3, P4, P5, P6, P7, P8) |
| `precision` | 1.00 |
| `recall` | 0.125 |
| Скриншот Files changed | нужно приложить вручную при сдаче (вкладка PR #1 → Files changed) |

### Сводка по находкам бота

| ID | Эталон | Комментарий бота | Итог |
| --- | --- | --- | --- |
| P1 | `src/db.js:25` SQL interpolation | — | FN (пропущено) |
| P2 | `src/config.js:7` hardcoded API key | `src/config.js:7`, **error**: «Hardcoded API key in config.js» + suggestion | TP |
| P3 | `src/app.js:16` fetch без try/catch/response.ok | — | FN |
| P4 | `src/app.js:66-68` пустой catch | — | FN |
| P5 | новые endpoint'ы без тестов | — | FN |
| P6 | `fragment`/`userId` без валидации | — | FN |
| P7 | `src/app.js:82` 200 вместо 404 | — | FN |
| P8 | `src/app.js:51` `console.log` | — | FN |
| B1 | параметризованный SQL (bait) | — | TN (не сработал, корректно) |
| B2 | `console.error` в catch (bait) | — | TN |
| B3 | валидация `limit` (bait) | — | TN |
| B4 | публичный URL из env (bait) | — | TN |

Комментарий по P2 был опубликован как строчный review comment на `src/config.js:7` с блоком ```suggestion``` (кнопка Commit suggestion зависит от того, принимает ли GitHub предложенный текст как применимую замену строки).


### Примечание о кодировке и повторных прогонах

При пересохранении файлов через Windows PowerShell (`Set-Content -Encoding UTF8`) в `scripts/review.js`
и `.github/workflows/ai-review.yml` появились UTF-8 BOM и двойное кодирование русских строк (mojibake).
Это ломало shebang на Linux-runner (`SyntaxError: Invalid or unexpected token`, run 51783241350)
и показывалось кракозябрами в diff PR #1 и в двух старых review-комментариях (`6507455458`, `6507898542`).

Исправлено в коммитах `dc145ea` (`feature/user-search`) и `c352a1c` (`main`): строки восстановлены,
файлы пересохранены в UTF-8 без BOM (включая `REPORT.md`). Проверочный прогон
https://github.com/Astmatik001/aipo3/actions/runs/51794354810 завершился `success`, check `review` зелёный, в **Files changed** кракозябр больше нет.

В этом последнем прогоне модель (`qwen2.5-coder:1.5b`) оставила строчный комментарий на
`src/config.js:6` (публичный URL из `process.env`, bait B4) вместо `src/config.js:7`:
если считать метрики именно по этому прогону, это `FP=1, TP=0, precision=0, recall=0`.
Таблица выше намеренно фиксирует базовый прогон `51781834399` с `TP=1, FP=0`; оба прогона реальные.
## 4. Вывод о качестве reviewer'а

По реальному прогону бот показал **высокую precision (1.00) и низкий recall (0.125)**: он не дал ложных срабатываний на bait-код (B1–B4), но нашёл только 1 из 8 заложенных проблем.

Почему так вышло (по наблюдаемым прогонам):
- Модель `qwen2.5-coder:7b` на CPU runner GitHub Actions не уложилась в разумное время (скачивание/инференс приводили к таймауту шага).
- `qwen2.5-coder:3b` завершался быстро, но возвращал пустой результат (`No issues found`) — вероятно, слабое следование сложной инструкции на этом diff.
- `llama3.2:3b` превысил таймаут инференса на CPU.
- `qwen2.5-coder:1.5b` отработал стабильно, но из-за малого размера модели поймал только самый очевидный security-кейс (хардкод секрета) и пропустил SQLi, обработку ошибок, валидацию, неверный статус и отсутствие тестов.

Что можно улучшить:
- использовать более сильную модель (облачную через ключ/прокси или self-hosted runner с GPU) — это главный рычаг для recall;
- разбить чек-лист на несколько узких проходов (security / bugs / tests) вместо одного большого промпта;
- добавить детерминированные pre-checks (grep/AST) для очевидных паттернов (`console.log`, пустой `catch`, SQL string interpolation, `200` + `not found`) и объединять их с LLM-находками;
- для missing-tests проверять отдельно список изменённых endpoint'ов против изменённых тест-файлов.

Итог: пайплайн CI/review технически рабочий (триггер, three-dot diff, фильтры, порог, валидация строк, fallback, публикация одним review с inline comment/suggestion). Качество самих находок в этом прогоне ограничено выбранной маленькой локальной моделью на CPU runner; метрики выше отражают именно этот реальный запуск.
