/* github.js — GitHub REST v3: UTF-8 base64, единый коммит, Actions-диагностика, удаление файлов */

const API_ROOT = 'https://api.github.com';
const TEXT_EXT = /\.(js|mjs|cjs|ts|tsx|jsx|json|md|txt|css|scss|sass|less|html|htm|xml|svg|yml|yaml|toml|ini|env|sh|bash|py|rb|go|rs|java|kt|kts|gradle|php|cs|cpp|c|h|hpp|swift|dart|sql|vue|svelte|astro|lua|pl|r|ex|exs|erl|hs|clj|zig|nim|v|sol|tf|proto|graphql|gql|prisma|lock)$/i;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export function encodePath(p) {
  return String(p || '').replace(/^\/+/, '').split('/').map((s) => encodeURIComponent(s)).join('/');
}

export function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(String(text == null ? '' : text));
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(bin);
}

export function base64ToUtf8(b64) {
  const clean = String(b64 || '').replace(/[\r\n\s]/g, '');
  if (!clean) return '';
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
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
    this._shaCache = new Map();
    this._treeCache = null;
  }

  get configured() { return !!(this.token && this.owner && this.repo); }
  get slug() { return this.owner + '/' + this.repo; }
  get base() { return '/repos/' + this.owner + '/' + this.repo; }

  headers(accept) {
    const h = {
      Accept: accept || 'application/vnd.github+json',
      Authorization: 'Bearer ' + this.token,
      'X-GitHub-Api-Version': '2022-11-28'
    };
    return h;
  }

  async api(path, options) {
    const o = options || {};
    const headers = this.headers(o.accept);
    if (o.body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetch(API_ROOT + path, {
        method: o.method || 'GET',
        headers,
        body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
        signal: o.signal,
        cache: 'no-store'
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      throw new GitHubError('Нет связи с GitHub. Проверь интернет.', 0, null);
    }
    if (res.status === 204) return null;

    const remaining = res.headers.get('x-ratelimit-remaining');
    if ((res.status === 403 || res.status === 429) && remaining === '0') {
      const resetSec = Number(res.headers.get('x-ratelimit-reset') || 0);
      const waitMs = Math.max(0, resetSec * 1000 - Date.now());
      const err = new GitHubError('Лимит GitHub API исчерпан. Доступ вернётся примерно через ' + Math.max(1, Math.ceil(waitMs / 60000)) + ' мин.', 429, null);
      err.code = 'RATE_LIMIT';
      throw err;
    }

    let text = '';
    try { text = await res.text(); } catch (e) { text = ''; }
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch (e) { data = { message: text.slice(0, 300) }; }
    }

    if (!res.ok) {
      let message = 'GitHub ' + res.status;
      if (res.status === 401) message = 'GitHub: токен недействителен или истёк';
      if (res.status === 403) message = 'GitHub: доступ запрещён (проверь права токена)';
      if (res.status === 404) message = 'GitHub: не найдено (repo/ветка/файл)';
      if (res.status === 409) message = 'GitHub: конфликт содержимого (SHA устарел)';
      if (res.status === 422) message = 'GitHub: невалидный запрос или ветка ушла вперёд';
      if (data && data.message) message += ' — ' + data.message;
      throw new GitHubError(message, res.status, data);
    }
    return data;
  }

  async apiText(path, options) {
    const o = options || {};
    let res;
    try {
      res = await fetch(API_ROOT + path, { headers: this.headers(o.accept), signal: o.signal, cache: 'no-store' });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      throw new GitHubError('Нет связи с GitHub.', 0, null);
    }
    if (!res.ok) throw new GitHubError('GitHub ' + res.status, res.status, null);
    let text = '';
    try { text = await res.text(); } catch (e) { text = ''; }
    return text;
  }

  async getRepo(signal) { return this.api(this.base, { signal }); }

  async checkAccess(signal) {
    const out = { read: false, write: false, branchOk: false, defaultBranch: null, empty: false, message: '' };
    const repo = await this.api(this.base, { signal });
    out.read = true;
    out.defaultBranch = (repo && repo.default_branch) || null;
    if (repo && repo.permissions && repo.permissions.push) out.write = true;

    try {
      await this.api(this.base + '/git/blobs', { method: 'POST', body: { content: 'gitsmith-probe', encoding: 'utf-8' }, signal });
      out.write = true;
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403 || err.status === 404)) out.write = false;
      else if (err && err.name === 'AbortError') throw err;
    }

    try {
      await this.getHead(signal);
      out.branchOk = true;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      if (err && err.status === 404) out.empty = true;
      else if (err && /empty/i.test(String(err.message || ''))) out.empty = true;
    }

    out.message = !out.write ? 'Токен только на чтение — нужен Contents: Read and write'
      : out.empty ? 'Доступ есть. Репозиторий пустой — мастер создаст первый коммит'
        : out.branchOk ? 'Чтение и запись работают, ветка найдена'
          : 'Запись есть, ветку ' + this.branch + ' мастер создаст сам';
    return out;
  }

  async createRepo(name, isPrivate, signal) {
    return this.api('/user/repos', {
      method: 'POST',
      body: { name: name, private: !!isPrivate, auto_init: false, description: 'GitSmith AI project' },
      signal
    });
  }

  async getHead(signal) {
    const ref = await this.api(this.base + '/git/ref/heads/' + encodePath(this.branch), { signal });
    if (!ref || !ref.object || !ref.object.sha) throw new GitHubError('Не удалось получить ветку ' + this.branch, 404, null);
    const commit = await this.api(this.base + '/git/commits/' + ref.object.sha, { signal });
    return { commitSha: ref.object.sha, treeSha: commit && commit.tree ? commit.tree.sha : null };
  }

  async getTree(signal) {
    if (this._treeCache) return this._treeCache;
    let treeSha = null;
    try { treeSha = (await this.getHead(signal)).treeSha; }
    catch (err) { if (err && err.name === 'AbortError') throw err; treeSha = this.branch; }
    const data = await this.api(this.base + '/git/trees/' + encodeURIComponent(treeSha) + '?recursive=1', { signal });
    this._treeCache = data;
    return data;
  }

  invalidateTree() { this._treeCache = null; this._shaCache.clear(); }

  async getFile(path, signal) {
    const clean = String(path || '').replace(/^\/+/, '');
    let data;
    try {
      data = await this.api(this.base + '/contents/' + encodePath(clean) + '?ref=' + encodeURIComponent(this.branch), { signal });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      if (err.status === 404) {
        const e = new GitHubError('Файл не найден: ' + clean, 404, null);
        e.code = 'NOT_FOUND';
        throw e;
      }
      throw err;
    }
    if (Array.isArray(data)) return { path: clean, type: 'dir', entries: data };

    let content = '';
    if (data.content && data.encoding === 'base64') content = base64ToUtf8(data.content);
    else if (data.sha && data.size > 0) {
      const blob = await this.api(this.base + '/git/blobs/' + data.sha, { signal });
      content = blob && blob.content ? (blob.encoding === 'base64' ? base64ToUtf8(blob.content) : blob.content) : '';
    }
    this._shaCache.set(clean, data.sha);
    return { path: data.path || clean, sha: data.sha, size: data.size || content.length, content };
  }

  async getFileText(path, signal) { return (await this.getFile(path, signal)).content; }

  async getFileSha(path, signal) {
    const clean = String(path || '').replace(/^\/+/, '');
    if (this._shaCache.has(clean)) return this._shaCache.get(clean);
    try { return (await this.getFile(clean, signal)).sha || null; }
    catch (err) { if (err && err.code === 'NOT_FOUND') return null; throw err; }
  }

  async putFile(path, content, message, signal) {
    const clean = String(path || '').replace(/^\/+/, '');
    let attempt = 0;
    while (attempt < 2) {
      attempt++;
      const sha = await this.getFileSha(clean, signal);
      const body = { message: message || ('update ' + clean), content: utf8ToBase64(content), branch: this.branch };
      if (sha) body.sha = sha;
      try {
        const res = await this.api(this.base + '/contents/' + encodePath(clean), { method: 'PUT', body, signal });
        this._shaCache.set(clean, res && res.content ? res.content.sha : null);
        this._treeCache = null;
        return { sha: res && res.commit ? res.commit.sha : null, url: res && res.commit ? res.commit.html_url : '' };
      } catch (err) {
        if (err && (err.status === 409 || err.status === 422) && attempt < 2) {
          this._shaCache.delete(clean);
          await sleep(350);
          continue;
        }
        throw err;
      }
    }
    throw new GitHubError('Не удалось записать файл ' + clean, 409, null);
  }

  /* entries: [{path, content}] ; content === null → удаление файла */
  async commitFiles(entries, message, signal) {
    const list = (entries || []).filter((e) => e && e.path && (e.content === null || typeof e.content === 'string'));
    if (!list.length) throw new GitHubError('Нечего коммитить: пустой список файлов', 400, null);

    let attempt = 0;
    let lastError = null;

    while (attempt < 3) {
      attempt++;
      try {
        let head = null;
        try { head = await this.getHead(signal); }
        catch (err) { if (err && err.name === 'AbortError') throw err; head = null; }

        const treeEntries = [];
        for (let i = 0; i < list.length; i++) {
          const f = list[i];
          const path = String(f.path).replace(/^\/+/, '');
          if (f.content === null) {
            treeEntries.push({ path, mode: '100644', type: 'blob', sha: null });
            continue;
          }
          const blob = await this.api(this.base + '/git/blobs', {
            method: 'POST', body: { content: f.content, encoding: 'utf-8' }, signal
          });
          treeEntries.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
        }

        const treeBody = { tree: treeEntries };
        if (head && head.treeSha) treeBody.base_tree = head.treeSha;
        const newTree = await this.api(this.base + '/git/trees', { method: 'POST', body: treeBody, signal });

        const commitBody = { message: message || 'ai: update', tree: newTree.sha, parents: head && head.commitSha ? [head.commitSha] : [] };
        const commit = await this.api(this.base + '/git/commits', { method: 'POST', body: commitBody, signal });

        if (head && head.commitSha) {
          await this.api(this.base + '/git/refs/heads/' + encodePath(this.branch), { method: 'PATCH', body: { sha: commit.sha, force: false }, signal });
        } else {
          await this.api(this.base + '/git/refs', { method: 'POST', body: { ref: 'refs/heads/' + this.branch, sha: commit.sha }, signal });
        }

        list.forEach((f) => this._shaCache.delete(String(f.path).replace(/^\/+/, '')));
        this._treeCache = null;
        return {
          sha: commit.sha,
          url: 'https://github.com/' + this.owner + '/' + this.repo + '/commit/' + commit.sha,
          files: list.map((f) => f.path)
        };
      } catch (err) {
        lastError = err;
        if (err && err.name === 'AbortError') throw err;
        const retriable = err && (err.status === 422 || err.status === 409 || err.status === 500 || err.status === 502 || err.status === 503);
        if (retriable && attempt < 3) { await sleep(400 * attempt); continue; }
        throw err;
      }
    }
    throw lastError || new GitHubError('Не удалось создать коммит', 500, null);
  }

  async deleteFile(path, message, signal) {
    return this.commitFiles([{ path, content: null }], message || ('chore: удалён ' + path), signal);
  }

  async getMemoryFiles(signal) {
    const out = { architecture: '', devlog: '', rules: '', missing: [] };
    const targets = [['ARCHITECTURE.md', 'architecture'], ['DEVLOG.md', 'devlog'], ['.ai-rules.md', 'rules']];
    for (let i = 0; i < targets.length; i++) {
      try {
        const f = await this.getFile(targets[i][0], signal);
        out[targets[i][1]] = f.content;
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        if (err && err.code === 'NOT_FOUND') out.missing.push(targets[i][0]);
        else throw err;
      }
    }
    return out;
  }

  async listCodeFiles(signal, limit) {
    const tree = await this.getTree(signal);
    const max = limit || 400;
    const items = ((tree && tree.tree) || [])
      .filter((t) => t.type === 'blob')
      .map((t) => t.path)
      .filter((p) => !/(^|\/)(node_modules|\.git|dist|build|\.gradle|Pods|vendor)\//.test(p))
      .filter((p) => TEXT_EXT.test(p))
      .sort();
    return items.slice(0, max);
  }

  async listRuns(signal, perPage) {
    try {
      const data = await this.api(this.base + '/actions/runs?per_page=' + (perPage || 10), { signal });
      return (data && data.workflow_runs) || [];
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      if (err && (err.status === 404 || err.status === 403)) return [];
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
    const pollMs = o.pollMs || 8000;
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (o.signal && o.signal.aborted) throw Object.assign(new Error('Отменено'), { name: 'AbortError' });
      let run = null;
      try { run = await this.findRunBySha(sha, o.signal); } catch (err) { if (err && err.name === 'AbortError') throw err; run = null; }
      if (run) {
        if (typeof o.onTick === 'function') o.onTick(run);
        if (run.status === 'completed') return run;
      }
      await sleep(pollMs);
    }
    return null;
  }

  async getRunJobs(runId, signal) {
    try {
      const data = await this.api(this.base + '/actions/runs/' + runId + '/jobs?per_page=20', { signal });
      return (data && data.jobs) || [];
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      return [];
    }
  }

  async getJobLog(jobId, signal) {
    try {
      const text = await this.apiText(this.base + '/actions/jobs/' + jobId + '/logs', { signal });
      return String(text || '').slice(-14000);
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      return '';
    }
  }

  async diagnoseRun(run, signal) {
    if (!run) return { conclusion: 'unknown', failedJobs: [], htmlUrl: '' };
    const out = { conclusion: run.conclusion || run.status || 'unknown', failedJobs: [], htmlUrl: run.html_url || '', name: run.name || run.workflow_id };
    if (out.conclusion !== 'failure') return out;
    const jobs = await this.getRunJobs(run.id, signal);
    const failed = jobs.filter((j) => j && j.conclusion === 'failure');
    for (let i = 0; i < failed.length && i < 2; i++) {
      const log = await this.getJobLog(failed[i].id, signal);
      out.failedJobs.push({ name: failed[i].name || ('job ' + failed[i].id), log });
    }
    return out;
  }
}
