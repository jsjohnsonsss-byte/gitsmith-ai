/* app.js — UI, состояние, связка модулей */

import * as db from './db.js';
import * as AI from './ai.js';
import { GitHub } from './github.js';
import { Onboarding } from './onboarding.js';
import { netInfo, isAbortError } from './net.js';

const $ = (id) => document.getElementById(id);

const DEVLOG_HEADER = '# DEVLOG\n\nТехнический журнал. Формат записи:\n- YYYY-MM-DD | что изменено | deps: зависимости | status: ok/fail | bugs: список\n';
const ARCH_HEADER = '# ARCHITECTURE\n\nКарта проекта для AI-ассистента.\n\n## Файлы\n';
const RULES_FALLBACK = '# .ai-rules.md\n\n- Не удаляй существующие функции без прямого указания.\n- Отдавай файлы целиком, без заглушек.\n- Заполняй <plan> перед правкой.\n';

const PAGE_SIZE = 30;

const state = {
  settings: null,
  projects: [],
  project: null,
  gh: null,
  memory: { architecture: '', devlog: '', rules: '' },
  tree: [],
  treeFilter: '',
  attachFilter: '',
  attached: new Map(),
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
let chatTimer = null;
let toastTimer = null;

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
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function toast(text, kind) {
  const box = $('toast');
  box.textContent = String(text || '');
  box.hidden = false;
  box.className = 'toast is-visible' + (kind === 'err' ? ' toast--err' : kind === 'ok' ? ' toast--ok' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    box.classList.remove('is-visible');
    setTimeout(() => { box.hidden = true; }, 240);
  }, 3600);
}

function setStage(text) {
  const box = $('stage');
  if (!text) { box.hidden = true; $('stage-text').textContent = ''; return; }
  $('stage-text').textContent = text;
  box.hidden = false;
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
  copy.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    copyText(shown);
    copy.textContent = 'Скопировано';
    setTimeout(() => { copy.textContent = 'Копировать'; }, 1500);
  });
  sum.appendChild(copy);
  det.appendChild(sum);

  const pre = el('pre', 'cb__pre');
  const codeEl = el('code', null, shown);
  pre.appendChild(codeEl);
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

/* ---------------- токены / оценка ---------------- */

function renderTokens() {
  const t = state.settings.tokens || {};
  const s = t.session || { input: 0, output: 0 };
  const all = t.total || { input: 0, output: 0 };
  $('lbl-tokens').textContent = 'сессия ' + fmtNum(s.input) + '/' + fmtNum(s.output) + ' · всего ' + fmtNum(all.input) + '/' + fmtNum(all.output);

  const box = $('token-stats');
  if (box) {
    box.textContent = '';
    const pairs = [
      ['Сессия вход', s.input], ['Сессия выход', s.output],
      ['Всего вход', all.input], ['Всего выход', all.output]
    ];
    pairs.forEach((p) => {
      const card = el('div', 'stat');
      card.appendChild(el('div', 'stat__k', p[0]));
      card.appendChild(el('div', 'stat__v', fmtNum(p[1])));
      box.appendChild(card);
    });
  }
}

async function addUsage(usage) {
  if (!usage) return;
  const t = state.settings.tokens;
  const inN = Number(usage.input) || 0;
  const outN = Number(usage.output) || 0;
  t.session.input += inN;
  t.session.output += outN;
  t.total.input += inN;
  t.total.output += outN;
  state.settings = await db.saveSettings(state.settings);
  renderTokens();
}

function updateEstimate() {
  const task = $('input') ? $('input').value : '';
  let n = AI.estimateTokens(task);
  n += AI.estimateTokens(state.memory.architecture || '');
  n += AI.estimateTokens((state.memory.rules || '').slice(0, 2500));
  n += AI.estimateTokens((state.memory.devlog || '').slice(-2500));
  state.attached.forEach((v) => { n += AI.estimateTokens(v) + 12; });
  n += 400;
  const box = $('lbl-estimate');
  if (box) box.textContent = '≈ ' + fmtNum(n) + ' ток.';
}

