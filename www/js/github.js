/* github.js — GitHub REST v3.
   Двухрежимный коммиттер: пустой репозиторий → Contents API, ≥2 файла → атомарный Git Trees API.
   Диагностика Actions: jobs → steps → check-run annotations (без ZIP и без CORS-редиректов). */

import { universalFetch, base64ToBytes, unzipToText, abortError, isAbortError } from './net.js';

const API_ROOT = 'https://api.github.com';
const TEXT_EXT = /\.(js|mjs|cjs|ts|tsx|jsx|json|md|txt|css|scss|sass|less|html|htm|xml|svg|yml|yaml|toml|ini|env|sh|bash|py|rb|go|rs|java|kt|kts|gradle|php|cs|cpp|c|h|hpp|swift|dart|sql|vue|svelte|astro|lua|pl|r|ex|exs|erl|hs|clj|zig|nim|v|sol|tf|proto|graphql|gql|prisma|lock)$/i;

function sleep(ms) { return new Promise(function (r) { setTimeout(r, Math.max(0, ms)); }); }

export function encodePath(p) {
  return String(p || '').replace(/^\/+/, '').split('/').map(function (s) { return encodeURIComponent(s); }).join('/');
}

export function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(String(text == null ? '' : text));
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}

export function base64ToUtf8(b64) {
  const clean = String(b64 || '').replace(/[\r\n\s]/g, '');
  if (!clean) return '';
  return new TextDecoder('utf-8', { fatal: false }).decode(base64ToBytes(clean));
}

export function isTextFile(p) { return TEXT_EXT.test(String(p || '')); }

export class GitHubError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = 'GitHubError';
    this.status = status || 0;
    this.data = data || null;
  }
}

export class GitHub {
  constructor(opts) {
    const o = opts || {};
    this.token = String(o.token || '').trim();
    this.owner = String(o.owner || '').trim();
    this.repo = String(o.repo || '').trim();
    this.branch = String(o.branch || 'main').trim() || 'main';
    this.proxy = String(o.proxy || '').trim();
    this._shaCache = new Map();
    this._treeCache = null;
  }

  get configured() { return !!(this.token && this.owner && this.repo); }
  get slug() { return this.owner + '/' + this.repo; }
  get base() { return '/repos/' + this.owner + '/' + this.repo; }

  headers(accept) {
    return {
      Accept: accept || 'application/vnd.github+json',
      Authorization: 'Bearer ' + this.token,
      'X-GitHub-Api-Version': '2022-11-28'
    };
  }

  async raw(path, opts) {
    const o = opts || {};
    const headers = this.headers(o.accept);
    if (o.body !== undefined) headers['Content-Type'] = 'application/json';
    return universalFetch(API_ROOT + path, {
      method: o.method || 'GET',
      headers: headers,
      body: o.body === undefined ? null : o.body,
      signal: o.signal,
      timeoutMs: o.timeoutMs || 45000,
      responseType: o.responseType || 'text',
      proxy: this.proxy
    });
  }

  async api(path, opts) {
    const o = opts || {};
    let res;
    try {
      res = await this.raw(path, o);
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (err && err.transient) {
        const e = new GitHubError('Нет связи с GitHub: ' + err.message, 0, null);
        e.transient = true;
        throw e;
      }
      throw err;
    }

    if (res.status === 204) return null;

    const remaining = res.headers.get('x-ratelimit-remaining');
    if ((res.status === 403 || res.status === 429) && remaining === '0') {
      const resetSec = Number(res.headers.get('x-ratelimit-reset') || 0);
      const waitMs = Math.max(0, resetSec * 1000 - Date.now());
      const err = new GitHubError(
        'Лимит GitHub API исчерпан. Доступ примерно через ' + Math.max(1, Math.ceil(waitMs / 60000)) + ' мин.',
        429, null
      );
      err.code = 'RATE_LIMIT';
      throw err;
    }

    let data = null;
    if (res.text) {
      try { data = JSON.parse(res.text); } catch (e) { data = { message: String(res.text).slice(0, 300) }; }
    }

    if (!res.ok) {
      let message = 'GitHub ' + res.status;
      if (res.status === 401) message = 'GitHub: токен недействителен или истёк';
      if (res.status === 403) message = 'GitHub: доступ запрещён (проверь права токена)';
      if (res.status === 404) message = 'GitHub: не найдено (repo / ветка / файл)';
      if (res.status === 409) message = 'GitHub: конфликт содержимого (репозиторий пуст или SHA устарел)';
      if (res.status === 422) message = 'GitHub: невалидный запрос или ветка ушла вперёд';
      if (data && data.message) message += ' — ' + data.message;
      const err = new GitHubError(message, res.status, data);
      err.code = res.status;
      throw err;
    }

    return data;
  }

