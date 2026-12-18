/* ai.js — OpenAI-совместимый шлюз: таймауты, retry, JSON Repair, continuation, роутер файлов */

export const PROVIDERS = {
  polza: { id: 'polza', name: 'Polza AI', baseUrl: 'https://polza.ai/api/v1', cheap: 'deepseek/deepseek-chat', pro: 'anthropic/claude-sonnet-4.5', router: 'deepseek/deepseek-chat', hint: 'Ключ из личного кабинета polza.ai — оплата картой РФ, один ключ на десятки моделей.' },
  proxyapi: { id: 'proxyapi', name: 'ProxyAPI', baseUrl: 'https://api.proxyapi.ru/openai/v1', cheap: 'gpt-4o-mini', pro: 'gpt-4.1', router: 'gpt-4o-mini', hint: 'proxyapi.ru — OpenAI и Anthropic с рублёвой оплатой.' },
  openrouter: { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', cheap: 'deepseek/deepseek-chat', pro: 'anthropic/claude-sonnet-4.5', router: 'google/gemini-2.5-flash', hint: 'openrouter.ai — бесплатные модели и гибкие лимиты, один ключ на всё.' },
  google: { id: 'google', name: 'Google AI Studio', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', cheap: 'gemini-2.5-flash', pro: 'gemini-2.5-pro', router: 'gemini-2.5-flash', hint: 'aistudio.google.com — бесплатный ключ, OpenAI-совместимый эндпоинт.' },
  custom: { id: 'custom', name: 'Custom URL', baseUrl: '', cheap: '', pro: '', router: '', hint: 'Любой OpenAI-совместимый сервер: vLLM, Ollama, LM Studio, корпоративный шлюз.' }
};

export const PROVIDER_IDS = ['polza', 'proxyapi', 'openrouter', 'google', 'custom'];

export function getActiveProvider(settings) {
  const aiConf = (settings && settings.ai) || {};
  const id = PROVIDER_IDS.indexOf(aiConf.activeProvider) >= 0 ? aiConf.activeProvider : 'openrouter';
  const meta = PROVIDERS[id];
  const conf = (aiConf.providers && aiConf.providers[id]) || {};
  const mode = aiConf.mode === 'pro' ? 'pro' : 'cheap';
  const cheap = String(conf.modelCheap || meta.cheap || '').trim();
  const pro = String(conf.modelPro || meta.pro || '').trim();
  return {
    id, name: meta.name, mode,
    baseUrl: String(conf.baseUrl || meta.baseUrl || '').trim().replace(/\/+$/, ''),
    apiKey: String(conf.apiKey || '').trim(),
    cheapModel: cheap, proModel: pro,
    routerModel: String(conf.modelRouter || meta.router || cheap || '').trim(),
    model: mode === 'pro' ? pro : cheap
  };
}

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.round(String(text).length / 3.5));
}

function supportsStream() {
  try {
    if (window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform()) return false;
  } catch (e) { return false; }
  return typeof ReadableStream !== 'undefined';
}

function sleep(ms) { return new Promise((r) => setTimeout(r, Math.max(0, ms))); }
function backoff(attempt) {
  const exp = Math.min(12000, 800 * Math.pow(2, Math.max(0, attempt - 1)));
  return Math.round(exp * (0.7 + Math.random() * 0.6));
}
function transient(status) {
  return status === 0 || status === 408 || status === 409 || status === 425 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function httpError(status, detail) {
  let message = 'AI-провайдер вернул ' + status;
  if (status === 400) message = 'Провайдер отклонил запрос (400) — возможно, модель не поддерживает JSON Mode';
  if (status === 401) message = 'Неверный API-ключ провайдера (401)';
  if (status === 402) message = 'Недостаточно средств на балансе провайдера (402)';
  if (status === 403) message = 'Доступ запрещён (403) — проверь ключ и модель';
  if (status === 404) message = 'Модель или эндпоинт не найдены (404) — проверь Base URL и имя модели';
  if (status === 429) message = 'Лимит запросов провайдера (429)';
  if (status >= 500) message = 'Сбой на стороне провайдера (' + status + ')';
  const err = new Error(detail ? message + '. ' + String(detail).slice(0, 220) : message);
  err.status = status;
  err.transient = transient(status);
  return err;
}

async function readSSE(res, onDelta) {
  const reader = res.body.getReader();
  const dec = new TextDecoder('utf-8', { fatal: false });
  let buf = '';
  let text = '';
  let usage = null;
  let finish = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.indexOf('data:') !== 0) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let json;
      try { json = JSON.parse(payload); } catch (e) { continue; }
      if (json.usage) usage = json.usage;
      const ch = json.choices && json.choices[0];
      if (!ch) continue;
      if (ch.finish_reason) finish = ch.finish_reason;
      const d = ch.delta || ch.message || {};
      const piece = typeof d.content === 'string' ? d.content : '';
      if (piece) { text += piece; if (typeof onDelta === 'function') onDelta(piece.length, text.length); }
    }
  }
  return { text, usage, finish };
}

