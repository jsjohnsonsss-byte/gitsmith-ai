/* app.js — UI, состояние, связка модулей, откаты и авто-диагностика сборки */

import * as db from './db.js';
import * as AI from './ai.js';
import * as G from './guard.js';
import { GitHub } from './github.js';
import { Onboarding } from './onboarding.js';

const $ = (id) => document.getElementById(id);

const DEVLOG_HEADER = '# DEVLOG\n\nТехнический журнал. Формат записи:\n- YYYY-MM-DD | что изменено | deps: зависимости | status: ok/fail | bugs: список\n';

const state = {
  settings: null,
  projects: [],
  project: null,
  gh: null,
  memory: { architecture: '', devlog: '', rules: '' },
  tree: [],
  treeFilter: '',
  messages: [],
  busy: false,
  applying: false,
  abort: null,
  editingPath: null,
  activeTab: 'chat',
  lastTask: ''
};

let wizard = null;
let chatTimer = null;

/* ---------- helpers ---------- */

function today() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

let toastTimer = null;
function toast(text, kind) {
  const el = $('toast');
  el.textContent = String(text || '');
  el.hidden = false;
  el.className = 'toast is-visible' + (kind === 'err' ? ' toast--err' : kind === 'ok' ? ' toast--ok' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('is-visible');
    setTimeout(() => { el.hidden = true; }, 240);
  }, 3600);
}

function setStage(text) {
  const el = $('stage');
  if (!text) { el.hidden = true; $('stage-text').textContent = ''; return; }
  $('stage-text').textContent = text;
  el.hidden = false;
}

function setBusy(on) {
  state.busy = !!on;
  $('btn-send').hidden = !!on;
  $('btn-stop').hidden = !on;
}

function scrollBottom() {
  const box = $('messages');
  requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
}

function diffStat(oldText, newText) {
  const count = (txt) => {
    const map = new Map();
    String(txt || '').split('\n').forEach((line) => map.set(line, (map.get(line) || 0) + 1));
    return map;
  };
  const a = count(oldText);
  const b = count(newText);
  let added = 0;
  let removed = 0;
  b.forEach((n, line) => { const before = a.get(line) || 0; if (n > before) added += n - before; });
  a.forEach((n, line) => { const after = b.get(line) || 0; if (n > after) removed += n - after; });
  return { added, removed };
}

/* ---------- вкладки ---------- */

function setTab(name) {
  state.activeTab = name;
  document.querySelectorAll('.screen').forEach((el) => el.classList.toggle('is-active', el.id === 'screen-' + name));
  document.querySelectorAll('.tab').forEach((el) => el.classList.toggle('is-active', el.dataset.tab === name));
  if (name === 'files' && state.project && !state.tree.length) loadTree().catch((e) => toast(e.message, 'err'));
  if (name === 'settings') renderProviders();
  if (name === 'projects') renderProjects();
}

/* ---------- boot ---------- */

async function boot() {
  state.settings = await db.loadSettings();
  state.projects = await db.getProjects();

  bindEvents();
  renderHeader();
  renderTokens();
  renderProviders();
  renderProjects();
  renderMemoryStatus();
  renderMessages();
  syncViewport();

  wizard = new Onboarding({
    getState: () => state,
    getSettings: () => state.settings,
    setSettings: async (next) => {
      state.settings = await db.saveSettings(next);
      renderHeader();
      renderTokens();
    },
    toast,
    setTab,
    onProjectReady: async (project) => {
      if (!project) return;
      state.projects = await db.getProjects();
      await activateProject(project, { silent: true });
      renderProjects();
    },
    onWizardClosed: () => {
      renderMessages();
      renderHeader();
    }
  });

  const lastId = state.settings.ui ? state.settings.ui.activeProjectId : null;
  const project = state.projects.filter((p) => p.id === lastId)[0] || state.projects[0] || null;
  if (project) await activateProject(project, { silent: true });

  setTab('chat');

  if (!state.projects.length || (!state.settings.onboarding.done && !state.projects.length)) {
    setTimeout(() => wizard.open(1), 350);
  } else if (!state.settings.onboarding.done) {
    setTimeout(() => toast('Мастер старта не завершён — открой его в разделе «Проекты»'), 700);
  }

  registerSW();
}

function syncViewport() {
  const vv = window.visualViewport;
  const apply = () => {
    const h = vv ? vv.height : window.innerHeight;
    document.documentElement.style.setProperty('--app-h', Math.round(h) + 'px');
  };
  apply();
  if (vv) { vv.addEventListener('resize', apply); vv.addEventListener('scroll', apply); }
  window.addEventListener('orientationchange', () => setTimeout(apply, 120));
}

/* ---------- события ---------- */

