/* app.js — UI, состояние, связка модулей.
   Порядок инициализации: сначала обработчики событий, потом данные.
   Любая ошибка чтения базы не ломает навигацию. */

import * as db from './db.js';
import * as AI from './ai.js';
import { GitHub } from './github.js';
import { Onboarding } from './onboarding.js';
import { netInfo, isAbortError } from './net.js';

const $ = function (id) { return document.getElementById(id); };
const TABS = ['chat', 'files', 'keys', 'projects'];
const PAGE_SIZE = 30;

const DEVLOG_HEADER = '# DEVLOG\n\nТехнический журнал. Формат записи:\n- YYYY-MM-DD | что изменено | deps: зависимости | status: ok/fail | bugs: список\n';
const ARCH_HEADER = '# ARCHITECTURE\n\nКарта проекта для AI-ассистента.\n\n## Файлы\n';
const RULES_FALLBACK = '# .ai-rules.md\n\n- Не удаляй существующие функции без прямого указания.\n- Отдавай файлы целиком, без заглушек.\n- Заполняй <plan> перед правкой.\n';

const URL_PRESETS = [
  { id: 'polza', label: 'Polza AI', baseUrl: 'https://api.polza.ai/api/v1', cheap: 'deepseek/deepseek-chat', pro: 'anthropic/claude-sonnet-4.5', router: 'deepseek/deepseek-chat' },
  { id: 'proxyapi', label: 'ProxyAPI', baseUrl: 'https://api.proxyapi.ru/openai/v1', cheap: 'gpt-4o-mini', pro: 'gpt-4.1', router: 'gpt-4o-mini' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', cheap: 'deepseek/deepseek-chat', pro: 'anthropic/claude-sonnet-4.5', router: 'google/gemini-2.5-flash' },
  { id: 'google', label: 'Google AI Studio', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', cheap: 'gemini-2.5-flash', pro: 'gemini-2.5-pro', router: 'gemini-2.5-flash' },
  { id: 'aitunnel', label: 'AITUNNEL', baseUrl: 'https://api.aitunnel.ru/v1', cheap: 'deepseek/deepseek-chat', pro: 'anthropic/claude-sonnet-4.5', router: 'deepseek/deepseek-chat' },
  { id: 'custom', label: 'Custom URL', baseUrl: '', cheap: '', pro: '', router: '' }
];

const state = {
  settings: null,
  projects: [],
  project: null,
  gh: null,
  memory: { architecture: '', devlog: '', rules: '' },
  tree: [],
  treeFilter: '',
  attachFilter: '',
  attached: null,
  messages: [],
  visibleCount: PAGE_SIZE,
  busy: false,
  applying: false,
  abort: null,
  editingPath: null,
  activeTab: 'chat',
  lastTask: ''
};

let wizard = null;
let stageTimer = null;
let stageStartAt = 0;
let chatTimer = null;
let toastTimer = null;

state.attached = new Map();

/* ---------------- DOM helpers ---------------- */

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
}

function btn(label, cls, onClick) {
  const b = el('button', cls || 'btn btn--ghost', label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function fmtNum(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) return (num / 1000000).toFixed(2) + 'M';
  if (num >= 1000) return (num / 1000).toFixed(1) + 'k';
  return String(num);
}

function today() {
  const d = new Date();
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

function toast(text, kind) {
  const box = $('toast');
  if (!box) return;
  box.textContent = String(text || '');
  box.hidden = false;
  box.className = 'toast is-visible' + (kind === 'err' ? ' toast--err' : kind === 'ok' ? ' toast--ok' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () {
    box.classList.remove('is-visible');
    setTimeout(function () { box.hidden = true; }, 240);
  }, 3800);
}

function showBootError(msg) {
  const box = $('boot-error');
  if (!box) return;
  $('boot-error-text').textContent = String(msg || '');
  box.hidden = false;
}

/* ---------------- статус-бар с таймером ---------------- */

function stageStart(text) {
  stageStop();
  const box = $('stage');
  if (!box) return;
  stageStartAt = Date.now();
  $('stage-text').textContent = String(text || '');
  $('stage-time').textContent = '0 с';
  box.hidden = false;
  stageTimer = setInterval(function () {
    const sec = Math.round((Date.now() - stageStartAt) / 1000);
    const t = $('stage-time');
    if (t) t.textContent = sec + ' с';
  }, 500);
}

function stageUpdate(text) {
  const box = $('stage');
  if (!box) return;
  if (box.hidden) { stageStart(text); return; }
  $('stage-text').textContent = String(text || '');
}

function stageStop() {
  clearInterval(stageTimer);
  stageTimer = null;
  const box = $('stage');
  if (box) box.hidden = true;
  if ($('stage-text')) $('stage-text').textContent = '';
  if ($('stage-time')) $('stage-time').textContent = '';
}

/* ---------------- busy ---------------- */

function setBusy(on) {
  state.busy = !!on;
  const action = $('btn-action');
  if (!action) return;
  action.classList.toggle('is-stop', !!on);
  action.setAttribute('aria-label', on ? 'Остановить' : 'Отправить');
  if ($('act-send')) $('act-send').hidden = !!on;
  if ($('act-stop')) $('act-stop').hidden = !on;
}

/* ---------------- вьюпорт / клавиатура ---------------- */

function syncViewport() {
  const vv = window.visualViewport;
  function apply() {
    const h = vv ? vv.height : window.innerHeight;
    document.documentElement.style.setProperty('--app-h', Math.round(h) + 'px');
  }
  apply();
  if (vv) {
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
  }
  window.addEventListener('orientationchange', function () { setTimeout(apply, 150); });
  window.addEventListener('resize', function () { setTimeout(apply, 120); });
}

/* ---------------- навигация ---------------- */

function closeDrawer() {
  const d = $('drawer');
  if (d) d.hidden = true;
}

function openDrawer() {
  const d = $('drawer');
  if (d) d.hidden = false;
}

function switchTab(name) {
  let target = String(name || 'chat');
  if (TABS.indexOf(target) < 0) target = 'chat';
  state.activeTab = target;

  const screens = document.querySelectorAll('.screen');
  for (let i = 0; i < screens.length; i++) {
    screens[i].classList.toggle('is-active', screens[i].id === 'screen-' + target);
  }
  const tabs = document.querySelectorAll('.tab');
  for (let i = 0; i < tabs.length; i++) {
    tabs[i].classList.toggle('is-active', tabs[i].getAttribute('data-tab') === target);
  }

  closeDrawer();

  try {
    if (target === 'files' && state.project && !state.tree.length) {
      loadTree().catch(function (e) { toast(e.message, 'err'); });
    }
    if (target === 'keys') {
      renderPresetRow();
      renderProviders();
      renderGuardInputs();
      renderHeader();
      renderTokens();
    }
    if (target === 'projects') renderProjects();
    if (target === 'chat') updateEstimate();
  } catch (err) {
    showBootError('Ошибка отрисовки раздела: ' + (err.message || err));
  }
}

/* ---------------- шапка / токены ---------------- */

function renderHeader() {
  if (!state.settings) return;
  const provider = AI.getActiveProvider(state.settings);

  if (state.project) {
    $('hdr-title').textContent = state.project.name || (state.project.owner + '/' + state.project.repo);
    $('hdr-sub').textContent = state.project.owner + '/' + state.project.repo + ' @ ' + (state.project.branch || 'main');
  } else {
    $('hdr-title').textContent = 'GitSmith AI';
    $('hdr-sub').textContent = 'проект не выбран';
  }

  $('lbl-provider').textContent = provider.name;
  $('provider-dot').classList.toggle('is-ok', !!provider.apiKey);

  const isPro = provider.mode === 'pro';
  $('lbl-mode').textContent = isPro ? 'Мастер' : 'Эконом';
  $('btn-mode').classList.toggle('is-pro', isPro);
  $('lbl-model').textContent = provider.model || '—';

  const info = netInfo(state.settings);
  const netBox = $('net-status');
  if (netBox) netBox.textContent = info.label + (info.proxy ? '\nпрокси: ' + info.proxy : '');
  if ($('net-proxy')) $('net-proxy').value = (state.settings.net && state.settings.net.proxyUrl) || '';
}

function renderTokens() {
  if (!state.settings) return;
  const t = state.settings.tokens || {};
  const s = t.session || { input: 0, output: 0 };
  const all = t.total || { input: 0, output: 0 };
  const lbl = $('lbl-tokens');
  if (lbl) {
    lbl.textContent = 'сессия ' + fmtNum(s.input) + '/' + fmtNum(s.output) +
      ' · всего ' + fmtNum(all.input) + '/' + fmtNum(all.output);
  }

  const box = $('token-stats');
  if (!box) return;
  box.textContent = '';
  const pairs = [
    ['Сессия вход', s.input], ['Сессия выход', s.output],
    ['Всего вход', all.input], ['Всего выход', all.output]
  ];
  pairs.forEach(function (p) {
    const card = el('div', 'stat');
    card.appendChild(el('div', 'stat__k', p[0]));
    card.appendChild(el('div', 'stat__v', fmtNum(p[1])));
    box.appendChild(card);
  });
}

async function addUsage(usage) {
  if (!usage || !state.settings) return;
  const t = state.settings.tokens;
  const inN = Number(usage.input) || 0;
  const outN = Number(usage.output) || 0;
  t.session.input += inN;
  t.session.output += outN;
  t.total.input += inN;
  t.total.output += outN;
  try {
    state.settings = await db.saveSettings(state.settings);
  } catch (e) { /* работаем дальше без сохранения */ }
  renderTokens();
}

function updateEstimate() {
  const input = $('input');
  const task = input ? input.value : '';
  let n = AI.estimateTokens(task);
  n += AI.estimateTokens(state.memory.architecture || '');
  n += AI.estimateTokens((state.memory.rules || '').slice(0, 2500));
  n += AI.estimateTokens((state.memory.devlog || '').slice(-2500));
  state.attached.forEach(function (v) { n += AI.estimateTokens(v) + 12; });
  n += 400;
  const box = $('lbl-estimate');
  if (box) box.textContent = '≈ ' + fmtNum(n) + ' ток.';
}

function hasAnyKey() {
  if (!state.settings) return false;
  const providers = state.settings.ai.providers;
  return AI.PROVIDER_IDS.some(function (id) {
    const conf = providers[id];
    return !!(conf && String(conf.apiKey || '').trim());
  });
}

/* ---------------- пресеты URL ---------------- */

function presetTarget(id) {
  return AI.PROVIDER_IDS.indexOf(id) >= 0 ? id : 'custom';
}

function renderPresetRow() {
  const box = $('preset-row');
  if (!box || !state.settings) return;
  box.textContent = '';

  URL_PRESETS.forEach(function (p) {
    const b = el('button', 'opt', p.label);
    b.type = 'button';
    b.addEventListener('click', async function () {
      const target = presetTarget(p.id);
      if (!state.settings.ai.providers[target]) state.settings.ai.providers[target] = {};
      const conf = state.settings.ai.providers[target];
      if (p.baseUrl) conf.baseUrl = p.baseUrl;
      if (p.cheap) conf.modelCheap = p.cheap;
      if (p.pro) conf.modelPro = p.pro;
      if (p.router) conf.modelRouter = p.router;
      state.settings.ai.activeProvider = target;
      try { state.settings = await db.saveSettings(state.settings); } catch (e) { /* ignore */ }
      renderPresetRow();
      renderProviders();
      renderHeader();
      updateEstimate();
      toast('Пресет «' + p.label + '» применён' + (p.id !== target ? ' в профиль Custom URL' : ''));
    });
    box.appendChild(b);
  });
}

/* ---------------- провайдеры ---------------- */

function renderProviders() {
  const box = $('provider-list');
  if (!box || !state.settings) return;
  box.textContent = '';
  const active = AI.getActiveProvider(state.settings).id;

  AI.PROVIDER_IDS.forEach(function (id) {
    const meta = AI.PROVIDERS[id];
    if (!meta) return;
    const conf = state.settings.ai.providers[id] || {};
    const has = !!String(conf.apiKey || '').trim();

    const card = el('div', 'prov');
    card.setAttribute('data-pid', id);

    const head = el('div', 'prov__head');
    head.appendChild(el('span', 'prov__dot' + (has ? ' is-ok' : '')));
    head.appendChild(el('span', 'prov__name', meta.name));
    if (id === active) head.appendChild(el('span', 'pill', 'активен'));
    card.appendChild(head);

    const fields = [
      ['apiKey', 'API key', conf.apiKey || '', 'password'],
      ['baseUrl', 'Base URL', conf.baseUrl || meta.baseUrl || (id === 'custom' ? 'https://api.aitunnel.ru/v1' : ''), 'text'],
      ['modelCheap', 'Эконом-модель', conf.modelCheap || meta.cheap || '', 'text'],
      ['modelPro', 'Мастер-модель', conf.modelPro || meta.pro || '', 'text'],
      ['modelRouter', 'Модель-роутер', conf.modelRouter || meta.router || '', 'text']
    ];

    fields.forEach(function (f) {
      const inp = el('input', 'input' + (f[0] === 'baseUrl' ? ' input--url' : ''));
      inp.type = f[3];
      inp.placeholder = f[1];
      inp.value = f[2];
      inp.setAttribute('data-f', f[0]);
      inp.autocomplete = 'off';
      inp.readOnly = false;
      inp.disabled = false;
      if (f[0] === 'baseUrl') {
        inp.inputMode = 'url';
        inp.spellcheck = false;
        inp.setAttribute('autocapitalize', 'off');
        inp.setAttribute('enterkeyhint', 'done');
        inp.title = 'Base URL можно править вручную';
      }
      card.appendChild(inp);
    });

    const row = el('div', 'row');
    row.appendChild(btn('Сделать активным', 'btn btn--ghost', async function () {
      state.settings.ai.activeProvider = id;
      try { state.settings = await db.saveSettings(state.settings); } catch (e) { /* ignore */ }
      renderProviders();
      renderHeader();
      updateEstimate();
      toast('Активный провайдер: ' + meta.name, 'ok');
    }));

    row.appendChild(btn('Проверить', 'btn btn--ghost', async function (ev) {
      const target = ev.currentTarget;
      target.disabled = true;
      stageStart('Проверяю ' + meta.name + '…');
      try {
        const tmp = JSON.parse(JSON.stringify(state.settings));
        tmp.ai.activeProvider = id;
        const ping = await AI.pingProvider(AI.getActiveProvider(tmp));
        await addUsage(ping.usage);
        toast('Провайдер отвечает: ' + meta.name, 'ok');
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        target.disabled = false;
        stageStop();
      }
    }));
    card.appendChild(row);

    card.appendChild(el('div', 'prov__hint', meta.hint));
    box.appendChild(card);
  });
}

function onProviderInput(e) {
  const input = e.target.closest('[data-f]');
  if (!input) return;
  const card = input.closest('[data-pid]');
  if (!card) return;
  const pid = card.getAttribute('data-pid');
  const field = input.getAttribute('data-f');
  if (!state.settings.ai.providers[pid]) state.settings.ai.providers[pid] = {};
  state.settings.ai.providers[pid][field] = input.value;
  if (field === 'apiKey') {
    const dot = card.querySelector('.prov__dot');
    if (dot) dot.classList.toggle('is-ok', !!input.value.trim());
  }
  clearTimeout(state._settingsTimer);
  state._settingsTimer = setTimeout(async function () {
    try { state.settings = await db.saveSettings(state.settings); } catch (e2) { /* ignore */ }
    renderHeader();
    updateEstimate();
  }, 500);
}

async function toggleMode() {
  if (!state.settings) return;
  state.settings.ai.mode = state.settings.ai.mode === 'pro' ? 'cheap' : 'pro';
  try { state.settings = await db.saveSettings(state.settings); } catch (e) { /* ignore */ }
  renderHeader();
  updateEstimate();
  const p = AI.getActiveProvider(state.settings);
  toast((p.mode === 'pro' ? 'Мастер' : 'Эконом') + ' · ' + p.model);
}

async function resetSession() {
  if (!state.settings) return;
  state.settings.tokens.session = { input: 0, output: 0 };
  try { state.settings = await db.saveSettings(state.settings); } catch (e) { /* ignore */ }
  renderTokens();
  toast('Счётчик сессии обнулён', 'ok');
}

async function saveNet() {
  if (!state.settings) return;
  state.settings.net.proxyUrl = String($('net-proxy').value || '').trim();
  try { state.settings = await db.saveSettings(state.settings); } catch (e) { /* ignore */ }
  if (state.gh) state.gh.proxy = state.settings.net.proxyUrl;
  renderHeader();
  toast('Сетевые настройки сохранены', 'ok');
}

function renderGuardInputs() {
  if (!state.settings) return;
  const g = state.settings.guard;
  if ($('guard-diff')) $('guard-diff').value = String(g.diffPercent);
  if ($('guard-timeout')) $('guard-timeout').value = String(Math.round(g.timeoutMs / 1000));
  if ($('guard-retries')) $('guard-retries').value = String(g.retries);
  if ($('guard-autodiag')) $('guard-autodiag').checked = !!g.autoDiagnose;
}

async function saveGuard() {
  if (!state.settings) return;
  const diff = Math.max(10, Math.min(90, Number($('guard-diff').value) || 30));
  const timeout = Math.max(30, Math.min(300, Number($('guard-timeout').value) || 180)) * 1000;
  const retries = Math.max(0, Math.min(5, Number($('guard-retries').value) || 0));
  state.settings.guard = {
    diffPercent: diff,
    timeoutMs: timeout,
    retries: retries,
    autoDiagnose: !!$('guard-autodiag').checked,
    diagnoseDelayMs: Number(state.settings.guard && state.settings.guard.diagnoseDelayMs) || 10000
  };
  try { state.settings = await db.saveSettings(state.settings); } catch (e) { /* ignore */ }
  toast('Настройки защиты сохранены', 'ok');
}

/* ---------------- проекты ---------------- */

function renderProjects() {
  const box = $('project-list');
  if (!box) return;
  box.textContent = '';

  if (!state.projects.length) {
    box.appendChild(el('div', 'muted', 'Пока нет профилей. Открой «Начать проект» или заполни форму выше.'));
    return;
  }

  state.projects.forEach(function (p) {
    const isActive = state.project && state.project.id === p.id;
    const row = el('div', 'proj' + (isActive ? ' is-active' : ''));
    row.setAttribute('data-id', p.id);

    const body = el('div', 'proj__body');
    body.appendChild(el('div', 'proj__name', (p.name || p.repo) + (isActive ? ' · активен' : '')));
    body.appendChild(el('div', 'proj__meta', p.owner + '/' + p.repo + ' @ ' + (p.branch || 'main')));
    row.appendChild(body);

    const actions = el('div', 'proj__actions');
    actions.appendChild(btn('▶', 'proj__btn', function () { activateProject(p); }));
    actions.appendChild(btn('✎', 'proj__btn', function () { fillProjectForm(p); }));
    actions.appendChild(btn('🗑', 'proj__btn', function () { removeProject(p); }));
    row.appendChild(actions);

    box.appendChild(row);
  });
}

function fillProjectForm(p) {
  $('pf-id').value = p.id;
  $('pf-name').value = p.name || '';
  $('pf-owner').value = p.owner || '';
  $('pf-repo').value = p.repo || '';
  $('pf-branch').value = p.branch || 'main';
  $('pf-token').value = p.token || '';
  const sc = $('screen-projects');
  if (sc) {
    const s = sc.querySelector('.scroll');
    if (s) s.scrollTop = 0;
  }
}

async function removeProject(p) {
  if (!window.confirm('Удалить профиль «' + (p.name || p.repo) + '» и его историю?')) return;
  try { await db.deleteProject(p.id); } catch (e) { /* ignore */ }
  try { state.projects = await db.getProjects(); } catch (e) { state.projects = []; }
  if (state.project && state.project.id === p.id) {
    state.project = null;
    state.gh = null;
    state.messages = [];
    state.memory = { architecture: '', devlog: '', rules: '' };
    state.attached.clear();
  }
  renderProjects();
  renderHeader();
  renderMessages();
  toast('Профиль удалён', 'ok');
}

async function onProjectSubmit(e) {
  e.preventDefault();
  const id = $('pf-id').value.trim();
  const owner = $('pf-owner').value.trim();
  const repo = $('pf-repo').value.trim();
  const token = $('pf-token').value.trim();
  const branch = ($('pf-branch').value.trim() || 'main').replace(/^\/+/, '');
  const name = $('pf-name').value.trim();

  if (!owner || !repo || !token) { toast('Заполни owner, repo и GitHub PAT', 'err'); return; }

  let saved = null;
  try {
    saved = await db.saveProject({
      id: id || undefined,
      name: name || owner + '/' + repo,
      owner: owner,
      repo: repo,
      branch: branch,
      token: token
    });
  } catch (err) {
    toast('Не удалось сохранить профиль: ' + err.message, 'err');
    return;
  }

  try { state.projects = await db.getProjects(); } catch (e2) { /* ignore */ }
  renderProjects();
  clearProjectForm();
  await activateProject(saved);
  toast('Профиль сохранён', 'ok');
}

function clearProjectForm() {
  $('pf-id').value = '';
  $('pf-name').value = '';
  $('pf-owner').value = '';
  $('pf-repo').value = '';
  $('pf-branch').value = 'main';
  $('pf-token').value = '';
}

async function activateProject(project, opts) {
  if (!project) return;
  const o = opts || {};
  state.project = project;

  if (state.settings) {
    state.settings.ui.activeProjectId = project.id;
    try { state.settings = await db.saveSettings(state.settings); } catch (e) { /* ignore */ }
  }

  state.gh = new GitHub({
    token: project.token,
    owner: project.owner,
    repo: project.repo,
    branch: project.branch || 'main',
    proxy: (state.settings && state.settings.net && state.settings.net.proxyUrl) || ''
  });

  try { state.messages = await db.getChat(project.id); } catch (e) { state.messages = []; }
  state.visibleCount = PAGE_SIZE;
  state.tree = [];
  state.treeFilter = '';
  state.attached.clear();
  if ($('file-search')) $('file-search').value = '';
  closeViewer();
  renderAttachBadge();

  try {
    const draft = await db.getDraft(project.id);
    $('input').value = draft || '';
  } catch (e) { $('input').value = ''; }
  autoGrow();

  renderHeader();
  renderProjects();
  renderMessages();
  renderMemoryStatus();
  if (!o.silent) switchTab('chat');

  stageStart('Читаю память проекта…');
  try {
    await ensureMemory();
    renderMemoryStatus();
  } catch (err) {
    toast('GitHub: ' + err.message, 'err');
  } finally {
    stageStop();
  }

  updateEstimate();
  loadTree().catch(function () { /* тихо */ });
}

/* ---------------- память проекта ---------------- */

async function ensureMemory() {
  if (!state.gh) return;
  const mem = await state.gh.getMemoryFiles();
  const entries = [];
  const created = [];

  if (!mem.architecture) {
    let files = [];
    try {
      files = await state.gh.listCodeFiles(null, (state.settings && state.settings.ui.maxTreeFiles) || 400);
    } catch (e) { files = []; }
    const lines = [ARCH_HEADER];
    if (files.length) files.forEach(function (p) { lines.push('- ' + p + ' — назначение: не указано'); });
    else lines.push('- (файлов пока нет)');
    lines.push('', '## Связи', '', '- (заполняется по мере работы)');
    entries.push({ path: 'ARCHITECTURE.md', content: lines.join('\n') + '\n' });
    created.push('ARCHITECTURE.md');
  }

  if (!mem.devlog) {
    entries.push({
      path: 'DEVLOG.md',
      content: DEVLOG_HEADER + '- ' + today() + ' | инициализация памяти проекта | deps: — | status: ok | bugs: —\n'
    });
    created.push('DEVLOG.md');
  }

  if (!mem.rules) {
    entries.push({ path: '.ai-rules.md', content: RULES_FALLBACK });
    created.push('.ai-rules.md');
  }

  if (entries.length) {
    await state.gh.commitEntries(entries, 'chore(memory): инициализация служебных файлов');
    state.gh.invalidateTree();
    await refreshMemory();
    toast('Создано: ' + created.join(', '), 'ok');
  } else {
    state.memory = {
      architecture: mem.architecture || '',
      devlog: mem.devlog || '',
      rules: mem.rules || ''
    };
  }
}

async function refreshMemory() {
  if (!state.gh) throw new Error('Проект не подключён');
  const mem = await state.gh.getMemoryFiles();
  state.memory = {
    architecture: mem.architecture || '',
    devlog: mem.devlog || '',
    rules: mem.rules || ''
  };
  renderMemoryStatus();
  updateEstimate();
}

function renderMemoryStatus() {
  const box = $('memory-status');
  if (!box) return;
  if (!state.project) { box.textContent = 'Проект не подключён'; return; }
  const a = (state.memory.architecture || '').length;
  const d = (state.memory.devlog || '').length;
  const r = (state.memory.rules || '').length;
  box.textContent =
    'ARCHITECTURE.md: ' + (a ? fmtNum(a) + ' симв.' : 'нет') + '\n' +
    'DEVLOG.md: ' + (d ? fmtNum(d) + ' симв.' : 'нет') + '\n' +
    '.ai-rules.md: ' + (r ? fmtNum(r) + ' симв.' : 'нет') + '\n' +
    state.project.owner + '/' + state.project.repo + ' @ ' + (state.project.branch || 'main');
}

/* ---------------- прикрепление файлов ---------------- */

function openAttach() {
  if (!state.project) { toast('Сначала подключи проект', 'err'); switchTab('projects'); return; }
  const sheet = $('sheet-files');
  if (sheet) sheet.hidden = false;
  renderAttachList();
  if (!state.tree.length) loadTree().then(renderAttachList).catch(function () { /* тихо */ });
}

function closeAttach() {
  const sheet = $('sheet-files');
  if (sheet) sheet.hidden = true;
  renderAttachBadge();
  updateEstimate();
}

function renderAttachBadge() {
  const badge = $('lbl-attach-count');
  if (!badge) return;
  const n = state.attached ? state.attached.size : 0;
  badge.textContent = String(n);
  badge.hidden = n === 0;
}

function renderAttachList() {
  const box = $('attach-list');
  if (!box) return;
  box.textContent = '';

  const filter = state.attachFilter;
  const list = filter ? state.tree.filter(function (p) { return p.toLowerCase().indexOf(filter) >= 0; }) : state.tree;

  if (!list.length) {
    box.appendChild(el('div', 'muted', state.tree.length ? 'Ничего не найдено' : 'Дерево пустое — обнови вкладку «Файлы»'));
    return;
  }

  const max = (state.settings && state.settings.ui.attachMax) || 4;

  list.slice(0, 400).forEach(function (path) {
    const row = el('label', 'attach-row');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.attached.has(path);
    cb.addEventListener('change', async function () {
      if (cb.checked) {
        if (state.attached.size >= max) {
          toast('Максимум ' + max + ' файлов вручную', 'err');
          cb.checked = false;
          return;
        }
        try {
          const file = await state.gh.getFile(path);
          const limitChars = ((state.settings.ui.maxFileChars || 14000) * 2);
          let content = file.content || '';
          if (content.length > limitChars) content = content.slice(0, limitChars) + '\n/* [обрезано при прикреплении] */';
          state.attached.set(path, content);
          renderAttachBadge();
          updateEstimate();
        } catch (err) {
          toast('Не удалось прочитать: ' + err.message, 'err');
          cb.checked = false;
        }
      } else {
        state.attached.delete(path);
        renderAttachBadge();
        updateEstimate();
      }
    });
    row.appendChild(cb);
    row.appendChild(el('span', null, path));
    if (state.attached.has(path)) {
      row.appendChild(el('small', null, fmtNum(state.attached.get(path).length) + ' симв.'));
    }
    box.appendChild(row);
  });
}

/* ---------------- безопасный рендер ---------------- */

function inlineNodes(text) {
  const frag = document.createDocumentFragment();
  const re = /(`[^`\n]{1,200}`)|(\*\*[^*\n]{1,300}\*\*)|(https?:\/\/[^\s<>"')]+)/g;
  const src = String(text || '');
  let last = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) frag.appendChild(document.createTextNode(src.slice(last, m.index)));
    const tok = m[0];
    if (tok.charAt(0) === '`') {
      frag.appendChild(el('code', 'inl', tok.slice(1, -1)));
    } else if (tok.slice(0, 2) === '**') {
      frag.appendChild(el('b', null, tok.slice(2, -2)));
    } else {
      const a = el('a', null, tok);
      a.href = tok;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      frag.appendChild(a);
    }
    last = m.index + tok.length;
  }
  if (last < src.length) frag.appendChild(document.createTextNode(src.slice(last)));
  return frag;
}

function codeBlock(code, lang) {
  const full = String(code == null ? '' : code);
  const shown = full.length > 60000 ? full.slice(0, 60000) + '\n… [обрезано для отображения]' : full;
  const lines = shown.split('\n').length;

  const det = document.createElement('details');
  det.className = 'cb';
  if (lines <= 12 && shown.length < 1400) det.open = true;

  const sum = document.createElement('summary');
  sum.className = 'cb__sum';
  sum.appendChild(el('span', 'cb__lang', (lang || 'text') + ' · ' + lines + ' стр.'));
  const copy = el('span', 'cb__copy', 'Копировать');
  copy.addEventListener('click', function (e) {
    e.preventDefault();
    e.stopPropagation();
    copyText(shown);
    copy.textContent = 'Скопировано';
    setTimeout(function () { copy.textContent = 'Копировать'; }, 1500);
  });
  sum.appendChild(copy);
  det.appendChild(sum);

  const pre = el('pre', 'cb__pre');
  pre.appendChild(el('code', null, shown));
  det.appendChild(pre);
  return det;
}

function richInto(container, raw) {
  let text = String(raw == null ? '' : raw);
  if (text.length > 30000) text = text.slice(0, 30000) + '\n\n… [сообщение обрезано для отображения]';
  const parts = text.split('```');
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      const chunk = parts[i];
      if (!chunk) continue;
      const div = document.createElement('div');
      div.style.whiteSpace = 'pre-wrap';
      div.appendChild(inlineNodes(chunk));
      container.appendChild(div);
    } else {
      let seg = parts[i];
      let lang = '';
      const nl = seg.indexOf('\n');
      if (nl >= 0) {
        const first = seg.slice(0, nl).trim();
        if (/^[a-zA-Z0-9_+-]{1,14}$/.test(first)) { lang = first; seg = seg.slice(nl + 1); }
      }
      container.appendChild(codeBlock(seg, lang));
    }
  }
}