export async function chatCompletion(options) {
  const opts = options || {};
  const retries = Number.isFinite(opts.retries) ? opts.retries : 2;
  const timeoutMs = opts.timeoutMs || 180000;
  let attempt = 0;
  let last = null;

  while (attempt <= retries) {
    attempt++;
    try {
      return await once(opts, timeoutMs);
    } catch (err) {
      last = err;
      if (err && (err.name === 'AbortError')) throw err;
      const trans = err && (err.transient === true || err.name === 'TimeoutError');
      if (!trans || attempt > retries) throw err;
      if (typeof opts.onRetry === 'function') opts.onRetry(attempt, err);
      await sleep(backoff(attempt));
    }
  }
  throw last || new Error('Провайдер не ответил');
}

async function once(opts, timeoutMs) {
  const baseUrl = String(opts.baseUrl || '').replace(/\/+$/, '');
  const apiKey = String(opts.apiKey || '').trim();
  const model = String(opts.model || '').trim();
  if (!apiKey) throw new Error('Не задан API-ключ активного провайдера');
  if (!baseUrl) throw new Error('Не задан Base URL активного провайдера');
  if (!model) throw new Error('Не задана модель для активного режима');

  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  const ext = opts.signal;
  const onExt = () => ctrl.abort();
  if (ext) {
    if (ext.aborted) ctrl.abort();
    else ext.addEventListener('abort', onExt, { once: true });
  }
  const cleanup = () => {
    clearTimeout(timer);
    if (ext) ext.removeEventListener('abort', onExt);
  };

  const canStream = opts.stream !== false && supportsStream();
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  if (opts.providerId === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/gitsmith-ai';
    headers['X-Title'] = 'GitSmith AI';
  }
  const body = {
    model,
    messages: opts.messages || [],
    temperature: typeof opts.temperature === 'number' ? opts.temperature : 0.2,
    max_tokens: opts.maxTokens || 8000,
    stream: canStream
  };
  if (opts.jsonMode) body.response_format = { type: 'json_object' };

  let res;
  try {
    res = await fetch(baseUrl + '/chat/completions', {
      method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal, cache: 'no-store'
    });
  } catch (err) {
    cleanup();
    if (err && err.name === 'AbortError') {
      if (timedOut) {
        const e = new Error('Модель не ответила за ' + Math.round(timeoutMs / 1000) + ' с. Попробую ещё раз.');
        e.name = 'TimeoutError';
        e.transient = true;
        throw e;
      }
      throw err;
    }
    const e = new Error('Сеть недоступна или провайдер заблокировал CORS: ' + (err && err.message ? err.message : 'fetch failed'));
    e.transient = true;
    throw e;
  }

  if (!res.ok) {
    cleanup();
    let detail = '';
    try {
      const raw = await res.text();
      detail = raw;
      try {
        const p = JSON.parse(raw);
        if (p && p.error && p.error.message) detail = p.error.message;
        else if (p && p.message) detail = p.message;
      } catch (e) { /* сырой текст */ }
    } catch (e) { detail = ''; }
    throw httpError(res.status, detail);
  }

  let text = '';
  let usage = null;
  let finish = '';

  if (canStream && res.body && typeof res.body.getReader === 'function') {
    try {
      const s = await readSSE(res, opts.onDelta);
      text = s.text; usage = s.usage; finish = s.finish;
    } catch (err) {
      cleanup();
      if (err && err.name === 'AbortError') {
        if (timedOut) { const e = new Error('Поток прерван по таймауту'); e.name = 'TimeoutError'; e.transient = true; throw e; }
        throw err;
      }
      const e = new Error('Обрыв потока ответа: ' + (err && err.message ? err.message : 'stream error'));
      e.transient = true;
      throw e;
    }
  } else {
    let data;
    try { data = await res.json(); } catch (e) { cleanup(); throw new Error('Провайдер вернул не JSON'); }
    const ch = data && data.choices && data.choices[0];
    if (!ch) { cleanup(); throw new Error('Пустой ответ модели'); }
    const msg = ch.message || {};
    text = typeof msg.content === 'string' ? msg.content : '';
    if (!text && Array.isArray(msg.content)) text = msg.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
    usage = data.usage || null;
    finish = ch.finish_reason || '';
  }

  cleanup();
  if (!text) throw new Error('Модель вернула пустой ответ');

  const pt = usage && (usage.prompt_tokens || usage.input_tokens);
  const ct = usage && (usage.completion_tokens || usage.output_tokens);
  return {
    text,
    finishReason: finish,
    usage: {
      input: Number.isFinite(pt) ? pt : estimateTokens(JSON.stringify(opts.messages || [])),
      output: Number.isFinite(ct) ? ct : estimateTokens(text)
    }
  };
}