  async whoami(signal) {
    try { return await this.api('/user', { signal: signal }); } catch (e) { return null; }
  }

  async getRepo(signal) { return this.api(this.base, { signal: signal }); }

  /* ---------------- проверка прав ---------------- */

  async checkAccess(signal) {
    const out = {
      read: false, write: false, actionsRead: false, checksRead: false,
      branchOk: false, empty: false, workflows: false,
      defaultBranch: null, notes: [], message: ''
    };

    let repo = null;
    try {
      repo = await this.api(this.base, { signal: signal });
      out.read = true;
      out.defaultBranch = (repo && repo.default_branch) || null;
      out.notes.push('чтение репозитория: ок');
    } catch (err) {
      if (isAbortError(err)) throw err;
      out.notes.push('чтение репозитория: ' + err.message);
    }

    if (out.read) {
      const pushPerm = !!(repo && repo.permissions && repo.permissions.push);

      if (pushPerm) {
        /* права на запись уже известны из метаданных — тестовый POST не нужен */
        out.write = true;
        out.notes.push('запись (Contents: Read and write): ок');
      } else {
        try {
          await this.api(this.base + '/git/blobs', {
            method: 'POST',
            body: { content: 'gitsmith-probe', encoding: 'utf-8' },
            signal: signal
          });
          out.write = true;
          out.notes.push('запись (Contents: Read and write): ок');
        } catch (err) {
          if (isAbortError(err)) throw err;
          const isEmpty = err && (
            err.status === 409 ||
            /empty/i.test(String(err.message || ''))
          );
          if (isEmpty) {
            /* 409 Git Repository is empty — это нормально для нового репозитория */
            out.write = true;
            out.empty = true;
            out.notes.push('запись: ок (репозиторий пока пустой)');
          } else if (err && (err.status === 401 || err.status === 403 || err.status === 404)) {
            out.write = false;
            out.notes.push('запись: нет прав — нужен Contents: Read and write');
          } else {
            out.write = false;
            out.notes.push('запись: проверка не удалась — ' + (err.message || 'неизвестная ошибка'));
          }
        }
      }
    }

    try {
      await this.getHead(signal);
      out.branchOk = true;
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (err && (err.status === 404 || err.status === 409)) {
        out.empty = true;
        out.notes.push('ветка ' + this.branch + ' не найдена — репозиторий пустой (это нормально)');
      }
    }

    try {
      await this.api(this.base + '/actions/runs?per_page=1', { signal: signal, timeoutMs: 20000 });
      out.actionsRead = true;
      out.notes.push('GitHub Actions: ок');
    } catch (err) {
      if (isAbortError(err)) throw err;
      out.notes.push('GitHub Actions: нет доступа — добавь Actions: Read-only');
    }

    out.workflows = await this.hasWorkflows(signal);
    out.notes.push(out.workflows ? 'workflow-файлы найдены' : 'workflow-файлов нет — опрос сборок отключён');

    if (out.actionsRead && out.workflows) {
      try {
        const runs = await this.listRuns(signal, 5);
        const run = runs.filter(function (r) { return r && r.conclusion === 'failure'; })[0] || runs[0];
        if (run) {
          const jobs = await this.getJobs(run.id, signal);
          const job = (jobs || [])[0];
          if (job && job.id) {
            await this.getAnnotations(job.id, signal);
            out.checksRead = true;
            out.notes.push('аннотации ошибок (Checks: Read-only): ок');
          }
        }
      } catch (e) { /* аннотации не обязательны */ }
    }

    if (!out.read) {
      out.message = 'Репозиторий недоступен — проверь owner/repo и токен';
    } else if (!out.write) {
      out.message = 'Токен без права записи: нужен Contents: Read and write';
    } else if (out.empty) {
      out.message = 'Права есть. Репозиторий пустой — мастер создаст первый коммит через Contents API';
    } else if (out.branchOk) {
      out.message = 'Чтение и запись работают, ветка найдена';
    } else {
      out.message = 'Запись есть, ветка ' + this.branch + ' будет создана автоматически';
    }

    return out;
  }

