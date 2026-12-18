/* ai.js — мультиплатформенный OpenAI-совместимый шлюз
   - 5 провайдеров, режимы Эконом / Мастер
   - микро-запрос модели-роутера для выбора 1–3 файлов
   - строгий JSON-ответ основной модели + устойчивый fallback-парсер
   - потоковая генерация там, где она доступна (PWA), иначе этапы */

export const PROVIDERS = {
  polza: {
    id: 'polza',
    name: 'Polza AI',
    baseUrl: 'https://polza.ai/api/v1',
    cheap: 'deepseek/deepseek-chat',
    pro: 'anthropic/claude-sonnet-4.5',
    router: 'deepseek/deepseek-chat',
    hint: 'Ключ из личного кабинета polza.ai. Один ключ — десятки моделей.'
  },
  proxyapi: {
    id: 'proxyapi',
    name: 'ProxyAPI',
    baseUrl: 'https://api.proxyapi.ru/openai/v1',
    cheap: 'gpt-4o-mini',
    pro: 'gpt-4.1',
    router: 'gpt-4o-mini',
    hint: 'proxyapi.ru — OpenAI / Anthropic / Google с оплатой из РФ.'
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    cheap: 'deepseek/deepseek-chat',
    pro: 'anthropic/claude-sonnet-4.5',
    router: 'google/gemini-2.5-flash',
    hint: 'openrouter.ai — единый ключ на все модели, гибкие лимиты.'
  },
  google: {
    id: 'google',
    name: 'Google AI Studio',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    cheap: 'gemini-2.5-flash',
    pro: 'gemini-2.5-pro',
    router: 'gemini-2.5-flash',
    hint: 'Ключ из aistudio.google.com — OpenAI-совместимый эндпоинт.'
  },
  custom: {
    id: 'custom',
    name: 'Custom URL',
    baseUrl: '',
    cheap: '',
    pro: '',
    router: '',
    hint: 'Любой OpenAI-совместимый сервер: свой vLLM, Ollama, LM Studio, корпоративный шлюз.'
  }
};

export const PROVIDER_IDS = ['polza', 'proxyapi', 'openrouter', 'google', 'custom'];

export function getActiveProvider(settings) {
  const aiConf = (settings && settings.ai) || {};
  const id = PROVIDER_IDS.indexOf(aiConf.activeProvider) >= 0 ? aiConf.activeProvider : 'openrouter';
  const meta = PROVIDERS[id];
  const conf = (aiConf.providers && aiConf.providers[id]) || {};
  const mode = aiConf.mode === 'pro' ? 'pro' : 'cheap';
  const cheapModel = String(conf.modelCheap || meta.cheap || '').trim();
  const proModel = String(conf.modelPro || meta.pro || '').trim();
  return {
    id,
    name: meta.name,
    baseUrl: String(conf.baseUrl || meta.baseUrl || '').trim().replace(/\/+$/, ''),
    apiKey: String(conf.apiKey || '').trim(),
    cheapModel,
    proModel,
    routerModel: String(conf.modelRouter || cheapModel || meta.router || '').trim(),
    mode,
    model: mode === 'pro' ? proModel : cheapModel
  };
}

/* ---------------- утилиты ---------------- */

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.round(String(text).length / 3.5));
}

function supportsStream() {
  try {
    if (window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function') {
      if (window.Capacitor.isNativePlatform()) return false; /* CapacitorHttp не умеет SSE */
    }
  } catch (err) {
    return false;
  }
  return typeof ReadableStream !== 'undefined';
}

function httpError(status, detail) {
  let message = 'AI-провайдер вернул ' + status;
  if (status === 401) message = 'Неверный API-ключ провайдера (401)';
  if (status === 402) message = 'Недостаточно средств на балансе провайдера (402)';
  if (status === 403) message = 'Доступ запрещён (403) — проверь ключ и модель';
  if (status === 404) message = 'Модель или эндпоинт не найдены (404) — проверь Base URL и имя модели';
  if (status === 429) message = 'Слишком много запросов / лимит провайдера (429)';
  if (status >= 500) message = 'Сбой на стороне провайдера (' + status + ')';
  const err = new Error(detail ? message + '. ' + String(detail).slice(0, 220) : message);
  err.status = status;
  err.detail = detail || '';
  return err;
}

