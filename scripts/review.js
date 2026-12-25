#!/usr/bin/env node
'use strict';

// AI code-review script for the GitHub Actions workflow.
// Reads a three-dot PR diff and a markdown checklist, calls a local open-weight LLM
// served by Ollama on the Actions runner, validates every finding against parsed diff
// lines, and prints a single JSON object { summary, comments } to stdout.
//
// Design goals:
// - free and VPN-independent: no external LLM API and no secret key needed;
// - never send the whole repository to the model (only the filtered diff);
// - never crash the workflow: any API/parse/validation error becomes a fallback summary.

const fs = require('fs');
const path = require('path');

const DEFAULT_MODEL = process.env.MODEL || 'qwen2.5-coder:1.5b';
const OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
const OLLAMA_CHAT_ENDPOINT = `${OLLAMA_HOST.replace(/\/$/, '')}/api/chat`;
const MAX_DIFF_LINES = 600; // added + removed lines
const MAX_DIFF_FILES = 20;
const MAX_COMMENTS = 10;
const REQUEST_TIMEOUT_MS = 300000;

const IGNORE_PATH =
  /(\.lock$|(^|\/)package-lock\.json$|(^|\/)yarn\.lock$|(^|\/)pnpm-lock\.yaml$|(^|\/)dist\/|(^|\/)generated\/)/i;
const IGNORE_EXT =
  /\.(png|jpe?g|gif|webp|ico|svg|pdf|zip|tar|gz|bz2|7z|rar|woff2?|ttf|otf|eot|mp3|mp4|wasm|exe|dll|so|dylib|class|jar|pyc|sqlite|db)$/i;

function output(result) {
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

function shouldSkipFile(filePath) {
  if (!filePath || filePath === '/dev/null') return true;
  if (IGNORE_PATH.test(filePath)) return true;
  if (IGNORE_EXT.test(filePath)) return true;
  return false;
}

/**
 * Parse a unified diff into:
 *   files: Map<filePath, { added: Set<number>, lines: Set<number>, text: string[] }>
 *   changedLines: total added + removed lines across non-ignored files
 *
 * `lines` contains every new-version line shown in the diff (added and context);
 * these are exactly the line numbers GitHub accepts for side: RIGHT comments.
 */
function parseDiff(diffText) {
  const files = new Map();
  let current = null;
  let newLine = 0;
  let changedLines = 0;
  let skipHunk = false;

  const lines = diffText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('diff --git ')) {
      current = null;
      skipHunk = false;
      continue;
    }

    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      skipHunk = true;
      continue;
    }

    if (line.startsWith('+++ ')) {
      skipHunk = false;
      const raw = line.slice(4).trim();
      // Strip an optional tab-separated timestamp.
      const filePath = raw.split('\t')[0].replace(/^b\//, '').replace(/^"|"$/g, '');
      if (shouldSkipFile(filePath)) {
        current = null;
        skipHunk = true;
      } else {
        current = { filePath, added: new Set(), lines: new Set(), text: [] };
        files.set(filePath, current);
      }
      continue;
    }

    if (line.startsWith('@@ ')) {
      if (!current) {
        skipHunk = true;
        continue;
      }
      skipHunk = false;
      const m = /@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (!m) {
        skipHunk = true;
        continue;
      }
      newLine = Number(m[1]);
      current.text.push(line);
      continue;
    }

    if (!current || skipHunk) continue;

    if (line.startsWith('+')) {
      current.added.add(newLine);
      current.lines.add(newLine);
      current.text.push(`L${newLine} [+] ${line.slice(1)}`);
      newLine++;
      changedLines++;
    } else if (line.startsWith('-')) {
      current.text.push(`    [-] ${line.slice(1)}`);
      changedLines++;
    } else if (line.startsWith(' ') || line === '') {
      current.lines.add(newLine);
      current.text.push(`L${newLine} [ ] ${line.startsWith(' ') ? line.slice(1) : ''}`);
      newLine++;
    }
    // "\ No newline at end of file" and other metadata do not change line numbers.
  }

  return { files, changedLines };
}

