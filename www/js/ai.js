/* ai.js — OpenAI-совместимый шлюз.
   Протокол ответа: XML-теги верхнего уровня (<plan>,<summary>,<file path>,<architecture>,<devlog>).
   Security Guard: все исходящие сообщения проходят через redactSecrets() в единой точке. */

import { universalFetch, isAbortError } from './net.js';

/* ---------------- пресеты платформ ---------------- */

export const PROVIDERS = {
  polza: {
    id: 'polza',
    name: 'Polza AI',
    baseUrl: 'https://api.polza.ai/api/v1',
    cheap: 'deepseek/deepseek-chat',
    pro: 'anthropic/claude-sonnet-4.5',
    router: 'deepseek/deepseek-chat',
    hint: 'polza.ai → Профиль → API-ключи. Оплата картой РФ, один ключ на десятки моделей.'
  },
  proxyapi: {
    id: 'proxyapi',
    name: 'ProxyAPI',
    baseUrl: 'https://api.proxyapi.ru/openai/v1',
    cheap: 'gpt-4o-mini',
    pro: 'gpt-4.1',
    router: 'gpt-4o-mini',
    hint: 'proxyapi.ru → Ключи API. OpenAI и Anthropic с рублёвой оплатой.'
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    cheap: 'deepseek/deepseek-chat',
    pro: 'anthropic/claude-sonnet-4.5',
    router: 'google/gemini-2.5-flash',
    hint: 'openrouter.ai → Keys → Create Key. Есть бесплатные модели для проверки.'
  },
  google: {
    id: 'google',
    name: 'Google AI Studio',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    cheap: 'gemini-2.5-flash',
    pro: 'gemini-2.5-pro',
    router: 'gemini-2.5-flash',
    hint: 'aistudio.google.com → Get API key. Бесплатный лимит, OpenAI-совместимый эндпоинт.'
  },
  custom: {
    id: 'custom',
    name: 'Custom URL',
    baseUrl: '',
    cheap: '',
    pro: '',
    router: '',
    hint: 'Любой OpenAI-совместимый сервер: vLLM, Ollama, LM Studio, AITUNNEL, корпоративный шлюз.'
  }
};

export const PROVIDER_IDS = ['polza', 'proxyapi', 'openrouter', 'google', 'custom'];

/* устаревшие адреса, которые надо перезаписать пресетами */
const LEGACY_BASE = ['https://polza.ai/api/v1', 'https://api.polza.ai/v1'];

export function presetFor(id) {
  const meta = PROVIDERS[id];
  if (!meta) return null;
  return {
    baseUrl: meta.baseUrl,
    modelCheap: meta.cheap,
    modelPro: meta.pro,
    modelRouter: meta.router
  };
}

/* Заполняет пустые и устаревшие поля пресетами. Ключи и ручные правки не трогает. */
export function applyPresets(settings) {
  if (!settings || !settings.ai || !settings.ai.providers) return settings;
  PROVIDER_IDS.forEach(function (id) {
    const meta = PROVIDERS[id];
    const conf = settings.ai.providers[id];
    if (!conf || !meta) return;
    const cur = String(conf.baseUrl || '').trim();
    if (!cur || LEGACY_BASE.indexOf(cur) >= 0) {
      if (meta.baseUrl) conf.baseUrl = meta.baseUrl;
    }
    if (!String(conf.modelCheap || '').trim() && meta.cheap) conf.modelCheap = meta.cheap;
    if (!String(conf.modelPro || '').trim() && meta.pro) conf.modelPro = meta.pro;
    if (!String(conf.modelRouter || '').trim() && meta.router) conf.modelRouter = meta.router;
  });
  return settings;
}