function bindEvents() {
  document.querySelectorAll('.tab').forEach((btn) => btn.addEventListener('click', () => setTab(btn.dataset.tab)));

  $('btn-menu').addEventListener('click', () => setTab('projects'));
  $('btn-provider').addEventListener('click', openProviderSheet);
  $('btn-sheet-close').addEventListener('click', closeProviderSheet);
  $('sheet-provider').addEventListener('click', (e) => {
    if (e.target && e.target.dataset && e.target.dataset.close) closeProviderSheet();
  });

  $('btn-mode').addEventListener('click', toggleMode);
  $('btn-send').addEventListener('click', handleSend);
  $('btn-stop').addEventListener('click', () => { if (state.abort) state.abort.abort(); });

  const input = $('input');
  input.addEventListener('input', () => {
    autoGrow();
    if (state.project) db.saveDraft(state.project.id, input.value);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); }
  });

  $('messages').addEventListener('click', onMessagesClick);

  $('btn-refresh-tree').addEventListener('click', () => {
    if (state.gh) state.gh.invalidateTree();
    loadTree().then(() => toast('Дерево обновлено', 'ok')).catch((e) => toast(e.message, 'err'));
  });
  $('file-search').addEventListener('input', (e) => {
    state.treeFilter = e.target.value.trim().toLowerCase();
    renderTree();
  });
  $('tree-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-path]');
    if (btn) openFile(btn.dataset.path);
  });
  $('btn-file-close').addEventListener('click', closeFileViewer);
  $('btn-file-save').addEventListener('click', saveFile);
  $('btn-new-file').addEventListener('click', newFile);

  $('provider-list').addEventListener('input', onProviderFieldInput);
  $('provider-list').addEventListener('click', onProviderAction);
  $('btn-reset-session').addEventListener('click', resetSession);
  $('btn-export').addEventListener('click', doExport);
  $('btn-import').addEventListener('click', () => $('import-file').click());
  $('import-file').addEventListener('change', doImport);
  $('btn-memory-refresh').addEventListener('click', () => {
    refreshMemory().then(() => toast('Память перечитана', 'ok')).catch((e) => toast(e.message, 'err'));
  });

  $('project-form').addEventListener('submit', onProjectSubmit);
  $('btn-project-cancel').addEventListener('click', clearProjectForm);
  $('project-list').addEventListener('click', onProjectListClick);

  $('btn-start-project').addEventListener('click', () => wizard.open(1));
  $('btn-start-wizard').addEventListener('click', () => wizard.open(state.settings.onboarding.step || 1));
}

function autoGrow() {
  const el = $('input');
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 132) + 'px';
}

/* ---------- шапка / токены ---------- */

function renderHeader() {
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
}

function renderTokens() {
  const t = state.settings.tokens || { session: {}, total: {} };
  const s = t.session || { input: 0, output: 0 };
  const all = t.total || { input: 0, output: 0 };
  $('lbl-tokens').textContent = 'сессия ' + G.fmtNum(s.input) + ' / ' + G.fmtNum(s.output) + ' · всего ' + G.fmtNum(all.input) + ' / ' + G.fmtNum(all.output);
  const box = $('token-stats');
  if (box) {
    box.innerHTML =
      '<div class="stat"><div class="stat__k">Сессия вход</div><div class="stat__v">' + G.fmtNum(s.input) + '</div></div>' +
      '<div class="stat"><div class="stat__k">Сессия выход</div><div class="stat__v">' + G.fmtNum(s.output) + '</div></div>' +
      '<div class="stat"><div class="stat__k">Всего вход</div><div class="stat__v">' + G.fmtNum(all.input) + '</div></div>' +
      '<div class="stat"><div class="stat__k">Всего выход</div><div class="stat__v">' + G.fmtNum(all.output) + '</div></div>';
  }
}

async function addUsage(usage) {
  if (!usage) return;
  const t = state.settings.tokens;
  t.session.input += Number(usage.input) || 0;
  t.session.output += Number(usage.output) || 0;
  t.total.input += Number(usage.input) || 0;
  t.total.output += Number(usage.output) || 0;
  state.settings = await db.saveSettings(state.settings);
  renderTokens();
}

async function resetSession() {
  state.settings.tokens.session = { input: 0, output: 0 };
  state.settings = await db.saveSettings(state.settings);
  renderTokens();
  toast('Счётчик сессии обнулён', 'ok');
}

async function toggleMode() {
  state.settings.ai.mode = state.settings.ai.mode === 'pro' ? 'cheap' : 'pro';
  state.settings = await db.saveSettings(state.settings);
  renderHeader();
  const p = AI.getActiveProvider(state.settings);
  toast((p.mode === 'pro' ? 'Мастер' : 'Эконом') + ' · ' + p.model);
}

/* ---------- провайдеры ---------- */

function openProviderSheet() {
  const list = $('sheet-provider-list');
  const active = AI.getActiveProvider(state.settings).id;
  list.innerHTML = AI.PROVIDER_IDS.map((id) => {
    const meta = AI.PROVIDERS[id];
    const conf = state.settings.ai.providers[id] || {};
    const has = !!String(conf.apiKey || '').trim();
    return '<button class="sheet__item' + (id === active ? ' is-active' : '') + '" data-pid="' + id + '" type="button">' +
      '<span class="prov__dot' + (has ? ' is-ok' : '') + '"></span><span>' + G.escapeHTML(meta.name) + '</span>' +
      '<small>' + (has ? 'ключ есть' : 'нет ключа') + '</small></button>';
  }).join('');

  list.onclick = async (e) => {
    const btn = e.target.closest('[data-pid]');
    if (!btn) return;
    state.settings.ai.activeProvider = btn.dataset.pid;
    state.settings = await db.saveSettings(state.settings);
    closeProviderSheet();
    renderHeader();
    renderProviders();
    const p = AI.getActiveProvider(state.settings);
    toast('Провайдер: ' + p.name + ' · ' + (p.model || 'модель не задана'));
  };
  $('sheet-provider').hidden = false;
}

function closeProviderSheet() { $('sheet-provider').hidden = true; }