function copyText(text) {
  const s = String(text || '');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(s).catch(function () { fallbackCopy(s); });
  } else {
    fallbackCopy(s);
  }
}

function fallbackCopy(s) {
  const ta = document.createElement('textarea');
  ta.value = s;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch (e) { /* ignore */ }
  document.body.removeChild(ta);
}

/* ---------------- чат: рендер ---------------- */

function pushMessage(message) {
  state.messages.push(message);
  state.visibleCount = Math.max(PAGE_SIZE, state.visibleCount + 1);
  renderMessages();
  saveChat();
}

function saveChat() {
  if (!state.project) return;
  clearTimeout(chatTimer);
  const pid = state.project.id;
  chatTimer = setTimeout(function () {
    db.saveChat(pid, state.messages).catch(function () { /* тихо */ });
  }, 350);
}

function startCard() {
  const card = el('div', 'start-card');
  card.appendChild(el('div', 'start-card__t', 'Мастер старта'));
  card.appendChild(el('div', 'start-card__s',
    'Пять шагов с реальной проверкой: ключ ИИ, репозиторий и токен, память проекта, идея, первый коммит.'));
  card.appendChild(btn('Начать проект', 'btn btn--primary btn--block', function () {
    if (wizard) wizard.open(1);
  }));

  const steps = [
    ['Ключ ИИ-шлюза', 'Проверим баланс микро-запросом'],
    ['GitHub-репозиторий', 'Токен с правами Contents и Actions'],
    ['Память проекта', 'ARCHITECTURE.md, DEVLOG.md, .ai-rules.md'],
    ['Интервью идеи', '4 вопроса с готовыми ответами'],
    ['Первый скелет MVP', 'Генерация и первый коммит']
  ];

  steps.forEach(function (s, i) {
    const row = el('button', 'start-step');
    row.type = 'button';
    row.appendChild(el('span', 'start-step__n', String(i + 1)));
    const t = el('span', 'start-step__t', s[0]);
    t.appendChild(el('small', null, s[1]));
    row.appendChild(t);
    row.addEventListener('click', function () {
      if (wizard) wizard.open(i + 1);
    });
    card.appendChild(row);
  });

  return card;
}

