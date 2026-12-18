/* app.js — GitSmith AI: UI, состояние и связка пяти модулей */

import * as db from './db.js';
import { GitHub } from './github.js';
import * as AI from './ai.js';

const $ = (id) => document.getElementById(id);

const DEVLOG_HEADER = [
  '# DEVLOG',
  '',
  'Технический журнал проекта. Формат записи:',
  '- YYYY-MM-DD | что изменено | deps: зависимости | status: ok/fail | bugs: список',
  ''
].join('\n');

const ARCH_HEADER = [
  '# ARCHITECTURE',
  '',
  'Карта проекта для быстрого контекста AI-ассистента.',
  '',
  '## Файлы',
  ''
].join('\n');

const state = {
  settings: null,
  projects: [],
  project: null,
  gh: null,
  memory: { architecture: '', devlog: '' },
  tree: [],
  treeFilter: '',
  messages: [],
  busy: false,
  applying: false,
  abort: null,
  editingPath: null,
  activeTab: 'chat'
};

/* ---------------- мелкие утилиты ---------------- */

function uid(prefix) {
  return (prefix || 'id') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) return (num / 1000000).toFixed(2) + 'M';
  if (num >= 1000) return (num / 1000).toFixed(1) + 'k';
  return String(num);
}

function today() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + m + '-' + day;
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
    setTimeout(() => {
      el.hidden = true;
    }, 240);
  }, 3400);
}

function setStage(text) {
  const el = $('stage');
  if (!text) {
    el.hidden = true;
    $('stage-text').textContent = '';
    return;
  }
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
  requestAnimationFrame(() => {
    box.scrollTop = box.scrollHeight;
  });
}

function diffStat(oldText, newText) {
  const countLines = (txt) => {
    const map = new Map();
    String(txt || '').split('\n').forEach((line) => {
      map.set(line, (map.get(line) || 0) + 1);
    });
    return map;
  };
  const a = countLines(oldText);
  const b = countLines(newText);
  let added = 0;
  let removed = 0;
  b.forEach((n, line) => {
    const before = a.get(line) || 0;
    if (n > before) added += n - before;
  });
  a.forEach((n, line) => {
    const after = b.get(line) || 0;
    if (n > after) removed += n - after;
  });
  return { added, removed };
}

/* ---------------- вкладки ---------------- */

function setTab(name) {
  state.activeTab = name;
  document.querySelectorAll('.screen').forEach((el) => {
    el.classList.toggle('is-active', el.id === 'screen-' + name);
  });
  document.querySelectorAll('.tab').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.tab === name);
  });
  if (name === 'files' && state.project && !state.tree.length) {
    loadTree().catch((err) => toast(err.message, 'err'));
  }
  if (name === 'settings') renderProviders();
  if (name === 'projects') renderProjects();
}

/* ---------------- инициализация ---------------- */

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

  const lastId = state.settings.ui ? state.settings.ui.activeProjectId : null;
  const project = state.projects.filter((p) => p.id === lastId)[0] || state.projects[0] || null;
  if (project) await activateProject(project, { silent: true });

  setTab('chat');
  registerSW();
}

function syncViewport() {
  const vv = window.visualViewport;
  const apply = () => {
    const h = vv ? vv.height : window.innerHeight;
    document.documentElement.style.setProperty('--app-h', Math.round(h) + 'px');
  };
  apply();
  if (vv) {
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
  }
  window.addEventListener('orientationchange', () => setTimeout(apply, 120));
}

/* ---------------- события ---------------- */