/* ---------------- транспорт ---------------- */

async function readSSE(res, onDelta) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let buffer = '';
  let text = '';
  let usage = null;

  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.indexOf('data:') !== 0) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let json;
      try {
        json = JSON.parse(payload);
      } catch (err) {
        continue;
      }
      if (json.usage) usage = json.usage;
      const choice = json.choices && json.choices[0];
      if (!choice) continue;
      const delta = choice.delta || choice.message || {};
      const piece = typeof delta.content === 'string' ? delta.content : '';
      if (piece) {
        text += piece;
        if (typeof onDelta === 'function') onDelta(piece.length, text.length);
      }
    }
  }

  if (buffer && buffer.indexOf('data:') === 0) {
    const payload = buffer.slice(5).trim();
    if (payload && payload !== '[DONE]') {
      try {
        const json = JSON.parse(payload);
        if (json.usage) usage = json.usage;
        const choice = json.choices && json.choices[0];
        const delta = choice && (choice.delta || choice.message);
        const piece = delta && typeof delta.content === 'string' ? delta.content : '';
        if (piece) text += piece;
      } catch (err) {
        /* ignore */
      }
    }
  }

  return { text, usage };
}

export async function chatCompletion(options) {
  const opts = options || {};
  const baseUrl = String(opts.baseUrl || '').replace(/\/+$/, '');
  const apiKey = String(opts.apiKey || '').trim();
  const model = String(opts.model || '').trim();

  if (!apiKey) throw new Error('Не задан API-ключ активного провайдера');
  if (!baseUrl) throw new Error('Не задан Base URL активного провайдера');
  if (!model) throw new Error('Не задана модель для активного режима');

  const url = baseUrl + '/chat/completions';
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  if (opts.providerId === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/gitsmith-ai';
    headers['X-Title'] = 'GitSmith AI';
  }

  const canStream = opts.stream !== false && supportsStream();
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
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: opts.signal,
      cache: 'no-store'
    });
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw new Error('Сеть недоступна или провайдер заблокировал CORS: ' + (err && err.message ? err.message : 'fetch failed'));
  }

  if (!res.ok) {
    let detail = '';
    try {
      const raw = await res.text();
      detail = raw;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.error && parsed.error.message) detail = parsed.error.message;
        else if (parsed && parsed.message) detail = parsed.message;
      } catch (err) {
        /* оставляем сырой текст */
      }
    } catch (err) {
      detail = '';
    }
    throw httpError(res.status, detail);
  }

  let text = '';
  let usage = null;

  if (canStream && res.body && typeof res.body.getReader === 'function') {
    const streamed = await readSSE(res, opts.onDelta);
    text = streamed.text;
    usage = streamed.usage;
  } else {
    let data;
    try {
      data = await res.json();
    } catch (err) {
      throw new Error('Провайдер вернул не JSON');
    }
    const choice = data && data.choices && data.choices[0];
    if (!choice) throw new Error('Пустой ответ модели: ' + JSON.stringify(data).slice(0, 200));
    const msg = choice.message || {};
    text = typeof msg.content === 'string' ? msg.content : '';
    if (!text && Array.isArray(msg.content)) {
      text = msg.content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
    }
    usage = data.usage || null;
  }

  if (!text) throw new Error('Модель вернула пустой ответ');

  const promptTokens = usage && (usage.prompt_tokens || usage.input_tokens);
  const outputTokens = usage && (usage.completion_tokens || usage.output_tokens);

  return {
    text,
    usage: {
      input: Number.isFinite(promptTokens) ? promptTokens : estimateTokens(JSON.stringify(opts.messages || [])),
      output: Number.isFinite(outputTokens) ? outputTokens : estimateTokens(text)
    }
  };
}

