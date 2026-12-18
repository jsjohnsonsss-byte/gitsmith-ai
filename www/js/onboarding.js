/* onboarding.js — Мастер старта: 5 шагов с реальной проверкой через API */

import * as db from './db.js';
import * as AI from './ai.js';
import { GitHub } from './github.js';
import { escapeHTML, sleep } from './guard.js';

const RULES_MD = `# .ai-rules.md

Правила работы ИИ-ассистента в этом репозитории. Читать перед любой задачей.

## Обязательно
1. Никогда не удаляй существующие функции, классы, экспорты и обработчики без прямого указания пользователя.
2. Любая правка файла — полный итоговый файл целиком, без заглушек и «...».
3. Перед правкой перечисли в reasoning_plan: какие функции меняешь, что нельзя удалять, какие связи из ARCHITECTURE.md затрагиваются.
4. Не меняй публичные имена и сигнатуры модулей, если задача этого не требует.
5. Обновляй DEVLOG.md одной строкой по шаблону.
6. Обновляй ARCHITECTURE.md, если изменился состав файлов.
7. Стиль: vanilla JS ES6+, никаких внешних библиотек и сборщиков.

## Запрещено
- Приветствия, рассуждения вслух, markdown-обёртки вокруг JSON.
- Сокращение файла («остальное без изменений»).
- Добавление зависимостей без явного согласия пользователя.
`;

const ARCH_HEADER = `# ARCHITECTURE

Карта проекта для AI-ассистента. Обновляется при изменении состава файлов.

## Файлы
`;

const DEVLOG_HEADER = `# DEVLOG

Технический журнал. Формат записи:
- YYYY-MM-DD | что изменено | deps: зависимости | status: ok/fail | bugs: список
`;

const DEFAULT_QUESTIONS = [
  { id: 'kind', question: 'Что делаем?', options: ['Игра', 'Веб-приложение', 'Telegram-бот', 'Утилита', 'API-сервер'] },
  { id: 'stack', question: 'Целевой стек?', options: ['HTML5 Canvas + JS', 'Vanilla JS + DOM', 'Node.js CLI', 'Python'] },
  { id: 'core', question: 'Ключевая механика?', options: ['Движение и столкновения', 'Счёт и уровни', 'Формы и данные', 'Запросы к API', 'Парсинг'] },
  { id: 'platform', question: 'Где запускать?', options: ['Мобильный браузер', 'Десктоп-браузер', 'Android APK', 'Сервер'] }
];

const STEPS = [
  'Подключение ИИ-шлюза',
  'GitHub-репозиторий',
  'Память проекта',
  'Интервью идеи',
  'Первый скелет MVP'
];

function today() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function providerCfg(settings, id) {
  const meta = AI.PROVIDERS[id];
  const conf = (settings.ai.providers && settings.ai.providers[id]) || {};
  return {
    id,
    name: meta.name,
    baseUrl: String(conf.baseUrl || meta.baseUrl || '').trim().replace(/\/+$/, ''),
    apiKey: String(conf.apiKey || '').trim(),
    cheapModel: String(conf.modelCheap || meta.cheap || '').trim(),
    proModel: String(conf.modelPro || meta.pro || '').trim(),
    routerModel: String(conf.modelRouter || meta.router || '').trim(),
    model: String(conf.modelCheap || meta.cheap || '').trim()
  };
}

export class Onboarding {
  constructor(ui) {
    this.ui = ui;
    this.root = null;
    this.step = 1;
    this.busy = false;
    this.check = { ai: null, gh: null, memory: null, questions: [], skeleton: null };
    this.data = { idea: '', answers: {}, projectId: null, owner: '', repo: '', branch: 'main', token: '', provider: 'openrouter', apiKey: '' };
  }