export function getActiveProvider(settings) {
  const aiConf = (settings && settings.ai) || {};
  const id = PROVIDER_IDS.indexOf(aiConf.activeProvider) >= 0 ? aiConf.activeProvider : 'openrouter';
  const meta = PROVIDERS[id];
  const conf = (aiConf.providers && aiConf.providers[id]) || {};
  const mode = aiConf.mode === 'pro' ? 'pro' : 'cheap';
  const cheap = String(conf.modelCheap || meta.cheap || '').trim();
  const pro = String(conf.modelPro || meta.pro || '').trim();
  return {
    id: id,
    name: meta.name,
    mode: mode,
    baseUrl: String(conf.baseUrl || meta.baseUrl || '').trim().replace(/\/+$/, ''),
    apiKey: String(conf.apiKey || '').trim(),
    cheapModel: cheap,
    proModel: pro,
    routerModel: String(conf.modelRouter || meta.router || cheap || '').trim(),
    model: mode === 'pro' ? pro : cheap,
    proxy: String((settings && settings.net && settings.net.proxyUrl) || '').trim()
  };
}

/* ---------------- Security Guard ---------------- */

const SECRET_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-proj-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/g
];

export function redactSecrets(text) {
  let s = String(text == null ? '' : text);
  if (!s) return '';
  for (let i = 0; i < SECRET_PATTERNS.length; i++) {
    s = s.replace(SECRET_PATTERNS[i], '[REDACTED_SECRET]');
  }
  return s;
}

function redactMessages(list) {
  return (list || []).map(function (m) {
    return { role: m.role, content: redactSecrets(m.content) };
  });
}

/* ---------------- оценка токенов ---------------- */

export function estimateTokens(text) {
  const s = String(text == null ? '' : text);
  if (!s) return 0;
  let cyr = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x0400 && c <= 0x04FF) cyr++;
  }
  const other = s.length - cyr;
  return Math.round(cyr / 1.9 + other / 3.6);
}

/* ---------------- транспорт ---------------- */

function sleep(ms) { return new Promise(function (r) { setTimeout(r, Math.max(0, ms)); }); }

function backoff(attempt) {
  const exp = Math.min(14000, 900 * Math.pow(2, Math.max(0, attempt - 1)));
  return Math.round(exp * (0.7 + Math.random() * 0.6));
}

function transientStatus(s) {
  return s === 0 || s === 408 || s === 409 || s === 425 || s === 429 ||
    s === 500 || s === 502 || s === 503 || s === 504;
}

function providerError(status, detail) {
  let message = 'Провайдер вернул ' + status;
  if (status === 400) message = 'Провайдер отклонил запрос (400) — проверь имя модели и параметры';
  if (status === 401) message = 'Неверный API-ключ (401)';
  if (status === 402) message = 'Недостаточно средств на балансе (402)';
  if (status === 403) message = 'Доступ запрещён (403) — ключ, модель или CORS';
  if (status === 404) message = 'Модель или эндпоинт не найдены (404)';
  if (status === 429) message = 'Лимит запросов провайдера (429)';
  if (status >= 500) message = 'Сбой на стороне провайдера (' + status + ')';
  const err = new Error(detail ? message + '. ' + String(detail).slice(0, 240) : message);
  err.status = status;
  err.transient = transientStatus(status);
  return err;
}

export async function chatCompletion(options) {
  const o = options || {};
  const retries = Number.isFinite(o.retries) ? o.retries : 2;
  const timeoutMs = Number(o.timeoutMs) || 180000;
  let attempt = 0;
  let last = null;

  while (attempt <= retries) {
    attempt++;
    try {
      return await once(o, timeoutMs);
    } catch (err) {
      last = err;
      if (isAbortError(err)) throw err;
      const trans = !!(err && (err.transient || err.name === 'TimeoutError'));
      if (!trans || attempt > retries) throw err;
      if (typeof o.onRetry === 'function') o.onRetry(attempt, err);
      await sleep(backoff(attempt));
    }
  }
  throw last || new Error('Провайдер не ответил');
}