function renderMessages() {
  const box = $('messages');
  if (!box) return;
  box.textContent = '';

  if (!state.project) {
    const wrapper = el('div', 'empty');
    wrapper.appendChild(startCard());
    box.appendChild(wrapper);
    return;
  }

  if (!state.messages.length) {
    const wrapper = el('div', 'empty');
    const head = el('div');
    head.appendChild(el('b', null, state.project.name || state.project.repo));
    wrapper.appendChild(head);
    wrapper.appendChild(el('div', null,
      'Опиши задачу одной фразой: ассистент прочитает карту, выберет файлы, напишет код и покажет предпросмотр.'));
    wrapper.appendChild(startCard());
    if (!hasAnyKey()) {
      wrapper.appendChild(el('div', 'card__title', 'API-ключ не задан — открой вкладку «Ключи»'));
    }
    box.appendChild(wrapper);
    return;
  }

  const total = state.messages.length;
  const from = Math.max(0, total - state.visibleCount);
  const frag = document.createDocumentFragment();

  if (from > 0) {
    const more = el('button', 'load-more', 'Загрузить ранние (' + from + ')');
    more.type = 'button';
    more.addEventListener('click', function () {
      const prevH = box.scrollHeight;
      state.visibleCount += 25;
      renderMessages();
      box.scrollTop = box.scrollHeight - prevH;
    });
    frag.appendChild(more);
  }

  for (let i = from; i < total; i++) frag.appendChild(buildMessage(state.messages[i], i));
  box.appendChild(frag);
  scrollBottom();
}