/* ---------------- устойчивый парсер JSON ---------------- */

function stripFences(raw) {
  let text = String(raw || '').trim();
  text = text.replace(/^```[a-zA-Z]*\s*/m, '');
  text = text.replace(/```\s*$/m, '');
  return text.trim();
}

function tryParse(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    return undefined;
  }
}

function repair(text) {
  let t = text;
  t = t.replace(/,\s*([}\]])/g, '$1');
  t = t.replace(/[\u201C\u201D]/g, '"');
  t = t.replace(/[\u2018\u2019]/g, "'");
  t = t.replace(/\n\s*\/\/[^\n]*/g, '');
  return t;
}

export function parseJSONObject(raw) {
  const text = stripFences(raw);
  let parsed = tryParse(text);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;

  parsed = tryParse(repair(text));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;

  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    const slice = text.slice(first, last + 1);
    parsed = tryParse(slice) || tryParse(repair(slice));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  }

  throw new Error('Модель вернула невалидный JSON: ' + text.slice(0, 160));
}

export function parseJSONArray(raw) {
  const text = stripFences(raw);
  let parsed = tryParse(text);
  if (Array.isArray(parsed)) return parsed;

  parsed = tryParse(repair(text));
  if (Array.isArray(parsed)) return parsed;

  const first = text.indexOf('[');
  const last = text.lastIndexOf(']');
  if (first >= 0 && last > first) {
    const slice = text.slice(first, last + 1);
    parsed = tryParse(slice) || tryParse(repair(slice));
    if (Array.isArray(parsed)) return parsed;
  }

  return null;
}

/* ---------------- промпты ---------------- */

export const SYSTEM_PROMPT = [
  'Ты — GitSmith AI, автономный инженер-разработчик внутри мобильного Android-приложения.',
  'Ты видишь карту проекта (ARCHITECTURE.md), журнал (DEVLOG.md) и содержимое конкретных файлов.',
  '',
  'ЖЁСТКИЕ ПРАВИЛА (нарушение = брак):',
  '1. Никаких приветствий, извинений, рассуждений вслух, «вот ваш код», markdown-оберток и текста вне JSON.',
  '2. Ответ — ТОЛЬКО один валидный JSON-объект по схеме ниже. Первый символ ответа — {, последний — }.',
  '3. Запрещены заглушки: «остальной код без изменений», «...», «// здесь твой код», «TODO».',
  '4. Поле content каждого файла — ПОЛНЫЙ итоговый файл целиком, готовый к записи без правок человеком.',
  '5. Меняй только необходимое. Сохраняй существующий стиль, импорты, имена, формат экспорта.',
  '6. Не выдумывай API, функции и файлы, которых нет в карте проекта. Если данных не хватает — верни files_to_update: [] и объясни в summary.',
  '7. summary — максимум 2 предложения, по-русски, без воды.',
  '8. new_devlog_entry — одна строка: "- YYYY-MM-DD | что изменено | deps: зависимости или — | status: ok/fail | bugs: список или —".',
  '9. updated_architecture — полный новый текст ARCHITECTURE.md, если изменился состав файлов или связи; иначе null.',
  '',
  'СХЕМА ОТВЕТА:',
  '{"summary":"2 предложения","files_to_update":[{"path":"относительный/путь.js","content":"полный текст файла"}],"updated_architecture":null,"new_devlog_entry":"- 2026-01-01 | ... | deps: — | status: ok | bugs: —"}'
].join('\n');

const ROUTER_PROMPT = [
  'Ты — файловый роутер. Твоя единственная задача — выбрать файлы.',
  'На вход: задача пользователя и карта проекта ARCHITECTURE.md.',
  'На выход: ТОЛЬКО JSON-массив строк с путями 1–3 файлов, которые реально нужно прочитать или изменить для этой задачи.',
  'Правила:',
  '- пути бери строго из карты проекта, символ в символ;',
  '- выбирай минимальный набор: чаще всего 1 файл, максимум 3;',
  '- если задача про новую функцию — выбирай файл, где эта функция логически живёт;',
  '- если подходящего файла нет — верни ["ARCHITECTURE.md"];',
  '- никакого текста, объяснений, markdown — только массив.',
  'Пример: ["src/app.js","src/utils.js"]'
].join('\n');