  async open(step) {
    const settings = this.ui.getSettings();
    const ob = settings.onboarding || {};
    this.step = Math.min(5, Math.max(1, step || ob.step || 1));
    this.data.idea = ob.idea || this.data.idea;
    this.data.answers = ob.answers || {};
    this.check.questions = Array.isArray(ob.questions) ? ob.questions : [];

    const project = this.ui.getState().project;
    if (project) {
      this.data.projectId = project.id;
      this.data.owner = project.owner || this.data.owner;
      this.data.repo = project.repo || this.data.repo;
      this.data.branch = project.branch || this.data.branch;
      this.data.token = project.token || this.data.token;
    }
    const active = AI.getActiveProvider(settings);
    this.data.provider = active.id;
    this.data.apiKey = active.apiKey || '';

    if (!this.root) {
      this.root = document.getElementById('wizard-root');
    }
    this.render();
    this.root.hidden = false;
    document.documentElement.style.setProperty('--wiz-open', '1');
  }

  close(skipConfirm) {
    if (!skipConfirm && (this.data.idea || this.data.answers && Object.keys(this.data.answers).length)) {
      // сохраняем прогресс, не спрашиваем — пользователь может вернуться
    }
    if (this.root) this.root.innerHTML = '';
    this.persist();
    if (this.ui.onWizardClosed) this.ui.onWizardClosed();
  }

  persist() {
    const settings = this.ui.getSettings();
    settings.onboarding = {
      done: !!settings.onboarding.done,
      step: this.step,
      idea: this.data.idea || '',
      answers: this.data.answers || {},
      questions: this.check.questions || []
    };
    this.ui.setSettings(settings);
  }

  async rerender() {
    const settings = this.ui.getSettings();
    if (this.data.provider && settings.ai.providers[this.data.provider]) {
      this.data.apiKey = settings.ai.providers[this.data.provider].apiKey || this.data.apiKey;
    }
    this.render();
  }

  render() {
    const dots = STEPS.map((_, i) => {
      const n = i + 1;
      const cls = n < this.step ? 'is-done' : n === this.step ? 'is-now' : '';
      return '<span class="wiz__dot ' + cls + '"></span>';
    }).join('');

    this.root.innerHTML =
      '<div class="wiz"><div class="wiz__backdrop" data-wiz="close"></div>' +
      '<div class="wiz__panel">' +
      '<div class="wiz__head">' +
      '<div class="wiz__head-t"><b>Мастер старта · шаг ' + this.step + ' из 5</b><span>' + escapeHTML(STEPS[this.step - 1]) + '</span></div>' +
      '<button class="icon-btn" data-wiz="close" type="button" aria-label="Закрыть">✕</button>' +
      '</div>' +
      '<div class="wiz__dots">' + dots + '</div>' +
      '<div class="wiz__body" id="wiz-body">' + this.stepHtml() + '</div>' +
      '<div class="wiz__foot">' +
      (this.step > 1 ? '<button class="btn btn--ghost" data-wiz="back" type="button">Назад</button>' : '') +
      (this.step < 5
        ? '<button class="btn btn--primary" data-wiz="next" type="button">Далее</button>'
        : '<button class="btn btn--ghost" data-wiz="close" type="button">Позже</button>') +
      '</div></div></div>';

    this.bind();
  }

  bind() {
    const root = this.root;
    root.querySelectorAll('[data-wiz]').forEach((el) => {
      el.addEventListener('click', (e) => {
        const act = el.getAttribute('data-wiz');
        if (act === 'close') { this.close(); return; }
        if (act === 'back') { this.step = Math.max(1, this.step - 1); this.persist(); this.render(); return; }
        if (act === 'next') this.next();
      });
    });

    const body = root.querySelector('#wiz-body');
    if (body) {
      body.addEventListener('click', (e) => this.onBodyClick(e));
      body.addEventListener('input', (e) => this.onBodyInput(e));
      body.addEventListener('change', (e) => this.onBodyInput(e));
    }
  }

  onBodyInput(e) {
    const t = e.target;
    if (!t || !t.dataset) return;
    const f = t.dataset.f;
    if (!f) return;
    if (f === 'provider') { this.data.provider = t.value; this.check.ai = null; this.render(); return; }
    if (f === 'apiKey') { this.data.apiKey = t.value; this.check.ai = null; return; }
    if (f === 'owner') { this.data.owner = t.value; this.check.gh = null; return; }
    if (f === 'repo') { this.data.repo = t.value; this.check.gh = null; return; }
    if (f === 'branch') { this.data.branch = t.value; this.check.gh = null; return; }
    if (f === 'token') { this.data.token = t.value; this.check.gh = null; return; }
    if (f === 'idea') { this.data.idea = t.value; return; }
    if (f === 'answer') {
      const qid = t.dataset.q;
      const val = t.value;
      this.data.answers[qid] = val;
      this.persist();
      return;
    }
  }