function scrollBottom() {
  const box = $('messages');
  if (!box) return;
  requestAnimationFrame(function () { box.scrollTop = box.scrollHeight; });
}

function buildMessage(m, index) {
  if (m.role === 'user') return el('div', 'msg msg--user', m.content || '');
  if (m.role === 'error') return el('div', 'msg msg--error', '⚠ ' + (m.content || ''));
  if (m.role === 'system') return el('div', 'msg msg--sys', m.content || '');

  const wrap = el('div', 'msg msg--ai');
  const textBox = el('div', 'msg__text');
  richInto(textBox, m.content || '');
  wrap.appendChild(textBox);

  const plan = m.plan;
  if (!plan) return wrap;

  if (Array.isArray(plan.reasoning_plan) && plan.reasoning_plan.length) {
    const det = document.createElement('details');
    det.className = 'reason';
    det.appendChild(el('summary', null, 'План изменений (' + plan.reasoning_plan.length + ')'));
    const ul = document.createElement('ul');
    plan.reasoning_plan.forEach(function (p) { ul.appendChild(el('li', null, p)); });
    det.appendChild(ul);
    wrap.appendChild(det);
  }

  const files = plan.files || [];
  const hasSomething = files.length || plan.updated_architecture || plan.new_devlog_entry;
  if (!hasSomething && !plan.truncated) return wrap;

  const card = el('div', 'plan');
  card.appendChild(el('div', 'plan__title', 'Предпросмотр изменений'));

  const filesBox = el('div', 'plan__files');
  files.forEach(function (f) {
    const row = el('div', 'plan__file');
    row.appendChild(el('span', 'mono', f.path));
    let label = 'update';
    let cls = 'pill';
    if (f.isNew) { label = 'new'; cls = 'pill pill--add'; }
    if (f.stat) label = '+' + f.stat.added + ' −' + f.stat.removed;
    if (f.removedPct >= 30) { label = '−' + f.removedPct + '%'; cls = 'pill pill--warn'; }
    row.appendChild(el('span', cls, label));
    filesBox.appendChild(row);
  });
  if (plan.updated_architecture) {
    const row = el('div', 'plan__file');
    row.appendChild(el('span', 'mono', 'ARCHITECTURE.md'));
    row.appendChild(el('span', 'pill', 'карта'));
    filesBox.appendChild(row);
  }
  if (plan.new_devlog_entry) {
    const row = el('div', 'plan__file');
    row.appendChild(el('span', 'mono', 'DEVLOG.md'));
    row.appendChild(el('span', 'pill', '+1'));
    filesBox.appendChild(row);
  }
  card.appendChild(filesBox);

  const actions = el('div', 'plan__actions');

  if (plan.truncated) {
    card.appendChild(el('div', 'plan__status warn', 'Ответ модели оборван по лимиту токенов — применять нельзя.'));
    actions.appendChild(btn('Перегенерировать', 'btn btn--primary', function () { regenPlan(index, false); }));
    actions.appendChild(btn('Отклонить', 'btn btn--ghost', function () { rejectPlan(index); }));
    card.appendChild(actions);
    wrap.appendChild(card);
    return wrap;
  }

  if (plan.status === 'guard') {
    card.appendChild(el('div', 'plan__status warn',
      'Diff Guard: объём кода уменьшается на ' + plan.guard.aggPct + '% (' +
      fmtNum(plan.guard.totalOld) + ' → ' + fmtNum(plan.guard.totalNew) + ' симв.).\n' +
      'Это может быть рефакторинг с разбиением на модули. Подтверди или запроси полный код.'));
    actions.appendChild(btn('Подтвердить сокращение', 'btn btn--primary', function () { applyPlan(index, true); }));
    actions.appendChild(btn('Вернуть полный код', 'btn btn--ghost', function () { regenPlan(index, true); }));
    actions.appendChild(btn('Отклонить', 'btn btn--danger', function () { rejectPlan(index); }));
    card.appendChild(actions);
    wrap.appendChild(card);
    return wrap;
  }

  if (plan.status === 'pending') {
    actions.appendChild(btn('Применить и запушить', 'btn btn--primary', function () { applyPlan(index, false); }));
    actions.appendChild(btn('Отклонить', 'btn btn--ghost', function () { rejectPlan(index); }));
    card.appendChild(actions);
    wrap.appendChild(card);
    return wrap;
  }

  if (plan.status === 'applied' || plan.status === 'rolledback') {
    const sha = String(plan.commit || '').slice(0, 7);
    card.appendChild(el('div', 'plan__status ok',
      plan.status === 'applied'
        ? 'Закоммичено ' + sha + ' · режим: ' + (plan.commitMode || 'trees')
        : 'Откачено (было ' + sha + ')'));

    if (plan.commitUrl) {
      const line = el('div', 'plan__status');
      const a = el('a', null, 'коммит на GitHub');
      a.href = plan.commitUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      line.appendChild(a);
      if (plan.rollbackUrl) {
        line.appendChild(document.createTextNode(' · '));
        const b = el('a', null, 'откат');
        b.href = plan.rollbackUrl;
        b.target = '_blank';
        b.rel = 'noopener noreferrer';
        line.appendChild(b);
      }
      card.appendChild(line);
    }

    if (plan.status === 'applied') {
      const row2 = el('div', 'plan__actions');
      if (plan.snapshotId) {
        row2.appendChild(btn('Откатить это изменение', 'btn btn--ghost', function () { rollbackPlan(index); }));
      }
      row2.appendChild(btn('Проверить сборку', 'btn btn--ghost', function () { diagnose(index, true); }));
      card.appendChild(row2);
    }

    const d = plan.diagnostics;
    if (d) {
      if (d.conclusion === 'failure') {
        card.appendChild(el('div', 'plan__status err',
          'Сборка упала: ' + (d.name || 'workflow') + (d.source ? ' (источник: ' + d.source + ')' : '')));
        const attempts = Number(plan.fixAttempts) || 0;
        if (attempts >= 2) {
          card.appendChild(el('div', 'plan__status warn',
            'Авто-исправление уже пробовали 2 раза. Дальше — вручную или напиши задачу в чат.'));
        } else {
          const row3 = el('div', 'plan__actions');
          row3.appendChild(btn('Исправить ошибку сборки (' + (2 - attempts) + ')', 'btn btn--primary',
            function () { fixBuild(index); }));
          card.appendChild(row3);
        }
      } else if (d.conclusion === 'success') {
        card.appendChild(el('div', 'plan__status ok', 'Сборка прошла успешно'));
      } else {
        card.appendChild(el('div', 'plan__status', 'Статус сборки: ' + d.conclusion));
      }
    }

    wrap.appendChild(card);
    return wrap;
  }

  if (plan.status === 'rejected') {
    card.appendChild(el('div', 'plan__status', 'Изменения отклонены — в GitHub ничего не отправлено'));
  } else if (plan.status === 'failed') {
    card.appendChild(el('div', 'plan__status err', 'Ошибка: ' + (plan.error || '')));
  } else if (plan.status === 'noop') {
    card.appendChild(el('div', 'plan__status', 'Модель не предложила изменений файлов'));
  }

  wrap.appendChild(card);
  return wrap;
}