export const CONTINUE_PROMPT = 'Продолжи ответ строго с места обрыва. Не повторяй уже написанное, не начинай заново, не добавляй markdown-обёртки и пояснения. Продолжай ровно с последнего символа предыдущего ответа.';

export async function completeWithContinuation(options) {
  const opts = options || {};
  const maxParts = opts.maxParts || 3;
  let messages = (opts.messages || []).slice();
  let text = '';
  let finish = '';
  let usage = { input: 0, output: 0 };

  for (let part = 0; part < maxParts; part++) {
    const res = await chatCompletion(Object.assign({}, opts, { messages }));
    text += res.text;
    usage.input += res.usage.input;
    usage.output += res.usage.output;
    finish = res.finishReason;
    if (finish !== 'length') break;
    if (typeof opts.onContinue === 'function') opts.onContinue(part + 1);
    messages = messages.concat([
      { role: 'assistant', content: res.text },
      { role: 'user', content: CONTINUE_PROMPT }
    ]);
  }
  return { text, usage, finishReason: finish };
}

/* ---------------- JSON Repair Pipeline ---------------- */

function stripFences(input) {
  let t = String(input || '').replace(/^\uFEFF/, '').trim();
  t = t.replace(/^```[a-zA-Z0-9_+-]*[ \t]*\r?\n?/, '');
  t = t.replace(/```[ \t]*$/, '');
  return t.trim();
}

function sliceToPayload(t) {
  const iObj = t.indexOf('{');
  const iArr = t.indexOf('[');
  let start = -1;
  if (iObj >= 0 && (iArr < 0 || iObj < iArr)) start = iObj;
  else if (iArr >= 0) start = iArr;
  if (start < 0) return t;
  const end = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  if (end <= start) return t.slice(start);
  return t.slice(start, end + 1);
}

function fixStrings(t) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === '\\') { out += ch; esc = true; continue; }
      if (ch === '"') { out += ch; inStr = false; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      if (ch.charCodeAt(0) < 32) { continue; }
      out += ch;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    out += ch;
  }
  return out;
}

function dropTrailingCommas(t) { return t.replace(/,\s*([}\]])/g, '$1'); }

function balance(t) {
  let out = '';
  let inStr = false;
  let esc = false;
  const stack = [];
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === '\\') { out += ch; esc = true; continue; }
      if (ch === '"') { inStr = false; out += ch; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === '{' || ch === '[') { stack.push(ch); out += ch; continue; }
    if (ch === '}' || ch === ']') {
      const top = stack.pop();
      if ((ch === '}' && top === '{') || (ch === ']' && top === '[')) { out += ch; continue; }
      if (top === undefined) continue;
      stack.push(top);
      out += ch;
      continue;
    }
    out += ch;
  }
  if (inStr) {
    if (esc) out = out.slice(0, -1);
    out += '"';
  }
  while (stack.length) {
    const top = stack.pop();
    out += top === '{' ? '}' : ']';
  }
  return out;
}