function bindEvents() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => setTab(btn.dataset.tab));
  });

  $('btn-menu').addEventListener('click', () => setTab('projects'));
  $('btn-provider').addEventListener('click', openProviderSheet);
  $('btn-sheet-close').addEventListener('click', closeProviderSheet);
  $('sheet-provider').addEventListener('click', (e) => {
    if (e.target && e.target.dataset && e.target.dataset.close) closeProviderSheet();
  });

  $('btn-mode').addEventListener('click', toggleMode);

  $('btn-send').addEventListener('click', handleSend);
  $('btn-stop').addEventListener('click', () => {
    if (state.abort) state.abort.abort();
  });

  const input = $('input');
  input.addEventListener('input', () => {
    autoGrow();
    if (state.project) db.saveDraft(state.project.id, input.value);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  });

  $('messages').addEventListener('click', onMessageClick);

  /* файлы */
  $('btn-refresh-tree').addEventListener('click', () => {
    if (state.gh) state.gh.invalidateTree();
    loadTree().then(() => toast('Дерево обновлено', 'ok')).catch((err) => toast(err.message, 'err'));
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

  /* настройки */
  $('provider-list').addEventListener('input', onProviderFieldInput);
  $('provider-list').addEventListener('click', onProviderAction);
  $('btn-reset-session').addEventListener('click', resetSession);
  $('btn-export').addEventListener('click', doExport);
  $('btn-import').addEventListener('click', () => $('import-file').click());
  $('import-file').addEventListener('change', doImport);
  $('btn-memory-refresh').addEventListener('click', () => {
    refreshMemory().then(() => toast('Память перечитана', 'ok')).catch((err) => toast(err.message, 'err'));
  });

  /* проекты */
  $('project-form').addEventListener('submit', onProjectSubmit);
  $('btn-project-cancel').addEventListener('click', clearProjectForm);
  $('project-list').addEventListener('click', onProjectListClick);
}

function autoGrow() {
  const el = $('input');
  el.style.height = 'auto';
  const next = Math.min(el.scrollHeight, 132);
  el.style.height = next + 'px';
}

/* ---------------- шапка / токены ---------------- */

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
  $('lbl-tokens').textContent = 'сессия ' + fmtNum(s.input) + ' / ' + fmtNum(s.output) + ' · всего ' + fmtNum(all.input) + ' / ' + fmtNum(all.output);

  const box = $('token-stats');
  if (box) {
    box.innerHTML =
      '<div class="stat"><div class="stat__k">Сессия вход</div><div class="stat__v">' + fmtNum(s.input) + '</div></div>' +
      '<div class="stat"><div class="stat__k">Сессия выход</div><div class="stat__v">' + fmtNum(s.output) + '</div></div>' +
      '<div class="stat"><div class="stat__k">Всего вход</div><div class="stat__v">' + fmtNum(all.input) + '</div></div>' +
      '<div class="stat"><div class="stat__k">Всего выход</div><div class="stat__v">' + fmtNum(all.output) + '</div></div>';
  }
}

async function addUsage(usage) {
  if (!usage) return;
  const t = state.settings.tokens;
  const input = Number(usage.input) || 0;
  const output = Number(usage.output) || 0;
  t.session.input += input;
  t.session.output += output;
  t.total.input += input;
  t.total.output += output;
  state.settings = await db.saveSettings(state.settings);
  renderTokens();
}

async function resetSession() {
  state.settings.tokens.session = { input: 0, output: 0 };
  state.settings = await db.saveSettings(state.settings);
  renderTokens();
  toast('Счётчик сессии обнулён', 'ok');
}

/* ---------------- режим ---------------- */

async function toggleMode() {
  state.settings.ai.mode = state.settings.ai.mode === 'pro' ? 'cheap' : 'pro';
  state.settings = await db.saveSettings(state.settings);
  renderHeader();
  const p = AI.getActiveProvider(state.settings);
  toast((p.mode === 'pro' ? 'Мастер' : 'Эконом') + ' · ' + p.model);
}

/* ---------------- провайдеры ---------------- */