async function once(o, timeoutMs) {
  const baseUrl = String(o.baseUrl || '').replace(/\/+$/, '');
  const apiKey = String(o.apiKey || '').trim();
  const model = String(o.model || '').trim();
  if (!apiKey) throw new Error('Не задан API-ключ активного провайдера');
  if (!baseUrl) throw new Error('Не задан Base URL активного провайдера');
  if (!model) throw new Error('Не задана модель для активного режима');

  const headers = { 'Content-Type': 'application/json' };
  headers.Authorization = 'Bearer ' + apiKey;
  if (o.providerId === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/gitsmith-ai';
    headers['X-Title'] = 'GitSmith AI';
  }

  /* единственная точка отправки: здесь вычищаются все секреты */
  const body = {
    model: model,
    messages: redactMessages(o.messages),
    temperature: typeof o.temperature === 'number' ? o.temperature : 0.2,
    max_tokens: o.maxTokens || 8000,
    stream: false
  };

  const res = await universalFetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: headers,
    body: body,
    signal: o.signal,
    timeoutMs: timeoutMs,
    proxy: o.proxy
  });

  if (!res.ok) {
    let detail = '';
    try {
      const parsed = JSON.parse(res.text);
      if (parsed && parsed.error && parsed.error.message) detail = parsed.error.message;
      else if (parsed && parsed.message) detail = parsed.message;
    } catch (e) {
      detail = String(res.text || '').slice(0, 400);
    }
    throw providerError(res.status, detail);
  }

  let data;
  try {
    data = JSON.parse(res.text);
  } catch (e) {
    throw new Error('Провайдер вернул не JSON (' + String(res.text || '').slice(0, 120) + ')');
  }

  const choice = data && data.choices && data.choices[0];
  if (!choice) throw new Error('Пустой ответ модели');

  const msg = choice.message || {};
  let text = typeof msg.content === 'string' ? msg.content : '';

  if (!text && Array.isArray(msg.content)) {
    text = msg.content.map(function (p) { return (p && typeof p.text === 'string' ? p.text : ''); }).join('');
  }

  /* reasoning-модели могут вернуть ответ в reasoning_content, оставив content пустым */
  if (!text && typeof msg.reasoning_content === 'string') text = msg.reasoning_content;
  if (!text && choice.delta && typeof choice.delta.reasoning_content === 'string') {
    text = choice.delta.reasoning_content;
  }

  if (!text) throw new Error('Модель вернула пустой текст');

  const usage = data.usage || {};
  const pt = usage.prompt_tokens || usage.input_tokens;
  const ct = usage.completion_tokens || usage.output_tokens;

  return {
    text: text,
    finishReason: choice.finish_reason || '',
    usage: {
      input: Number.isFinite(pt) ? pt : estimateTokens(JSON.stringify(body.messages)),
      output: Number.isFinite(ct) ? ct : estimateTokens(text)
    }
  };
}

/* ---------------- склейка при обрыве по длине ---------------- */

const CONTINUE_SYSTEM = [
  'Ты продолжаешь предыдущий ответ ровно с места обрыва.',
  'Не повторяй написанное, не начинай заново, не добавляй пояснений и markdown.',
  'Если обрыв внутри тега <file> или <architecture> — продолжай содержимое с того же символа и закрой тег.'
].join('\n');

const MERGE_MIN = 40;

export function mergeContinuation(prev, next) {
  const a = String(prev || '');
  const b = String(next || '');
  if (!b) return a;
  if (!a) return b;

  const maxLen = Math.min(a.length, b.length, 4000);
  for (let len = maxLen; len >= MERGE_MIN; len--) {
    if (a.slice(a.length - len) === b.slice(0, len)) return a + b.slice(len);
  }

  const aLines = a.split('\n');
  const bLines = b.split('\n');
  for (let n = Math.min(aLines.length, bLines.length, 15); n >= 2; n--) {
    const tail = aLines.slice(aLines.length - n).join('\n');
    const head = bLines.slice(0, n).join('\n');
    if (tail && tail === head) return a + '\n' + bLines.slice(n).join('\n');
  }
  return a + b;
}