/* ---------------- шапка ---------------- */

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

  const info = netInfo(state.settings);
  const netBox = $('net-status');
  if (netBox) netBox.textContent = info.label + (info.proxy ? '\nпрокси: ' + info.proxy : '');
  if ($('net-proxy')) $('net-proxy').value = (state.settings.net && state.settings.net.proxyUrl) || '';
}

/* ---------------- вкладки ---------------- */

function setTab(name) {
  state.activeTab = name;
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('is-active', s.id === 'screen-' + name));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('is-active', t.dataset.tab === name));
  if (name === 'files' && state.project && !state.tree.length) loadTree().catch((e) => toast(e.message, 'err'));
  if (name === 'settings') { renderProviders(); renderGuardInputs(); renderHeader(); }
  if (name === 'projects') renderProjects();
  if (name === 'chat') updateEstimate();
}

/* ---------------- boot ---------------- */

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
  renderGuardInputs();
  syncViewport();

  wizard = new Onboarding({
    getState: () => state,
    getSettings: () => state.settings,
    setSettings: async (next) => {
      state.settings = await db.saveSettings(next);
      renderHeader();
      renderTokens();
    },
    saveProject: async (project) => {
      const saved = await db.saveProject(project);
      state.projects = await db.getProjects();
      renderProjects();
      return saved;
    },
    activateProjectById: async (id) => {
      const p = state.projects.filter((x) => x.id === id)[0];
      if (p) await activateProject(p, { silent: true });
    },
    addUsage: addUsage,
    toast: toast,
    onClosed: () => { renderMessages(); renderHeader(); updateEstimate(); }
  });

  const lastId = state.settings.ui.activeProjectId;
  const project = state.projects.filter((p) => p.id === lastId)[0] || state.projects[0] || null;
  if (project) await activateProject(project, { silent: true });

  setTab('chat');

  if (!state.projects.length) setTimeout(() => wizard.open(1), 400);
  else if (!state.settings.onboarding.done) setTimeout(() => toast('Мастер старта не завершён — открой его во вкладке «Проекты»'), 700);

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
  window.addEventListener('orientationchange', () => setTimeout(apply, 150));
}

/* ---------------- события ---------------- */

function bindEvents() {
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => setTab(t.dataset.tab)));

  $('btn-menu').addEventListener('click', () => setTab('projects'));
  $('btn-provider').addEventListener('click', openProviderSheet);
  $('btn-sheet-close').addEventListener('click', () => { $('sheet-provider').hidden = true; });
  $('sheet-provider').addEventListener('click', (e) => {
    if (e.target && e.target.dataset && e.target.dataset.close) $('sheet-provider').hidden = true;
  });

  $('btn-mode').addEventListener('click', toggleMode);
  $('btn-send').addEventListener('click', handleSend);
  $('btn-stop').addEventListener('click', () => { if (state.abort) state.abort.abort(); });

  const input = $('input');
  input.addEventListener('input', () => {
    autoGrow();
    updateEstimate();
    if (state.project) db.saveDraft(state.project.id, input.value);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); }
  });

  $('btn-attach').addEventListener('click', openAttachSheet);
  $('btn-files-close').addEventListener('click', closeAttachSheet);
  $('btn-attach-done').addEventListener('click', closeAttachSheet);
  $('btn-attach-clear').addEventListener('click', () => {
    state.attached.clear();
    renderAttachList();
    renderAttachBadge();
    updateEstimate();
  });
  $('sheet-files').addEventListener('click', (e) => {
    if (e.target && e.target.dataset && e.target.dataset.close) closeAttachSheet();
  });
  $('attach-search').addEventListener('input', (e) => {
    state.attachFilter = e.target.value.trim().toLowerCase();
    renderAttachList();
  });

  $('btn-refresh-tree').addEventListener('click', () => {
    if (state.gh) state.gh.invalidateTree();
    loadTree().then(() => toast('Дерево обновлено', 'ok')).catch((e) => toast(e.message, 'err'));
  });
  $('file-search').addEventListener('input', (e) => {
    state.treeFilter = e.target.value.trim().toLowerCase();
    renderTree();
  });
  $('tree-list').addEventListener('click', (e) => {
    const node = e.target.closest('[data-path]');
    if (node) openFile(node.dataset.path);
  });
  $('btn-file-close').addEventListener('click', closeFileViewer);
  $('btn-file-save').addEventListener('click', saveFile);
  $('btn-new-file').addEventListener('click', newFile);

  $('provider-list').addEventListener('input', onProviderInput);
  $('provider-list').addEventListener('click', onProviderClick);
  $('btn-reset-session').addEventListener('click', resetSession);
  $('btn-save-net').addEventListener('click', saveNet);
  $('btn-save-guard').addEventListener('click', saveGuard);
  $('btn-export').addEventListener('click', doExport);
  $('btn-import').addEventListener('click', () => $('import-file').click());
  $('import-file').addEventListener('change', doImport);
  $('btn-memory-refresh').addEventListener('click', () => {
    refreshMemory().then(() => toast('Память перечитана', 'ok')).catch((e) => toast(e.message, 'err'));
  });

  $('project-form').addEventListener('submit', onProjectSubmit);
  $('btn-project-cancel').addEventListener('click', clearProjectForm);
  $('project-list').addEventListener('click', onProjectClick);

  $('btn-start-project').addEventListener('click', () => wizard.open(1));
  $('btn-start-wizard').addEventListener('click', () => wizard.open(state.settings.onboarding.step || 1));

  window.addEventListener('resize', () => window.setTimeout(updateEstimate, 200));
}

