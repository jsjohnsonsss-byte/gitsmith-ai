/* db.js — надёжное локальное хранилище GitSmith AI
   IndexedDB (основное) + localStorage (зеркало критичных настроек)
   + экспорт/импорт с шифрованием AES-GCM 256 через Web Crypto API. */

const DB_NAME = 'gitsmith-ai';
const DB_VERSION = 1;
const STORES = ['kv', 'projects', 'chats', 'drafts'];
const LS_SETTINGS = 'gs.settings.v1';
const LS_PROJECTS = 'gs.projects.v1';
const CHAT_LIMIT = 60;

export const DEFAULT_SETTINGS = {
  ai: {
    activeProvider: 'openrouter',
    mode: 'cheap',
    providers: {
      polza: {
        apiKey: '',
        baseUrl: 'https://polza.ai/api/v1',
        modelCheap: 'deepseek/deepseek-chat',
        modelPro: 'anthropic/claude-sonnet-4.5',
        modelRouter: 'deepseek/deepseek-chat'
      },
      proxyapi: {
        apiKey: '',
        baseUrl: 'https://api.proxyapi.ru/openai/v1',
        modelCheap: 'gpt-4o-mini',
        modelPro: 'gpt-4.1',
        modelRouter: 'gpt-4o-mini'
      },
      openrouter: {
        apiKey: '',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelCheap: 'deepseek/deepseek-chat',
        modelPro: 'anthropic/claude-sonnet-4.5',
        modelRouter: 'google/gemini-2.5-flash'
      },
      google: {
        apiKey: '',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        modelCheap: 'gemini-2.5-flash',
        modelPro: 'gemini-2.5-pro',
        modelRouter: 'gemini-2.5-flash'
      },
      custom: {
        apiKey: '',
        baseUrl: '',
        modelCheap: '',
        modelPro: '',
        modelRouter: ''
      }
    }
  },
  tokens: {
    session: { input: 0, output: 0 },
    total: { input: 0, output: 0 }
  },
  ui: {
    activeProjectId: null,
    maxFiles: 3,
    maxFileChars: 14000,
    maxTreeFiles: 400
  }
};

/* ---------------- IndexedDB ---------------- */

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB недоступна на этом устройстве'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      STORES.forEach((name) => {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Не удалось открыть IndexedDB'));
    req.onblocked = () => reject(new Error('IndexedDB заблокирована другой вкладкой'));
  });
  return dbPromise;
}

async function idbGet(store, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(store, key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Транзакция отменена'));
  });
}

async function idbDelete(store, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

async function idbValues(store) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

/* ---------------- утилиты ---------------- */

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, patch) {
  const out = base;
  if (!isPlainObject(patch)) return out;
  Object.keys(patch).forEach((key) => {
    const pv = patch[key];
    const bv = out[key];
    if (isPlainObject(pv) && isPlainObject(bv)) {
      out[key] = deepMerge(bv, pv);
    } else if (pv !== undefined) {
      out[key] = pv;
    }
  });
  return out;
}

export function normalizeSettings(raw) {
  const base = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  const merged = deepMerge(base, raw || {});
  if (merged.ai.mode !== 'pro') merged.ai.mode = 'cheap';
  if (!merged.ai.providers || typeof merged.ai.providers !== 'object') {
    merged.ai.providers = JSON.parse(JSON.stringify(DEFAULT_SETTINGS.ai.providers));
  }
  return merged;
}

/* ---------------- настройки ---------------- */

export async function loadSettings() {
  let raw = null;
  try {
    raw = await idbGet('kv', 'settings');
  } catch (err) {
    raw = null;
  }
  if (!raw) {
    try {
      raw = JSON.parse(localStorage.getItem(LS_SETTINGS) || 'null');
    } catch (err) {
      raw = null;
    }
  }
  return normalizeSettings(raw);
}

export async function saveSettings(settings) {
  const clean = normalizeSettings(settings);
  try {
    await idbPut('kv', 'settings', clean);
  } catch (err) {
    /* IndexedDB может быть недоступна в приватном режиме — переживаем */
  }
  try {
    localStorage.setItem(LS_SETTINGS, JSON.stringify(clean));
  } catch (err) {
    /* квота localStorage — не критично, основное в IndexedDB */
  }
  return clean;
}

/* ---------------- проекты ---------------- */