function openProviderSheet() {
  const list = $('sheet-provider-list');
  const active = AI.getActiveProvider(state.settings).id;
  list.innerHTML = AI.PROVIDER_IDS.map((id) => {
    const meta = AI.PROVIDERS[id];
    const conf = state.settings.ai.providers[id] || {};
    const hasKey = !!String(conf.apiKey || '').trim();
    return (
      '<button class="sheet__item' + (id === active ? ' is-active' : '') + '" data-pid="' + id + '" type="button">' +
      '<span class="prov__dot' + (hasKey ? ' is-ok' : '') + '"></span>' +
      '<span>' + esc(meta.name) + '</span>' +
      '<small>' + (hasKey ? 'ключ есть' : 'нет ключа') + '</small>' +
      '</button>'
    );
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

function closeProviderSheet() {
  $('sheet-provider').hidden = true;
}

function renderProviders() {
  if (!state.settings) return;
  const active = AI.getActiveProvider(state.settings).id;
  const box = $('provider-list');
  if (!box) return;

  box.innerHTML = AI.PROVIDER_IDS.map((id) => {
    const meta = AI.PROVIDERS[id];
    const conf = state.settings.ai.providers[id] || {};
    const hasKey = !!String(conf.apiKey || '').trim();
    return (
      '<div class="prov' + (id === active ? ' is-active' : '') + '" data-pid="' + id + '">' +
      '<div class="prov__head">' +
      '<span class="prov__dot' + (hasKey ? ' is-ok' : '') + '"></span>' +
      '<span class="prov__name">' + esc(meta.name) + '</span>' +
      (id === active ? '<span class="pill">активен</span>' : '') +
      '</div>' +
      '<input class="input" data-f="apiKey" type="password" placeholder="API key" autocomplete="off" value="' + esc(conf.apiKey || '') + '" />' +
      '<input class="input" data-f="baseUrl" placeholder="Base URL" autocomplete="off" value="' + esc(conf.baseUrl || meta.baseUrl || '') + '" />' +
      '<div class="row">' +
      '<input class="input" data-f="modelCheap" placeholder="Эконом-модель" autocomplete="off" value="' + esc(conf.modelCheap || meta.cheap || '') + '" />' +
      '<input class="input" data-f="modelPro" placeholder="Мастер-модель" autocomplete="off" value="' + esc(conf.modelPro || meta.pro || '') + '" />' +
      '</div>' +
      '<input class="input" data-f="modelRouter" placeholder="Модель-роутер (JSON-пути)" autocomplete="off" value="' + esc(conf.modelRouter || meta.router || '') + '" />' +
      '<div class="row">' +
      '<button class="btn btn--ghost" data-act="activate" type="button">Сделать активным</button>' +
      '<button class="btn btn--ghost" data-act="test" type="button">Проверить</button>' +
      '</div>' +
      '<div class="prov__hint">' + esc(meta.hint) + '</div>' +
      '</div>'
    );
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
    const cfg = AI.getActiveProvider(Object.assign({}, state.settings, {
      ai: Object.assign({}, state.settings.ai, { activeProvider: pid })
    }));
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

/* ---------------- проекты ---------------- */

function renderProjects() {
  const box = $('project-list');
  if (!box) return;

  if (!state.projects.length) {
    box.innerHTML = '<div class="muted">Пока нет профилей. Заполни форму выше и сохрани первый проект.</div>';
    return;
  }

  box.innerHTML = state.projects.map((p) => {
    const active = state.project && state.project.id === p.id;
    return (
      '<div class="proj' + (active ? ' is-active' : '') + '" data-id="' + esc(p.id) + '">' +
      '<div class="proj__body">' +
      '<div class="proj__name">' + esc(p.name || p.repo) + (active ? ' · активен' : '') + '</div>' +
      '<div class="proj__meta">' + esc(p.owner + '/' + p.repo + ' @ ' + (p.branch || 'main')) + '</div>' +
      '</div>' +
      '<div class="proj__actions">' +
      '<button class="proj__btn" data-act="open" type="button" title="Открыть">▶</button>' +
      '<button class="proj__btn" data-act="edit" type="button" title="Изменить">✎</button>' +
      '<button class="proj__btn" data-act="del" type="button" title="Удалить">🗑</button>' +
      '</div>' +
      '</div>'
    );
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

  if (btn.dataset.act === 'open') {
    await activateProject(project);
    return;
  }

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
    const ok = window.confirm('Удалить профиль «' + (project.name || project.repo) + '» и его историю чата?');
    if (!ok) return;
    await db.deleteProject(id);
    state.projects = await db.getProjects();
    if (state.project && state.project.id === id) {
      state.project = null;
      state.gh = null;
      state.messages = [];
      state.memory = { architecture: '', devlog: '' };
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

  if (!owner || !repo || !token) {
    toast('Заполни owner, repo и GitHub PAT', 'err');
    return;
  }

  const saved = await db.saveProject({
    id: id || undefined,
    name: name || owner + '/' + repo,
    owner,
    repo,
    branch,
    token
  });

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

  state.gh = new GitHub({
    token: project.token,
    owner: project.owner,
    repo: project.repo,
    branch: project.branch || 'main'
  });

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

  setStage('Читаю карту проекта…');
  try {
    await ensureMemory();
    renderMemoryStatus();
  } catch (err) {
    toast('GitHub: ' + err.message, 'err');
  } finally {
    setStage(null);
  }

  loadTree().catch(() => {});
}

/* ---------------- память проекта ---------------- */

async function ensureMemory() {
  if (!state.gh) return;
  const mem = await state.gh.getMemoryFiles();

  const toCreate = [];

  if (!mem.architecture) {
    let files = [];
    try {
      files = await state.gh.listCodeFiles(null, state.settings.ui.maxTreeFiles || 400);
    } catch (err) {
      files = [];
    }
    const lines = [ARCH_HEADER];
    if (files.length) {
      files.forEach((p) => lines.push('- ' + p + ' — назначение: не указано'));
    } else {
      lines.push('- (файлы не найдены — заполни карту вручную)');
    }
    lines.push('', '## Связи', '', '- (заполняется по мере работы)');
    toCreate.push({ path: 'ARCHITECTURE.md', content: lines.join('\n') + '\n' });
  }

  if (!mem.devlog) {
    toCreate.push({
      path: 'DEVLOG.md',
      content: DEVLOG_HEADER + '- ' + today() + ' | инициализация памяти проекта | deps: — | status: ok | bugs: —\n'
    });
  }

  if (toCreate.length) {
    await state.gh.commitFiles(toCreate, 'chore(memory): инициализация ARCHITECTURE.md и DEVLOG.md');
    state.memory.architecture = mem.architecture || (toCreate[0] && toCreate[0].path === 'ARCHITECTURE.md' ? toCreate[0].content : '');
    state.memory.devlog = mem.devlog || (toCreate.filter((f) => f.path === 'DEVLOG.md')[0] || {}).content || '';
    state.gh.invalidateTree();
    toast('Созданы служебные файлы памяти проекта', 'ok');
  } else {
    state.memory.architecture = mem.architecture;
    state.memory.devlog = mem.devlog;
  }

  renderMemoryStatus();
}

async function refreshMemory() {
  if (!state.gh) throw new Error('Проект не подключён');
  const mem = await state.gh.getMemoryFiles();
  state.memory.architecture = mem.architecture;
  state.memory.devlog = mem.devlog;
  renderMemoryStatus();
}

function renderMemoryStatus() {
  const box = $('memory-status');
  if (!box) return;
  if (!state.project) {
    box.textContent = 'Проект не подключён';
    return;
  }
  const archSize = (state.memory.architecture || '').length;
  const devSize = (state.memory.devlog || '').length;
  box.innerHTML =
    'ARCHITECTURE.md: ' + (archSize ? fmtNum(archSize) + ' симв.' : 'нет') +
    '<br>DEVLOG.md: ' + (devSize ? fmtNum(devSize) + ' симв.' : 'нет') +
    '<br>' + esc(state.project.owner + '/' + state.project.repo + ' @ ' + (state.project.branch || 'main'));
}

/* ---------------- чат ---------------- */

function pushMessage(message) {
  state.messages.push(message);
  renderMessages();
  saveChat();
}

let chatTimer = null;
function saveChat() {
  if (!state.project) return;
  clearTimeout(chatTimer);
  chatTimer = setTimeout(() => {
    db.saveChat(state.project.id, state.messages);
  }, 350);
}

function renderMessages() {
  const box = $('messages');
  if (!box) return;

  if (!state.project) {
    box.innerHTML = '<div class="empty"><b>GitSmith AI</b><br>Добавь профиль проекта во вкладке «Проекты»: owner, repo, ветку и GitHub PAT.<br>Потом просто опиши задачу здесь.</div>';
    return;
  }

  if (!state.messages.length) {
    box.innerHTML =
      '<div class="empty"><b>' + esc(state.project.name || state.project.repo) + '</b><br>' +
      'Опиши задачу одной фразой — ассистент прочитает карту проекта, выберет файлы, напишет код и покажет предпросмотр перед коммитом.</div>';
    return;
  }

  box.innerHTML = '';
  state.messages.forEach((m, index) => {
    box.appendChild(renderMessage(m, index));
  });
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
  let html = '<div class="msg__text">' + esc(m.content || '') + '</div>';

  if (plan) {
    const files = plan.files_to_update || [];
    if (files.length) {
      html += '<div class="plan"><div class="plan__title">Предпросмотр изменений</div><div class="plan__files">';
      files.forEach((f) => {
        let badge = '<span class="pill">update</span>';
        if (f._isNew) badge = '<span class="pill pill--add">new</span>';
        else if (f._stat) badge = '<span class="pill">+' + f._stat.added + ' −' + f._stat.removed + '</span>';
        html += '<div class="plan__file"><span class="mono">' + esc(f.path) + '</span>' + badge + '</div>';
      });
      if (plan.updated_architecture) {
        html += '<div class="plan__file"><span class="mono">ARCHITECTURE.md</span><span class="pill">карта</span></div>';
      }
      if (plan.new_devlog_entry) {
        html += '<div class="plan__file"><span class="mono">DEVLOG.md</span><span class="pill">+1 запись</span></div>';
      }
      html += '</div>';

      if (plan.status === 'pending') {
        html +=
          '<div class="plan__actions">' +
          '<button class="btn btn--primary" data-act="apply" data-i="' + index + '" type="button">Применить и запушить</button>' +
          '<button class="btn btn--ghost" data-act="reject" data-i="' + index + '" type="button">Отклонить</button>' +
          '</div>';
      } else if (plan.status === 'applied') {
        const shortSha = String(plan.commit || '').slice(0, 7);
        html += '<div class="plan__status ok">Закоммичено ' + esc(shortSha) +
          (plan.commitUrl ? ' · <a href="' + esc(plan.commitUrl) + '" target="_blank" rel="noopener">открыть коммит</a>' : '') +
          '</div>';
      } else if (plan.status === 'rejected') {
        html += '<div class="plan__status">Изменения отклонены — в GitHub ничего не отправлено</div>';
      } else if (plan.status === 'failed') {
        html += '<div class="plan__status err">Ошибка: ' + esc(plan.error || '') + '</div>';
      }
      html += '</div>';
    }
  }

  wrap.innerHTML = html;
  return wrap;
}

function onMessageClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const index = Number(btn.dataset.i);
  if (!Number.isFinite(index)) return;
  const act = btn.dataset.act;
  if (act === 'apply') applyPlan(index);
  if (act === 'reject') rejectPlan(index);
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
  if (!state.memory.architecture) {
    await ensureMemory();
  }
  const architecture = state.memory.architecture || '';
  const devlog = state.memory.devlog || '';

  setStage('Выбираю файлы через модель-роутер…');
  const picked = await AI.pickFilePaths({
    settings: state.settings,
    task,
    architecture,
    signal
  });
  await addUsage(picked.usage);

  const limited = picked.paths.slice(0, state.settings.ui.maxFiles || 3);
  const files = [];
  const maxChars = state.settings.ui.maxFileChars || 14000;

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
      /* файл мог быть переименован/удалён — просто пропускаем */
    }
  }

  return { architecture, devlog, files };
}

async function handleSend() {
  if (state.busy) return;
  const input = $('input');
  const task = input.value.trim();
  if (!task) return;

  if (!state.project) {
    toast('Сначала подключи проект', 'err');
    setTab('projects');
    return;
  }
  if (!state.gh) {
    toast('Нет клиента GitHub — перезайди в проект', 'err');
    return;
  }

  const provider = AI.getActiveProvider(state.settings);
  if (!provider.apiKey) {
    toast('Добавь API-ключ активного провайдера', 'err');
    setTab('settings');
    return;
  }
  if (!provider.model) {
    toast('Не задана модель для режима ' + (provider.mode === 'pro' ? 'Мастер' : 'Эконом'), 'err');
    setTab('settings');
    return;
  }

  input.value = '';
  autoGrow();
  db.saveDraft(state.project.id, '');
  input.focus({ preventScroll: true });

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
      files: ctx.files,
      history: historyForAI(),
      signal: state.abort.signal,
      onDelta: (chunkLength, total) => {
        setStage('Генерирую код… ' + fmtNum(total) + ' симв.');
      }
    });
    await addUsage(generated.usage);

    const plan = generated.plan;
    await enrichPlan(plan, ctx.files);

    if (plan.files_to_update.length || plan.updated_architecture || plan.new_devlog_entry) {
      plan.status = 'pending';
    } else {
      plan.status = 'noop';
    }

    pushMessage({
      role: 'assistant',
      content: plan.summary,
      plan,
      model: generated.model,
      ts: Date.now()
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      pushMessage({ role: 'system', content: 'Генерация остановлена' });
    } else {
      pushMessage({ role: 'error', content: err.message || String(err) });
    }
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
    f.path = String(f.path).replace(/^\/+/, '');
    f.content = String(f.content == null ? '' : f.content);

    if (ctxMap.has(f.path)) {
      const ctx = ctxMap.get(f.path);
      f._stat = diffStat(ctx.content, f.content);
      f._isNew = false;
      f._truncated = !!ctx.truncated;
      continue;
    }

    /* файла не было в контексте — читаем текущую версию, чтобы показать честный diff */
    try {
      const existing = await state.gh.getFile(f.path);
      f._stat = diffStat(existing.content, f.content);
      f._isNew = false;
    } catch (err) {
      if (err && err.code === 'NOT_FOUND') {
        f._isNew = true;
        f._stat = { added: f.content.split('\n').length, removed: 0 };
      } else {
        f._isNew = null;
        f._stat = null;
      }
    }
  }
}

function rejectPlan(index) {
  const msg = state.messages[index];
  if (!msg || !msg.plan || msg.plan.status !== 'pending') return;
  msg.plan.status = 'rejected';
  renderMessages();
  saveChat();
}

async function applyPlan(index) {
  if (state.applying) return;
  const msg = state.messages[index];
  if (!msg || !msg.plan || msg.plan.status !== 'pending') return;
  if (!state.gh) {
    toast('Проект не подключён', 'err');
    return;
  }

  const plan = msg.plan;
  const truncated = plan.files_to_update.filter((f) => f._truncated);
  if (truncated.length) {
    const names = truncated.map((f) => f.path).join(', ');
    const ok = window.confirm('Файл(ы) были обрезаны в контексте: ' + names + '.\nПолная перезапись может удалить код. Продолжить?');
    if (!ok) return;
  }

  state.applying = true;
  setBusy(true);
  state.abort = new AbortController();

  try {
    const entries = plan.files_to_update.map((f) => ({ path: f.path, content: f.content }));

    if (plan.updated_architecture) {
      entries.push({ path: 'ARCHITECTURE.md', content: plan.updated_architecture });
    }

    if (plan.new_devlog_entry) {
      setStage('Обновляю DEVLOG.md…');
      let devlog = state.memory.devlog || '';
      if (!devlog) {
        try {
          devlog = await state.gh.getFileText('DEVLOG.md');
        } catch (err) {
          devlog = '';
        }
      }
      const entry = String(plan.new_devlog_entry).trim();
      const base = (devlog || DEVLOG_HEADER).replace(/\s+$/, '');
      const nextDevlog = base + '\n' + entry + '\n';
      entries.push({ path: 'DEVLOG.md', content: nextDevlog });
      state.memory.devlog = nextDevlog;
    }

    if (plan.updated_architecture) state.memory.architecture = plan.updated_architecture;

    setStage('Отправляю коммит в GitHub…');
    const commitMessage = buildCommitMessage(plan);
    const commit = await state.gh.commitFiles(entries, commitMessage, state.abort.signal);

    plan.status = 'applied';
    plan.commit = commit.sha;
    plan.commitUrl = commit.url;
    toast('Готово: файлов в коммите — ' + entries.length, 'ok');

    if (state.activeTab === 'files') loadTree().catch(() => {});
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

/* ---------------- файлы ---------------- */

async function loadTree() {
  if (!state.gh) return;
  const files = await state.gh.listCodeFiles(null, state.settings.ui.maxTreeFiles || 400);
  state.tree = files;
  renderTree();
}

function renderTree() {
  const box = $('tree-list');
  if (!box) return;

  if (!state.project) {
    box.innerHTML = '<div class="muted" style="padding:12px">Проект не подключён</div>';
    return;
  }

  const filter = state.treeFilter;
  const list = filter ? state.tree.filter((p) => p.toLowerCase().indexOf(filter) >= 0) : state.tree;

  if (!list.length) {
    box.innerHTML = '<div class="muted" style="padding:12px">' + (state.tree.length ? 'Ничего не найдено' : 'Дерево пустое — нажми «Обновить»') + '</div>';
    return;
  }

  box.innerHTML = list.slice(0, 600).map((path) => {
    const base = path.split('/').pop() || path;
    const ext = base.indexOf('.') > 0 ? base.split('.').pop() : 'file';
    return (
      '<button class="tree__item" data-path="' + esc(path) + '" type="button">' +
      '<span class="tree__ext">' + esc(ext.slice(0, 5)) + '</span>' +
      '<span>' + esc(path) + '</span>' +
      '</button>'
    );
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
    if (path === 'ARCHITECTURE.md' || path === 'DEVLOG.md') await refreshMemory();
    if (state.activeTab === 'files') loadTree().catch(() => {});
  } catch (err) {
    toast('Ошибка: ' + err.message, 'err');
  } finally {
    setStage(null);
  }
}

function newFile() {
  if (!state.gh) {
    toast('Проект не подключён', 'err');
    return;
  }
  const path = window.prompt('Путь нового файла (например src/utils.js)');
  if (!path) return;
  const clean = path.trim().replace(/^\/+/, '');
  if (!clean) return;
  state.editingPath = clean;
  $('fv-path').textContent = clean;
  $('fv-content').value = '';
  $('fv-msg').value = 'feat: добавлен ' + clean;
  $('file-viewer').hidden = false;
}

/* ---------------- экспорт / импорт ---------------- */

async function doExport() {
  const password = $('export-password').value;
  try {
    setStage('Готовлю экспорт…');
    const doc = await db.exportAll(password);
    const json = JSON.stringify(doc, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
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
    try {
      doc = JSON.parse(text);
    } catch (err) {
      throw new Error('Это не JSON-файл бэкапа');
    }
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

/* ---------------- service worker ---------------- */

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  try {
    if (window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform()) return;
  } catch (err) {
    return;
  }
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}

/* ---------------- старт ---------------- */

boot().catch((err) => {
  document.body.innerHTML = '<div style="padding:24px;font-family:sans-serif;color:#fff;background:#000;min-height:100vh">' +
    '<h2>GitSmith AI</h2><p style="color:#ff8b96">Ошибка запуска: ' + esc(err && err.message ? err.message : String(err)) + '</p></div>';
});