  async createRepo(name, isPrivate, signal) {
    return this.api('/user/repos', {
      method: 'POST',
      body: { name: String(name || '').trim(), private: !!isPrivate, auto_init: false, description: 'GitSmith AI project' },
      signal: signal
    });
  }

  /* ---------------- чтение ---------------- */

  async tryHead(signal) {
    try {
      return await this.getHead(signal);
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (err && (err.status === 404 || err.status === 409)) return null;
      if (err && /empty/i.test(String(err.message || ''))) return null;
      throw err;
    }
  }

  async getHead(signal) {
    const ref = await this.api(this.base + '/git/ref/heads/' + encodePath(this.branch), { signal: signal });
    if (!ref || !ref.object || !ref.object.sha) {
      throw new GitHubError('Ветка ' + this.branch + ' не найдена', 404, null);
    }
    const commit = await this.api(this.base + '/git/commits/' + ref.object.sha, { signal: signal });
    return { commitSha: ref.object.sha, treeSha: commit && commit.tree ? commit.tree.sha : null };
  }

  async getTree(signal) {
    if (this._treeCache) return this._treeCache;
    const head = await this.tryHead(signal);
    const treeRef = head && head.treeSha ? head.treeSha : this.branch;
    const data = await this.api(this.base + '/git/trees/' + encodeURIComponent(treeRef) + '?recursive=1', { signal: signal });
    this._treeCache = data;
    return data;
  }

  invalidateTree() {
    this._treeCache = null;
    this._shaCache.clear();
  }

  async listAllPaths(signal, limit) {
    let tree = null;
    try {
      tree = await this.getTree(signal);
    } catch (err) {
      if (isAbortError(err)) throw err;
      return [];
    }
    const max = limit || 800;
    return ((tree && tree.tree) || [])
      .filter(function (t) { return t && t.type === 'blob'; })
      .map(function (t) { return t.path; })
      .slice(0, max);
  }

  async hasWorkflows(signal) {
    try {
      const paths = await this.listAllPaths(signal, 800);
      return paths.some(function (p) { return /^\.github\/workflows\/.+\.ya?ml$/i.test(p); });
    } catch (err) {
      if (isAbortError(err)) throw err;
      return false;
    }
  }

  async getWorkflowFiles(signal) {
    const paths = await this.listAllPaths(signal, 800);
    const wf = paths.filter(function (p) { return /^\.github\/workflows\/.+\.ya?ml$/i.test(p); }).slice(0, 2);
    const out = [];
    for (let i = 0; i < wf.length; i++) {
      try {
        const content = await this.getFileText(wf[i], signal);
        out.push({ path: wf[i], content: String(content || '').slice(0, 6000) });
      } catch (e) { /* пропускаем */ }
    }
    return out;
  }