export function repairJson(raw) {
  const stripped = stripFences(raw);
  const sliced = sliceToPayload(stripped);
  const candidates = [
    sliced,
    dropTrailingCommas(fixStrings(sliced)),
    balance(dropTrailingCommas(fixStrings(sliced))),
    balance(dropTrailingCommas(fixStrings(sliceToPayload(String(raw || '')))))
  ];
  for (let i = 0; i < candidates.length; i++) {
    try {
      const v = JSON.parse(candidates[i]);
      if (v && typeof v === 'object') return v;
    } catch (e) { /* следующая стадия */ }
  }
  throw new Error('Модель вернула невалидный JSON (' + sliced.length + ' симв.). Попробуй перегенерировать.');
}

export function repairJsonArray(raw) {
  const v = repairJson(raw);
  if (Array.isArray(v)) return v;
  if (v && Array.isArray(v.files)) return v.files;
  if (v && Array.isArray(v.paths)) return v.paths;
  return null;
}

/* ---------------- промпты ---------------- */

export const SYSTEM_PROMPT = [
  'Ты — GitSmith AI, автономный инженер-разработчик внутри мобильного Android-приложения.',
  'Ты видишь карту проекта (ARCHITECTURE.md), журнал (DEVLOG.md), правила (.ai-rules.md) и содержимое конкретных файлов.',
  '',
  'ЖЁСТКИЕ ПРАВИЛА:',
  '1. Никаких приветствий, извинений, рассуждений и текста вне JSON. Первый символ — {, последний — }.',
  '2. Запрещены заглушки: «остальной код без изменений», «...», «// здесь твой код», «TODO».',
  '3. content каждого файла — ПОЛНЫЙ итоговый файл целиком, готовый к записи.',
  '4. НИКОГДА не удаляй существующие функции, классы, экспорты и обработчики, если пользователь прямо не просил удалить.',
  '5. Перед правкой заполни reasoning_plan: какие функции меняешь, что нельзя удалять, какие связи из ARCHITECTURE.md затрагиваются.',
  '6. Не ломай публичные имена и сигнатуры модулей. Стиль проекта сохраняй. Никаких новых зависимостей без просьбы.',
  '7. Меняй минимально необходимое. Не переписывай файл с нуля, если задача локальная.',
  '8. summary — максимум 2 предложения по-русски, без воды.',
  '9. new_devlog_entry — одна строка: "- YYYY-MM-DD | что изменено | deps: зависимости или — | status: ok/fail | bugs: список или —".',
  '10. updated_architecture — полный новый текст ARCHITECTURE.md, если изменился состав файлов или связи; иначе null.',
  '',
  'СХЕМА:',
  '{"reasoning_plan":["шаг 1","шаг 2"],"summary":"2 предложения","files_to_update":[{"path":"путь.js","content":"полный текст"}],"updated_architecture":null,"new_devlog_entry":"- 2026-01-01 | ... | deps: — | status: ok | bugs: —"}'
].join('\n');

const ROUTER_PROMPT = [
  'Ты — файловый роутер. Задача: выбрать файлы.',
  'На выход: ТОЛЬКО JSON-массив строк с путями 1–3 файлов, которые нужно прочитать или изменить.',
  'Пути бери строго из ARCHITECTURE.md. Минимум файлов. Максимум 3.',
  'Если подходящего файла нет — верни ["ARCHITECTURE.md"].',
  'Пример: ["src/app.js","src/utils.js"]'
].join('\n');