function autoGrow() {
  const input = $('input');
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 132) + 'px';
}

/* ---------------- провайдеры ---------------- */

function openProviderSheet() {
  const list = $('sheet-provider-list');
  const active = AI.getActiveProvider(state.settings).id;
  list.textContent = '';

  AI.PROVIDER_IDS.forEach((id) => {
    const meta = AI.PROVIDERS[id];
    const conf = state.settings.ai.providers[id] || {};
    const has = !!String(conf.apiKey || '').trim();
    const b = el('button', 'sheet__item' + (id === active ? ' is-active' : ''));
    b.type = 'button';
    const dot = el('span', 'prov__dot' + (has ? ' is-ok' : ''));
    b.appendChild(dot);
    b.appendChild(el('span', null, meta.name));
    b.appendChild(el('small', null, has ? 'ключ есть' : 'нет ключа'));
    b.addEventListener('click', async () => {
      state.settings.ai.activeProvider = id;
      state.settings = await db.saveSettings(state.settings);
      $('sheet-provider').hidden = true;
      renderHeader();
      renderProviders();
      updateEstimate();
      const p = AI.getActiveProvider(state.settings);
      toast('Провайдер: ' + p.name + ' · ' + (p.model || 'модель не задана'));
    });
    list.appendChild(b);
  });

  $('sheet-provider').hidden = false;
}

