/* github.js — прямой клиент GitHub REST API v3
   - UTF-8 ⇄ Base64 через TextEncoder/TextDecoder (кириллица без потерь)
   - единый коммит на пачку файлов через Git Trees API (без лишних запусков Actions)
   - обработка 401/403/404/409/429 и rate limit
   - последовательные повторы при конфликте SHA / non-fast-forward */

const API_ROOT = 'https://api.github.com';

const TEXT_EXT = /\.(js|mjs|cjs|ts|tsx|jsx|json|md|txt|css|scss|sass|less|html|htm|xml|svg|yml|yaml|toml|ini|env|sh|bash|py|rb|go|rs|java|kt|kts|gradle|php|cs|cpp|c|h|hpp|swift|dart|sql|vue|svelte|astro|lua|pl|r|ex|exs|erl|hs|clj|zig|nim|v|sol|tf|proto|graphql|gql|prisma|lock)$/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function encodePath(path) {
  return String(path || '')
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(String(text == null ? '' : text));
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export function base64ToUtf8(b64) {
  const clean = String(b64 || '').replace(/[\r\n\s]/g, '');
  if (!clean) return '';
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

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

  get configured() {
    return !!(this.token && this.owner && this.repo);
  }

  get slug() {
    return this.owner + '/' + this.repo;
  }

  /* ---------- низкий уровень ---------- */

  async api(path, options) {
    const opts = options || {};
    const method = opts.method || 'GET';
    const signal = opts.signal;

    const headers = {
      Accept: opts.accept || 'application/vnd.github+json',
      Authorization: 'Bearer ' + this.token,
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

    let res;
    try {
      res = await fetch(API_ROOT + path, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal,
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
      const minutes = Math.max(1, Math.ceil(waitMs / 60000));
      const err = new GitHubError('Лимит GitHub API исчерпан. Доступ вернётся примерно через ' + minutes + ' мин.', 429, null);
      err.code = 'RATE_LIMIT';
      err.waitMs = waitMs;
      throw err;
    }

    let text = '';
    try {
      text = await res.text();
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      text = '';
    }

    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (err) {
        data = { message: text.slice(0, 300) };
      }
    }

    if (!res.ok) {
      let message = 'GitHub ' + res.status;
      if (res.status === 401) message = 'GitHub: токен недействителен или истёк';
      if (res.status === 403) message = 'GitHub: доступ запрещён (проверь права токена)';
      if (res.status === 404) message = 'GitHub: не найдено (owner/repo/ветка/файл)';
      if (res.status === 409) message = 'GitHub: конфликт содержимого (SHA устарел)';
      if (res.status === 422) message = 'GitHub: невалидный запрос или ветка ушла вперёд';
      if (data && data.message) message += ' — ' + data.message;
      throw new GitHubError(message, res.status, data);
    }

    return data;
  }

  /* ---------- репозиторий ---------- */

  async getRepo(signal) {
    return this.api('/repos/' + this.owner + '/' + this.repo, { signal });
  }

  async getHead(signal) {
    const ref = await this.api(
      '/repos/' + this.owner + '/' + this.repo + '/git/ref/heads/' + encodePath(this.branch),
      { signal }
    );
    if (!ref || !ref.object || !ref.object.sha) {
      throw new GitHubError('Не удалось получить ветку ' + this.branch, 404, null);
    }
    const commit = await this.api(
      '/repos/' + this.owner + '/' + this.repo + '/git/commits/' + ref.object.sha,
      { signal }
    );
    return {
      commitSha: ref.object.sha,
      treeSha: commit && commit.tree ? commit.tree.sha : null
    };
  }

  async getTree(signal) {
    if (this._treeCache) return this._treeCache;
    let treeSha = null;
    try {
      const head = await this.getHead(signal);
      treeSha = head.treeSha;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      treeSha = this.branch;
    }
    const data = await this.api(
      '/repos/' + this.owner + '/' + this.repo + '/git/trees/' + encodeURIComponent(treeSha) + '?recursive=1',
      { signal }
    );
    this._treeCache = data;
    return data;
  }

  invalidateTree() {
    this._treeCache = null;
    this._shaCache.clear();
  }

  /* ---------- содержимое файлов ---------- */

  async getFile(path, signal) {
    const clean = String(path || '').replace(/^\/+/, '');
    const url =
      '/repos/' + this.owner + '/' + this.repo + '/contents/' + encodePath(clean) +
      '?ref=' + encodeURIComponent(this.branch);

    let data;
    try {
      data = await this.api(url, { signal });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      if (err.status === 404) {
        const e = new GitHubError('Файл не найден: ' + clean, 404, null);
        e.code = 'NOT_FOUND';
        throw e;
      }
      throw err;
    }

    if (Array.isArray(data)) {
      return { path: clean, type: 'dir', entries: data };
    }

    let content = '';
    if (data.content && data.encoding === 'base64') {
      content = base64ToUtf8(data.content);
    } else if (data.size && data.size > 0 && data.sha) {
      const blob = await this.api(
        '/repos/' + this.owner + '/' + this.repo + '/git/blobs/' + data.sha,
        { signal }
      );
      content = blob && blob.content ? (blob.encoding === 'base64' ? base64ToUtf8(blob.content) : blob.content) : '';
    }

    this._shaCache.set(clean, data.sha);
    return {
      path: data.path || clean,
      sha: data.sha,
      size: data.size || content.length,
      content
    };
  }

  async getFileText(path, signal) {
    const file = await this.getFile(path, signal);
    return file.content;
  }

  async getFileSha(path, signal) {
    const clean = String(path || '').replace(/^\/+/, '');
    if (this._shaCache.has(clean)) return this._shaCache.get(clean);
    try {
      const file = await this.getFile(clean, signal);
      return file.sha || null;
    } catch (err) {
      if (err && err.code === 'NOT_FOUND') return null;
      throw err;
    }
  }

  async fileExists(path, signal) {
    const sha = await this.getFileSha(path, signal);
    return !!sha;
  }

  /* ---------- запись ---------- */

  async putFile(path, content, message, signal) {
    const clean = String(path || '').replace(/^\/+/, '');
    let attempt = 0;
    while (attempt < 2) {
      attempt++;
      const sha = await this.getFileSha(clean, signal);
      const body = {
        message: message || ('update ' + clean),
        content: utf8ToBase64(content),
        branch: this.branch
      };
      if (sha) body.sha = sha;

      try {
        const res = await this.api(
          '/repos/' + this.owner + '/' + this.repo + '/contents/' + encodePath(clean),
          { method: 'PUT', body, signal }
        );
        this._shaCache.set(clean, res && res.content ? res.content.sha : null);
        this._treeCache = null;
        return {
          sha: res && res.commit ? res.commit.sha : null,
          url: res && res.commit ? res.commit.html_url : ''
        };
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

  /* Один коммит на всю пачку файлов через Git Trees API.
     Никаких промежуточных сборок Actions и никаких конфликтов SHA между файлами. */
  async commitFiles(entries, message, signal) {
    const list = (entries || []).filter((e) => e && e.path && typeof e.content === 'string');
    if (!list.length) throw new GitHubError('Нечего коммитить: пустой список файлов', 400, null);

    let attempt = 0;
    let lastError = null;

    while (attempt < 3) {
      attempt++;
      try {
        let head = null;
        try {
          head = await this.getHead(signal);
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          head = null; /* пустой репозиторий */
        }

        const treeEntries = [];
        for (let i = 0; i < list.length; i++) {
          const file = list[i];
          const blob = await this.api(
            '/repos/' + this.owner + '/' + this.repo + '/git/blobs',
            {
              method: 'POST',
              body: { content: file.content, encoding: 'utf-8' },
              signal
            }
          );
          treeEntries.push({
            path: String(file.path).replace(/^\/+/, ''),
            mode: '100644',
            type: 'blob',
            sha: blob.sha
          });
        }

        const treeBody = { tree: treeEntries };
        if (head && head.treeSha) treeBody.base_tree = head.treeSha;

        const newTree = await this.api(
          '/repos/' + this.owner + '/' + this.repo + '/git/trees',
          { method: 'POST', body: treeBody, signal }
        );

        const commitBody = {
          message: message || 'ai: update',
          tree: newTree.sha,
          parents: head && head.commitSha ? [head.commitSha] : []
        };

        const commit = await this.api(
          '/repos/' + this.owner + '/' + this.repo + '/git/commits',
          { method: 'POST', body: commitBody, signal }
        );

        if (head && head.commitSha) {
          await this.api(
            '/repos/' + this.owner + '/' + this.repo + '/git/refs/heads/' + encodePath(this.branch),
            { method: 'PATCH', body: { sha: commit.sha, force: false }, signal }
          );
        } else {
          await this.api(
            '/repos/' + this.owner + '/' + this.repo + '/git/refs',
            { method: 'POST', body: { ref: 'refs/heads/' + this.branch, sha: commit.sha }, signal }
          );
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
        if (retriable && attempt < 3) {
          await sleep(400 * attempt);
          continue;
        }
        throw err;
      }
    }

    throw lastError || new GitHubError('Не удалось создать коммит', 500, null);
  }

  /* ---------- память проекта ---------- */

  async getMemoryFiles(signal) {
    const out = { architecture: '', devlog: '', missing: [], archSha: null, devSha: null };

    try {
      const arch = await this.getFile('ARCHITECTURE.md', signal);
      out.architecture = arch.content;
      out.archSha = arch.sha;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      if (err && err.code === 'NOT_FOUND') out.missing.push('ARCHITECTURE.md');
      else throw err;
    }

    try {
      const dev = await this.getFile('DEVLOG.md', signal);
      out.devlog = dev.content;
      out.devSha = dev.sha;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      if (err && err.code === 'NOT_FOUND') out.missing.push('DEVLOG.md');
      else throw err;
    }

    return out;
  }

  async listCodeFiles(signal, limit) {
    const tree = await this.getTree(signal);
    const max = limit || 400;
    const items = (tree && tree.tree ? tree.tree : [])
      .filter((t) => t.type === 'blob')
      .map((t) => t.path)
      .filter((p) => !/(^|\/)(node_modules|\.git|dist|build|\.gradle|Pods|vendor)\//.test(p))
      .filter((p) => TEXT_EXT.test(p))
      .sort();
    return items.slice(0, max);
  }
}

export function isTextFile(path) {
  return TEXT_EXT.test(String(path || ''));
}