function buildNumberedDiff(files) {
  const chunks = [];
  for (const [filePath, info] of files) {
    chunks.push(`=== FILE: ${filePath} ===`);
    chunks.push(...info.text);
  }
  return chunks.join('\n');
}

function buildSystemPrompt(instructions) {
  return [
    'You are an automated pull-request code reviewer. Your job is to FIND real issues in the numbered PR diff.',
    'Review ONLY the provided numbered diff. Do not guess about files outside the diff.',
    'For each checklist item, examine the changed lines and report any concrete problem you can justify from the diff.',
    'You MUST report: security vulnerabilities, hardcoded secrets, missing error handling, swallowed exceptions, missing input validation, wrong HTTP status codes, debug leftovers, and missing tests for new behavior when they appear in the diff.',
    'Do not praise code. Do not make speculative claims. Do not report issues not supported by the diff.',
    '',
    instructions.trim(),
    '',
    'OUTPUT FORMAT:',
    'Respond with ONE valid JSON object and nothing else (no markdown fences, no prose).',
    'Schema:',
    '{',
    '  "summary": "Short summary of what was found and how serious it is",',
    '  "comments": [',
    '    {',
    '      "file": "path/to/file.js",',
    '      "line": 42,',
    '      "start_line": 42,          // optional, only for a multi-line range',
    '      "severity": "error" | "warning" | "info",',
    '      "message": "What is wrong, briefly",',
    '      "reason": "Why it is a problem in this code",',
    '      "suggestion": "replacement text for the referenced line(s)" // optional',
    '    }',
    '  ]',
    '}',
    '',
    'HARD RULES:',
    '- "file" must be copied verbatim from a "=== FILE: ... ===" header.',
    '- "line" (and "start_line" if used) must be copied verbatim from an "L<number>" prefix in that file.',
    '- Do not output any file or line number that does not appear in the numbered diff.',
    '- If there are truly no issues, return {"summary":"No issues found by the checklist","comments":[]}.',
    '- Keep "suggestion" to a single local replacement that preserves indentation, or omit it.',
  ].join('\n');
}

function extractJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch (_) {
    // Try to pull a JSON object out of a fenced or noisy response.
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch (__) {
      return null;
    }
  }
}

async function callModel(instructions, numberedDiff) {
  // The model runs locally on the Actions runner via Ollama: free, no API key,
  // no external LLM service and no VPN required.
  const body = {
    model: DEFAULT_MODEL,
    stream: false,
    format: 'json', // Ollama JSON mode: reduces malformed-output failures
    options: { temperature: 0.1 },
    messages: [
      { role: 'system', content: buildSystemPrompt(instructions) },
      {
        role: 'user',
        content:
          'Review this numbered PR diff against the checklist. Be thorough and report every concrete issue you can justify from the diff (security, bugs, error handling, validation, status codes, debug leftovers, missing tests). Only use file paths and L<number> values shown here.\n\n' +
          numberedDiff,
      },
    ],
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(OLLAMA_CHAT_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`Ollama HTTP ${response.status}`);
    }

    const data = await response.json();
    const content = data && data.message && data.message.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('Empty model response');
    }
    return content;
  } finally {
    clearTimeout(timer);
  }
}