function renderProviders() {
  if (!state.settings) return;
  const active = AI.getActiveProvider(state.settings).id;
  const box = $('provider-list');
  if (!box) return;
  box.innerHTML = AI.PROVIDER_IDS.map((id) => {
    const meta = AI.PROVIDERS[id];
    const conf = state.settings.ai.providers[id] || {};
    const has = !!String(conf.apiKey || '').trim();
    return '<div class="prov' + (id === active ? ' is-active' : '') + '" data-pid="' + id + '">' +
      '<div class="prov__head"><span class="prov__dot' + (has ? ' is-ok' : '') + '"></span>' +
      '<span class="prov__name">' + G.escapeHTML(meta.name) + '</span>' +
      (id === active ? '<span class="pill">активен</span>' : '') + '</div>' +
      '<input class="input" data-f="apiKey" type="password" placeholder="API key" autocomplete="off" value="' + G.escapeHTML(conf.apiKey || '') + '" />' +
      '<input class="input" data-f="baseUrl" placeholder="Base URL" autocomplete="off" value="' + G.escapeHTML(conf.baseUrl || meta.baseUrl || '') + '" />' +
      '<div class="row">' +
      '<input class="input" data-f="modelCheap" placeholder="Эконом-модель" value="' + G.escapeHTML(conf.modelCheap || meta.cheap || '') + '" />' +
      '<input class="input" data-f="modelPro" placeholder="Мастер-модель" value="' + G.escapeHTML(conf.modelPro || meta.pro || '') + '" />' +
      '</div>' +
      '<input class="input" data-f="modelRouter" placeholder="Модель-роутер" value="' + G.escapeHTML(conf.modelRouter || meta.router || '') + '" />' +
      '<div class="row"><button class="btn btn--ghost" data-act="activate" type="button">Сделать активным</button>' +
      '<button class="btn btn--ghost" data-act="test" type="button">Проверить</button></div>' +
      '<div class="prov__hint">' + G.escapeHTML(meta.hint) + '</div></div>';
  }).join('');
}

function onProviderFieldInput(e) {
  const input = e.target.closest('[data-f]');
  if (!input) return;
  const wrap = input.closest('[data-pid]');
  if (!wrap) return;
  const pid = wrap.dataset.pid;
  const field = input.dataset.f;
  if (!state.settings.ai.providers[pid]) state.settings.ai.providers[pid] = {};
  state.settings.ai.providers[pid][field] = input.value;
  if (field === 'apiKey') {
    const dot = wrap.querySelector('.prov__dot');
    if (dot) dot.classList.toggle('is-ok', !!input.value.trim());
  }
  clearTimeout(state._settingsTimer);
  state._settingsTimer = setTimeout(async () => {
    state.settings = await db.saveSettings(state.settings);
    renderHeader();
  }, 450);
}

async function onProviderAction(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const wrap = btn.closest('[data-pid]');
  if (!wrap) return;
  const pid = wrap.dataset.pid;

  if (btn.dataset.act === 'activate') {
    state.settings.ai.activeProvider = pid;
    state.settings = await db.saveSettings(state.settings);
    renderProviders();
    renderHeader();
    toast('Активный провайдер: ' + AI.PROVIDERS[pid].name, 'ok');
    return;
  }

  if (btn.dataset.act === 'test') {
    const tmp = Object.assign({}, state.settings, {
      ai: Object.assign({}, state.settings.ai, { activeProvider: pid })
    });
    const cfg = AI.getActiveProvider(tmp);
    btn.disabled = true;
    setStage('Проверяю ' + cfg.name + '…');
    try {
      await AI.pingProvider(cfg);
      toast('Провайдер отвечает: ' + cfg.name, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      setStage(null);
    }
  }
}

/* ---------- проекты ---------- */

function renderProjects() {
  const box = $('project-list');
  if (!box) return;
  if (!state.projects.length) {
    box.innerHTML = '<div class="muted">Пока нет профилей. Открой «Начать проект» или заполни форму выше.</div>';
    return;
  }
  box.innerHTML = state.projects.map((p) => {
    const active = state.project && state.project.id === p.id;
    return '<div class="proj' + (active ? ' is-active' : '') + '" data-id="' + G.escapeHTML(p.id) + '">' +
      '<div class="proj__body"><div class="proj__name">' + G.escapeHTML(p.name || p.repo) + (active ? ' · активен' : '') + '</div>' +
      '<div class="proj__meta">' + G.escapeHTML(p.owner + '/' + p.repo + ' @ ' + (p.branch || 'main')) + '</div></div>' +
      '<div class="proj__actions">' +
      '<button class="proj__btn" data-act="open" type="button" title="Открыть">▶</button>' +
      '<button class="proj__btn" data-act="edit" type="button" title="Изменить">✎</button>' +
      '<button class="proj__btn" data-act="del" type="button" title="Удалить">🗑</button>' +
      '</div></div>';
  }).join('');
}

async function onProjectListClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const row = btn.closest('[data-id]');
  if (!row) return;
  const id = row.dataset.id;
  const project = state.projects.filter((p) => p.id === id)[0];
  if (!project) return;

  if (btn.dataset.act === 'open') { await activateProject(project); return; }

  if (btn.dataset.act === 'edit') {
    $('pf-id').value = project.id;
    $('pf-name').value = project.name || '';
    $('pf-owner').value = project.owner || '';
    $('pf-repo').value = project.repo || '';
    $('pf-branch').value = project.branch || 'main';
    $('pf-token').value = project.token || '';
    $('screen-projects').querySelector('.scroll').scrollTop = 0;
    return;
  }

  if (btn.dataset.act === 'del') {
    if (!window.confirm('Удалить профиль «' + (project.name || project.repo) + '» и его историю чата?')) return;
    await db.deleteProject(id);
    state.projects = await db.getProjects();
    if (state.project && state.project.id === id) {
      state.project = null;
      state.gh = null;
      state.messages = [];
      state.memory = { architecture: '', devlog: '', rules: '' };
    }
    renderProjects();
    renderHeader();
    renderMessages();
    toast('Профиль удалён', 'ok');
  }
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

  const saved = await db.saveProject({ id: id || undefined, name: name || owner + '/' + repo, owner, repo, branch, token });
  state.projects = await db.getProjects();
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
  const options = opts || {};
  state.project = project;
  state.settings.ui.activeProjectId = project.id;
  state.settings = await db.saveSettings(state.settings);

  state.gh = new GitHub({ token: project.token, owner: project.owner, repo: project.repo, branch: project.branch || 'main' });

  state.messages = await db.getChat(project.id);
  state.tree = [];
  state.treeFilter = '';
  $('file-search').value = '';
  closeFileViewer();

  const draft = await db.getDraft(project.id);
  $('input').value = draft || '';
  autoGrow();

  renderHeader();
  renderProjects();
  renderMessages();
  renderMemoryStatus();
  if (!options.silent) setTab('chat');

  setStage('Читаю память проекта…');
  try { await ensureMemory(); renderMemoryStatus(); }
  catch (err) { toast('GitHub: ' + err.message, 'err'); }
  finally { setStage(null); }

  loadTree().catch(() => {});
}