  async getFile(path, signal) {
    const clean = String(path || '').replace(/^\/+/, '');
    let data;
    try {
      data = await this.api(this.base + '/contents/' + encodePath(clean) + '?ref=' + encodeURIComponent(this.branch), { signal: signal });
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (err && (err.status === 404 || err.status === 409)) {
        const e = new GitHubError('Файл не найден: ' + clean, 404, null);
        e.code = 'NOT_FOUND';
        throw e;
      }
      throw err;
    }

    if (Array.isArray(data)) return { path: clean, type: 'dir', content: '', sha: null, entries: data };

    let content = '';
    if (data.content && data.encoding === 'base64') {
      content = base64ToUtf8(data.content);
    } else if (data.sha && data.size > 0) {
      const blob = await this.api(this.base + '/git/blobs/' + data.sha, { signal: signal });
      content = blob && blob.content
        ? (blob.encoding === 'base64' ? base64ToUtf8(blob.content) : blob.content)
        : '';
    }

    this._shaCache.set(clean, data.sha);
    return { path: data.path || clean, sha: data.sha, size: data.size || content.length, content: content };
  }

  async getFileText(path, signal) { return (await this.getFile(path, signal)).content; }

  async getFileSha(path, signal) {
    const clean = String(path || '').replace(/^\/+/, '');
    if (this._shaCache.has(clean)) return this._shaCache.get(clean);
    try {
      return (await this.getFile(clean, signal)).sha || null;
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (err && err.code === 'NOT_FOUND') return null;
      throw err;
    }
  }

  async getMemoryFiles(signal) {
    const out = { architecture: '', devlog: '', rules: '', missing: [] };
    const targets = [
      ['ARCHITECTURE.md', 'architecture'],
      ['DEVLOG.md', 'devlog'],
      ['.ai-rules.md', 'rules']
    ];
    for (let i = 0; i < targets.length; i++) {
      try {
        const f = await this.getFile(targets[i][0], signal);
        out[targets[i][1]] = f.content;
      } catch (err) {
        if (isAbortError(err)) throw err;
        if (err && (err.code === 'NOT_FOUND' || err.status === 404)) out.missing.push(targets[i][0]);
        else throw err;
      }
    }
    return out;
  }