/* ---------------- guard / diff ---------------- */

function diffStat(oldText, newText) {
  const count = function (txt) {
    const map = new Map();
    String(txt || '').split('\n').forEach(function (line) { map.set(line, (map.get(line) || 0) + 1); });
    return map;
  };
  const a = count(oldText);
  const b = count(newText);
  let added = 0;
  let removed = 0;
  b.forEach(function (n, line) { const before = a.get(line) || 0; if (n > before) added += n - before; });
  a.forEach(function (n, line) { const after = b.get(line) || 0; if (n > after) removed += n - after; });
  return { added: added, removed: removed };
}

function computeGuard(files, task) {
  const threshold = (state.settings && state.settings.guard && state.settings.guard.diffPercent) || 30;
  const refactorIntent = /(удали|удалить|сократ|убрать|рефактор|перепиши|очист|минимиз|разбей|раздели|вынеси|remove|delete|shrink|rewrite|refactor|clean|minify|split|extract)/i
    .test(String(task || ''));

  let totalOld = 0;
  let totalNew = 0;
  files.forEach(function (f) {
    totalOld += Number(f.oldLen) || 0;
    totalNew += Number(f.newLen) || 0;
  });

  const aggPct = totalOld ? Math.round((1 - totalNew / totalOld) * 100) : 0;
  const blocked = !refactorIntent && totalOld > 0 && aggPct >= threshold;

  return {
    totalOld: totalOld,
    totalNew: totalNew,
    aggPct: aggPct,
    blocked: blocked,
    refactorIntent: refactorIntent
  };
}

/* ---------------- генерация ---------------- */

function historyForAI() {
  const list = [];
  state.messages.forEach(function (m) {
    if (m.role === 'user' && m.content) list.push({ role: 'user', content: String(m.content).slice(0, 1200) });
    if (m.role === 'assistant' && m.content) list.push({ role: 'assistant', content: String(m.content).slice(0, 800) });
  });
  return list.slice(-6);
}

async function buildContext(task, signal) {
  if (!state.gh) throw new Error('Проект не подключён');

  stageUpdate('Читаю карту проекта…');
  if (!state.memory.architecture) await ensureMemory();

  stageUpdate('Выбираю файлы маршрутизатором…');
  let pickedPaths = [];
  try {
    const picked = await AI.pickFilePaths({
      settings: state.settings,
      task: task,
      architecture: state.memory.architecture,
      signal: signal
    });
    pickedPaths = picked.paths;
    await addUsage(picked.usage);
  } catch (err) {
    if (isAbortError(err)) throw err;
    pickedPaths = [];
  }

  const paths = [];
  state.attached.forEach(function (v, k) { paths.push(k); });

  const maxAuto = (state.settings.ui.maxFiles || 3);
  pickedPaths.slice(0, maxAuto).forEach(function (p) {
    if (paths.indexOf(p) < 0) paths.push(p);
  });

  const maxChars = state.settings.ui.maxFileChars || 14000;
  const files = [];

  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    stageUpdate('Скачиваю файлы (' + (i + 1) + '/' + paths.length + '): ' + path);
    if (state.attached.has(path)) {
      files.push({ path: path, content: state.attached.get(path) });
      continue;
    }
    try {
      const file = await state.gh.getFile(path, signal);
      let content = file.content || '';
      if (content.length > maxChars) {
        content = content.slice(0, maxChars) + '\n/* [обрезано при чтении] */';
      }
      files.push({ path: path, content: content });
    } catch (err) {
      if (isAbortError(err)) throw err;
      /* файла нет — пропускаем */
    }
  }

  return {
    architecture: state.memory.architecture || '',
    devlog: state.memory.devlog || '',
    rules: state.memory.rules || '',
    files: files
  };
}

async function enrichFiles(plan, ctxFiles) {
  const map = new Map();
  (ctxFiles || []).forEach(function (f) { map.set(f.path, f.content); });

  for (let i = 0; i < plan.files.length; i++) {
    const f = plan.files[i];
    f.content = String(f.content == null ? '' : f.content);
    f.newLen = f.content.length;

    let old = null;
    if (map.has(f.path)) {
      old = map.get(f.path);
    } else {
      try {
        old = (await state.gh.getFile(f.path)).content;
      } catch (e) {
        old = null;
      }
    }

    if (old === null) {
      f.isNew = true;
      f.oldLen = 0;
      f.removedPct = 0;
      f.stat = { added: f.content.split('\n').length, removed: 0 };
    } else {
      f.isNew = false;
      f.oldLen = old.length;
      f.removedPct = old.length ? Math.round((1 - f.newLen / old.length) * 100) : 0;
      f.stat = diffStat(old, f.content);
    }
  }
}

function handleActionClick() {
  if (state.busy) {
    if (state.abort) state.abort.abort();
    return;
  }
  const input = $('input');
  const task = input ? input.value.trim() : '';
  if (!task) { toast('Опиши задачу', 'err'); return; }
  runTask(task);
}