/* ---------- память ---------- */

async function ensureMemory() {
  if (!state.gh) return;
  const mem = await state.gh.getMemoryFiles();
  const entries = [];
  const missing = [];

  if (!mem.architecture) {
    let files = [];
    try { files = await state.gh.listCodeFiles(null, state.settings.ui.maxTreeFiles || 400); } catch (e) { files = []; }
    const lines = ['# ARCHITECTURE', '', 'Карта проекта для AI-ассистента.', '', '## Файлы', ''];
    if (files.length) files.forEach((p) => lines.push('- ' + p + ' — назначение: не указано'));
    else lines.push('- (файлы не найдены — заполни карту вручную)');
    lines.push('', '## Связи', '', '- (заполняется по мере работы)');
    entries.push({ path: 'ARCHITECTURE.md', content: lines.join('\n') + '\n' });
    missing.push('ARCHITECTURE.md');
  }

  if (!mem.devlog) {
    entries.push({ path: 'DEVLOG.md', content: DEVLOG_HEADER + '- ' + today() + ' | инициализация памяти проекта | deps: — | status: ok | bugs: —\n' });
    missing.push('DEVLOG.md');
  }

  if (!mem.rules) {
    entries.push({ path: '.ai-rules.md', content: '# .ai-rules.md\n\n- Не удаляй существующие функции без прямого указания.\n- Отдавай файлы целиком, без заглушек.\n- Заполняй reasoning_plan перед правкой.\n' });
    missing.push('.ai-rules.md');
  }

  if (entries.length) {
    await state.gh.commitFiles(entries, 'chore(memory): инициализация служебных файлов');
    state.gh.invalidateTree();
    await refreshMemory();
    toast('Созданы служебные файлы: ' + missing.join(', '), 'ok');
  } else {
    state.memory = { architecture: mem.architecture, devlog: mem.devlog, rules: mem.rules };
  }
}

async function refreshMemory() {
  if (!state.gh) throw new Error('Проект не подключён');
  const mem = await state.gh.getMemoryFiles();
  state.memory = { architecture: mem.architecture || '', devlog: mem.devlog || '', rules: mem.rules || '' };
  renderMemoryStatus();
}

function renderMemoryStatus() {
  const box = $('memory-status');
  if (!box) return;
  if (!state.project) { box.textContent = 'Проект не подключён'; return; }
  const a = (state.memory.architecture || '').length;
  const d = (state.memory.devlog || '').length;
  const r = (state.memory.rules || '').length;
  box.innerHTML = 'ARCHITECTURE.md: ' + (a ? G.fmtNum(a) + ' симв.' : 'нет') +
    '<br>DEVLOG.md: ' + (d ? G.fmtNum(d) + ' симв.' : 'нет') +
    '<br>.ai-rules.md: ' + (r ? G.fmtNum(r) + ' симв.' : 'нет') +
    '<br>' + G.escapeHTML(state.project.owner + '/' + state.project.repo + ' @ ' + (state.project.branch || 'main'));
}

/* ---------- чат ---------- */

function pushMessage(message) {
  state.messages.push(message);
  renderMessages();
  saveChat();
}

function saveChat() {
  if (!state.project) return;
  clearTimeout(chatTimer);
  chatTimer = setTimeout(() => { db.saveChat(state.project.id, state.messages); }, 350);
}

function renderMessages() {
  const box = $('messages');
  if (!box) return;

  if (!state.project) {
    box.innerHTML = '<div class="empty"><b>GitSmith AI</b><br>Подключи проект кнопкой ниже — мастер проведёт по шагам и проверит каждый через API.' +
      '<br><br><button class="btn btn--primary" type="button" data-act="start-wizard">Начать проект</button></div>';
    return;
  }

  if (!state.messages.length) {
    box.innerHTML = '<div class="empty"><b>' + G.escapeHTML(state.project.name || state.project.repo) + '</b><br>' +
      'Опиши задачу одной фразой — ассистент прочитает карту проекта, выберет файлы, напишет код и покажет предпросмотр.' +
      '<br><br><button class="btn btn--ghost" type="button" data-act="start-wizard">Мастер старта</button></div>';
    return;
  }

  box.innerHTML = '';
  state.messages.forEach((m, i) => box.appendChild(renderMessage(m, i)));
  scrollBottom();
}