export async function completeWithContinuation(options) {
  const o = options || {};
  const maxParts = Number(o.maxParts) || 3;
  const usage = { input: 0, output: 0 };

  const first = await chatCompletion(o);
  let raw = first.text;
  let finish = first.finishReason;
  usage.input += first.usage.input;
  usage.output += first.usage.output;

  let part = 0;
  while (finish === 'length' && part < maxParts) {
    part++;
    if (typeof o.onContinue === 'function') o.onContinue(part);
    const tail = raw.slice(-2400);
    const cont = await chatCompletion({
      baseUrl: o.baseUrl,
      apiKey: o.apiKey,
      providerId: o.providerId,
      proxy: o.proxy,
      model: o.model,
      messages: [
        { role: 'system', content: CONTINUE_SYSTEM },
        { role: 'user', content: 'Ниже — конец предыдущего ответа. Продолжи строго после него.\n\n' + tail }
      ],
      temperature: o.temperature,
      maxTokens: o.maxTokens,
      timeoutMs: o.timeoutMs,
      retries: 1,
      signal: o.signal
    });
    usage.input += cont.usage.input;
    usage.output += cont.usage.output;
    const merged = mergeContinuation(raw, cont.text);
    if (merged.length === raw.length) break;
    raw = merged;
    finish = cont.finishReason;
  }

  return { text: raw, usage: usage, finishReason: finish, parts: part };
}

/* ---------------- XML-парсер ---------------- */

function stripOuterFence(text) {
  let t = String(text || '').replace(/^\uFEFF/, '').trim();
  if (/^```[a-zA-Z0-9_+-]*\s*\n/.test(t) && t.indexOf('<file') > 0) {
    t = t.replace(/^```[a-zA-Z0-9_+-]*\s*\n/, '').replace(/```\s*$/, '');
  }
  return t.trim();
}

function sanitizePath(path) {
  let s = String(path == null ? '' : path).trim();
  s = s.replace(/^["'`]+|["'`]+$/g, '');
  s = s.replace(/\\/g, '/');
  s = s.replace(/^\.\//, '').replace(/^\/+/, '');
  s = s.replace(/\/{2,}/g, '/');
  if (!s || s.indexOf('..') >= 0) return '';
  return s.slice(0, 300);
}

function cleanFileContent(content) {
  let c = String(content == null ? '' : content);
  c = c.replace(/^\r?\n/, '');
  const fence = c.match(/^```[a-zA-Z0-9_+-]*\s*\r?\n([\s\S]*)\r?\n```\s*$/);
  if (fence) c = fence[1];
  c = c.replace(/\r\n/g, '\n');
  return c.replace(/\s+$/, '') + '\n';
}

function tagText(text, tag) {
  const re = new RegExp('<' + tag + '>([\\s\\S]*?)<\\/' + tag + '>', 'i');
  const m = text.match(re);
  return m ? m[1].trim() : '';
}

export function parseModelOutput(rawText) {
  const text = stripOuterFence(rawText);
  const out = {
    plan: [],
    summary: '',
    files: [],
    architecture: '',
    devlog: '',
    truncated: false,
    rawLength: text.length
  };

  const planRaw = tagText(text, 'plan');
  if (planRaw) {
    out.plan = planRaw.split('\n')
      .map(function (l) { return l.replace(/^\s*[-*\d.)]+\s*/, '').trim(); })
      .filter(function (l) { return l.length > 1; })
      .slice(0, 14);
  }

  out.summary = tagText(text, 'summary');

  const re = /<file\s+path\s*=\s*(?:"([^"]*)"|'([^']*)')\s*>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const path = sanitizePath(m[1] || m[2] || '');
    const start = m.index + m[0].length;
    const endIdx = text.toLowerCase().indexOf('</file>', start);

    let bodyStr = '';
    let incomplete = false;

    if (endIdx === -1) {
      const rest = text.slice(start);
      const nextTag = rest.search(/<(architecture|devlog|summary|plan)\b/i);
      const cut = nextTag === -1 ? text.length : start + nextTag;
      bodyStr = text.slice(start, cut);
      incomplete = true;
      re.lastIndex = cut;
    } else {
      bodyStr = text.slice(start, endIdx);
      re.lastIndex = endIdx + 7;
    }

    if (!path) continue;
    out.files.push({ path: path, content: cleanFileContent(bodyStr), incomplete: incomplete });
  }

  const arch = tagText(text, 'architecture');
  if (arch) out.architecture = arch.replace(/\r\n/g, '\n').replace(/\s+$/, '') + '\n';

  out.devlog = tagText(text, 'devlog').replace(/\r\n/g, '\n').trim();

  if (!out.summary) {
    const firstLine = text.split('\n').map(function (l) { return l.trim(); })
      .filter(function (l) { return l && l.charAt(0) !== '<'; })[0] || '';
    out.summary = firstLine.slice(0, 240) ||
      (out.files.length ? 'Готово: обновлено файлов ' + out.files.length : 'Готово.');
  }

  out.truncated = out.files.some(function (f) { return f.incomplete; });
  return out;
}