  async listCodeFiles(signal, limit) {
    let tree = null;
    try {
      tree = await this.getTree(signal);
    } catch (err) {
      if (isAbortError(err)) throw err;
      return [];
    }
    const max = limit || 400;
    const items = ((tree && tree.tree) || [])
      .filter(function (t) { return t && t.type === 'blob'; })
      .map(function (t) { return t.path; })
      .filter(function (p) {
        return !/(^|\/)(node_modules|\.git|dist|build|\.gradle|Pods|vendor)\//.test(p);
      })
      .filter(function (p) { return TEXT_EXT.test(p) || /^\.github\/workflows\//.test(p); })
      .sort();
    return items.slice(0, max);
  }

  /* ---------------- запись ---------------- */

  async putContents(path, content, message, signal) {
    const clean = String(path || '').replace(/^\/+/, '');
    const sha = await this.getFileSha(clean, signal);
    const body = { message: message || ('update ' + clean), content: utf8ToBase64(content), branch: this.branch };
    if (sha) body.sha = sha;
    const res = await this.api(this.base + '/contents/' + encodePath(clean), { method: 'PUT', body: body, signal: signal });
    this._shaCache.set(clean, res && res.content ? res.content.sha : null);
    this.invalidateTree();
    return {
      sha: res && res.commit ? res.commit.sha : null,
      url: res && res.commit ? res.commit.html_url : '',
      files: [clean],
      mode: 'contents'
    };
  }

  async deleteContents(path, message, signal) {
    const clean = String(path || '').replace(/^\/+/, '');
    const sha = await this.getFileSha(clean, signal);
    if (!sha) return { sha: null, url: '', files: [], mode: 'noop' };
    const res = await this.api(this.base + '/contents/' + encodePath(clean), {
      method: 'DELETE',
      body: { message: message || ('delete ' + clean), sha: sha, branch: this.branch },
      signal: signal
    });
    this._shaCache.delete(clean);
    this.invalidateTree();
    return {
      sha: res && res.commit ? res.commit.sha : null,
      url: res && res.commit ? res.commit.html_url : '',
      files: [clean],
      mode: 'contents'
    };
  }

  async commitViaTrees(list, message, signal) {
    let attempt = 0;
    let lastError = null;

    while (attempt < 3) {
      attempt++;
      try {
        const head = await this.getHead(signal);
        const treeEntries = [];

        for (let i = 0; i < list.length; i++) {
          const f = list[i];
          const path = String(f.path).replace(/^\/+/, '');
          if (f.content === null) {
            treeEntries.push({ path: path, mode: '100644', type: 'blob', sha: null });
            continue;
          }
          const blob = await this.api(this.base + '/git/blobs', {
            method: 'POST',
            body: { content: String(f.content), encoding: 'utf-8' },
            signal: signal
          });
          treeEntries.push({ path: path, mode: '100644', type: 'blob', sha: blob.sha });
        }

        const newTree = await this.api(this.base + '/git/trees', {
          method: 'POST',
          body: { base_tree: head.treeSha, tree: treeEntries },
          signal: signal
        });

        const commit = await this.api(this.base + '/git/commits', {
          method: 'POST',
          body: { message: message || 'ai: update', tree: newTree.sha, parents: [head.commitSha] },
          signal: signal
        });

        await this.api(this.base + '/git/refs/heads/' + encodePath(this.branch), {
          method: 'PATCH',
          body: { sha: commit.sha, force: false },
          signal: signal
        });

        list.forEach(function (f) { this._shaCache.delete(String(f.path).replace(/^\/+/, '')); }, this);
        this.invalidateTree();

        return {
          sha: commit.sha,
          url: 'https://github.com/' + this.owner + '/' + this.repo + '/commit/' + commit.sha,
          files: list.map(function (f) { return f.path; }),
          mode: 'trees'
        };
      } catch (err) {
        lastError = err;
        if (isAbortError(err)) throw err;
        const retriable = err && (
          err.status === 422 || err.status === 409 ||
          err.status === 500 || err.status === 502 || err.status === 503
        );
        if (retriable && attempt < 3) { await sleep(450 * attempt); continue; }
        throw err;
      }
    }

    throw lastError || new GitHubError('Не удалось создать коммит', 500, null);
  }

  /* entries: [{path, content}]; content === null → удаление файла */
  async commitEntries(entries, message, signal) {
    const list = (entries || [])
      .filter(function (e) { return e && e.path && (e.content === null || typeof e.content === 'string'); })
      .map(function (e) { return { path: String(e.path).replace(/^\/+/, ''), content: e.content }; });

    if (!list.length) throw new GitHubError('Нечего коммитить: пустой список файлов', 400, null);

    const head = await this.tryHead(signal);

    /* пустой репозиторий: первый файл только через Contents API, иначе Trees API даёт 409 */
    if (!head) {
      const creators = list.filter(function (f) { return f.content !== null; });
      const deleters = list.filter(function (f) { return f.content === null; });
      if (!creators.length) throw new GitHubError('В пустом репозитории нечего удалять', 400, null);

      const first = creators[0];
      const firstRes = await this.putContents(first.path, first.content, message, signal);
      const rest = creators.slice(1).concat(deleters);
      if (!rest.length) return firstRes;

      const restRes = await this.commitViaTrees(rest, message, signal);
      return {
        sha: restRes.sha,
        url: restRes.url,
        files: [first.path].concat(restRes.files),
        mode: 'mixed'
      };
    }

    if (list.length === 1) {
      const only = list[0];
      if (only.content === null) return this.deleteContents(only.path, message, signal);
      return this.putContents(only.path, only.content, message, signal);
    }

    return this.commitViaTrees(list, message, signal);
  }

  /* ---------------- GitHub Actions ---------------- */

  async listRuns(signal, perPage) {
    try {
      const data = await this.api(this.base + '/actions/runs?per_page=' + (perPage || 10), {
        signal: signal, timeoutMs: 25000
      });
      return (data && data.workflow_runs) || [];
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (err && (err.status === 403 || err.status === 404)) return [];
      throw err;
    }
  }

  async findRunBySha(sha, signal) {
    if (!sha) return null;
    const runs = await this.listRuns(signal, 20);
    for (let i = 0; i < runs.length; i++) if (runs[i].head_sha === sha) return runs[i];
    return null;
  }

  async waitForRun(sha, opts) {
    const o = opts || {};
    const timeoutMs = o.timeoutMs || 120000;
    const pollMs = o.pollMs || 9000;
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (o.signal && o.signal.aborted) throw abortError();
      let run = null;
      try {
        run = await this.findRunBySha(sha, o.signal);
      } catch (err) {
        if (isAbortError(err)) throw err;
        run = null;
      }
      if (run) {
        if (typeof o.onTick === 'function') o.onTick(run);
        if (run.status === 'completed') return run;
      }
      await sleep(pollMs);
    }
    return null;
  }

  async getJobs(runId, signal) {
    try {
      const data = await this.api(this.base + '/actions/runs/' + runId + '/jobs?per_page=20', {
        signal: signal, timeoutMs: 25000
      });
      return (data && data.jobs) || [];
    } catch (err) {
      if (isAbortError(err)) throw err;
      return [];
    }
  }

  async getAnnotations(jobId, signal) {
    try {
      const data = await this.api(this.base + '/check-runs/' + jobId + '/annotations?per_page=50', {
        signal: signal, timeoutMs: 25000
      });
      return Array.isArray(data) ? data : [];
    } catch (err) {
      if (isAbortError(err)) throw err;
      return [];
    }
  }

  async getRunLogText(runId, signal) {
    try {
      const res = await this.raw('/repos/' + this.owner + '/' + this.repo + '/actions/runs/' + runId + '/logs', {
        signal: signal, timeoutMs: 60000, responseType: 'arraybuffer'
      });
      if (!res.ok) return [];
      const bytes = res.bytes();
      if (!bytes || !bytes.byteLength) return [];
      return await unzipToText(bytes);
    } catch (err) {
      if (isAbortError(err)) throw err;
      return [];
    }
  }

  async collectDiagnostics(run, opts) {
    const o = opts || {};
    const out = {
      conclusion: (run && (run.conclusion || run.status)) || 'unknown',
      name: run && (run.name || String(run.workflow_id)),
      htmlUrl: run && run.html_url,
      runId: run && run.id,
      failedJobs: [],
      annotations: [],
      text: '',
      source: 'annotations'
    };
    if (!run || out.conclusion !== 'failure') return out;

    const jobs = await this.getJobs(run.id, o.signal);
    const failed = jobs.filter(function (j) { return j && j.conclusion === 'failure'; });

    for (let i = 0; i < failed.length && i < 3; i++) {
      const job = failed[i];
      const failedSteps = (job.steps || [])
        .filter(function (s) { return s && s.conclusion === 'failure'; })
        .map(function (s) { return s.name; });
      const anns = await this.getAnnotations(job.id, o.signal);
      out.failedJobs.push({ id: job.id, name: job.name, steps: failedSteps, annotations: anns.length });
      anns.forEach(function (a) {
        out.annotations.push({
          job: job.name,
          path: a.path || '',
          line: a.start_line || a.end_line || 0,
          level: a.annotation_level || 'failure',
          title: a.title || '',
          message: a.message || ''
        });
      });
    }

    if (!out.annotations.length) {
      const files = await this.getRunLogText(run.id, o.signal);
      if (files.length) {
        out.source = 'log';
        const parts = [];
        files.forEach(function (f) {
          const name = String(f.name || '');
          const lines = String(f.text || '').split('\n');
          const errLines = lines.filter(function (l) {
            return /(error|failed|exception|cannot|not found|✕)/i.test(l);
          });
          if (errLines.length) parts.push('### ' + name + '\n' + errLines.slice(-30).join('\n'));
        });
        out.text = parts.join('\n\n').slice(0, 12000);
      }
    }

    if (!out.text) {
      out.text = out.annotations.map(function (a) {
        return '- ' + (a.path || '?') + (a.line ? ':' + a.line : '') +
          ' — ' + (a.title ? a.title + ': ' : '') + a.message;
      }).join('\n').slice(0, 12000);
    }

    return out;
  }
}