function renderMessage(m, index) {
  const wrap = document.createElement('div');

  if (m.role === 'user') {
    wrap.className = 'msg msg--user';
    wrap.textContent = m.content || '';
    return wrap;
  }
  if (m.role === 'error') {
    wrap.className = 'msg msg--error';
    wrap.textContent = '⚠ ' + (m.content || '');
    return wrap;
  }
  if (m.role === 'system') {
    wrap.className = 'msg msg--sys';
    wrap.textContent = m.content || '';
    return wrap;
  }

  wrap.className = 'msg msg--ai';
  const plan = m.plan;
  let html = '<div class="msg__text">' + G.renderRichText(m.content || '') + '</div>';

  if (plan) {
    if (plan.reasoning_plan && plan.reasoning_plan.length) {
      html += '<details class="reason"><summary>План изменений (' + plan.reasoning_plan.length + ')</summary><ul>' +
        plan.reasoning_plan.map((x) => '<li>' + G.escapeHTML(x) + '</li>').join('') + '</ul></details>';
    }

    const files = plan.files_to_update || [];
    if (files.length || plan.updated_architecture || plan.new_devlog_entry) {
      html += '<div class="plan"><div class="plan__title">Предпросмотр изменений</div><div class="plan__files">';
      files.forEach((f) => {
        let badge = '<span class="pill">update</span>';
        if (f._isNew) badge = '<span class="pill pill--add">new</span>';
        if (f._stat) badge = '<span class="pill">+' + f._stat.added + ' −' + f._stat.removed + '</span>';
        if (f._guard && f._guard.blocked) badge = '<span class="pill pill--bad">−' + f._guard.removedPct + '%</span>';
        html += '<div class="plan__file"><span class="mono">' + G.escapeHTML(f.path) + '</span>' + badge + '</div>';
      });
      if (plan.updated_architecture) html += '<div class="plan__file"><span class="mono">ARCHITECTURE.md</span><span class="pill">карта</span></div>';
      if (plan.new_devlog_entry) html += '<div class="plan__file"><span class="mono">DEVLOG.md</span><span class="pill">+1</span></div>';
      html += '</div>';

      if (plan.truncated) {
        html += '<div class="plan__status warn">Ответ модели оборван по лимиту токенов. Применять нельзя — перегенерируй.</div>' +
          '<div class="plan__actions"><button class="btn btn--primary" data-act="regen" data-i="' + index + '" type="button">Перегенерировать</button>' +
          '<button class="btn btn--ghost" data-act="reject" data-i="' + index + '" type="button">Отклонить</button></div>';
      } else if (plan.status === 'blocked') {
        html += '<div class="plan__status err">Diff Guard: ' + G.escapeHTML(plan.guardMessage || 'ИИ пытается удалить слишком много кода') + '</div>' +
          '<div class="plan__actions"><button class="btn btn--primary" data-act="regen" data-i="' + index + '" type="button">Перегенерировать целиком</button>' +
          '<button class="btn btn--danger" data-act="force" data-i="' + index + '" type="button">Всё равно применить</button>' +
          '<button class="btn btn--ghost" data-act="reject" data-i="' + index + '" type="button">Отклонить</button></div>';
      } else if (plan.status === 'pending') {
        html += '<div class="plan__actions">' +
          '<button class="btn btn--primary" data-act="apply" data-i="' + index + '" type="button">Применить и запушить</button>' +
          '<button class="btn btn--ghost" data-act="reject" data-i="' + index + '" type="button">Отклонить</button></div>';
      } else if (plan.status === 'applied' || plan.status === 'rolledback') {
        const sha = String(plan.commit || '').slice(0, 7);
        html += '<div class="plan__status ok">' +
          (plan.status === 'applied' ? 'Закоммичено ' + G.escapeHTML(sha) : 'Откачено (было ' + G.escapeHTML(sha) + ')') +
          (plan.commitUrl ? ' · <a href="' + G.escapeHTML(plan.commitUrl) + '" target="_blank" rel="noopener">коммит</a>' : '') +
          (plan.rollbackUrl ? ' · <a href="' + G.escapeHTML(plan.rollbackUrl) + '" target="_blank" rel="noopener">откат</a>' : '') +
          '</div>';
        html += '<div class="plan__actions">';
        if (plan.status === 'applied' && plan.snapshotId) {
          html += '<button class="btn btn--ghost" data-act="rollback" data-i="' + index + '" type="button">Откатить это изменение</button>';
        }
        if (plan.status === 'applied') {
          html += '<button class="btn btn--ghost" data-act="diagnose" data-i="' + index + '" type="button">Проверить сборку</button>';
        }
        html += '</div>';

        if (plan.diagnostics && plan.diagnostics.conclusion === 'failure') {
          html += '<div class="plan__status err">Сборка упала: ' + G.escapeHTML(plan.diagnostics.name || 'workflow') + '</div>' +
            '<div class="plan__actions"><button class="btn btn--primary" data-act="fixbuild" data-i="' + index + '" type="button">Исправить ошибку сборки автоматически</button></div>';
        } else if (plan.diagnostics && plan.diagnostics.conclusion === 'success') {
          html += '<div class="plan__status ok">Сборка прошла успешно</div>';
        }
      } else if (plan.status === 'rejected') {
        html += '<div class="plan__status">Изменения отклонены — в GitHub ничего не отправлено</div>';
      } else if (plan.status === 'failed') {
        html += '<div class="plan__status err">Ошибка: ' + G.escapeHTML(plan.error || '') + '</div>';
      }
      html += '</div>';
    }
  }

  wrap.innerHTML = html;
  return wrap;
}

function onMessagesClick(e) {
  const copy = e.target.closest('[data-copy-code]');
  if (copy) {
    e.preventDefault();
    e.stopPropagation();
    const det = copy.closest('.cb');
    const pre = det ? det.querySelector('pre') : null;
    const text = pre ? pre.textContent : '';
    copyText(text);
    copy.textContent = 'Скопировано';
    setTimeout(() => { copy.textContent = 'Копировать'; }, 1600);
    return;
  }

  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === 'start-wizard') { wizard.open(1); return; }

  const index = Number(btn.dataset.i);
  if (!Number.isFinite(index)) return;
  if (act === 'apply') applyPlan(index, false);
  if (act === 'force') applyPlan(index, true);
  if (act === 'reject') rejectPlan(index);
  if (act === 'regen') regenPlan(index);
  if (act === 'rollback') rollbackPlan(index);
  if (act === 'diagnose') diagnosePlan(index, true);
  if (act === 'fixbuild') fixBuild(index);
}

function copyText(text) {
  const s = String(text || '');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(s).catch(() => fallbackCopy(s));
  } else fallbackCopy(s);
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