/* ---------------- роутер файлов ---------------- */

function extractPathsFromArchitecture(architecture) {
  const text = String(architecture || '');
  const found = text.match(/[\w./@-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|css|scss|html|vue|svelte|py|rb|go|rs|java|kt|kts|gradle|php|cs|cpp|c|h|swift|dart|sql|yml|yaml|toml|sh)\b/g) || [];
  const unique = [];
  const seen = new Set();
  found.forEach((p) => {
    const clean = p.replace(/^\.\//, '');
    if (!seen.has(clean)) {
      seen.add(clean);
      unique.push(clean);
    }
  });
  return unique;
}

function heuristicPick(task, architecture, limit) {
  const files = extractPathsFromArchitecture(architecture);
  if (!files.length) return [];
  const words = String(task || '')
    .toLowerCase()
    .split(/[^a-zа-я0-9_]+/i)
    .filter((w) => w.length > 2);

  const scored = files.map((path) => {
    const lower = path.toLowerCase();
    let score = 0;
    words.forEach((w) => {
      if (lower.indexOf(w) >= 0) score += 4;
    });
    const base = lower.split('/').pop() || '';
    words.forEach((w) => {
      if (base.indexOf(w) === 0) score += 3;
    });
    if (/^(src|app|lib|www)\//.test(lower)) score += 1;
    if (/index\.(js|ts|html)$/.test(lower)) score += 1;
    return { path, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const best = scored.filter((s) => s.score > 0).slice(0, limit || 3).map((s) => s.path);
  if (best.length) return best;
  return files.slice(0, Math.min(limit || 3, files.length));
}

function sanitizePaths(list, architecture, limit) {
  const max = limit || 3;
  const known = extractPathsFromArchitecture(architecture);
  const knownSet = new Set(known);
  const out = [];
  const seen = new Set();

  (list || []).forEach((item) => {
    const raw = typeof item === 'string' ? item : item && (item.path || item.file);
    if (!raw) return;
    const clean = String(raw).trim().replace(/^\.\//, '').replace(/^["'`]+|["'`]+$/g, '');
    if (!clean || clean.indexOf('..') >= 0) return;
    if (seen.has(clean)) return;
    if (known.length && !knownSet.has(clean) && !/\.(js|ts|tsx|jsx|json|css|html|md|py|kt|java|dart|go|rs|php|rb|swift|vue|svelte)$/i.test(clean)) return;
    seen.add(clean);
    out.push(clean);
  });

  return out.slice(0, max);
}

export async function pickFilePaths(options) {
  const opts = options || {};
  const cfg = getActiveProvider(opts.settings);
  const limit = (opts.settings && opts.settings.ui && opts.settings.ui.maxFiles) || 3;
  const architecture = String(opts.architecture || '');
  const task = String(opts.task || '');

  if (!architecture.trim()) {
    return { paths: [], usage: { input: 0, output: 0 } };
  }

  const userContent = 'ЗАДАЧА:\n' + task + '\n\nARCHITECTURE.md:\n' + architecture.slice(0, 12000);

  try {
    const res = await chatCompletion({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      providerId: cfg.id,
      model: cfg.routerModel || cfg.cheapModel,
      messages: [
        { role: 'system', content: ROUTER_PROMPT },
        { role: 'user', content: userContent }
      ],
      jsonMode: false,
      temperature: 0,
      maxTokens: 220,
      stream: false,
      signal: opts.signal
    });

    const parsed = parseJSONArray(res.text);
    const paths = sanitizePaths(parsed || [], architecture, limit);
    if (paths.length) return { paths, usage: res.usage };
    return { paths: heuristicPick(task, architecture, limit), usage: res.usage };
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    const fallback = heuristicPick(task, architecture, limit);
    if (fallback.length) return { paths: fallback, usage: { input: 0, output: 0 }, warning: err.message };
    throw err;
  }
}

/* ---------------- основная генерация ---------------- */

function buildUserPayload(opts) {
  const parts = [];
  parts.push('ЗАДАЧА:\n' + String(opts.task || ''));
  parts.push('ARCHITECTURE.md (карта проекта):\n' + (String(opts.architecture || '').trim() || '(файл отсутствует)'));

  const devlog = String(opts.devlog || '').trim();
  if (devlog) parts.push('DEVLOG.md (последние записи):\n' + devlog.slice(-4000));

  const files = opts.files || [];
  if (files.length) {
    const blocks = files.map((f) => '--- FILE: ' + f.path + ' ---\n' + f.content);
    parts.push('СОДЕРЖИМОЕ ВЫБРАННЫХ ФАЙЛОВ (полное):\n' + blocks.join('\n\n'));
  } else {
    parts.push('СОДЕРЖИМОЕ ФАЙЛОВ: не загружено. Если правки невозможны без файлов — верни files_to_update: [].');
  }

  parts.push('Верни ТОЛЬКО JSON по схеме. Полные файлы в content. Без markdown.');
  return parts.join('\n\n');
}

function normalizePlan(parsed) {
  const plan = {
    summary: String(parsed.summary || parsed.report || 'Готово.').trim(),
    files_to_update: [],
    updated_architecture: null,
    new_devlog_entry: ''
  };

  const rawFiles = parsed.files_to_update || parsed.files || parsed.updates || [];
  if (Array.isArray(rawFiles)) {
    rawFiles.forEach((item) => {
      if (!item) return;
      const path = String(item.path || item.file || '').trim().replace(/^\.\//, '');
      let content = item.content;
      if (typeof content !== 'string') content = item.full_content;
      if (typeof content !== 'string') content = item.code;
      if (!path || typeof content !== 'string') return;
      plan.files_to_update.push({ path, content });
    });
  }

  if (typeof parsed.updated_architecture === 'string' && parsed.updated_architecture.trim()) {
    plan.updated_architecture = parsed.updated_architecture;
  }
  if (typeof parsed.new_devlog_entry === 'string' && parsed.new_devlog_entry.trim()) {
    plan.new_devlog_entry = parsed.new_devlog_entry.trim();
  }

  return plan;
}

export async function generateEditPlan(options) {
  const opts = options || {};
  const cfg = getActiveProvider(opts.settings);
  const history = Array.isArray(opts.history) ? opts.history.slice(-6) : [];

  const messages = [
    { role: 'system', content: SYSTEM_PROMPT }
  ].concat(history).concat([
    {
      role: 'user',
      content: buildUserPayload({
        task: opts.task,
        architecture: opts.architecture,
        devlog: opts.devlog,
        files: opts.files
      })
    }
  ]);

  const baseRequest = {
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    providerId: cfg.id,
    model: cfg.model,
    messages,
    temperature: 0.15,
    maxTokens: cfg.mode === 'pro' ? 16000 : 8000,
    signal: opts.signal,
    onDelta: opts.onDelta
  };

  let res;
  try {
    res = await chatCompletion(Object.assign({}, baseRequest, { jsonMode: true }));
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    if (err && (err.status === 400 || err.status === 422)) {
      /* провайдер не поддерживает response_format — повторяем без JSON Mode */
      res = await chatCompletion(Object.assign({}, baseRequest, { jsonMode: false }));
    } else {
      throw err;
    }
  }

  const parsed = parseJSONObject(res.text);
  const plan = normalizePlan(parsed);
  if (!plan.summary) plan.summary = 'Готово.';
  return { plan, usage: res.usage, model: cfg.model, mode: cfg.mode };
}

export async function pingProvider(cfg) {
  const res = await chatCompletion({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    providerId: cfg.id,
    model: cfg.cheapModel || cfg.model,
    messages: [{ role: 'user', content: 'ping' }],
    maxTokens: 8,
    temperature: 0,
    stream: false
  });
  return res.text;
}