export async function getProjects() {
  let list = [];
  try {
    list = await idbValues('projects');
  } catch (err) {
    list = [];
  }
  if (!list || !list.length) {
    try {
      const mirrored = JSON.parse(localStorage.getItem(LS_PROJECTS) || '[]');
      if (Array.isArray(mirrored)) list = mirrored;
    } catch (err) {
      list = [];
    }
  }
  return (list || []).filter((p) => p && p.id).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export async function saveProject(project) {
  const item = Object.assign({}, project);
  if (!item.id) item.id = 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  if (!item.createdAt) item.createdAt = Date.now();
  item.updatedAt = Date.now();
  try {
    await idbPut('projects', item.id, item);
  } catch (err) {
    /* ниже зеркало */
  }
  try {
    const all = await getProjects();
    const next = all.filter((p) => p.id !== item.id).concat([item]);
    localStorage.setItem(LS_PROJECTS, JSON.stringify(next));
  } catch (err) {
    /* ignore */
  }
  return item;
}

export async function deleteProject(id) {
  try {
    await idbDelete('projects', id);
  } catch (err) {
    /* ignore */
  }
  try {
    await idbDelete('chats', id);
  } catch (err) {
    /* ignore */
  }
  try {
    const all = (await getProjects()).filter((p) => p.id !== id);
    localStorage.setItem(LS_PROJECTS, JSON.stringify(all));
  } catch (err) {
    /* ignore */
  }
  return true;
}

/* ---------------- чаты и черновики ---------------- */

export async function getChat(projectId) {
  if (!projectId) return [];
  try {
    const list = await idbGet('chats', projectId);
    return Array.isArray(list) ? list : [];
  } catch (err) {
    return [];
  }
}

export async function saveChat(projectId, messages) {
  if (!projectId) return false;
  const trimmed = (messages || []).slice(-CHAT_LIMIT);
  try {
    await idbPut('chats', projectId, trimmed);
    return true;
  } catch (err) {
    return false;
  }
}

export async function clearChat(projectId) {
  if (!projectId) return false;
  try {
    await idbDelete('chats', projectId);
    return true;
  } catch (err) {
    return false;
  }
}

export async function saveDraft(projectId, text) {
  if (!projectId) return false;
  try {
    await idbPut('drafts', projectId, String(text || ''));
    return true;
  } catch (err) {
    return false;
  }
}

export async function getDraft(projectId) {
  if (!projectId) return '';
  try {
    const value = await idbGet('drafts', projectId);
    return typeof value === 'string' ? value : '';
  } catch (err) {
    return '';
  }
}

/* ---------------- Web Crypto: AES-GCM ---------------- */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(String(b64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function cryptoAvailable() {
  return !!(window.crypto && window.crypto.subtle && window.crypto.getRandomValues);
}

async function deriveKey(password, salt) {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(String(password)),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptJSON(obj, password) {
  if (!cryptoAvailable()) throw new Error('Web Crypto недоступен (нужен HTTPS-контекст)');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const plain = textEncoder.encode(JSON.stringify(obj));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
  return {
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    data: bytesToBase64(cipher)
  };
}

export async function decryptJSON(doc, password) {
  if (!cryptoAvailable()) throw new Error('Web Crypto недоступен (нужен HTTPS-контекст)');
  if (!doc || !doc.salt || !doc.iv || !doc.data) throw new Error('Повреждённый зашифрованный файл');
  const salt = base64ToBytes(doc.salt);
  const iv = base64ToBytes(doc.iv);
  const data = base64ToBytes(doc.data);
  const key = await deriveKey(password, salt);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
  } catch (err) {
    throw new Error('Неверный пароль или повреждённый файл');
  }
  return JSON.parse(textDecoder.decode(plain));
}

/* ---------------- экспорт / импорт ---------------- */

export async function exportAll(password) {
  const settings = await loadSettings();
  const projects = await getProjects();
  const chats = {};
  for (let i = 0; i < projects.length; i++) {
    const p = projects[i];
    chats[p.id] = await getChat(p.id);
  }
  const payload = {
    app: 'gitsmith-ai',
    schema: 1,
    exportedAt: new Date().toISOString(),
    settings,
    projects,
    chats
  };

  const pwd = String(password || '').trim();
  if (!pwd) {
    return {
      app: 'gitsmith-ai',
      schema: 1,
      encrypted: false,
      exportedAt: payload.exportedAt,
      payload
    };
  }

  const box = await encryptJSON(payload, pwd);
  return {
    app: 'gitsmith-ai',
    schema: 1,
    encrypted: true,
    kdf: 'PBKDF2-SHA256-150000',
    cipher: 'AES-GCM-256',
    exportedAt: payload.exportedAt,
    salt: box.salt,
    iv: box.iv,
    data: box.data
  };
}

export async function importAll(doc, password) {
  if (!doc || typeof doc !== 'object') throw new Error('Некорректный JSON-файл');

  let payload;
  if (doc.encrypted) {
    const pwd = String(password || '').trim();
    if (!pwd) throw new Error('Файл зашифрован — введи пароль');
    payload = await decryptJSON(doc, pwd);
  } else {
    payload = doc.payload || doc;
  }

  if (!payload || typeof payload !== 'object') throw new Error('В файле нет данных приложения');

  const settings = normalizeSettings(payload.settings || {});
  await saveSettings(settings);

  const projects = Array.isArray(payload.projects) ? payload.projects : [];
  for (let i = 0; i < projects.length; i++) {
    const p = projects[i];
    if (!p || !p.owner || !p.repo) continue;
    await saveProject(p);
  }

  const chats = payload.chats && typeof payload.chats === 'object' ? payload.chats : {};
  const keys = Object.keys(chats);
  for (let i = 0; i < keys.length; i++) {
    const id = keys[i];
    const list = Array.isArray(chats[id]) ? chats[id] : [];
    await saveChat(id, list);
  }

  return { projects: projects.length, chats: keys.length };
}