function historyForAI() {
  const list = [];
  state.messages.forEach((m) => {
    if (m.role === 'user' && m.content) list.push({ role: 'user', content: String(m.content).slice(0, 1200) });
    if (m.role === 'assistant' && m.content) list.push({ role: 'assistant', content: String(m.content).slice(0, 600) });
  });
  return list.slice(-6);
}

async function buildContext(task, signal) {
  const gh = state.gh;
  if (!gh) throw new Error('Проект не подключён');

  setStage('Читаю карту проекта…');
  if (!state.memory.architecture) await ensureMemory();

  setStage('Выбираю файлы через модель-роутер…');
  const picked = await AI.pickFilePaths({ settings: state.settings, task, architecture: state.memory.architecture, signal });
  await addUsage(picked.usage);

  const limited = picked.paths.slice(0, state.settings.ui.maxFiles || 3);
  const maxChars = state.settings.ui.maxFileChars || 14000;
  const files = [];

  for (let i = 0; i < limited.length; i++) {
    const path = limited[i];
    setStage('Скачиваю нужные файлы (' + (i + 1) + '/' + limited.length + '): ' + path);
    try {
      const file = await gh.getFile(path, signal);
      let content = file.content || '';
      let truncated = false;
      if (content.length > maxChars) {
        content = content.slice(0, maxChars) + '\n/* [обрезано при чтении: файл больше ' + maxChars + ' символов] */';
        truncated = true;
      }
      files.push({ path, content, truncated });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      /* файл мог быть удалён — пропускаем */
    }
  }

  return { architecture: state.memory.architecture || '', devlog: state.memory.devlog || '', rules: state.memory.rules || '', files };
}

function handleSend() {
  if (state.busy) return;
  const input = $('input');
  const task = input.value.trim();
  if (!task) return;
  if (!state.project) { toast('Сначала подключи проект', 'err'); setTab('projects'); return; }
  const provider = AI.getActiveProvider(state.settings);
  if (!provider.apiKey) { toast('Добавь API-ключ активного провайдера', 'err'); setTab('settings'); return; }
  if (!provider.model) { toast('Не задана модель режима ' + (provider.mode === 'pro' ? 'Мастер' : 'Эконом'), 'err'); setTab('settings'); return; }

  input.value = '';
  autoGrow();
  db.saveDraft(state.project.id, '');
  input.focus({ preventScroll: true });
  runTask(task);
}

async function runTask(task) {
  if (state.busy) return;
  state.lastTask = task;

  pushMessage({ role: 'user', content: task, ts: Date.now() });
  state.abort = new AbortController();
  setBusy(true);

  try {
    const ctx = await buildContext(task, state.abort.signal);

    setStage('Генерирую код…');
    const generated = await AI.generateEditPlan({
      settings: state.settings,
      task,
      architecture: ctx.architecture,
      devlog: ctx.devlog,
      rules: ctx.rules,
      files: ctx.files,
      history: historyForAI(),
      signal: state.abort.signal,
      onDelta: (chunk, total) => setStage('Генерирую код… ' + G.fmtNum(total) + ' симв.'),
      onRetry: (n, err) => setStage('Сбой сети (' + (err.status || 'timeout') + '). Повтор ' + n + '…'),
      onContinue: (n) => setStage('Ответ обрезан по лимиту — продолжаю с места обрыва (' + n + ')…'),
      onRepair: () => setStage('Чиню JSON от модели…')
    });
    await addUsage(generated.usage);

    const plan = generated.plan;
    plan.task = task;
    await enrichPlan(plan, ctx.files);

    const guardHits = plan.files_to_update.filter((f) => f._guard && f._guard.blocked);
    plan.truncated = !!plan.truncated;

    if (guardHits.length) {
      plan.status = 'blocked';
      plan.guardMessage = 'ИИ пытается удалить много кода: ' + guardHits.map((f) => f.path + ' (−' + f._guard.removedPct + '%)').join(', ');
    } else if (!plan.files_to_update.length && !plan.updated_architecture && !plan.new_devlog_entry) {
      plan.status = 'noop';
    } else if (plan.truncated) {
      plan.status = 'pending';
    } else {
      plan.status = 'pending';
    }

    pushMessage({ role: 'assistant', content: plan.summary, plan, model: generated.model, ts: Date.now() });
  } catch (err) {
    if (err && err.name === 'AbortError') pushMessage({ role: 'system', content: 'Генерация остановлена' });
    else pushMessage({ role: 'error', content: err.message || String(err) });
  } finally {
    setBusy(false);
    setStage(null);
    state.abort = null;
    saveChat();
  }
}