/* ---------------- промпты ---------------- */

export const SYSTEM_PROMPT = [
  'Ты — GitSmith AI, автономный инженер-разработчик внутри мобильного Android-приложения.',
  'Ты видишь карту проекта (ARCHITECTURE.md), журнал (DEVLOG.md), правила (.ai-rules.md) и содержимое конкретных файлов.',
  '',
  'ФОРМАТ ОТВЕТА — строго XML-теги верхнего уровня. Никакого JSON, никаких ``` и никаких пояснений вне тегов.',
  '',
  '<plan>',
  '1. какая функция меняется и как',
  '2. какие функции НЕЛЬЗЯ удалять',
  '3. какие связи из ARCHITECTURE.md затрагиваются',
  '</plan>',
  '<summary>кратко, максимум 2 предложения, по-русски</summary>',
  '<file path="путь/к/файлу.js">',
  'ПОЛНЫЙ итоговый код файла — как в редакторе, с реальными переносами строк и кавычками.',
  'Ничего не экранируй: это не JSON и не строка.',
  '</file>',
  '<architecture>',
  'полный новый текст ARCHITECTURE.md — только если изменился состав файлов или связи',
  '</architecture>',
  '<devlog>- YYYY-MM-DD | что изменено | deps: зависимости или — | status: ok/fail | bugs: список или —</devlog>',
  '',
  'ЖЁСТКИЕ ПРАВИЛА:',
  '1. Первый символ ответа — «<». Никаких приветствий и рассуждений вне тегов.',
  '2. Запрещены заглушки: «остальной код без изменений», «...», «// здесь твой код», «TODO».',
  '3. Внутри <file> только код файла целиком, без markdown-обёрток.',
  '4. НИКОГДА не удаляй существующие функции, классы, экспорты и обработчики без прямого указания.',
  '5. Не ломай публичные имена и сигнатуры модулей из ARCHITECTURE.md.',
  '6. Меняй минимально необходимое; не переписывай файл с нуля из-за локальной задачи.',
  '7. Если правка невозможна без данных — не добавляй <file>, объясни причину в <summary>.',
  '8. <architecture> только при изменении структуры, <devlog> — всегда одной строкой.',
  '9. Никаких новых зависимостей без прямого указания пользователя.'
].join('\n');

const ROUTER_PROMPT = [
  'Ты — файловый роутер. Выбери файлы, которые нужно прочитать или изменить для задачи.',
  'Выведи ТОЛЬКО пути, каждый с новой строки, без нумерации, кавычек и markdown.',
  'Пути бери строго из ARCHITECTURE.md, символ в символ.',
  'Минимум файлов, максимум 3. Если подходящего файла нет — выведи ARCHITECTURE.md',
  'Пример:',
  'js/game.js',
  'js/utils.js'
].join('\n');