  async onBodyClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;

    if (act === 'test-ai') return this.testAI(btn);
    if (act === 'test-gh') return this.testGH(btn);
    if (act === 'create-repo') return this.createRepo(btn);
    if (act === 'init-memory') return this.initMemory(btn);
    if (act === 'gen-questions') return this.genQuestions(btn);
    if (act === 'gen-skeleton') return this.genSkeleton(btn);
    if (act === 'push-skeleton') return this.pushSkeleton(btn);
    if (act === 'pick') {
      const q = btn.dataset.q;
      const v = btn.dataset.v;
      if (!q) return;
      this.data.answers[q] = this.data.answers[q] === v ? '' : v;
      this.persist();
      this.render();
      return;
    }
  }

  /* ---------- шаг 1 ---------- */

  stepHtml() {
    if (this.step === 1) return this.step1();
    if (this.step === 2) return this.step2();
    if (this.step === 3) return this.step3();
    if (this.step === 4) return this.step4();
    return this.step5();
  }

  step1() {
    const chips = AI.PROVIDER_IDS.map((id) => {
      const meta = AI.PROVIDERS[id];
      return '<button class="opt' + (this.data.provider === id ? ' is-on' : '') + '" type="button" data-act="pick-provider" data-v="' + id + '">' + escapeHTML(meta.name) + '</button>';
    }).join('');

    const meta = AI.PROVIDERS[this.data.provider] || AI.PROVIDERS.openrouter;
    const ok = this.check.ai === true;
    const bad = this.check.ai === false ? this.check.aiError || 'Проверка не удалась' : '';

    return '<h3>Ключ ИИ-шлюза</h3>' +
      '<p>Выбери платформу и вставь ключ. Запросы идут напрямую с телефона, ключ остаётся на устройстве.</p>' +
      '<div>' + chips + '</div>' +
      '<div class="wiz__box"><b>' + escapeHTML(meta.name) + '</b><br>' + escapeHTML(meta.hint) +
      (this.data.provider === 'polza' ? '<br>Ключ: polza.ai → Профиль → API-ключи.' : '') +
      (this.data.provider === 'proxyapi' ? '<br>Ключ: proxyapi.ru → Ключи API.' : '') +
      (this.data.provider === 'openrouter' ? '<br>Ключ: openrouter.ai → Keys → Create Key.' : '') +
      (this.data.provider === 'google' ? '<br>Ключ: aistudio.google.com → Get API key.' : '') +
      '</div>' +
      '<input class="input" type="password" data-f="apiKey" placeholder="API-ключ" autocomplete="off" value="' + escapeHTML(this.data.apiKey) + '" />' +
      '<button class="btn btn--ghost btn--block" type="button" data-act="test-ai">Проверить связь (5 токенов)</button>' +
      (ok ? '<p class="wiz__ok">Связь есть, модель отвечает. Можно идти дальше.</p>' : '') +
      (bad ? '<p class="wiz__bad">' + escapeHTML(bad) + '</p>' : '');
  }

  async testAI(btn) {
    if (this.busy) return;
    const key = String(this.data.apiKey || '').trim();
    if (!key) { this.ui.toast('Вставь API-ключ', 'err'); return; }
    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Проверяю…';
    try {
      const settings = this.ui.getSettings();
      if (!settings.ai.providers[this.data.provider]) settings.ai.providers[this.data.provider] = {};
      settings.ai.providers[this.data.provider].apiKey = key;
      settings.ai.activeProvider = this.data.provider;
      await this.ui.setSettings(settings);
      const cfg = providerCfg(this.ui.getSettings(), this.data.provider);
      await AI.pingProvider(cfg);
      this.check.ai = true;
      this.check.aiError = '';
      this.ui.toast('Провайдер отвечает', 'ok');
    } catch (err) {
      this.check.ai = false;
      this.check.aiError = err.message || String(err);
    } finally {
      this.busy = false;
      this.render();
    }
  }

  /* ---------- шаг 2 ---------- */

  step2() {
    const gh = this.check.gh;
    let status = '';
    if (gh) {
      status = '<div class="wiz__box">' +
        '<div>' + (gh.read ? '<span class="wiz__ok">✔ чтение</span>' : '<span class="wiz__bad">✖ чтение</span>') + '</div>' +
        '<div>' + (gh.write ? '<span class="wiz__ok">✔ запись</span>' : '<span class="wiz__bad">✖ запись</span>') + '</div>' +
        '<div>' + escapeHTML(gh.message || '') + '</div></div>';
    }
    return '<h3>GitHub-репозиторий</h3>' +
      '<p>1. На github.com нажми <b>+ → New repository</b>, задай имя, оставь пустым (без README).</p>' +
      '<p>2. Токен: <b>Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token</b>.</p>' +
      '<div class="wiz__box">' +
      'Repository access → <code>Only select repositories</code> → выбери свой репозиторий<br>' +
      'Permissions → Repository permissions → <code>Contents: Read and write</code><br>' +
      'Для диагностики сборки добавь <code>Actions: Read-only</code><br>' +
      'Срок действия — 90 дней, этого достаточно' +
      '</div>' +
      '<div class="row"><input class="input" data-f="owner" placeholder="owner (логин)" value="' + escapeHTML(this.data.owner) + '" />' +
      '<input class="input" data-f="repo" placeholder="repo" value="' + escapeHTML(this.data.repo) + '" /></div>' +
      '<input class="input" data-f="branch" placeholder="branch" value="' + escapeHTML(this.data.branch || 'main') + '" />' +
      '<input class="input" type="password" data-f="token" placeholder="github_pat_…" autocomplete="off" value="' + escapeHTML(this.data.token) + '" />' +
      '<div class="row">' +
      '<button class="btn btn--ghost" type="button" data-act="test-gh">Проверить доступ</button>' +
      '<button class="btn btn--ghost" type="button" data-act="create-repo">Создать репозиторий</button>' +
      '</div>' + status +
      '<p class="muted">Токен хранится локально и используется только для api.github.com.</p>';
  }

  ghClient() {
    return new GitHub({
      token: String(this.data.token || '').trim(),
      owner: String(this.data.owner || '').trim(),
      repo: String(this.data.repo || '').trim(),
      branch: String(this.data.branch || 'main').trim() || 'main'
    });
  }

  async testGH(btn) {
    if (this.busy) return;
    const gh = this.ghClient();
    if (!gh.configured) { this.ui.toast('Заполни owner, repo и токен', 'err'); return; }
    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Проверяю…';
    try {
      const res = await gh.checkAccess();
      this.check.gh = res;
      if (res.read) {
        const saved = await db.saveProject({
          id: this.data.projectId || undefined,
          name: this.data.owner + '/' + this.data.repo,
          owner: this.data.owner,
          repo: this.data.repo,
          branch: this.data.branch || 'main',
          token: this.data.token
        });
        this.data.projectId = saved.id;
        if (this.ui.onProjectReady) this.ui.onProjectReady(saved);
      }
      this.ui.toast(res.read ? (res.write ? 'Доступ на запись подтверждён' : 'Только чтение') : 'Нет доступа', res.read && res.write ? 'ok' : 'err');
    } catch (err) {
      this.check.gh = { read: false, write: false, message: err.message || String(err) };
    } finally {
      this.busy = false;
      this.render();
    }
  }

  async createRepo(btn) {
    if (this.busy) return;
    const name = String(this.data.repo || '').trim();
    if (!name) { this.ui.toast('Укажи имя будущего репозитория', 'err'); return; }
    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Создаю…';
    try {
      const settings = this.ui.getSettings();
      const gh = this.ghClient();
      await gh.createRepo(name, false);
      this.data.owner = this.data.owner || (await gh.api('/user')).login;
      this.ui.toast('Репозиторий создан', 'ok');
      const res = await gh.checkAccess();
      this.check.gh = res;
      const saved = await db.saveProject({
        id: this.data.projectId || undefined,
        name: this.data.owner + '/' + name,
        owner: this.data.owner,
        repo: name,
        branch: this.data.branch || 'main',
        token: this.data.token
      });
      this.data.projectId = saved.id;
      if (this.ui.onProjectReady) this.ui.onProjectReady(saved);
      void settings;
    } catch (err) {
      this.ui.toast('Не удалось создать: ' + err.message, 'err');
    } finally {
      this.busy = false;
      this.render();
    }
  }

  /* ---------- шаг 3 ---------- */

  step3() {
    const st = this.check.memory;
    let status = '';
    if (st) {
      status = '<div class="wiz__box">' + st.map((x) =>
        '<div>' + (x.ok ? '<span class="wiz__ok">✔</span> ' : '<span class="wiz__bad">✖</span> ') + escapeHTML(x.path) +
        ' <span class="muted">' + escapeHTML(x.note) + '</span></div>').join('') + '</div>';
    }
    return '<h3>Память проекта</h3>' +
      '<p>Создадим в корне репозитория три служебных файла. Они дают модели контекст без чтения всего кода.</p>' +
      '<ul>' +
      '<li><b>ARCHITECTURE.md</b> — карта файлов и связей</li>' +
      '<li><b>DEVLOG.md</b> — журнал изменений</li>' +
      '<li><b>.ai-rules.md</b> — жёсткие правила для нейросети</li>' +
      '</ul>' +
      '<button class="btn btn--primary btn--block" type="button" data-act="init-memory">Инициализировать память</button>' +
      status +
      '<p class="muted">Существующие файлы не перезаписываются — создаются только отсутствующие.</p>';
  }

  async initMemory(btn) {
    if (this.busy) return;
    if (!this.check.gh || !this.check.gh.read) { this.ui.toast('Сначала проверь доступ к GitHub', 'err'); return; }
    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Создаю…';
    const gh = this.ghClient();
    const report = [];
    try {
      const mem = await gh.getMemoryFiles();
      const entries = [];

      if (!mem.architecture) {
        let files = [];
        try { files = await gh.listCodeFiles(null, 300); } catch (e) { files = []; }
        const lines = [ARCH_HEADER];
        if (files.length) files.forEach((p) => lines.push('- ' + p + ' — назначение: не указано'));
        else lines.push('- (файлы не найдены — заполни карту вручную)');
        lines.push('', '## Связи', '', '- (заполняется по мере работы)');
        entries.push({ path: 'ARCHITECTURE.md', content: lines.join('\n') + '\n' });
        report.push({ path: 'ARCHITECTURE.md', ok: true, note: 'создан' });
      } else report.push({ path: 'ARCHITECTURE.md', ok: true, note: 'уже есть' });

      if (!mem.devlog) {
        entries.push({ path: 'DEVLOG.md', content: DEVLOG_HEADER + '- ' + today() + ' | инициализация памяти проекта | deps: — | status: ok | bugs: —\n' });
        report.push({ path: 'DEVLOG.md', ok: true, note: 'создан' });
      } else report.push({ path: 'DEVLOG.md', ok: true, note: 'уже есть' });

      if (!mem.rules) {
        entries.push({ path: '.ai-rules.md', content: RULES_MD });
        report.push({ path: '.ai-rules.md', ok: true, note: 'создан' });
      } else report.push({ path: '.ai-rules.md', ok: true, note: 'уже есть' });

      if (entries.length) {
        await gh.commitFiles(entries, 'chore(memory): инициализация ARCHITECTURE.md, DEVLOG.md, .ai-rules.md');
        gh.invalidateTree();
      }
      this.check.memory = report;
      this.ui.toast(entries.length ? 'Память проекта создана' : 'Всё уже на месте', 'ok');
    } catch (err) {
      this.check.memory = [{ path: 'ошибка', ok: false, note: err.message || String(err) }];
      this.ui.toast('Не удалось: ' + err.message, 'err');
    } finally {
      this.busy = false;
      this.render();
    }
  }

  /* ---------- шаг 4 ---------- */

  step4() {
    const qs = this.check.questions.length ? this.check.questions : [];
    let html = '<h3>Интервью идеи</h3>' +
      '<p>Опиши идею в двух словах, а дальше ответь на короткие вопросы — можно тапать варианты.</p>' +
      '<textarea class="input" data-f="idea" rows="3" placeholder="Например: аркада про танк, который собирает монеты и стреляет по врагам">' + escapeHTML(this.data.idea) + '</textarea>' +
      '<button class="btn btn--ghost btn--block" type="button" data-act="gen-questions">' + (qs.length ? 'Перегенерировать вопросы' : 'Сгенерировать вопросы по идее') + '</button>';

    qs.forEach((q) => {
      html += '<div class="wiz__box"><b>' + escapeHTML(q.question) + '</b><div>';
      (q.options || []).forEach((o) => {
        const on = this.data.answers[q.id] === o ? ' is-on' : '';
        html += '<button class="opt' + on + '" type="button" data-act="pick" data-q="' + escapeHTML(q.id) + '" data-v="' + escapeHTML(o) + '">' + escapeHTML(o) + '</button>';
      });
      html += '</div>' +
        '<input class="input" data-f="answer" data-q="' + escapeHTML(q.id) + '" placeholder="свой вариант" value="' +
        escapeHTML(this.data.answers[q.id] || '') + '" /></div>';
    });

    return html;
  }

  async genQuestions(btn) {
    if (this.busy) return;
    const idea = String(this.data.idea || '').trim();
    if (idea.length < 5) { this.ui.toast('Опиши идею хотя бы одной фразой', 'err'); return; }
    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Думаю…';
    try {
      const settings = this.ui.getSettings();
      const res = await AI.generateInterviewQuestions({ settings, idea });
      this.check.questions = res.questions && res.questions.length ? res.questions : DEFAULT_QUESTIONS;
      this.persist();
      this.ui.toast('Вопросы готовы', 'ok');
    } catch (err) {
      this.check.questions = DEFAULT_QUESTIONS;
      this.ui.toast('Модель недоступна, взял базовые вопросы', 'err');
    } finally {
      this.busy = false;
      this.render();
    }
  }

  /* ---------- шаг 5 ---------- */

  step5() {
    const sk = this.check.skeleton;
    let status = '';
    if (sk) {
      status = '<div class="wiz__box">' +
        '<div><b>' + escapeHTML(sk.summary || '') + '</b></div>' +
        (sk.files || []).map((f) => '<div class="mono">' + escapeHTML(f.path) + ' · ' + f.lines + ' стр.</div>').join('') +
        (sk.pushed ? '<div class="wiz__ok">Коммит создан: ' + escapeHTML(String(sk.commit || '').slice(0, 7)) + '</div>' : '') +
        '</div>';
    }
    return '<h3>Первый скелет MVP</h3>' +
      '<p>Модель спроектирует структуру и напишет минимальный рабочий код по твоим ответам.</p>' +
      '<div class="wiz__box">Идея: ' + escapeHTML(this.data.idea || '—') + '<br>' +
      Object.keys(this.data.answers || {}).filter((k) => this.data.answers[k])
        .map((k) => escapeHTML(k + ': ' + this.data.answers[k])).join('<br>') + '</div>' +
      '<button class="btn btn--ghost btn--block" type="button" data-act="gen-skeleton">Сгенерировать скелет</button>' +
      (sk && !sk.pushed ? '<button class="btn btn--primary btn--block" type="button" data-act="push-skeleton">Запушить первый коммит</button>' : '') +
      (sk && sk.pushed ? '<button class="btn btn--primary btn--block" type="button" data-wiz="close">Готово, открыть чат</button>' : '') +
      status;
  }

  async genSkeleton(btn) {
    if (this.busy) return;
    if (!this.data.projectId) { this.ui.toast('Сначала подключи репозиторий', 'err'); return; }
    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Проектирую…';
    try {
      const settings = this.ui.getSettings();
      const gh = this.ghClient();
      let mem = { architecture: '', rules: '' };
      try { mem = await gh.getMemoryFiles(); } catch (e) { /* пустой репозиторий */ }

      const res = await AI.generateSkeleton({
        settings,
        idea: this.data.idea,
        answers: this.data.answers,
        rules: mem.rules
      });

      await this.addUsage(res.usage);

      const plan = res.plan;
      this.check.skeleton = {
        plan,
        summary: plan.summary,
        files: plan.files_to_update.map((f) => ({ path: f.path, lines: String(f.content || '').split('\n').length, content: f.content })),
        architecture: plan.updated_architecture,
        devlog: plan.new_devlog_entry,
        truncated: plan.truncated,
        pushed: false
      };
      if (plan.truncated) this.ui.toast('Ответ обрезан по лимиту — попробуй ещё раз', 'err');
      else this.ui.toast('Скелет готов, проверь список файлов', 'ok');
    } catch (err) {
      this.ui.toast('Не удалось: ' + err.message, 'err');
    } finally {
      this.busy = false;
      this.render();
    }
  }

  async pushSkeleton(btn) {
    if (this.busy) return;
    const sk = this.check.skeleton;
    if (!sk || !sk.files || !sk.files.length) { this.ui.toast('Сначала сгенерируй скелет', 'err'); return; }
    if (sk.truncated) { this.ui.toast('Ответ был обрезан — перегенерируй скелет', 'err'); return; }
    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Пушу…';
    try {
      const gh = this.ghClient();
      const entries = sk.files.map((f) => ({ path: f.path, content: f.content }));
      if (sk.architecture) entries.push({ path: 'ARCHITECTURE.md', content: sk.architecture });
      if (sk.devlog) {
        let devlog = '';
        try { devlog = await gh.getFileText('DEVLOG.md'); } catch (e) { devlog = DEVLOG_HEADER; }
        entries.push({ path: 'DEVLOG.md', content: String(devlog || DEVLOG_HEADER).replace(/\s+$/, '') + '\n' + sk.devlog + '\n' });
      }
      const commit = await gh.commitFiles(entries, 'feat: скелет MVP (' + entries.length + ' файлов)');
      sk.pushed = true;
      sk.commit = commit.sha;
      gh.invalidateTree();

      const settings = this.ui.getSettings();
      settings.onboarding = Object.assign({}, settings.onboarding, { done: true, step: 5 });
      await this.ui.setSettings(settings);

      this.ui.toast('Первый коммит создан', 'ok');
      if (this.ui.onProjectReady) {
        const projects = this.ui.getState().projects || [];
        const proj = projects.filter((p) => p.id === this.data.projectId)[0];
        if (proj) this.ui.onProjectReady(proj);
      }
      setTimeout(() => this.close(true), 900);
    } catch (err) {
      this.ui.toast('Не удалось запушить: ' + err.message, 'err');
    } finally {
      this.busy = false;
      this.render();
    }
  }

  async next() {
    if (this.busy) return;
    if (this.step === 1 && this.check.ai !== true) { this.ui.toast('Сначала проверь связь с провайдером', 'err'); return; }
    if (this.step === 2 && (!this.check.gh || !this.check.gh.read)) { this.ui.toast('Сначала проверь доступ к репозиторию', 'err'); return; }
    if (this.step === 3 && (!this.check.memory || !this.check.memory.some((x) => x.ok))) { this.ui.toast('Инициализируй память проекта', 'err'); return; }
    if (this.step === 4 && String(this.data.idea || '').trim().length < 5) { this.ui.toast('Опиши идею', 'err'); return; }

    if (this.step === 4 && !this.check.questions.length) this.check.questions = DEFAULT_QUESTIONS;
    this.step = Math.min(5, this.step + 1);
    this.persist();
    this.render();
  }

  async addUsage(usage) {
    if (!usage) return;
    const settings = this.ui.getSettings();
    settings.tokens.session.input += Number(usage.input) || 0;
    settings.tokens.session.output += Number(usage.output) || 0;
    settings.tokens.total.input += Number(usage.input) || 0;
    settings.tokens.total.output += Number(usage.output) || 0;
    await this.ui.setSettings(settings);
  }
}