async function enrichPlan(plan, contextFiles) {
  const ctxMap = new Map();
  (contextFiles || []).forEach((f) => ctxMap.set(f.path, f));

  for (let i = 0; i < plan.files_to_update.length; i++) {
    const f = plan.files_to_update[i];
    f.path = G.sanitizePath(f.path);
    f.content = String(f.content == null ? '' : f.content);
    if (!f.path) continue;

    if (ctxMap.has(f.path)) {
      const ctx = ctxMap.get(f.path);
      f._stat = diffStat(ctx.content, f.content);
      f._isNew = false;
      f._truncated = !!ctx.truncated;
      f._guard = G.diffGuard(ctx.content, f.content, plan.task);
      continue;
    }

    try {
      const existing = await state.gh.getFile(f.path);
      f._stat = diffStat(existing.content, f.content);
      f._isNew = false;
      f._guard = G.diffGuard(existing.content, f.content, plan.task);
    } catch (err) {
      if (err && err.code === 'NOT_FOUND') {
        f._isNew = true;
        f._stat = { added: f.content.split('\n').length, removed: 0 };
        f._guard = { blocked: false, removedPct: 0 };
      } else {
        f._isNew = null;
        f._stat = null;
        f._guard = { blocked: false, removedPct: 0 };
      }
    }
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

function regenPlan(index) {
  const msg = state.messages[index];
  const task = (msg && msg.plan && msg.plan.task) || state.lastTask;
  if (!task) { toast('Нет исходной задачи', 'err'); return; }
  if (msg && msg.plan) { msg.plan.status = 'rejected'; renderMessages(); saveChat(); }
  runTask(task + '\n\nВАЖНО: верни файлы целиком, ничего не удаляя и не сокращая. Предыдущая попытка ломала код.');
}

async function applyPlan(index, force) {
  if (state.applying) return;
  const msg = state.messages[index];
  if (!msg || !msg.plan) return;
  const plan = msg.plan;
  if (plan.status === 'applied' || plan.status === 'rolledback') return;
  if (plan.truncated) { toast('Ответ оборван — перегенерируй', 'err'); return; }
  if (!state.gh) { toast('Проект не подключён', 'err'); return; }

  if (plan.status === 'blocked' && !force) { toast('Diff Guard заблокировал запись', 'err'); return; }

  const hits = plan.files_to_update.filter((f) => f._guard && f._guard.blocked);
  if (hits.length && !force) {
    plan.status = 'blocked';
    plan.guardMessage = 'ИИ пытается удалить много кода: ' + hits.map((f) => f.path + ' (−' + f._guard.removedPct + '%)').join(', ');
    renderMessages();
    saveChat();
    return;
  }

  const truncatedFiles = plan.files_to_update.filter((f) => f._truncated);
  if (truncatedFiles.length) {
    const names = truncatedFiles.map((f) => f.path).join(', ');
    if (!window.confirm('Файлы были обрезаны в контексте: ' + names + '. Полная перезапись может удалить код. Продолжить?')) return;
  }

  state.applying = true;
  setBusy(true);
  state.abort = new AbortController();

  try {
    const entries = plan.files_to_update.map((f) => ({ path: f.path, content: f.content }));
    if (plan.updated_architecture) entries.push({ path: 'ARCHITECTURE.md', content: plan.updated_architecture });

    if (plan.new_devlog_entry) {
      setStage('Обновляю DEVLOG.md…');
      let devlog = state.memory.devlog || '';
      if (!devlog) { try { devlog = await state.gh.getFileText('DEVLOG.md'); } catch (e) { devlog = ''; } }
      const next = (devlog || DEVLOG_HEADER).replace(/\s+$/, '') + '\n' + String(plan.new_devlog_entry).trim() + '\n';
      entries.push({ path: 'DEVLOG.md', content: next });
      state.memory.devlog = next;
    }

    /* снапшот «до» для отката */
    setStage('Сохраняю снимок файлов…');
    const snapEntries = [];
    for (let i = 0; i < entries.length; i++) {
      const path = entries[i].path;
      let before = null;
      try { before = (await state.gh.getFile(path, state.abort.signal)).content; }
      catch (err) {
        if (err && err.name === 'AbortError') throw err;
        before = null;
      }
      snapEntries.push({ path, before });
    }

    setStage('Отправляю коммит в GitHub…');
    const commit = await state.gh.commitFiles(entries, buildCommitMessage(plan), state.abort.signal);

    const snap = await db.saveSnapshot(state.project.id, {
      commitSha: commit.sha,
      message: buildCommitMessage(plan),
      entries: snapEntries
    });

    plan.status = 'applied';
    plan.commit = commit.sha;
    plan.commitUrl = commit.url;
    plan.snapshotId = snap.id;
    if (plan.updated_architecture) state.memory.architecture = plan.updated_architecture;

    toast('Коммит создан: файлов ' + entries.length, 'ok');
    if (state.activeTab === 'files') loadTree().catch(() => {});

    renderMessages();
    saveChat();

    if (state.settings.guard.autoDiagnose) {
      setTimeout(() => diagnosePlan(index, false), 4000);
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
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
    setStage(null);
    state.abort = null;
    renderMessages();
    renderMemoryStatus();
    saveChat();
  }
}

function buildCommitMessage(plan) {
  const count = plan.files_to_update.length;
  const summary = String(plan.summary || 'update').replace(/\s+/g, ' ').trim().slice(0, 60);
  return 'ai: ' + summary + ' [' + count + ' file' + (count === 1 ? '' : 's') + ']';
}

/* ---------- авто-диагностика сборки ---------- */

async function diagnosePlan(index, manual) {
  const msg = state.messages[index];
  if (!msg || !msg.plan || !msg.plan.commit || !state.gh) return;
  if (manual) { setStage('Опрашиваю GitHub Actions…'); }
  try {
    const run = await state.gh.waitForRun(msg.plan.commit, { timeoutMs: manual ? 90000 : 100000, pollMs: 9000 });
    if (!run) {
      if (manual) toast('Запуск workflow для этого коммита не найден', 'err');
      return;
    }
    const diag = await state.gh.diagnoseRun(run);
    msg.plan.diagnostics = diag;
    if (diag.conclusion === 'failure' && manual !== 'silent') toast('Сборка упала — можно исправить автоматически', 'err');
    if (diag.conclusion === 'success' && manual) toast('Сборка прошла успешно', 'ok');
    renderMessages();
    saveChat();
  } catch (err) {
    if (manual) toast('Диагностика не удалась: ' + err.message, 'err');
  } finally {
    if (manual) setStage(null);
  }
}

function fixBuild(index) {
  const msg = state.messages[index];
  if (!msg || !msg.plan || !msg.plan.diagnostics) return;
  const d = msg.plan.diagnostics;
  const logs = (d.failedJobs || []).map((j) => '### JOB: ' + j.name + '\n' + String(j.log || '').slice(-6000)).join('\n\n');
  if (!logs.trim()) { toast('Логи недоступны — проверь права Actions: Read', 'err'); return; }
  const task = 'СБОРКА GITHUB ACTIONS УПАЛА. Устрани причину ошибки в коде.\n\nWorkflow: ' + (d.name || '') +
    '\nСсылка: ' + (d.htmlUrl || '') + '\n\nЛОГ ОШИБКИ:\n' + logs +
    '\n\nТребования: исправь только то, что вызвало падение. Ничего не удаляй. Верни полные файлы.';
  runTask(task);
}

/* ---------- откат ---------- */

async function rollbackPlan(index) {
  const msg = state.messages[index];
  if (!msg || !msg.plan || !msg.plan.snapshotId) return;
  const plan = msg.plan;
  const snap = await db.getSnapshot(plan.snapshotId);
  if (!snap || !snap.entries || !snap.entries.length) { toast('Снимок не найден', 'err'); return; }
  if (!window.confirm('Откатить ' + snap.entries.length + ' файл(ов) к состоянию до коммита ' + String(plan.commit || '').slice(0, 7) + '?')) return;

  setBusy(true);
  setStage('Откатываю изменения…');
  try {
    const entries = snap.entries.map((e) => ({ path: e.path, content: e.before === null ? null : e.before }));
    const commit = await state.gh.commitFiles(entries, 'revert: откат коммита ' + String(plan.commit || '').slice(0, 7));
    plan.status = 'rolledback';
    plan.rollbackUrl = commit.url;
    state.gh.invalidateTree();
    await refreshMemory();
    toast('Откат выполнен', 'ok');
    if (state.activeTab === 'files') loadTree().catch(() => {});
  } catch (err) {
    toast('Откат не удался: ' + err.message, 'err');
  } finally {
    setBusy(false);
    setStage(null);
    renderMessages();
    saveChat();
  }
}

/* ---------- файлы ---------- */

async function loadTree() {
  if (!state.gh) return;
  const files = await state.gh.listCodeFiles(null, state.settings.ui.maxTreeFiles || 400);
  state.tree = files;
  renderTree();
}

function renderTree() {
  const box = $('tree-list');
  if (!box) return;
  if (!state.project) { box.innerHTML = '<div class="muted" style="padding:12px">Проект не подключён</div>'; return; }
  const filter = state.treeFilter;
  const list = filter ? state.tree.filter((p) => p.toLowerCase().indexOf(filter) >= 0) : state.tree;
  if (!list.length) {
    box.innerHTML = '<div class="muted" style="padding:12px">' + (state.tree.length ? 'Ничего не найдено' : 'Дерево пустое — нажми «Обновить»') + '</div>';
    return;
  }
  box.innerHTML = list.slice(0, 600).map((path) => {
    const base = path.split('/').pop() || path;
    const ext = base.indexOf('.') > 0 ? base.split('.').pop() : 'file';
    return '<button class="tree__item" data-path="' + G.escapeHTML(path) + '" type="button">' +
      '<span class="tree__ext">' + G.escapeHTML(ext.slice(0, 5)) + '</span><span>' + G.escapeHTML(path) + '</span></button>';
  }).join('');
}

async function openFile(path) {
  if (!state.gh) return;
  try {
    setStage('Открываю ' + path + '…');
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
    setStage(null);
  }
}

function closeFileViewer() {
  $('file-viewer').hidden = true;
  state.editingPath = null;
}

async function saveFile() {
  if (!state.gh || !state.editingPath) return;
  const path = state.editingPath;
  const content = $('fv-content').value;
  const message = $('fv-msg').value.trim() || ('chore: обновление ' + path);
  try {
    setStage('Коммичу ' + path + '…');
    const commit = await state.gh.commitFiles([{ path, content }], message);
    toast('Коммит ' + String(commit.sha).slice(0, 7) + ' создан', 'ok');
    if (path === 'ARCHITECTURE.md' || path === 'DEVLOG.md' || path === '.ai-rules.md') await refreshMemory();
    if (state.activeTab === 'files') loadTree().catch(() => {});
  } catch (err) {
    toast('Ошибка: ' + err.message, 'err');
  } finally {
    setStage(null);
  }
}

function newFile() {
  if (!state.gh) { toast('Проект не подключён', 'err'); return; }
  const path = window.prompt('Путь нового файла (например js/utils.js)');
  if (!path) return;
  const clean = G.sanitizePath(path);
  if (!clean) { toast('Некорректный путь', 'err'); return; }
  state.editingPath = clean;
  $('fv-path').textContent = clean;
  $('fv-content').value = '';
  $('fv-msg').value = 'feat: добавлен ' + clean;
  $('file-viewer').hidden = false;
}

/* ---------- экспорт / импорт ---------- */

async function doExport() {
  const password = $('export-password').value;
  try {
    setStage('Готовлю экспорт…');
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
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('Экспорт готов: ' + name, 'ok');
  } catch (err) {
    toast('Экспорт не удался: ' + err.message, 'err');
  } finally {
    setStage(null);
  }
}

async function doImport(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const password = $('export-password').value;
  try {
    setStage('Читаю файл…');
    const text = await file.text();
    let doc;
    try { doc = JSON.parse(text); } catch (err) { throw new Error('Это не JSON-файл бэкапа'); }
    const result = await db.importAll(doc, password);
    state.settings = await db.loadSettings();
    state.projects = await db.getProjects();
    renderHeader();
    renderTokens();
    renderProviders();
    renderProjects();
    renderMemoryStatus();
    const first = state.projects[0];
    if (first) await activateProject(first, { silent: true });
    toast('Импортировано: проектов ' + result.projects + ', чатов ' + result.chats, 'ok');
  } catch (err) {
    toast('Импорт не удался: ' + err.message, 'err');
  } finally {
    setStage(null);
    e.target.value = '';
  }
}

/* ---------- service worker ---------- */

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  try {
    if (window.Capacitor && typeof window.C