function validateReview(raw, files) {
  const unplaced = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { summary: 'AI review returned an invalid response; no line comments published.', comments: [], unplaced: [] };
  }

  const summary = typeof raw.summary === 'string' && raw.summary.trim()
    ? raw.summary.trim().slice(0, 2000)
    : 'AI review finished.';

  const rawComments = Array.isArray(raw.comments) ? raw.comments : [];
  const comments = [];
  const seen = new Set();

  for (const c of rawComments) {
    if (!c || typeof c !== 'object') continue;
    const file = typeof c.file === 'string' ? c.file : '';
    const line = Number(c.line);
    const severity = typeof c.severity === 'string' ? c.severity.toLowerCase() : '';
    const message = typeof c.message === 'string' ? c.message.trim() : '';
    const reason = typeof c.reason === 'string' ? c.reason.trim() : '';

    if (!message || !['error', 'warning', 'info'].includes(severity)) continue;

    const info = files.get(file);
    const validLine = Number.isInteger(line) && info && info.lines.has(line);
    let startLine = null;
    if (c.start_line !== undefined && c.start_line !== null) {
      startLine = Number(c.start_line);
    }
    const validStart =
      startLine === null ||
      (Number.isInteger(startLine) && info && info.lines.has(startLine) && startLine <= line);

    const text = `**${severity}** (${file}:${Number.isInteger(line) ? line : '?'})${reason ? ' вЂ” ' + reason : ''}: ${message}`;

    if (!validLine || !validStart) {
      unplaced.push(text);
      continue;
    }

    const key = `${file}:${line}:${startLine === null ? '' : startLine}`;
    if (seen.has(key)) continue;
    if (comments.length >= MAX_COMMENTS) break;
    seen.add(key);

    const comment = { file, line, severity, message, reason };
    if (startLine !== null && startLine !== line) comment.start_line = startLine;
    if (typeof c.suggestion === 'string' && c.suggestion.trim()) {
      comment.suggestion = c.suggestion.trimEnd();
    }
    comments.push(comment);
  }

  return { summary, comments, unplaced };
}

async function main() {
  const diffPath = process.argv[2] || 'diff.txt';
  const instructionsPath = process.argv[3] || '.github/review-instructions.md';

  let diffText;
  let instructions;
  try {
    diffText = fs.readFileSync(diffPath, 'utf8');
    instructions = fs.readFileSync(instructionsPath, 'utf8');
  } catch (err) {
    output({ summary: `AI review skipped: cannot read input files (${err.code || 'error'}).`, comments: [] });
    return;
  }

  const { files, changedLines } = parseDiff(diffText);
  const fileCount = files.size;

  if (fileCount === 0 || changedLines === 0) {
    output({ summary: 'AI review: no reviewable changes in diff.', comments: [] });
    return;
  }

  if (changedLines > MAX_DIFF_LINES || fileCount > MAX_DIFF_FILES) {
    output({
      summary: `PR СЃР»РёС€РєРѕРј Р±РѕР»СЊС€РѕР№ РґР»СЏ Р°РІС‚РѕРјР°С‚РёС‡РµСЃРєРѕРіРѕ СЂРµРІСЊСЋ (${changedLines} РёР·РјРµРЅС‘РЅРЅС‹С… СЃС‚СЂРѕРє, ${fileCount} С„Р°Р№Р»РѕРІ; РїРѕСЂРѕРі: ${MAX_DIFF_LINES} СЃС‚СЂРѕРє / ${MAX_DIFF_FILES} С„Р°Р№Р»РѕРІ), review РїСЂРѕРїСѓС‰РµРЅ.`,
      comments: [],
    });
    return;
  }

  const numberedDiff = buildNumberedDiff(files);
  let rawResponse;
  try {
    rawResponse = await callModel(instructions, numberedDiff);
  } catch (err) {
    // Graceful fallback: workflow stays green and explains why.
    output({
      summary: `AI review unavailable: ${err.message}. Line comments were skipped, please review manually.`,
      comments: [],
    });
    return;
  }

  const parsed = extractJson(rawResponse);
  if (!parsed) {
    output({
      summary: 'AI review returned malformed JSON; no line comments published. Please review manually.',
      comments: [],
    });
    return;
  }

  const result = validateReview(parsed, files);
  if (result.unplaced.length > 0) {
    result.summary +=
      '\n\n### Р—Р°РјРµС‡Р°РЅРёСЏ РІРЅРµ diff (РЅРµ РѕРїСѓР±Р»РёРєРѕРІР°РЅС‹ РєР°Рє СЃС‚СЂРѕС‡РЅС‹Рµ)\n' +
      result.unplaced.map((t) => `- ${t}`).join('\n');
  }
  output({ summary: result.summary, comments: result.comments });
}

main().catch(() => {
  // Final safety net: never fail the workflow with an unhandled exception.
  output({ summary: 'AI review failed unexpectedly; please review manually.', comments: [] });
});

