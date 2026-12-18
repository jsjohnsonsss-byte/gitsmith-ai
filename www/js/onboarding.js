/* onboarding.js — Мастер старта: 5 шагов с реальной проверкой действий через API */

import * as AI from './ai.js';
import { GitHub } from './github.js';

const RULES_MD = '# .ai-rules.md\n\n' +
  'Правила работы ИИ-ассистента в этом репозитории. Читать перед любой задачей.\n\n' +
  '## Обязательно\n' +
  '1. Никогда не удаляй существующие функции, классы, экспорты и обработчики без прямого указания пользователя.\n' +
  '2. Любая правка файла — полный итоговый файл целиком, без заглушек и «...».\n' +
  '3. Перед правкой заполни <plan>: что меняешь, что нельзя удалять, какие связи затрагиваются.\n' +
  '4. Не меняй публичные имена и сигнатуры модулей без необходимости.\n' +
  '5. DEVLOG.md — одна строка на коммит по шаблону.\n' +
  '6. ARCHITECTURE.md обновляй при изменении состава файлов.\n' +
  '7. Стиль: vanilla JS ES6+, без внешних библиотек и сборщиков.\n\n' +
  '## Запрещено\n' +
  '- Приветствия и рассуждения вне XML-тегов.\n' +
  '- Сокращение файла («остальное без изменений»).\n' +
  '- Новые зависимости без согласия пользователя.\n';

const ARCH_HEADER = '# ARCHITECTURE\n\nКарта проекта для AI-ассистента. Обновляется при изменении состава файлов.\n\n## Файлы\n';
const DEVLOG_HEADER = '# DEVLOG\n\nТехнический журнал. Формат записи:\n- YYYY-MM-DD | что изменено | deps: зависимости | status: ok/fail | bugs: список\n';

const DEFAULT_QUESTIONS = [
  { id: 'kind', question: 'Что делаем?', options: ['Игра', 'Веб-приложение', 'Telegram-бот', 'Утилита', 'API-сервер'] },
  { id: 'stack', question: 'Целевой стек?', options: ['HTML5 Canvas + JS', 'Vanilla JS + DOM', 'Node.js CLI', 'Python'] },
  { id: 'core', question: 'Ключевая механика?', options: ['Движение и столкновения', 'Счёт и уровни', 'Формы и данные', 'Запросы к API'] },
  { id: 'platform', question: 'Где запускать?', options: ['Мобильный браузер', 'Десктоп-браузер', 'Android APK', 'Сервер'] }
];

const STEPS = ['Ключ ИИ-шлюза', 'GitHub-репозиторий', 'Память проекта', 'Интервью идеи', 'Первый скелет MVP'];