async function runTask(task) {
  if (state.busy) return;

  if (!state.project) { toast('Сначала подключи проект', 'err'); switchTab('projects'); return; }

  const provider = AI.getActiveProvider(state.settings);
  if (!provider.apiKey) { toast('Добавь API-ключ во вкладке «Ключи»', 'err'); switchTab('keys'); return; }
  if (!provider.model) { toast('Не задана модель для режима ' + (provider.mode === 'pro' ? 'Мастер' : 'Эконом'), 'err'); switchTab('keys'); return; }

  const input = $('input');
  input.value = '';
  autoGrow();
  if (state.project) db.saveDraft(state.project.id, '').catch(function () { /* тихо */ });
  input.focus({ preventScroll: true });

  state.lastTask = task;
  pushMessage({ role: 'user', content: task, ts: Date.now() });

  state.abort = new AbortController();
  setBusy(true);
  stageStart('Читаю карту проекта…');

  try {
    const ctx = await buildContext(task, state.abort.signal);

    stageUpdate('Генерирую код…');
    const res = await AI.generateEditPlan({
      settings: state.settings,
      task: task,
      architecture: ctx.architecture,
      devlog: ctx.devlog,
      rules: ctx.rules,
      files: ctx.files,
      history: historyForAI(),
      signal: state.abort.signal,
      onRetry: function (n, err) {
        stageUpdate('Сбой сети (' + (err.status || 'timeout') + '). Повтор ' + n + '…');
      },
      onContinue: function (n) {
        stageUpdate('Ответ обрезан — продолжаю с места обрыва (' + n + ')…');
      },
      onRepair: function () {
        stageUpdate('Переспрашиваю модель в строгом формате…');
      }
    });
    await addUsage(res.usage);

    const out = res.output;
    const plan = {
      reasoning_plan: out.plan,
      summary: out.summary || '',
      files: out.files.map(function (f) { return { path: f.path, content: f.content }; }),
      updated_architecture: out.architecture || null,
      new_devlog_entry: out.devlog || '',
      truncated: out.truncated,
      task: task,
      status: 'pending'
    };

    stageUpdate('Сверяю изменения с репозиторием…');
    await enrichFiles(plan, ctx.files);

    plan.guard = computeGuard(plan.files, task);

    if (!plan.files.length && !plan.updated_architecture && !plan.new_devlog_entry) {
      plan.status = 'noop';
    } else if (plan.guard.blocked && !plan.truncated) {
      plan.status = 'guard';
    } else {
      plan.status = 'pending';
    }

    pushMessage({
      role: 'assistant',
      content: out.summary,
      plan: plan,
      model: res.model,
      ts: Date.now()
    });
  } catch (err) {
    if (isAbortError(err)) pushMessage({ role: 'system', content: 'Генерация остановлена' });
    else pushMessage({ role: 'error', content: err.message || String(err) });
  } finally {
    setBusy(false);
    stageStop();
    state.abort = null;
    renderMessages();
    saveChat();
  }
}

function rejectPlan(index) {
  const msg = state.messages[index];
  if (!msg || !msg.plan) return;
  if (msg.plan.status === 'applied' || msg.plan.status === 'rolledback') return;
  msg.plan.status = 'rejected';
  renderMessages();
  saveChat();
}

function regenPlan(index, hard) {
  const msg = state.messages[index];
  const task = (msg && msg.plan && msg.plan.task) || state.lastTask;
  if (!task) { toast('Нет исходной задачи', 'err'); return; }
  if (msg && msg.plan) {
    msg.plan.status = 'rejected';
    renderMessages();
    saveChat();
  }
  const suffix = hard
    ? '\n\nВАЖНО: верни файлы целиком, ничего не удаляя и не сокращая. Предыдущая попытка теряла код.'
    : '\n\nПредыдущий ответ был неполным. Верни полные файлы.';
  runTask(task + suffix);
}

async function applyPlan(index, force) {
  if (state.applying || state.busy) return;
  const msg = state.messages[index];
  if (!msg || !msg.plan) return;
  const plan = msg.plan;
  if (plan.status === 'applied' || plan.status === 'rolledback') return;
  if (plan.truncated) { toast('Ответ оборван — перегенерируй', 'err'); return; }
  if (!state.gh) { toast('Проект не подключён', 'err'); return; }
  if (plan.guard && plan.guard.blocked && !force) { toast('Diff Guard заблокировал запись', 'err'); return; }

  state.applying = true;
  setBusy(true);
  state.abort = new AbortController();
  stageStart('Готовлю коммит…');

  try {
    const entries = plan.files.map(function (f) { return { path: f.path, content: f.content }; });
    if (plan.updated_architecture) {
      entries.push({ path: 'ARCHITECTURE.md', content: plan.updated_architecture });
    }

    if (plan.new_devlog_entry) {
      stageUpdate('Обновляю DEVLOG.md…');
      let devlog = state.memory.devlog || '';
      if (!devlog) {
        try { devlog = await state.gh.getFileText('DEVLOG.md'); } catch (e) { devlog = DEVLOG_HEADER; }
      }
      const next = String(devlog || DEVLOG_HEADER).replace(/\s+$/, '') + '\n' + String(plan.new_devlog_entry).trim() + '\n';
      entries.push({ path: 'DEVLOG.md', content: next });
      state.memory.devlog = next;
    }

    /* снапшот «до» для отката */
    stageUpdate('Сохраняю снимок файлов…');
    const snapEntries = [];
    for (let i = 0; i < entries.length; i++) {
      const path = entries[i].path;
      let before = null;
      try {
        before = (await state.gh.getFile(path, state.abort.signal)).content;
      } catch (err) {
        if (isAbortError(err)) throw err;
        before = null;
      }
      snapEntries.push({ path: path, before: before });
    }

    stageUpdate('Отправляю коммит в GitHub…');
    const message = commitMessage(plan);
    const commit = await state.gh.commitEntries(entries, message, state.abort.signal);

    let snap = null;
    try {
      snap = await db.saveSnapshot(state.project.id, {
        commitSha: commit.sha,
        message: message,
        entries: snapEntries
      });
    } catch (e) { snap = null; }

    plan.status = 'applied';
    plan.commit = commit.sha;
    plan.commitUrl = commit.url;
    plan.commitMode = commit.mode;
    plan.snapshotId = snap ? snap.id : null;
    if (plan.updated_architecture) state.memory.architecture = plan.updated_architecture;

    toast('Коммит создан: файлов ' + entries.length, 'ok');
    if (state.activeTab === 'files') loadTree().catch(function () { /* тихо */ });

    renderMessages();
    saveChat();

    if (state.settings.guard.autoDiagnose) {
      const delay = Number(state.settings.guard.diagnoseDelayMs) || 10000;
      setTimeout(function () { diagnoseMsg(plan, false); }, delay);
    }
  } catch (err) {
    if (isAbortError(err)) {
      plan.status = 'pending';
      toast('Отправка отменена');
    } else {
      plan.status = 'failed';
      plan.error = err.message || String(err);
      toast('Не удалось запушить: ' + plan.error, 'err');
    }
  } finally {
    state.applying = false;
    setBusy(false);
    stageStop();
    state.abort = null;
    renderMessages();
    renderMemoryStatus();
    saveChat();
  }
}