const SKELETON_PROMPT = [
  'Ты — архитектор проектов. Спроектируй МИНИМАЛЬНЫЙ РАБОЧИЙ скелет (MVP) по идее и ответам пользователя.',
  'Требования:',
  '- vanilla JS ES6+, без фреймворков и сборщиков;',
  '- модульно: index.html, styles.css, js/main.js плюс 1–3 модуля только если реально нужны;',
  '- код запускается сразу, без заглушек и TODO;',
  '- разумный размер файла (до 400 строк).',
  '',
  'Формат ответа — строго XML:',
  '<plan>шаги</plan>',
  '<summary>2 предложения</summary>',
  '<file path="index.html">полный код</file>',
  '<architecture>полный ARCHITECTURE.md</architecture>',
  '<devlog>- YYYY-MM-DD | скелет MVP | deps: — | status: ok | bugs: —</devlog>',
  'Никакого JSON и markdown. Код внутри <file> — как в редакторе.'
].join('\n');

const INTERVIEW_PROMPT = [
  'Ты — продуктовый архитектор. По идее проекта составь ровно 3–4 уточняющих вопроса.',
  'Формат — строго по одному вопросу на строку:',
  'вопрос | вариант1 ; вариант2 ; вариант3',
  'Вопрос до 60 символов, варианты до 28 символов, 3–5 вариантов. По-русски. Без нумерации и пояснений.'
].join('\n');

const REASK_PROMPT = [
  'Предыдущий ответ не содержал тегов <file>. Верни ответ заново строго в XML-формате:',
  '<plan>...</plan><summary>...</summary><file path="путь">полный код</file><architecture>...</architecture><devlog>...</devlog>',
  'Без markdown и текста вне тегов.'
].join('\n');

/* ---------------- роутер файлов ---------------- */