const SKELETON_PROMPT = [
  'Ты — архитектор проектов. На основе идеи и ответов пользователя спроектируй МИНИМАЛЬНЫЙ РАБОЧИЙ скелет (MVP).',
  'Требования:',
  '- vanilla JS ES6+, без фреймворков и сборщиков;',
  '- модульно: index.html, styles.css, js/main.js и 1–3 вспомогательных модуля — только если реально нужны;',
  '- весь код запускается сразу, без заглушек и TODO;',
  '- размер каждого файла разумный (до 400 строк).',
  'Ответ — ТОЛЬКО JSON:',
  '{"reasoning_plan":["..."],"summary":"2 предложения","files_to_update":[{"path":"index.html","content":"..."}],"updated_architecture":"полный ARCHITECTURE.md","new_devlog_entry":"- YYYY-MM-DD | скелет MVP | deps: — | status: ok | bugs: —"}'
].join('\n');

const INTERVIEW_PROMPT = [
  'Ты — продуктовый архитектор. По короткой идее проекта составь ровно 3–4 уточняющих вопроса,',
  'каждый с 3–5 короткими вариантами ответа для тапа на смартфоне.',
  'Ответ — ТОЛЬКО JSON-массив объектов:',
  '[{"id":"kind","question":"Что делаем?","options":["Игра","Веб-приложение","Бот"]}]',
  'Никакого текста вне JSON. Вопросы по-русски, до 60 символов. Варианты до 28 символов.'
].join('\n');

/* ---------------- роутер ---------------- */