function renderProviders() {
  const box = $('provider-list');
  if (!box || !state.settings) return;
  box.textContent = '';
  const active = AI.getActiveProvider(state.settings).id;

  AI.PROVIDER_IDS.forEach((id) => {
    const meta = AI.PROVIDERS[id];
    const conf = state.settings.ai.providers[id] || {};
    const has = !!String(conf.apiKey || '').trim();
    const card = el('div', 'prov');
    card.dataset.pid = id;

    const head = el('div', 'prov__head');
    head.appendChild(el('span', 'prov__dot' + (has ? ' is-ok' : '')));
    head.appendChild(el('span', 'prov__name', meta.name));
    if (id === active) head.appendChild(el('span', 'pill', 'активен'));
    card.appendChild(head);

    const fields = [
      ['apiKey', 'API key', conf.apiKey || '', 'password'],
      ['baseUrl', 'Base URL', conf.baseUrl || meta.baseUrl || '', 'text'],
      ['modelCheap', 'Эконом-модель', conf.modelCheap || meta.cheap || '', 'text'],
      ['modelPro', 'Мастер-модель', conf.modelPro || meta.pro || '', 'text'],
      ['modelRouter', 'Модель-роутер', conf.modelRouter || meta.router || '', 'text']
    ];

    fields.forEach((f) => {
      const inp = el('input', 'input');
      inp.type = f[3];
      inp.placeholder = f[1];
      inp.value = f[2];
      inp.dataset.f = f[0];
      inp.autocomplete = 'off';
      card.appendChild(inp);
    });

    const row = el('div', 'row');
    row.appendChild(btn('Сделать активным', 'btn btn--ghost', async (e) => {
      state.settings.ai.activeProvider = id;
      state.settings = await db.saveSettings(state.settings);
      renderProviders();
      renderHeader();
      updateEstimate();
      toast('Активный провайдер: ' + meta.name, 'ok');
      void e;
    }));
    row.appendChild(btn('Проверить', 'btn btn--ghost', async (e) => {
      const target = e.currentTarget;
      target.disabled = true;
      setStage('Проверяю ' + meta.name + '…');
      try {
        const tmp = JSON.parse(JSON.stringify(state.settings));
        tmp.ai.activeProvider = id;
        const cfg = AI.getActiveProvider(tmp);
        const ping = await AI.pingProvider(cfg);
        await addUsage(ping.usage);
        toast('Провайдер отвечает: ' + meta.name, 'ok');
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        target.disabled = false;
        setStage(null);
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
  const pid = card.dataset.pid;
  const field = input.dataset.f;
  if (!state.settings.ai.providers[pid]) state.settings.ai.providers[pid] = {};
  state.settings.ai.providers[pid][field] = input.value;
  if (field === 'apiKey') {
    const dot = card.querySelector('.prov__dot');
    if (dot) dot.classList.toggle('is-ok', !!input.value.trim());
  }
  clearTimeout(state._settingsTimer);
  state._settingsTimer = setTimeout(async () => {
    state.settings = await db.saveSettings(state.settings);
    renderHeader();
    updateEstimate();
  }, 500);
}

function onProviderClick(e) {
  void e;
}

async function toggleMode() {
  state.settings.ai.mode = state.settings.ai.mode === 'pro' ? 'cheap' : 'pro';
  state.settings = await db.saveSettings(state.settings);
  renderHeader();
  updateEstimate();
  const p = AI.getActiveProvider(state.settings);
  toast((p.mode === 'pro' ? 'Мастер' : 'Эконом') + ' · ' + p.model);
}

async function resetSession() {
  state.settings.tokens.session = { input: 0, output: 0 };
  state.settings = await db.saveSettings(state.settings);
  renderTokens();
  toast('Счётчик сессии обнулён', 'ok');
}

async function saveNet() {
  state.settings.net.proxyUrl = String($('net-proxy').value || '').trim();
  state.settings = await db.saveSettings(state.settings);
  renderHeader();
  toast('Сетевые настройки сохранены', 'ok');
}

function renderGuardInputs() {
  const g = state.settings.guard;
  $('guard-diff').value = String(g.diffPercent);
  $('guard-timeout').value = String(Math.round(g.timeoutMs / 1000));
  $('guard-retries').value = String(g.retries);
  $('guard-autodiag').checked = !!g.autoDiagnose;
}

async function saveGuard() {
  const diff = Math.max(10, Math.min(90, Number($('guard-diff').value) || 30));
  const timeout = Math.max(30, Math.min(300, Number($('guard-timeout').value) || 180)) * 1000;
  const retries = Math.max(0, Math.min(5, Number($('guard-retries').value) || 0));
  state.settings.guard = {
    diffPercent: diff,
    timeoutMs: timeout,
    retries: retries,
    autoDiagnose: !!$('guard-autodiag').checked
  };
  state.settings = await db.saveSettings(state.settings);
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

  state.projects.forEach((p) => {
    const isActive = state.project && state.project.id === p.id;
    const row = el('div', 'proj' + (isActive ? ' is-active' : ''));
    row.dataset.id = p.id;

    const body = el('div', 'proj__body');
    body.appendChild(el('div', 'proj__name', (p.name || p.repo) + (isActive ? ' · активен' : '')));
    body.appendChild(el('div', 'proj__meta', p.owner + '/' + p.repo + ' @ ' + (p.branch || 'main')));
    row.appendChild(body);

    const actions = el('div', 'proj__actions');
    actions.appendChild(btn('▶', 'proj__btn', () => activateProject(p)));
    actions.appendChild(btn('✎', 'proj__btn', () => fillProjectForm(p)));
    actions.appendChild(btn('🗑', 'proj__btn', () => removeProject(p)));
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
  $('screen-projects').querySelector('.scroll').scrollTop = 0;
}

async function removeProject(p) {
  if (!window.confirm('Удалить профиль «' + (p.name || p.repo) + '» и его историю?')) return;
  await db.deleteProject(p.id);
  state.projects = await db.getProjects();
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

function onProjectClick(e) {
  void e;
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

  const saved = await db.saveProject({
    id: id || undefined,
    name: name || owner + '/' + repo,
    owner: owner,
    repo: repo,
    branch: branch,
    token: token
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
  const o = opts || {};
  state.project = project;
  state.settings.ui.activeProjectId = project.id;
  state.settings = await db.saveSettings(state.settings);

  state.gh = new GitHub({
    token: project.token,
    owner: project.owner,
    repo: project.repo,
    branch: project.branch || 'main',
    proxy: (state.settings.net && state.settings.net.proxyUrl) || ''
  });

  state.messages = await db.getChat(project.id);
  state.visibleCount = PAGE_SIZE;
  state.tree = [];
  state.treeFilter = '';
  state.attached.clear();
  $('file-search').value = '';
  closeFileViewer();
  renderAttachBadge();

  const draft = await db.getDraft(project.id);
  $('input').value = draft || '';
  autoGrow();

  renderHeader();
  renderProjects();
  renderMessages();
  renderMemoryStatus();
  if (!o.silent) setTab('chat');

  setStage('Читаю память проекта…');
  try {
    await ensureMemory();
    renderMemoryStatus();
  } catch (err) {
    toast('GitHub: ' + err.message, 'err');
  } finally {
    setStage(null);
  }

  updateEstimate();
  loadTree().catch(() => {});
}

/* ---------------- память ---------------- */

async function ensureMemory() {
  if (!state.gh) return;
  const mem = await state.gh.getMemoryFiles();
  const entries = [];
  const created = [];

  if (!mem.architecture) {
    let files = [];
    try { files = await state.gh.listCodeFiles(null, state.settings.ui.maxTreeFiles || 400); } catch (e) { files = []; }
    const lines = [ARCH_HEADER];
    if (files.length) files.forEach((p) => lines.push('- ' + p + ' — назначение: не указано'));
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
    state.memory = { architecture: mem.architecture, devlog: mem.devlog, rules: mem.rules };
  }
}

async function refreshMemory() {
  if (!state.gh) throw new Error('Проект не подключён');
  const mem = await state.gh.getMemoryFiles();
  state.memory = { architecture: mem.architecture || '', devlog: mem.devlog || '', rules: mem.rules || '' };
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

function openAttachSheet() {
  if (!state.project) { toast('Сначала подключи проект', 'err'); return; }
  $('sheet-files').hidden = false;
  renderAttachList();
  if (!state.tree.length) loadTree().then(renderAttachList).catch(() => {});
}

function closeAttachSheet() {
  $('sheet-files').hidden = true;
  renderAttachBadge();
  updateEstimate();
}

function renderAttachBadge() {
  const badge = $('lbl-attach-count');
  if (!badge) return;
  const n = state.attached.size;
  badge.textContent = String(n);
  badge.hidden = n === 0;
}

function renderAttachList() {
  const box = $('attach-list');
  if (!box) return;
  box.textContent = '';

  const filter = state.attachFilter;
  const list = filter ? state.tree.filter((p) => p.toLowerCase().indexOf(filter) >= 0) : state.tree;

  if (!list.length) {
    box.appendChild(el('div', 'muted', state.tree.length ? 'Ничего не найдено' : 'Дерево пустое — обнови вкладку «Файлы»'));
    return;
  }

  const max = state.settings.ui.attachMax || 4;

  list.slice(0, 400).forEach((path) => {
    const row = el('label', 'attach-row');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.attached.has(path);
    cb.addEventListener('change', async () => {
      if (cb.checked) {
        if (state.attached.size >= max) {
          toast('Максимум ' + max + ' файлов вручную', 'err');
          cb.checked = false;
          return;
        }
        try {
          const file = await state.gh.getFile(path);
          const limitChars = (state.settings.ui.maxFileChars || 14000) * 2;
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
    if (state.attached.has(path)) row.appendChild(el('small', null, fmtNum(state.attached.get(path).length) + ' симв.'));
    box.appendChild(row);
  });
}

/* ---------------- чат ---------------- */

function pushMessage(message) {
  state.messages.push(message);
  state.visibleCount = Math.max(PAGE_SIZE, state.visibleCount + 1);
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
  box.textContent = '';

  if (!state.project) {
    const empty = el('div', 'empty');
    empty.appendChild(el('b', null, 'GitSmith AI'));
    empty.appendChild(el('div', null, 'Подключи проект — мастер проведёт по шагам и проверит каждый через API.'));
    empty.appendChild(btn('Начать проект', 'btn btn--primary btn--block', () => wizard.open(1)));
    box.appendChild(empty);
    return;
  }

  if (!state.messages.length) {
    const empty = el('div', 'empty');
    empty.appendChild(el('b', null, state.project.name || state.project.repo));
    empty.appendChild(el('div', null, 'Опиши задачу одной фразой: ассистент прочитает карту, выберет файлы, напишет код и покажет предпросмотр.'));
    empty.appendChild(btn('Мастер старта', 'btn btn--ghost btn--block', () => wizard.open(state.settings.onboarding.step || 1)));
    box.appendChild(empty);
    return;
  }

  const total = state.messages.length;
  const from = Math.max(0, total - state.visibleCount);
  const frag = document.createDocumentFragment();

  if (from > 0) {
    const more = el('button', 'load-more', 'Загрузить ранние (' + from + ')');
    more.type = 'button';
    more.addEventListener('click', () => {
      const prevH = box.scrollHeight;
      state.visibleCount += 25;
      renderMessages();
      box.scrollTop = box.scrollHeight - prevH;
    });
    frag.appendChild(more);
  }

  for (let i = from; i < total; i++) frag.appendChild(buildMessageNode(state.messages[i], i));
  box.appendChild(frag);
  scrollBottom();
}

function buildMessageNode(m, index) {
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
    plan.reasoning_plan.forEach((p) => ul.appendChild(el('li', null, p)));
    det.appendChild(ul);
    wrap.appendChild(det);
  }

  const files = plan.files || [];
  const hasSomething = files.length || plan.updated_architecture || plan.new_devlog_entry;
  if (!hasSomething && !plan.truncated) return wrap;

  const card = el('div', 'plan');
  card.appendChild(el('div', 'plan__title', 'Предпросмотр изменений'));

  const filesBox = el('div', 'plan__files');
  files.forEach((f) => {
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
    actions.appendChild(btn('Перегенерировать', 'btn btn--primary', () => regenPlan(index)));
    actions.appendChild(btn('Отклонить', 'btn btn--ghost', () => rejectPlan(index)));
    card.appendChild(actions);
    wrap.appendChild(card);
    return wrap;
  }

  if (plan.status === 'guard') {
    card.appendChild(el('div', 'plan__status warn',
      'Diff Guard: объём кода уменьшается на ' + plan.guard.aggPct + '% (' +
      fmtNum(plan.guard.totalOld) + ' → ' + fmtNum(plan.guard.totalNew) + ' симв.).\n' +
      'Это может быть рефакторинг с разбиением на модули. Подтверди или попроси полный код.'));
    actions.appendChild(btn('Подтвердить сокращение', 'btn btn--primary', () => applyPlan(index, true)));
    actions.appendChild(btn('Вернуть полный код', 'btn btn--ghost', () => regenPlan(index, true)));
    actions.appendChild(btn('Отклонить', 'btn btn--danger', () => rejectPlan(index)));
    card.appendChild(actions);
    wrap.appendChild(card);
    return wrap;
  }

  if (plan.status === 'pending') {
    actions.appendChild(btn('Применить и запушить', 'btn btn--primary', () => applyPlan(index, false)));
    actions.appendChild(btn('Отклонить', 'btn btn--ghost', () => rejectPlan(index)));
    card.appendChild(actions);
    wrap.appendChild(card);
    return wrap;
  }

  if (plan.status === 'applied' || plan.status === 'rolledback') {
    const sha = String(plan.commit || '').slice(0, 7);
    const statusText = plan.status === 'applied'
      ? 'Закоммичено ' + sha + ' · режим: ' + (plan.commitMode || 'trees')
      : 'Откачено (было ' + sha + ')';
    card.appendChild(el('div', 'plan__status ok', statusText));

    if (plan.commitUrl) {
      const line = el('div', 'plan__status');
      const a = el('a', null, 'открыть коммит на GitHub');
      a.href = plan.commitUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      line.appendChild(a);
      if (plan.rollbackUrl) {
        line.appendChild(document.createTextNode(' · '));
        const b = el('a', null, 'коммит отката');
        b.href = plan.rollbackUrl;
        b.target = '_blank';
        b.rel = 'noopener noreferrer';
        line.appendChild(b);
      }
      card.appendChild(line);
    }

    if (plan.status === 'applied') {
      const row2 = el('div', 'plan__actions');
      if (plan.snapshotId) row2.appendChild(btn('Откатить это изменение', 'btn btn--ghost', () => rollbackPlan(index)));
      row2.appendChild(btn('Проверить сборку', 'btn btn--ghost', () => diagnosePlan(index, true)));
      card.appendChild(row2);
    }

    const d = plan.diagnostics;
    if (d) {
      if (d.conclusion === 'failure') {
        card.appendChild(el('div', 'plan__status err', 'Сборка упала: ' + (d.name || 'workflow') + (d.source ? ' (источник: ' + d.source + ')' : '')));
        const row3 = el('div', 'plan__actions');
        row3.appendChild(btn('Исправить ошибку сборки', 'btn btn--primary', () => fixBuild(index)));
        card.appendChild(row3);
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

/* ---------------- guard ---------------- */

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
  return { added: added, removed: removed };
}

function computeGuard(files, oldMap, task) {
  const threshold = (state.settings.guard && state.settings.guard.diffPercent) || 30;
  const refactorIntent = /(удали|удалить|сократ|убрать|рефактор|перепиши|очист|минимиз|разбей|раздели|вынеси|remove|delete|shrink|rewrite|refactor|clean|minify|split|extract)/i.test(String(task || ''));

  let totalOld = 0;
  let totalNew = 0;
  const perFile = [];

  files.forEach((f) => {
    const oldText = oldMap.has(f.path) ? oldMap.get(f.path) : null;
    if (oldText == null) {
      perFile.push({ path: f.path, oldLen: 0, newLen: f.content.length, removedPct: 0 });
      return;
    }
    const oldLen = oldText.length;
    const newLen = f.content.length;
    totalOld += oldLen;
    totalNew += newLen;
    perFile.push({
      path: f.path,
      oldLen: oldLen,
      newLen: newLen,
      removedPct: oldLen ? Math.round((1 - newLen / oldLen) * 100) : 0
    });
  });

  const aggPct = totalOld ? Math.round((1 - totalNew / totalOld) * 100) : 0;
  const blocked = !refactorIntent && totalOld > 0 && aggPct >= threshold;

  return {
    totalOld: totalOld,
    totalNew: totalNew,
    aggPct: aggPct,
    blocked: blocked,
    refactorIntent: refactorIntent,
    perFile: perFile
  };
}

/* ---------------- генерация ---------------- */

function historyForAI() {
  const list = [];
  state.messages.forEach((m) => {
    if (m.role === 'user' && m.content) list.push({ role: 'user', content: String(m.content).slice(0, 1200) });
    if (m.role === 'assistant' && m.content) list.push({ role: 'assistant', content: String(m.content).slice(0, 800) });
  });
  return list.slice(-6);
}

async function buildContext(task, signal) {
  if (!state.gh) throw new Error('Проект не подключён');

  setStage('Читаю карту проекта…');
  if (!state.memory.architecture) await ensureMemory();

  setStage('Выбираю файлы через модель-роутер…');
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
  state.attached.forEach((v, k) => paths.push(k));
  pickedPaths.slice(0, state.settings.ui.maxFiles || 3).forEach((p) => {
   