function pathsFromArchitecture(arch) {
  const m = String(arch || '').match(/[\w./@-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|css|scss|html|vue|svelte|py|rb|go|rs|java|kt|gradle|php|cs|cpp|c|h|swift|dart|sql|yml|yaml|toml|sh)\b/g) || [];
  const seen = Object.create(null);
  const out = [];
  m.forEach(function (p) {
    const c = p.replace(/^\.\//, '');
    if (!seen[c]) { seen[c] = 1; out.push(c); }
  });
  return out;
}

export function heuristicPick(task, arch, limit) {
  const files = pathsFromArchitecture(arch);
  if (!files.length) return [];
  const words = String(task || '').toLowerCase().split(/[^a-zа-я0-9_]+/i).filter(function (w) { return w.length > 2; });
  const scored = files.map(function (path) {
    const low = path.toLowerCase();
    let s = 0;
    words.forEach(function (w) { if (low.indexOf(w) >= 0) s += 4; });
    const base = low.split('/').pop() || '';
    words.forEach(function (w) { if (base.indexOf(w) === 0) s += 3; });
    if (/^(src|js|lib|www|app)\//.test(low)) s += 1;
    if (/index\.(js|html)$/.test(low)) s += 1;
    return { path: path, s: s };
  });
  scored.sort(function (a, b) { return b.s - a.s; });
  const best = scored.filter(function (x) { return x.s > 0; }).slice(0, limit).map(function (x) { return x.path; });
  return best.length ? best : files.slice(0, Math.min(limit, files.length));
}

function sanitizePaths(list, arch, limit) {
  const max = limit || 3;
  const known = pathsFromArchitecture(arch);
  const knownSet = Object.create(null);
  known.forEach(function (p) { knownSet[p] = 1; });
  const seen = Object.create(null);
  const out = [];
  (list || []).forEach(function (raw) {
    if (!raw) return;
    const clean = String(raw).trim()
      .replace(/^[-*\d.)\s]+/, '')
      .replace(/^["'`\[]+|["'`\],]+$/g, '')
      .replace(/^\.\//, '');
    if (!clean || clean.indexOf('..') >= 0 || seen[clean]) return;
    if (known.length && !knownSet[clean]) return;
    seen[clean] = 1;
    out.push(clean);
  });
  return out.slice(0, max);
}

export async function pickFilePaths(options) {
  const o = options || {};
  const cfg = getActiveProvider(o.settings);
  const limit = (o.settings && o.settings.ui && o.settings.ui.maxFiles) || 3;
  const arch = String(o.architecture || '');
  const task = String(o.task || '');
  if (!arch.trim()) return { paths: [], usage: { input: 0, output: 0 } };

  try {
    const res = await chatCompletion({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      providerId: cfg.id,
      proxy: cfg.proxy,
      model: cfg.routerModel || cfg.cheapModel,
      messages: [
        { role: 'system', content: ROUTER_PROMPT },
        { role: 'user', content: 'ЗАДАЧА:\n' + task + '\n\nARCHITECTURE.md:\n' + arch.slice(0, 12000) }
      ],
      temperature: 0,
      maxTokens: 200,
      timeoutMs: 60000,
      retries: 1,
      signal: o.signal
    });

    const paths = sanitizePaths(String(res.text).split('\n'), arch, limit);
    if (paths.length) return { paths: paths, usage: res.usage };
    return { paths: heuristicPick(task, arch, limit), usage: res.usage };
  } catch (err) {
    if (isAbortError(err)) throw err;
    const fb = heuristicPick(task, arch, limit);
    if (fb.length) return { paths: fb, usage: { input: 0, output: 0 }, warning: err.message };
    throw err;
  }
}

/* ---------------- основная генерация ---------------- */

function buildPayload(o) {
  const parts = [];
  parts.push('ЗАДАЧА:\n' + String(o.task || ''));
  parts.push('ARCHITECTURE.md:\n' + (String(o.architecture || '').trim() || '(файл отсутствует)'));

  const rules = String(o.rules || '').trim();
  if (rules) parts.push('.ai-rules.md:\n' + rules.slice(0, 2500));

  const devlog = String(o.devlog || '').trim();
  if (devlog) parts.push('DEVLOG.md (последние записи):\n' + devlog.slice(-2500));

  const files = o.files || [];
  if (files.length) {
    parts.push('СОДЕРЖИМОЕ ВЫБРАННЫХ ФАЙЛОВ:\n' +
      files.map(function (f) { return '--- FILE: ' + f.path + ' ---\n' + f.content; }).join('\n\n'));
  } else {
    parts.push('СОДЕРЖИМОЕ ФАЙЛОВ: не загружено. Если правки невозможны — не добавляй <file>, объясни в <summary>.');
  }

  parts.push('Ответ — только XML-теги по схеме. Код внутри <file> писать как в редакторе, без экранирования.');
  return parts.join('\n\n');
}

export async function generateEditPlan(options) {
  const o = options || {};
  const cfg = getActiveProvider(o.settings);
  const history = Array.isArray(o.history) ? o.history.slice(-6) : [];
  const messages = [{ role: 'system', content: SYSTEM_PROMPT }]
    .concat(history)
    .concat([{ role: 'user', content: buildPayload({
      task: o.task,
      architecture: o.architecture,
      devlog: o.devlog,
      rules: o.rules,
      files: o.files
    }) }]);

  const base = {
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    providerId: cfg.id,
    proxy: cfg.proxy,
    model: cfg.model,
    messages: messages,
    temperature: 0.15,
    maxTokens: cfg.mode === 'pro' ? 16000 : 8000,
    timeoutMs: (o.settings.guard && o.settings.guard.timeoutMs) || 180000,
    retries: (o.settings.guard && o.settings.guard.retries) || 2,
    signal: o.signal,
    onRetry: o.onRetry,
    onContinue: o.onContinue
  };

  const res = await completeWithContinuation(base);
  let parsed = parseModelOutput(res.text);

  if (!parsed.files.length && !parsed.architecture && !parsed.devlog) {
    if (typeof o.onRepair === 'function') o.onRepair();
    const retry = await chatCompletion(Object.assign({}, base, {
      messages: messages.concat([
        { role: 'assistant', content: res.text.slice(0, 4000) },
        { role: 'user', content: REASK_PROMPT }
      ]),
      temperature: 0,
      retries: 1
    }));
    res.usage.input += retry.usage.input;
    res.usage.output += retry.usage.output;
    parsed = parseModelOutput(retry.text);
    res.finishReason = retry.finishReason;
  }

  parsed.truncated = parsed.truncated || res.finishReason === 'length';

  return {
    output: parsed,
    usage: res.usage,
    model: cfg.model,
    mode: cfg.mode,
    finishReason: res.finishReason
  };
}

export async function generateSkeleton(options) {
  const o = options || {};
  const cfg = getActiveProvider(o.settings);
  const answers = o.answers && typeof o.answers === 'object' ? o.answers : {};
  const answerLines = Object.keys(answers)
    .filter(function (k) { return answers[k]; })
    .map(function (k) { return k + ': ' + answers[k]; })
    .join('\n');

  const res = await completeWithContinuation({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    providerId: cfg.id,
    proxy: cfg.proxy,
    model: cfg.model,
    messages: [
      { role: 'system', content: SKELETON_PROMPT },
      {
        role: 'user',
        content: 'ИДЕЯ:\n' + String(o.idea || '') +
          '\n\nОТВЕТЫ:\n' + (answerLines || '(нет)') +
          '\n\nПРАВИЛА ПРОЕКТА:\n' + String(o.rules || '').slice(0, 2000) +
          '\n\nВерни XML по схеме.'
      }
    ],
    temperature: 0.2,
    maxTokens: cfg.mode === 'pro' ? 16000 : 8000,
    timeoutMs: (o.settings.guard && o.settings.guard.timeoutMs) || 180000,
    retries: (o.settings.guard && o.settings.guard.retries) || 2,
    signal: o.signal,
    onRetry: o.onRetry,
    onContinue: o.onContinue
  });

  const parsed = parseModelOutput(res.text);
  parsed.truncated = parsed.truncated || res.finishReason === 'length';
  return { output: parsed, usage: res.usage, finishReason: res.finishReason };
}

export async function generateInterviewQuestions(options) {
  const o = options || {};
  const cfg = getActiveProvider(o.settings);
  const res = await chatCompletion({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    providerId: cfg.id,
    proxy: cfg.proxy,
    model: cfg.cheapModel || cfg.model,
    messages: [
      { role: 'system', content: INTERVIEW_PROMPT },
      { role: 'user', content: 'ИДЕЯ ПРОЕКТА:\n' + String(o.idea || '') }
    ],
    temperature: 0.4,
    maxTokens: 500,
    timeoutMs: 60000,
    retries: 1,
    signal: o.signal
  });

  const out = [];
  String(res.text).split('\n').forEach(function (line) {
    const raw = line.trim();
    if (!raw || raw.indexOf('|') < 0) return;
    const parts = raw.split('|');
    const question = parts[0].replace(/^\s*[-*\d.)]+\s*/, '').trim();
    const options2 = String(parts.slice(1).join('|')).split(';')
      .map(function (s) { return s.trim(); })
      .filter(Boolean)
      .slice(0, 5);
    if (question && options2.length) {
      out.push({ id: 'q' + out.length, question: question.slice(0, 90), options: options2 });
    }
  });

  return { questions: out.slice(0, 4), usage: res.usage };
}

export async function pingProvider(cfg) {
  const res = await chatCompletion({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    providerId: cfg.id,
    proxy: cfg.proxy,
    model: cfg.cheapModel || cfg.model || cfg.routerModel,
    messages: [
      { role: 'system', content: 'Reply with the single word: pong' },
      { role: 'user', content: 'ping' }
    ],
    maxTokens: 150,
    temperature: 0,
    timeoutMs: 60000,
    retries: 1
  });
  return { text: String(res.text || 'pong'), usage: res.usage };
}