const URL_PRESETS = [
  { label: 'Polza AI', baseUrl: 'https://api.polza.ai/api/v1', cheap: 'deepseek/deepseek-chat', pro: 'anthropic/claude-sonnet-4.5' },
  { label: 'ProxyAPI', baseUrl: 'https://api.proxyapi.ru/openai/v1', cheap: 'gpt-4o-mini', pro: 'gpt-4.1' },
  { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', cheap: 'deepseek/deepseek-chat', pro: 'anthropic/claude-sonnet-4.5' },
  { label: 'Google AI Studio', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', cheap: 'gemini-2.5-flash', pro: 'gemini-2.5-pro' },
  { label: 'AITUNNEL', baseUrl: 'https://api.aitunnel.ru/v1', cheap: 'deepseek/deepseek-chat', pro: 'anthropic/claude-sonnet-4.5' }
];

function today() {
  const d = new Date();
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
}

export class Onboarding {
  constructor(ui) {
    this.ui = ui;
    this.root = null;
    this.step = 1;
    this.busy = false;
    this.check = {
      ai: null, aiError: '', gh: null, memory: null,
      questions: [], skeleton: null
    };
    this.data = {
      provider: 'openrouter', apiKey: '',
      baseUrl: null, modelCheap: '', modelPro: '', modelRouter: '',
      owner: '', repo: '', branch: 'main', token: '', projectId: null,
      idea: '', answers: {}
    };
  }

  open(step) {
    const settings = this.ui.getSettings();
    if (!settings) return;
    const ob = settings.onboarding || {};
    this.step = Math.min(5, Math.max(1, Number(step) || Number(ob.step) || 1));
    this.data.idea = ob.idea || '';
    this.data.answers = ob.answers && typeof ob.answers === 'object' ? ob.answers : {};
    if (Array.isArray(ob.questions) && ob.questions.length) this.check.questions = ob.questions;

    const project = this.ui.getState().project;
    if (project) {
      this.data.projectId = project.id;
      this.data.owner = project.owner || '';
      this.data.repo = project.repo || '';
      this.data.branch = project.branch || 'main';
      this.data.token = project.token || '';
    }

    const active = AI.getActiveProvider(settings);
    if (!this.data.apiKey) {
      this.data.provider = active.id;
      this.data.apiKey = active.apiKey;
    }

    this.root = document.getElementById('wizard-root');
    if (!this.root) return;
    this.render();
  }

  close() {
    this.persist();
    if (this.root) this.root.textContent = '';
    if (this.ui.onClosed) this.ui.onClosed();
  }

  persist() {
    const settings = this.ui.getSettings();
    if (!settings) return;
    settings.onboarding = {
      done: !!settings.onboarding.done,
      step: this.step,
      idea: this.data.idea || '',
      answers: this.data.answers || {},
      questions: this.check.questions || []
    };
    this.ui.setSettings(settings);
  }

  /* ---------------- рендер ---------------- */

  render() {
    if (!this.root) return;

    const wrap = el('div', 'wiz');
    const backdrop = el('div', 'wiz__backdrop');
    backdrop.addEventListener('click', () => this.close());
    wrap.appendChild(backdrop);

    const panel = el('div', 'wiz__panel');

    const head = el('div', 'wiz__head');
    const headText = el('div', 'wiz__head-t');
    headText.appendChild(el('b', null, 'Мастер старта · шаг ' + this.step + ' из 5'));
    headText.appendChild(el('span', null, STEPS[this.step - 1]));
    head.appendChild(headText);
    const btnClose = el('button', 'icon-btn', '✕');
    btnClose.type = 'button';
    btnClose.addEventListener('click', () => this.close());
    head.appendChild(btnClose);
    panel.appendChild(head);

    const dots = el('div', 'wiz__dots');
    for (let i = 1; i <= 5; i++) {
      dots.appendChild(el('span', 'wiz__dot' + (i < this.step ? ' is-done' : i === this.step ? ' is-now' : '')));
    }
    panel.appendChild(dots);

    const body = el('div', 'wiz__body');
    this.renderStep(body);
    panel.appendChild(body);

    const foot = el('div', 'wiz__foot');
    if (this.step > 1) {
      const back = el('button', 'btn btn--ghost', 'Назад');
      back.type = 'button';
      back.addEventListener('click', () => { this.step -= 1; this.persist(); this.render(); });
      foot.appendChild(back);
    }
    if (this.step < 5) {
      const next = el('button', 'btn btn--primary', 'Далее');
      next.type = 'button';
      next.addEventListener('click', () => this.next());
      foot.appendChild(next);
    } else {
      const close = el('button', 'btn btn--primary', 'Открыть чат');
      close.type = 'button';
      close.addEventListener('click', () => this.close());
      foot.appendChild(close);
    }
    panel.appendChild(foot);

    wrap.appendChild(panel);
    this.root.textContent = '';
    this.root.appendChild(wrap);
  }

  renderStep(box) {
    if (this.step === 1) this.step1(box);
    else if (this.step === 2) this.step2(box);
    else if (this.step === 3) this.step3(box);
    else if (this.step === 4) this.step4(box);
    else this.step5(box);
  }

  /* ---------------- шаг 1 ---------------- */

  step1(box) {
    box.appendChild(el('h3', null, 'Ключ ИИ-шлюза'));

    const chips = el('div');
    AI.PROVIDER_IDS.forEach((id) => {
      const b = el('button', 'opt' + (this.data.provider === id ? ' is-on' : ''), AI.PROVIDERS[id].name);
      b.type = 'button';
      b.addEventListener('click', () => {
        this.data.provider = id;
        this.data.apiKey = '';
        this.data.baseUrl = null;
        this.data.modelCheap = '';
        this.data.modelPro = '';
        this.check.ai = null;
        this.check.aiError = '';
        this.render();
      });
      chips.appendChild(b);
    });
    box.appendChild(chips);

    const meta = AI.PROVIDERS[this.data.provider] || AI.PROVIDERS.openrouter;
    const settings = this.ui.getSettings();
    const conf = (settings && settings.ai && settings.ai.providers && settings.ai.providers[this.data.provider]) || {};

    box.appendChild(el('div', 'wiz__box',
      meta.hint + '\n\nBase URL: ' + (meta.baseUrl || 'укажи вручную ниже') +
      '\nЭконом: ' + (meta.cheap || '—') +
      '\nМастер: ' + (meta.pro || '—')));

    const presets = el('div');
    URL_PRESETS.forEach((p) => {
      const b = el('button', 'opt', p.label);
      b.type = 'button';
      b.addEventListener('click', () => {
        this.data.baseUrl = p.baseUrl;
        this.data.modelCheap = p.cheap;
        this.data.modelPro = p.pro;
        this.check.ai = null;
        this.check.aiError = '';
        this.render();
      });
      presets.appendChild(b);
    });
    box.appendChild(el('p', 'muted', 'Быстрый выбор адреса:'));
    box.appendChild(presets);

    const input = el('input', 'input');
    input.type = 'password';
    input.placeholder = 'API-ключ провайдера';
    input.autocomplete = 'off';
    input.value = this.data.apiKey || '';
    input.addEventListener('input', () => {
      this.data.apiKey = input.value;
      this.check.ai = null;
      this.check.aiError = '';
    });
    box.appendChild(input);

    /* Base URL — редактируется всегда, включая Custom URL */
    const url = el('input', 'input');
    url.type = 'text';
    url.inputMode = 'url';
    url.spellcheck = false;
    url.setAttribute('autocapitalize', 'off');
    url.setAttribute('enterkeyhint', 'done');
    url.placeholder = 'Base URL, например https://api.aitunnel.ru/v1';
    url.value = (this.data.baseUrl !== null && this.data.baseUrl !== undefined)
      ? this.data.baseUrl
      : (conf.baseUrl || meta.baseUrl || '');
    url.addEventListener('input', () => {
      this.data.baseUrl = url.value.trim();
      this.check.ai = null;
      this.check.aiError = '';
    });
    box.appendChild(url);

    const cheap = el('input', 'input');
    cheap.placeholder = 'Модель Эконом (напр. deepseek/deepseek-chat)';
    cheap.autocomplete = 'off';
    cheap.value = this.data.modelCheap || conf.modelCheap || meta.cheap || '';
    cheap.addEventListener('input', () => {
      this.data.modelCheap = cheap.value.trim();
      this.check.ai = null;
    });
    box.appendChild(cheap);

    const pro = el('input', 'input');
    pro.placeholder = 'Модель Мастер (напр. anthropic/claude-sonnet-4.5)';
    pro.autocomplete = 'off';
    pro.value = this.data.modelPro || conf.modelPro || meta.pro || '';
    pro.addEventListener('input', () => {
      this.data.modelPro = pro.value.trim();
      this.check.ai = null;
    });
    box.appendChild(pro);

    const test = el('button', 'btn btn--ghost btn--block', 'Проверить связь (1 микро-запрос)');
    test.type = 'button';
    test.addEventListener('click', () => this.testAI(test));
    box.appendChild(test);

    if (this.check.ai === true) box.appendChild(el('p', 'wiz__ok', 'Связь есть, модель ответила. Можно идти дальше.'));
    if (this.check.ai === false) box.appendChild(el('p', 'wiz__bad', this.check.aiError || 'Проверка не удалась'));

    box.appendChild(el('p', 'muted', 'Base URL и модели можно править вручную для любого шлюза. Ключ хранится только на устройстве.'));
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
      const conf = settings.ai.providers[this.data.provider];

      conf.apiKey = key;
      if (this.data.baseUrl) conf.baseUrl = this.data.baseUrl;
      if (this.data.modelCheap) conf.modelCheap = this.data.modelCheap;
      if (this.data.modelPro) conf.modelPro = this.data.modelPro;
      if (conf.modelCheap && !conf.modelPro) conf.modelPro = conf.modelCheap;
      if (conf.modelPro && !conf.modelCheap) conf.modelCheap = conf.modelPro;

      settings.ai.activeProvider = this.data.provider;
      AI.applyPresets(settings);
      await this.ui.setSettings(settings);

      const cfg = AI.getActiveProvider(this.ui.getSettings());
      if (!cfg.baseUrl) throw new Error('Укажи Base URL — для Custom URL он обязателен');
      if (!cfg.cheapModel && !cfg.proModel) throw new Error('Укажи хотя бы одну модель');

      const ping = await AI.pingProvider(cfg);
      if (this.ui.addUsage) this.ui.addUsage(ping.usage);
      this.check.ai = true;
      this.check.aiError = '';
      this.ui.toast('Провайдер отвечает', 'ok');
    } catch (err) {
      this.check.ai = false;
      this.check.aiError = err.message || String(err);
      this.ui.toast('Проверка не удалась', 'err');
    } finally {
      this.busy = false;
      this.render();
    }
  }

  /* ---------------- шаг 2 ---------------- */

  step2(box) {
    box.appendChild(el('h3', null, 'GitHub-репозиторий'));

    box.appendChild(el('p', null, '1. На github.com нажми «+ → New repository», задай имя и НЕ добавляй README — репозиторий должен быть пустым.'));
    box.appendChild(el('p', null, '2. Токен: Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token.'));
    box.appendChild(el('div', 'wiz__box',
      'Repository access → Only select repositories → выбери свой репозиторий\n' +
      'Permissions:\n' +
      '  • Contents: Read and write   ← обязательно, иначе коммиты\n' +
      '  • Actions: Read-only         ← обязательно для статуса сборок\n' +
      '  • Checks: Read-only          ← текст ошибок компилятора\n' +
      '  • Metadata: Read-only        ← ставится автоматически\n' +
      'Срок действия — 90 дней.'));

    const row1 = el('div', 'row');
    const owner = el('input', 'input');
    owner.placeholder = 'owner (логин)';
    owner.value = this.data.owner || '';
    owner.autocomplete = 'off';
    owner.addEventListener('input', () => { this.data.owner = owner.value.trim(); this.check.gh = null; });
    const repo = el('input', 'input');
    repo.placeholder = 'repo';
    repo.value = this.data.repo || '';
    repo.autocomplete = 'off';
    repo.addEventListener('input', () => { this.data.repo = repo.value.trim(); this.check.gh = null; });
    row1.appendChild(owner);
    row1.appendChild(repo);
    box.appendChild(row1);

    const branch = el('input', 'input');
    branch.placeholder = 'ветка';
    branch.value = this.data.branch || 'main';
    branch.autocomplete = 'off';
    branch.addEventListener('input', () => {
      this.data.branch = branch.value.trim() || 'main';
      this.check.gh = null;
    });
    box.appendChild(branch);

    const token = el('input', 'input');
    token.type = 'password';
    token.placeholder = 'github_pat_…';
    token.autocomplete = 'off';
    token.value = this.data.token || '';
    token.addEventListener('input', () => { this.data.token = token.value.trim(); this.check.gh = null; });
    box.appendChild(token);

    const row2 = el('div', 'row');
    const test = el('button', 'btn btn--ghost', 'Проверить доступ');
    test.type = 'button';
    test.addEventListener('click', () => this.testGH(test));
    const create = el('button', 'btn btn--ghost', 'Создать репозиторий');
    create.type = 'button';
    create.addEventListener('click', () => this.createRepo(create));
    row2.appendChild(test);
    row2.appendChild(create);
    box.appendChild(row2);

    if (this.check.gh) {
      const gh = this.check.gh;
      const lines = [];
      lines.push(
        (gh.read ? '✔ чтение' : '✖ чтение') + '   ' +
        (gh.write ? '✔ запись' : '✖ запись') + '   ' +
        (gh.actionsRead ? '✔ Actions' : '✖ Actions') +
        (gh.checksRead ? '   ✔ Checks' : '')
      );
      lines.push(gh.message || '');
      (gh.notes || []).forEach((n) => lines.push('· ' + n));
      box.appendChild(el('div', 'wiz__box', lines.join('\n')));
    }

    box.appendChild(el('p', 'muted', 'Токен используется только для api.github.com и хранится локально.'));
  }

  gh() {
    const settings = this.ui.getSettings();
    return new GitHub({
      token: String(this.data.token || '').trim(),
      owner: String(this.data.owner || '').trim(),
      repo: String(this.data.repo || '').trim(),
      branch: String(this.data.branch || 'main').trim() || 'main',
      proxy: (settings && settings.net && settings.net.proxyUrl) || ''
    });
  }

  async testGH(btn) {
    if (this.busy) return;
    const gh = this.gh();
    if (!gh.configured) { this.ui.toast('Заполни owner, repo и токен', 'err'); return; }
    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Проверяю…';

    try {
      const res = await gh.checkAccess();
      this.check.gh = res;
      if (res.read) await this.saveProject();
      this.ui.toast(
        res.write ? 'Доступ на запись подтверждён' : (res.read ? 'Только чтение' : 'Нет доступа'),
        res.write ? 'ok' : 'err'
      );
    } catch (err) {
      this.check.gh = {
        read: false, write: false, actionsRead: false,
        notes: [err.message || String(err)], message: err.message || ''
      };
      this.ui.toast('Проверка не удалась: ' + err.message, 'err');
    } finally {
      this.busy = false;
      this.render();
    }
  }

  async saveProject() {
    const saved = await this.ui.saveProject({
      id: this.data.projectId || undefined,
      name: this.data.owner + '/' + this.data.repo,
      owner: this.data.owner,
      repo: this.data.repo,
      branch: this.data.branch || 'main',
      token: this.data.token
    });
    this.data.projectId = saved.id;
    return saved;
  }

  async createRepo(btn) {
    if (this.busy) return;
    const name = String(this.data.repo || '').trim();
    if (!name) { this.ui.toast('Укажи имя будущего репозитория в поле repo', 'err'); return; }
    if (!this.data.token) { this.ui.toast('Сначала вставь токен', 'err'); return; }

    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Создаю…';
    try {
      const gh = this.gh();
      const me = await gh.whoami();
      if (me && me.login && !this.data.owner) this.data.owner = me.login;
      await gh.createRepo(name, false);
      this.ui.toast('Репозиторий создан', 'ok');
      const res = await this.gh().checkAccess();
      this.check.gh = res;
      await this.saveProject();
    } catch (err) {
      this.ui.toast('Не удалось создать: ' + err.message, 'err');
    } finally {
      this.busy = false;
      this.render();
    }
  }

  /* ---------------- шаг 3 ---------------- */

  step3(box) {
    box.appendChild(el('h3', null, 'Память проекта'));
    box.appendChild(el('p', null, 'Создадим в корне репозитория три служебных файла. Они дают модели контекст без чтения всего кода.'));
    box.appendChild(el('div', 'wiz__box',
      'ARCHITECTURE.md — карта файлов и связей\n' +
      'DEVLOG.md — журнал изменений\n' +
      '.ai-rules.md — жёсткие правила для нейросети\n\n' +
      'Пустой репозиторий инициализируется через Contents API: первый коммит создаёт ветку. ' +
      'Дальнейшие коммиты идут одним атомарным деревом через Git Trees API.'));

    const btn = el('button', 'btn btn--primary btn--block', 'Инициализировать память');
    btn.type = 'button';
    btn.addEventListener('click', () => this.initMemory(btn));
    box.appendChild(btn);

    if (this.check.memory) {
      box.appendChild(el('div', 'wiz__box',
        this.check.memory.map((x) => (x.ok ? '✔ ' : '✖ ') + x.path + ' — ' + x.note).join('\n')));
    }

    box.appendChild(el('p', 'muted', 'Существующие файлы не перезаписываются.'));
  }

  async initMemory(btn) {
    if (this.busy) return;
    if (!this.check.gh || !this.check.gh.read) {
      this.ui.toast('Сначала проверь доступ к репозиторию', 'err');
      return;
    }

    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Создаю…';
    const gh = this.gh();
    const report = [];

    try {
      const mem = await gh.getMemoryFiles();
      const entries = [];

      if (!mem.architecture) {
        let files = [];
        try { files = await gh.listCodeFiles(null, 300); } catch (e) { files = []; }
        const lines = [ARCH_HEADER];
        if (files.length) files.forEach((p) => lines.push('- ' + p + ' — назначение: не указано'));
        else lines.push('- (файлов пока нет — карта заполнится после первого коммита)');
        lines.push('', '## Связи', '', '- (заполняется по мере работы)');
        entries.push({ path: 'ARCHITECTURE.md', content: lines.join('\n') + '\n' });
        report.push({ path: 'ARCHITECTURE.md', ok: true, note: 'создан' });
      } else {
        report.push({ path: 'ARCHITECTURE.md', ok: true, note: 'уже есть' });
      }

      if (!mem.devlog) {
        entries.push({
          path: 'DEVLOG.md',
          content: DEVLOG_HEADER + '- ' + today() + ' | инициализация памяти проекта | deps: — | status: ok | bugs: —\n'
        });
        report.push({ path: 'DEVLOG.md', ok: true, note: 'создан' });
      } else {
        report.push({ path: 'DEVLOG.md', ok: true, note: 'уже есть' });
      }

      if (!mem.rules) {
        entries.push({ path: '.ai-rules.md', content: RULES_MD });
        report.push({ path: '.ai-rules.md', ok: true, note: 'создан' });
      } else {
        report.push({ path: '.ai-rules.md', ok: true, note: 'уже есть' });
      }

      if (entries.length) {
        await gh.commitEntries(entries, 'chore(memory): инициализация ARCHITECTURE.md, DEVLOG.md, .ai-rules.md');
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

  /* ---------------- шаг 4 ---------------- */

  step4(box) {
    box.appendChild(el('h3', null, 'Интервью идеи'));
    box.appendChild(el('p', null, 'Опиши идею одной фразой, дальше отвечай тапом по вариантам.'));

    const idea = el('textarea', 'input');
    idea.rows = 3;
    idea.placeholder = 'Например: аркада про танк, который собирает монеты и стреляет по врагам';
    idea.value = this.data.idea || '';
    idea.addEventListener('input', () => { this.data.idea = idea.value; this.persist(); });
    box.appendChild(idea);

    const gen = el('button', 'btn btn--ghost btn--block',
      this.check.questions.length ? 'Перегенерировать вопросы' : 'Сгенерировать вопросы по идее');
    gen.type = 'button';
    gen.addEventListener('click', () => this.genQuestions(gen));
    box.appendChild(gen);

    this.check.questions.forEach((q) => {
      const card = el('div', 'wiz__box');
      card.appendChild(el('b', null, q.question));
      const opts = el('div');
      (q.options || []).forEach((o) => {
        const b = el('button', 'opt' + (this.data.answers[q.id] === o ? ' is-on' : ''), o);
        b.type = 'button';
        b.addEventListener('click', () => {
          this.data.answers[q.id] = this.data.answers[q.id] === o ? '' : o;
          this.persist();
          this.render();
        });
        opts.appendChild(b);
      });
      card.appendChild(opts);

      const inp = el('input', 'input');
      inp.placeholder = 'свой вариант';
      inp.value = this.data.answers[q.id] || '';
      inp.addEventListener('input', () => { this.data.answers[q.id] = inp.value; this.persist(); });
      card.appendChild(inp);
      box.appendChild(card);
    });
  }

  async genQuestions(btn) {
    if (this.busy) return;
    const idea = String(this.data.idea || '').trim();
    if (idea.length < 5) { this.ui.toast('Опиши идею хотя бы одной фразой', 'err'); return; }

    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Думаю…';
    try {
      const res = await AI.generateInterviewQuestions({ settings: this.ui.getSettings(), idea: idea });
      if (this.ui.addUsage) this.ui.addUsage(res.usage);
      this.check.questions = res.questions.length ? res.questions : DEFAULT_QUESTIONS;
      this.ui.toast('Вопросы готовы', 'ok');
    } catch (err) {
      this.check.questions = DEFAULT_QUESTIONS;
      this.ui.toast('Модель недоступна — взял базовые вопросы', 'err');
    } finally {
      this.busy = false;
      this.persist();
      this.render();
    }
  }

  /* ---------------- шаг 5 ---------------- */

  step5(box) {
    box.appendChild(el('h3', null, 'Первый скелет MVP'));
    box.appendChild(el('p', null, 'Модель спроектирует структуру и напишет минимальный рабочий код по ответам.'));

    const summaryLines = ['Идея: ' + (this.data.idea || '—')];
    Object.keys(this.data.answers).forEach((k) => {
      if (this.data.answers[k]) summaryLines.push(k + ': ' + this.data.answers[k]);
    });
    box.appendChild(el('div', 'wiz__box', summaryLines.join('\n')));

    const gen = el('button', 'btn btn--ghost btn--block', 'Сгенерировать скелет');
    gen.type = 'button';
    gen.addEventListener('click', () => this.genSkeleton(gen));
    box.appendChild(gen);

    const sk = this.check.skeleton;
    if (sk && sk.files && sk.files.length) {
      const listBox = el('div', 'wiz__box');
      listBox.appendChild(el('b', null, sk.summary || ''));
      sk.files.forEach((f) => listBox.appendChild(el('div', 'mono', f.path + ' · ' + f.lines + ' стр.')));
      if (sk.truncated) listBox.appendChild(el('div', 'wiz__bad', 'Ответ оборван по лимиту — пушить нельзя, перегенерируй.'));
      box.appendChild(listBox);

      if (!sk.pushed && !sk.truncated) {
        const push = el('button', 'btn btn--primary btn--block', 'Запушить первый коммит');
        push.type = 'button';
        push.addEventListener('click', () => this.pushSkeleton(push));
        box.appendChild(push);
      }
      if (sk.pushed) {
        box.appendChild(el('p', 'wiz__ok',
          'Коммит создан: ' + String(sk.commit || '').slice(0, 7) + '. Можно работать в чате.'));
      }
    }
  }

  async genSkeleton(btn) {
    if (this.busy) return;
    if (!this.data.projectId) { this.ui.toast('Сначала подключи репозиторий на шаге 2', 'err'); return; }

    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Проектирую…';

    try {
      const gh = this.gh();
      let rules = '';
      try {
        const mem = await gh.getMemoryFiles();
        rules = mem.rules || '';
      } catch (e) { rules = ''; }

      const res = await AI.generateSkeleton({
        settings: this.ui.getSettings(),
        idea: this.data.idea,
        answers: this.data.answers,
        rules: rules
      });
      if (this.ui.addUsage) this.ui.addUsage(res.usage);

      const out = res.output;
      this.check.skeleton = {
        summary: out.summary,
        files: out.files.map((f) => ({
          path: f.path,
          lines: f.content.split('\n').length,
          content: f.content
        })),
        architecture: out.architecture,
        devlog: out.devlog,
        truncated: out.truncated,
        pushed: false
      };

      if (out.truncated) this.ui.toast('Ответ обрезан по лимиту токенов — перегенерируй', 'err');
      else if (!out.files.length) this.ui.toast('Модель не вернула файлы — попробуй ещё раз', 'err');
      else this.ui.toast('Скелет готов', 'ok');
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
    if (!sk || !sk.files.length) { this.ui.toast('Сначала сгенерируй скелет', 'err'); return; }
    if (sk.truncated) { this.ui.toast('Ответ был обрезан — перегенерируй скелет', 'err'); return; }

    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Пушу…';

    try {
      const gh = this.gh();
      const entries = sk.files.map((f) => ({ path: f.path, content: f.content }));
      if (sk.architecture) entries.push({ path: 'ARCHITECTURE.md', content: sk.architecture });

      if (sk.devlog) {
        let devlog = '';
        try { devlog = await gh.getFileText('DEVLOG.md'); } catch (e) { devlog = DEVLOG_HEADER; }
        entries.push({
          path: 'DEVLOG.md',
          content: String(devlog || DEVLOG_HEADER).replace(/\s+$/, '') + '\n' + sk.devlog + '\n'
        });
      }

      const commit = await gh.commitEntries(entries, 'feat: скелет MVP (' + entries.length + ' файлов)');
      gh.invalidateTree();

      sk.pushed = true;
      sk.commit = commit.sha;

      const settings = this.ui.getSettings();
      settings.onboarding = Object.assign({}, settings.onboarding, { done: true, step: 5 });
      await this.ui.setSettings(settings);

      if (this.data.projectId) await this.ui.activateProjectById(this.data.projectId);
      this.ui.toast('Первый коммит создан', 'ok');
    } catch (err) {
      this.ui.toast('Не удалось запушить: ' + err.message, 'err');
    } finally {
      this.busy = false;
      this.render();
    }
  }

  /* ---------------- навигация ---------------- */

  next() {
    if (this.busy) return;
    if (this.step === 1 && this.check.ai !== true) {
      this.ui.toast('Сначала проверь связь с провайдером', 'err');
      return;
    }
    if (this.step === 2 && (!this.check.gh || !this.check.gh.read || !this.check.gh.write)) {
      this.ui.toast('Нужны подтверждённые чтение и запись', 'err');
      return;
    }
    if (this.step === 3 && (!this.check.memory || !this.check.memory.some((x) => x.ok))) {
      this.ui.toast('Инициализируй память проекта', 'err');
      return;
    }
    if (this.step === 4 && String(this.data.idea || '').trim().length < 5) {
      this.ui.toast('Опиши идею', 'err');
      return;
    }
    if (this.step === 4 && !this.check.questions.length) this.check.questions = DEFAULT_QUESTIONS;

    this.step = Math.min(5, this.step + 1);
    this.persist();
    this.render();
  }
}