function pathsFromArchitecture(arch) {
  const m = String(arch || '').match(/[\w./@-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|css|scss|html|vue|svelte|py|rb|go|rs|java|kt|gradle|php|cs|cpp|c|h|swift|dart|sql|yml|yaml|toml|sh)\b/g) || [];
  const seen = new Set();
  const out = [];
  m.forEach((p) => {
    const c = p.replace(/^\.\//, '');
    if (!seen.has(c)) { seen.add(c); out.push(c); }
  });
  return out;
}

function heuristicPick(task, arch, limit) {
  const files = pathsFromArchitecture(arch);
  if (!files.length) return [];
  const words = String(task || '').toLowerCase().split(/[^a-zа-я0-9_]+/i).filter((w) => w.length > 2);
  const scored = files.map((path) => {
    const low = path.toLowerCase();
    let s = 0;
    words.forEach((w) => { if (low.indexOf(w) >= 0) s += 4; });
    const base = low.split('/').pop() || '';
    words.forEach((w) => { if (base.indexOf(w) === 0) s += 3; });
    if (/^(src|js|lib|www|app)\//.test(low)) s += 1;
    if (/index\.(js|html)$/.test(low)) s += 1;
    return { path, s };
  });
  scored.sort((a, b) => b.s - a.s);
  const best = scored.filter((x) => x.s > 0).slice(0, limit).map((x) => x.path);
  return best.length ? best : files.slice(0, Math.min(limit, files.length));
}

function sanitizePaths(list, arch, limit) {
  const max = limit || 3;
  const known = pathsFromArchitecture(arch);
  const knownSet = new Set(known);
  const seen = new Set();
  const out = [];
  (list || []).forEach((item) => {
    const raw = typeof item === 'string' ? item : item && (item.path || item.file);
    if (!raw) return;
    const clean = String(raw).trim().replace(/^\.\//, '').replace(/^["'`]+|["'`]+$/g, '');
    if (!clean || clean.indexOf('..') >= 0 || seen.has(clean)) return;
    if (known.length && !knownSet.has(clean) && !/\.(js|ts|tsx|jsx|json|css|html|md|py|kt|java|dart|go|rs|php|rb|swift|vue|svelte)$/i.test(clean)) return;
    seen.add(clean);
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
      baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, providerId: cfg.id,
      model: cfg.routerModel || cfg.cheapModel,
      messages: [
        { role: 'system', content: ROUTER_PROMPT },
        { role: 'user', content: 'ЗАДАЧА:\n' + task + '\n\nARCHITECTURE.md:\n' + arch.slice(0, 12000) }
      ],
      temperature: 0, maxTokens: 220, stream: false,
      timeoutMs: 60000, retries: 1, signal: o.signal
    });
    const list = repairJsonArray(res.text);
    const paths = sanitizePaths(list || [], arch, limit);
    if (paths.length) return { paths, usage: res.usage };
    return { paths: heuristicPick(task, arch, limit), usage: res.usage };
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    const fb = heuristicPick(task, arch, limit);
    if (fb.length) return { paths: fb, usage: { input: 0, output: 0 }, warning: err.message };
    throw err;
  }
}

/* ---------------- основная генерация ---------------- */

function buildPayload(o) {
  const parts = [];
  parts.push('ЗАДАЧА:\n' + String(o.task || ''));
  parts.push('ARCHITECTURE.md (карта проекта):\n' + (String(o.architecture || '').trim() || '(файл отсутствует)'));
  const devlog = String(o.devlog || '').trim();
  if (devlog) parts.push('DEVLOG.md (последние записи):\n' + devlog.slice(-3000));
  const rules = String(o.rules || '').trim();
  if (rules) parts.push('.ai-rules.md (правила проекта):\n' + rules.slice(0, 3000));
  const files = o.files || [];
  if (files.length) {
    parts.push('СОДЕРЖИМОЕ ВЫБРАННЫХ ФАЙЛОВ:\n' + files.map((f) => '--- FILE: ' + f.path + ' ---\n' + f.content).join('\n\n'));
  } else {
    parts.push('СОДЕРЖИМОЕ ФАЙЛОВ: не загружено. Если правки без файлов невозможны — верни files_to_update: [].');
  }
  parts.push('Верни ТОЛЬКО JSON по схеме. Полные файлы в content. Без markdown.');
  return parts.join('\n\n');
}

function normalizePlan(parsed, rawLen) {
  const plan = {
    reasoning_plan: [],
    summary: String(parsed.summary || parsed.report || 'Готово.').trim(),
    files_to_update: [],
    updated_architecture: null,
    new_devlog_entry: '',
    rawLength: rawLen || 0
  };
  if (Array.isArray(parsed.reasoning_plan)) {
    plan.reasoning_plan = parsed.reasoning_plan.map((x) => String(x || '').slice(0, 400)).filter(Boolean).slice(0, 10);
  } else if (typeof parsed.reasoning_plan === 'string' && parsed.reasoning_plan.trim()) {
    plan.reasoning_plan = [parsed.reasoning_plan.trim().slice(0, 800)];
  }

  const rawFiles = parsed.files_to_update || parsed.files || parsed.updates || [];
  if (Array.isArray(rawFiles)) {
    rawFiles.forEach((item) => {
      if (!item) return;
      const path = String(item.path || item.file || '').replace(/^\.\//, '').trim();
      let content = item.content;
      if (typeof content !== 'string') content = item.full_content;
      if (typeof content !== 'string') content = item.code;
      if (!path || typeof content !== 'string') return;
      plan.files_to_update.push({ path, content });
    });
  }
  if (typeof parsed.updated_architecture === 'string' && parsed.updated_architecture.trim()) plan.updated_architecture = parsed.updated_architecture;
  if (typeof parsed.new_devlog_entry === 'string' && parsed.new_devlog_entry.trim()) plan.new_devlog_entry = parsed.new_devlog_entry.trim();
  return plan;
}

const REASK_PROMPT = 'Предыдущий ответ не является валидным JSON. Верни ТОЛЬКО исправленный JSON-объект по схеме: {"reasoning_plan":[...],"summary":"...","files_to_update":[{"path":"...","content":"..."}],"updated_architecture":null,"new_devlog_entry":"..."}. Без markdown, без текста вне JSON.';

function parsePlanText(text) {
  const parsed = repairJson(text);
  return normalizePlan(parsed, String(text || '').length);
}

export async function generateEditPlan(options) {
  const o = options || {};
  const cfg = getActiveProvider(o.settings);
  const history = Array.isArray(o.history) ? o.history.slice(-6) : [];
  const messages = [{ role: 'system', content: SYSTEM_PROMPT }]
    .concat(history)
    .concat([{ role: 'user', content: buildPayload({ task: o.task, architecture: o.architecture, devlog: o.devlog, rules: o.rules, files: o.files }) }]);

  const base = {
    baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, providerId: cfg.id, model: cfg.model,
    messages, temperature: 0.15,
    maxTokens: cfg.mode === 'pro' ? 16000 : 8000,
    timeoutMs: (o.settings && o.settings.guard && o.settings.guard.timeoutMs) || 180000,
    retries: (o.settings && o.settings.guard && o.settings.guard.retries) || 2,
    signal: o.signal,
    onDelta: o.onDelta,
    onRetry: o.onRetry,
    onContinue: o.onContinue
  };

  let res;
  try {
    res = await completeWithContinuation(Object.assign({}, base, { jsonMode: true }));
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    if (err && (err.status === 400 || err.status === 422 || err.status === 404)) {
      res = await completeWithContinuation(Object.assign({}, base, { jsonMode: false }));
    } else throw err;
  }

  let plan;
  try {
    plan = parsePlanText(res.text);
  } catch (err) {
    if (typeof o.onRepair === 'function') o.onRepair(err);
    const fix = await chatCompletion({
      baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, providerId: cfg.id, model: cfg.model,
      messages: messages.concat([
        { role: 'assistant', content: String(res.text).slice(0, 6000) },
        { role: 'user', content: REASK_PROMPT }
      ]),
      temperature: 0, maxTokens: cfg.mode === 'pro' ? 16000 : 8000, jsonMode: true,
      timeoutMs: base.timeoutMs, retries: 1, signal: o.signal
    });
    res.usage.input += fix.usage.input;
    res.usage.output += fix.usage.output;
    plan = parsePlanText(fix.text);
  }

  plan.truncated = res.finishReason === 'length';
  if (!plan.summary) plan.summary = 'Готово.';
  return { plan, usage: res.usage, model: cfg.model, mode: cfg.mode };
}

export async function generateSkeleton(options) {
  const o = options || {};
  const cfg = getActiveProvider(o.settings);
  const answers = o.answers && typeof o.answers === 'object' ? o.answers : {};
  const answerLines = Object.keys(answers).map((k) => k + ': ' + answers[k]).join('\n');

  const messages = [
    { role: 'system', content: SKELETON_PROMPT },
    {
      role: 'user',
      content: 'ИДЕЯ:\n' + String(o.idea || '') + '\n\nОТВЕТЫ:\n' + (answerLines || '(нет)') +
        '\n\nПРАВИЛА ПРОЕКТА:\n' + String(o.rules || '').slice(0, 2000) +
        '\n\nВерни JSON по схеме.'
    }
  ];

  const res = await completeWithContinuation({
    baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, providerId: cfg.id, model: cfg.model,
    messages, temperature: 0.2, maxTokens: cfg.mode === 'pro' ? 16000 : 8000,
    jsonMode: true, timeoutMs: (o.settings.guard && o.settings.guard.timeoutMs) || 180000,
    retries: (o.settings.guard && o.settings.guard.retries) || 2,
    signal: o.signal, onRetry: o.onRetry, onContinue: o.onContinue
  });

  const plan = parsePlanText(res.text);
  plan.truncated = res.finishReason === 'length';
  return { plan, usage: res.usage };
}

export async function generateInterviewQuestions(options) {
  const o = options || {};
  const cfg = getActiveProvider(o.settings);
  const res = await chatCompletion({
    baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, providerId: cfg.id, model: cfg.cheapModel,
    messages: [
      { role: 'system', content: INTERVIEW_PROMPT },
      { role: 'user', content: 'ИДЕЯ ПРОЕКТА:\n' + String(o.idea || '') }
    ],
    temperature: 0.4, maxTokens: 500, stream: false, timeoutMs: 60000, retries: 1, signal: o.signal
  });
  const arr = repairJsonArray(res.text) || [];
  const out = [];
  arr.forEach((q) => {
    if (!q || !q.question) return;
    const options = Array.isArray(q.options) ? q.options.map((x) => String(x).slice(0, 40)).filter(Boolean).slice(0, 5) : [];
    out.push({ id: String(q.id || ('q' + out.length)), question: String(q.question).slice(0, 90), options });
  });
  return { questions: out.slice(0, 4), usage: res.usage };
}

export async function pingProvider(cfg) {
  const res = await chatCompletion({
    baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, providerId: cfg.id,
    model: cfg.cheapModel || cfg.model || cfg.routerModel,
    messages: [{ role: 'user', content: 'ping' }],
    maxTokens: 5, temperature: 0, stream: false, timeoutMs: 45000, retries: 1
  });
  return res.text;
}