function commitMessage(plan) {
  const files = (plan && plan.files) || [];
  const count = files.length;

  let summary = String((plan && plan.summary) || '').replace(/\s+/g, ' ').trim();
  summary = summary.replace(/^["'`]+|["'`]+$/g, '');

  if (!summary) {
    const firstPath = files[0] ? files[0].path : '';
    summary = firstPath ? 'обновление ' + firstPath : 'обновление файлов';
  }

  const head = summary.slice(0, 72);
  return 'ai: ' + head + ' [' + count + ' file' + (count === 1 ? '' : 's') + ']';
}

/* ---------------- диагностика сборки ---------------- */

async function diagnoseMsg(plan, manual) {
  if (!plan || !plan.commit || !state.gh) return;

  try {
    if (manual) stageStart('Проверяю GitHub Actions…');

    const hasWf = await state.gh.hasWorkflows();
    if (!hasWf) {
      if (manual) toast('В репозитории нет .github/workflows — сборок нет', 'err');
      return;
    }

    const run = await state.gh.waitForRun(plan.commit, {
      timeoutMs: manual ? 90000 : 110000,
      pollMs: 9000,
      onTick: function (r) {
        if (manual) stageUpdate('Сборка: ' + (r.status || '') + ' ' + (r.conclusion || '') + '…');
      }
    });

    if (!run) {
      if (manual) toast('Запуск workflow для коммита не найден', 'err');
      return;
    }

    const diag = await state.gh.collectDiagnostics(run, { signal: null });
    plan.diagnostics = diag;
    renderMessages();
    saveChat();

    if (manual) {
      toast(diag.conclusion === 'failure' ? 'Сборка упала' : 'Статус: ' + diag.conclusion,
        diag.conclusion === 'failure' ? 'err' : 'ok');
    }
  } catch (err) {
    if (manual) toast('Диагностика: ' + err.message, 'err');
  } finally {
    if (manual) stageStop();
  }
}

function diagnose(index, manual) {
  const msg = state.messages[index];
  if (!msg || !msg.plan) return;
  diagnoseMsg(msg.plan, manual);
}

/* максимум 2 итерации авто-фикса на одну ошибку */
async function fixBuild(index) {
  const msg = state.messages[index];
  if (!msg || !msg.plan || !msg.plan.diagnostics) return;

  const plan = msg.plan;
  const attempts = Number(plan.fixAttempts) || 0;
  if (attempts >= 2) {
    toast('Авто-исправление уже пробовали 2 раза — правь вручную', 'err');
    return;
  }
  plan.fixAttempts = attempts + 1;

  let workflowText = '';
  let pkgText = '';
  try {
    const wfs = await state.gh.getWorkflowFiles();
    workflowText = wfs.map(function (f) { return '--- ' + f.path + ' ---\n' + f.content; }).join('\n\n');
  } catch (e) { workflowText = ''; }
  try {
    pkgText = await state.gh.getFileText('package.json');
  } catch (e) { pkgText = ''; }

  const d = plan.diagnostics;
  const logs = (d.failedJobs || []).map(function (j) {
    return '### JOB: ' + j.name + '\nУпавшие шаги: ' + (j.steps || []).join(', ');
  }).join('\n');

  const task = [
    'СБОРКА GITHUB ACTIONS УПАЛА (попытка ' + plan.fixAttempts + ' из 2). Устрани причину, не ходи по кругу.',
    '',
    'Workflow: ' + (d.name || ''),
    'Ссылка: ' + (d.htmlUrl || ''),
    '',
    'ОШИБКИ (аннотации):',
    String(d.text || '').slice(0, 8000) || '(нет данных)',
    '',
    logs ? 'УПАВШИЕ JOB:\n' + logs : '',
    '',
    workflowText ? 'ТЕКУЩИЙ WORKFLOW-ФАЙЛ:\n' + workflowText.slice(0, 6000) : '',
    '',
    pkgText ? 'ТЕКУЩИЙ package.json:\n' + pkgText.slice(0, 3000) : '',
    '',
    'Требования: исправь только то, что вызвало падение. Ничего не удаляй. Верни полные файлы.'
  ].join('\n');

  renderMessages();
  saveChat();
  runTask(task);
}

/* ---------------- откат ---------------- */

async function rollbackPlan(index) {
  const msg = state.messages[index];
  if (!msg || !msg.plan || !msg.plan.snapshotId) return;
  const plan = msg.plan;

  let snap = null;
  try { snap = await db.getSnapshot(plan.snapshotId); } catch (e) { snap = null; }
  if (!snap || !snap.entries || !snap.entries.length) { toast('Снимок не найден', 'err'); return; }

  if (!window.confirm('Откатить ' + snap.entries.length + ' файл(ов) к состоянию до коммита ' +
    String(plan.commit || '').slice(0, 7) + '?')) return;

  setBusy(true);
  stageStart('Откатываю изменения…');
  try {
    const entries = snap.entries.map(function (e) {
      return { path: e.path, content: e.before === null ? null : e.before };
    });
    const commit = await state.gh.commitEntries(entries, 'revert: откат коммита ' + String(plan.commit || '').slice(0, 7));
    plan.status = 'rolledback';
    plan.rollbackUrl = commit.url;
    state.gh.invalidateTree();
    await refreshMemory().catch(function () { /* тихо */ });
    toast('Откат выполнен', 'ok');
    if (state.activeTab === 'files') loadTree().catch(function () { /* тихо */ });
  } catch (err) {
    toast('Откат не удался: ' + err.message, 'err');
  } finally {
    setBusy(false);
    stageStop();
    renderMessages();
    saveChat();
  }
}

/* ---------------- файлы ---------------- */

async function loadTree() {
  if (!state.gh) {
    state.tree = [];
    renderTree();
    return;
  }
  const files = await state.gh.listCodeFiles(null, (state.settings && state.settings.ui.maxTreeFiles) || 400);
  state.tree = files;
  renderTree();
}

function renderTree() {
  const box = $('tree-list');
  if (!box) return;
  box.textContent = '';

  if (!state.project) {
    box.appendChild(el('div', 'muted', 'Проект не подключён'));
    return;
  }

  const filter = state.treeFilter;
  const list = filter ? state.tree.filter(function (p) { return p.toLowerCase().indexOf(filter) >= 0; }) : state.tree;

  if (!list.length) {
    box.appendChild(el('div', 'muted', state.tree.length ? 'Ничего не найдено' : 'Дерево пустое — нажми «⟳»'));
    return;
  }

  list.slice(0, 600).forEach(function (path) {
    const base = path.split('/').pop() || path;
    const ext = base.indexOf('.') > 0 ? base.split('.').pop() : 'file';
    const b = el('button', 'tree__item');
    b.type = 'button';
    b.setAttribute('data-path', path);
    b.appendChild(el('span', 'tree__ext', ext.slice(0, 5)));
    b.appendChild(el('span', null, path));
    b.addEventListener('click', function () { openFile(path); });
    box.appendChild(b);
  });
}

async function openFile(path) {
  if (!state.gh) { toast('Проект не подключён', 'err'); return; }
  stageStart('Открываю ' + path + '…');
  try {
    const file = await state.gh.getFile(path);
    state.editingPath = path;
    $('fv-path').textContent = path;
    $('fv-content').value = file.content || '';
    $('fv-msg').value = 'chore: обновление ' + path;
    $('file-viewer').hidden = false;
    $('fv-content').scrollTop = 0;
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    stageStop();
  }
}

function closeViewer() {
  const v = $('file-viewer');
  if (v) v.hidden = true;
  state.editingPath = null;
}

async function saveFile() {
  if (!state.gh || !state.editingPath) return;
  const path = state.editingPath;
  const content = $('fv-content').value;
  const message = $('fv-msg').value.trim() || ('chore: обновление ' + path);

  stageStart('Коммичу ' + path + '…');
  try {
    const commit = await state.gh.commitEntries([{ path: path, content: content }], message);
    toast('Сохранено: ' + String(commit.sha || '').slice(0, 7), 'ok');
    if (path === 'ARCHITECTURE.md' || path === 'DEVLOG.md' || path === '.ai-rules.md') {
      await refreshMemory().catch(function () { /* тихо */ });
    }
    if (state.activeTab === 'files') loadTree().catch(function () { /* тихо */ });
    closeViewer();
  } catch (err) {
    toast('Ошибка: ' + err.message, 'err');
  } finally {
    stageStop();
  }
}

function newFile() {
  if (!state.gh) { toast('Проект не подключён', 'err'); return; }
  const path = window.prompt('Путь нового файла (например js/utils.js)');
  if (!path) return;
  const clean = String(path).trim().replace(/^\/+/, '').replace(/\\/g, '/');
  if (!clean || clean.indexOf('..') >= 0) { toast('Некорректный путь', 'err'); return; }
  state.editingPath = clean;
  $('fv-path').textContent = clean;
  $('fv-content').value = '';
  $('fv-msg').value = 'feat: добавлен ' + clean;
  $('file-viewer').hidden = false;
}

/* ---------------- бэкап ---------------- */

async function doExport() {
  const password = $('export-password') ? $('export-password').value : '';
  stageStart('Готовлю экспорт…');
  try {
    const doc = await db.exportAll(password);
    const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const name = 'gitsmith-ai-backup-' + today() + (doc.encrypted ? '.enc.json' : '.json');
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    toast('Экспорт готов: ' + name, 'ok');
  } catch (err) {
    toast('Экспорт не удался: ' + err.message, 'err');
  } finally {
    stageStop();
  }
}

async function doImport(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const password = $('export-password') ? $('export-password').value : '';
  stageStart('Читаю файл…');
  try {
    const text = await file.text();
    let doc;
    try { doc = JSON.parse(text); } catch (err) { throw new Error('Это не JSON-файл бэкапа'); }
    const result = await db.importAll(doc, password);

    state.settings = await db.loadSettings();
    AI.applyPresets(state.settings);
    state.settings = await db.saveSettings(state.settings);
    state.projects = await db.getProjects();

    renderHeader();
    renderTokens();
    renderPresetRow();
    renderProviders();
    renderProjects();
    renderMemoryStatus();

    const first = state.projects[0];
    if (first) await activateProject(first, { silent: true });

    toast('Импортировано: проектов ' + result.projects + ', чатов ' + result.chats, 'ok');
  } catch (err) {
    toast('Импорт не удался: ' + err.message, 'err');
  } finally {
    stageStop();
    e.target.value = '';
  }
}

/* ---------------- шиты ---------------- */

function openProviderSheet() {
  const list = $('sheet-provider-list');
  if (!list) return;
  const active = AI.getActiveProvider(state.settings).id;
  list.textContent = '';

  AI.PROVIDER_IDS.forEach(function (id) {
    const meta = AI.PROVIDERS[id];
    if (!meta) return;
    const conf = state.settings.ai.providers[id] || {};
    const has = !!String(conf.apiKey || '').trim();
    const b = el('button', 'sheet__item' + (id === active ? ' is-active' : ''));
    b.type = 'button';
    b.appendChild(el('span', 'prov__dot' + (has ? ' is-ok' : '')));
    b.appendChild(el('span', null, meta.name));
    b.appendChild(el('small', null, has ? 'ключ есть' : 'нет ключа'));
    b.addEventListener('click', async function () {
      state.settings.ai.activeProvider = id;
      try { state.settings = await db.saveSettings(state.settings); } catch (e) { /* ignore */ }
      const sheet = $('sheet-provider');
      if (sheet) sheet.hidden = true;
      renderPresetRow();
      renderHeader();
      renderProviders();
      updateEstimate();
      const p = AI.getActiveProvider(state.settings);
      toast('Провайдер: ' + p.name + ' · ' + (p.model || 'модель не задана'));
    });
    list.appendChild(b);
  });

  const sheet = $('sheet-provider');
  if (sheet) sheet.hidden = false;
}

/* ---------------- авто-рост textarea ---------------- */

function autoGrow() {
  const input = $('input');
  if (!input) return;
  input.style.height = 'auto';
  const maxH = 132;
  const next = Math.max(62, Math.min(input.scrollHeight, maxH));
  input.style.height = next + 'px';
}

/* ---------------- события ---------------- */

function bindEvents() {
  document.querySelectorAll('.tab').forEach(function (t) {
    t.addEventListener('click', function () {
      switchTab(t.getAttribute('data-tab'));
    });
  });

  const drawer = $('drawer');
  if (drawer) {
    drawer.addEventListener('click', function (e) {
      if (e.target.closest('[data-drawer="close"]')) { closeDrawer(); return; }
      const tabHit = e.target.closest('[data-drawer-tab]');
      if (tabHit) { switchTab(tabHit.getAttribute('data-drawer-tab')); return; }
    });
  }

  if ($('btn-drawer')) $('btn-drawer').addEventListener('click', openDrawer);
  if ($('drawer-wizard')) {
    $('drawer-wizard').addEventListener('click', function () {
      closeDrawer();
      if (wizard) wizard.open(1);
    });
  }
  if ($('drawer-export')) {
    $('drawer-export').addEventListener('click', function () {
      closeDrawer();
      switchTab('keys');
      doExport();
    });
  }
  if ($('drawer-import')) {
    $('drawer-import').addEventListener('click', function () {
      closeDrawer();
      switchTab('keys');
      if ($('import-file')) $('import-file').click();
    });
  }

  if ($('btn-provider')) $('btn-provider').addEventListener('click', openProviderSheet);

  document.querySelectorAll('[data-sheet]').forEach(function (n) {
    n.addEventListener('click', function () {
      const which = n.getAttribute('data-sheet');
      const sheet = $('sheet-' + which);
      if (sheet) sheet.hidden = true;
      if (which === 'files') closeAttach();
    });
  });

  if ($('btn-mode')) $('btn-mode').addEventListener('click', toggleMode);
  if ($('btn-action')) $('btn-action').addEventListener('click', handleActionClick);
  if ($('btn-stage-cancel')) {
    $('btn-stage-cancel').addEventListener('click', function () {
      if (state.abort) state.abort.abort();
      stageStop();
    });
  }

  const input = $('input');
  if (input) {
    input.addEventListener('input', function () {
      autoGrow();
      updateEstimate();
      if (state.project) db.saveDraft(state.project.id, input.value).catch(function () { /* тихо */ });
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleActionClick();
      }
    });
    input.addEventListener('focus', function () {
      setTimeout(function () { scrollBottom(); }, 250);
    });
  }

  if ($('btn-attach')) $('btn-attach').addEventListener('click', openAttach);
  if ($('btn-attach-done')) $('btn-attach-done').addEventListener('click', closeAttach);
  if ($('btn-attach-clear')) {
    $('btn-attach-clear').addEventListener('click', function () {
      state.attached.clear();
      renderAttachList();
      renderAttachBadge();
      updateEstimate();
    });
  }
  if ($('attach-search')) {
    $('attach-search').addEventListener('input', function (e) {
      state.attachFilter = e.target.value.trim().toLowerCase();
      renderAttachList();
    });
  }

  if ($('btn-sync-tree')) {
    $('btn-sync-tree').addEventListener('click', function () {
      if (state.gh) state.gh.invalidateTree();
      loadTree()
        .then(function () { toast('Дерево синхронизировано', 'ok'); })
        .catch(function (e) { toast(e.message, 'err'); });
    });
  }
  if ($('file-search')) {
    $('file-search').addEventListener('input', function (e) {
      state.treeFilter = e.target.value.trim().toLowerCase();
      renderTree();
    });
  }
  if ($('btn-file-close')) $('btn-file-close').addEventListener('click', closeViewer);
  if ($('btn-file-save')) $('btn-file-save').addEventListener('click', saveFile);
  if ($('btn-new-file')) $('btn-new-file').addEventListener('click', newFile);

  if ($('provider-list')) $('provider-list').addEventListener('input', onProviderInput);
  if ($('btn-reset-session')) $('btn-reset-session').addEventListener('click', resetSession);
  if ($('btn-save-net')) $('btn-save-net').addEventListener('click', saveNet);
  if ($('btn-save-guard')) $('btn-save-guard').addEventListener('click', saveGuard);
  if ($('btn-export')) $('btn-export').addEventListener('click', doExport);
  if ($('btn-import')) {
    $('btn-import').addEventListener('click', function () {
      if ($('import-file')) $('import-file').click();
    });
  }
  if ($('import-file')) $('import-file').addEventListener('change', doImport);
  if ($('btn-memory-refresh')) {
    $('btn-memory-refresh').addEventListener('click', function () {
      refreshMemory()
        .then(function () { toast('Память перечитана', 'ok'); })
        .catch(function (e) { toast(e.message, 'err'); });
    });
  }

  if ($('project-form')) $('project-form').addEventListener('submit', onProjectSubmit);
  if ($('btn-project-cancel')) $('btn-project-cancel').addEventListener('click', clearProjectForm);

  if ($('btn-start-wizard')) {
    $('btn-start-wizard').addEventListener('click', function () {
      if (wizard) wizard.open(1);
    });
  }
  if ($('btn-boot-error-close')) {
    $('btn-boot-error-close').addEventListener('click', function () {
      $('boot-error').hidden = true;
    });
  }

  window.addEventListener('beforeunload', function () {
    if (state.project && $('input')) {
      db.saveDraft(state.project.id, $('input').value).catch(function () { /* тихо */ });
    }
  });
}

/* ---------------- boot ---------------- */

async function boot() {
  /* 1. сначала навигация — UI должен работать даже при мёртвой базе */
  try {
    bindEvents();
  } catch (err) {
    showBootError('Не удалось навесить обработчики: ' + (err.message || err));
  }

  syncViewport();

  /* 2. затем данные */
  try {
    state.settings = await db.loadSettings();
  } catch (err) {
    state.settings = db.normalizeSettings({});
    showBootError('Настройки не прочитаны, взяты по умолчанию: ' + (err.message || err));
  }

  try {
    state.settings = AI.applyPresets(state.settings);
  } catch (e) { /* пресеты необязательны */ }

  try {
    await db.saveSettings(state.settings);
  } catch (e) { /* квота или приватный режим */ }

  try {
    state.projects = await db.getProjects();
  } catch (err) {
    state.projects = [];
    showBootError('Проекты не прочитаны: ' + (err.message || err));
  }

  try {
    wizard = new Onboarding({
      getState: function () { return state; },
      getSettings: function () { return state.settings; },
      setSettings: async function (next) {
        state.settings = await db.saveSettings(next);
        renderPresetRow();
        renderHeader();
        renderTokens();
      },
      saveProject: async function (project) {
        const saved = await db.saveProject(project);
        state.projects = await db.getProjects();
        renderProjects();
        return saved;
      },
      activateProjectById: async function (id) {
        const p = state.projects.filter(function (x) { return x.id === id; })[0];
        if (p) await activateProject(p, { silent: true });
      },
      addUsage: addUsage,
      toast: toast,
      onClosed: function () {
        renderMessages();
        renderHeader();
        updateEstimate();
      }
    });
  } catch (err) {
    showBootError('Мастер старта недоступен: ' + (err.message || err));
  }

  try {
    renderHeader();
    renderTokens();
    renderPresetRow();
    renderProviders();
    renderGuardInputs();
    renderProjects();
    renderMemoryStatus();
    renderMessages();
    updateEstimate();
  } catch (err) {
    showBootError('Ошибка отрисовки: ' + (err.message || err));
  }

  try {
    const lastId = state.settings.ui.activeProjectId;
    const project = state.projects.filter(function (p) { return p.id === lastId; })[0] ||
      state.projects[0] || null;
    if (project) await activateProject(project, { silent: true });
  } catch (err) {
    showBootError('Проект не активирован: ' + (err.message || err));
  }

  switchTab('chat');

  const needWizard = !state.projects.length || !hasAnyKey();
  if (needWizard) {
    setTimeout(function () {
      if (wizard) wizard.open(1);
    }, 400);
  } else if (!state.settings.onboarding.done) {
    setTimeout(function () {
      toast('Мастер старта не завершён — открой его во вкладке «Проекты»');
    }, 700);
  }

  applySystemBars();
  registerSW();
}

/* тёмные системные панели, если установлен @capacitor/status-bar */
function applySystemBars() {
  try {
    const C = window.Capacitor;
    if (!C || !C.Plugins || !C.Plugins.StatusBar) return;
    const SB = C.Plugins.StatusBar;
    if (SB.setStyle) SB.setStyle({ style: 'DARK' });
    if (SB.setBackgroundColor) SB.setBackgroundColor({ color: '#0B0D12' });
    if (SB.setOverlaysWebView) SB.setOverlaysWebView({ overlay: false });
  } catch (e) { /* плагин необязателен */ }
}

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const C = window.Capacitor;
    if (C && typeof C.isNativePlatform === 'function' && C.isNativePlatform()) return;
  } catch (e) { return; }
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('sw.js').catch(function () { /* тихо */ });
  });
}

boot().catch(function (err) {
  showBootError('Критическая ошибка запуска: ' + (err && err.message ? err.message : String(err)));
});
