/* db.js — IndexedDB (основное) + localStorage (зеркало) + AES-GCM экспорт + снапшоты коммитов */

const DB_NAME = 'gitsmith-ai';
const DB_VERSION = 2;
const STORES = ['kv', 'projects', 'chats', 'drafts', 'snapshots'];
const LS_SETTINGS = 'gs.settings.v1';
const LS_PROJECTS = 'gs.projects.v1';
const CHAT_LIMIT = 80;
const SNAP_LIMIT = 40;

export const DEFAULT_SETTINGS = {
  ai: {
    activeProvider: 'openrouter',
    mode: 'cheap',
    providers: {
      polza: { apiKey: '', baseUrl: 'https://polza.ai/api/v1', modelCheap: 'deepseek/deepseek-chat', modelPro: 'anthropic/claude-sonnet-4.5', modelRouter: 'deepseek/deepseek-chat' },
      proxyapi: { apiKey: '', baseUrl: 'https://api.proxyapi.ru/openai/v1', modelCheap: 'gpt-4o-mini', modelPro: 'gpt-4.1', modelRouter: 'gpt-4o-mini' },
      openrouter: { apiKey: '', baseUrl: 'https://openrouter.ai/api/v1', modelCheap: 'deepseek/deepseek-chat', modelPro: 'anthropic/claude-sonnet-4.5', modelRouter: 'google/gemini-2.5-flash' },
      google: { apiKey: '', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', modelCheap: 'gemini-2.5-flash', modelPro: 'gemini-2.5-pro', modelRouter: 'gemini-2.5-flash' },
      custom: { apiKey: '', baseUrl: '', modelCheap: '', modelPro: '', modelRouter: '' }
    }
  },
  tokens: { session: { input: 0, output: 0 }, total: { input: 0, output: 0 } },
  ui: { activeProjectId: null, maxFiles: 3, maxFileChars: 14000, maxTreeFiles: 400 },
  guard: { diffPercent: 30, timeoutMs: 180000, retries: 2, autoDiagnose: true },
  onboarding: { done: false, step: 1, idea: '', answers: {}, questions: [] }
};

let dbPromise = null;
const te = new TextEncoder();
const td = new TextDecoder();

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) { reject(new Error('IndexedDB недоступна')); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      STORES.forEach((n) => { if (!db.objectStoreNames.contains(n)) db.createObjectStore(n); });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Не удалось открыть IndexedDB'));
  });
  return dbPromise;
}

async function idbGet(store, key) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const req = db.transaction(store, 'readonly').objectStore(store).get(key);
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

async function idbPut(store, key, value) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => res(true);
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error || new Error('Транзакция отменена'));
  });
}

async function idbDel(store, key) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => res(true);
    tx.onerror = () => rej(tx.error);
  });
}

async function idbAll(store) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const req = db.transaction(store, 'readonly').objectStore(store).getAll();
    req.onsuccess = () => res(req.result || []);
    req.onerror = () => rej(req.error);
  });
}

function isPlain(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

export function deepMerge(base, patch) {
  if (!isPlain(patch)) return base;
  Object.keys(patch).forEach((k) => {
    const pv = patch[k];
    const bv = base[k];
    if (isPlain(pv) && isPlain(bv)) base[k] = deepMerge(bv, pv);
    else if (pv !== undefined) base[k] = pv;
  });
  return base;
}

export function normalizeSettings(raw) {
  const base = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  const merged = deepMerge(base, raw || {});
  if (merged.ai.mode !== 'pro') merged.ai.mode = 'cheap';
  if (!isPlain(merged.ai.providers)) merged.ai.providers = JSON.parse(JSON.stringify(DEFAULT_SETTINGS.ai.providers));
  if (!isPlain(merged.guard)) merged.guard = Object.assign({}, DEFAULT_SETTINGS.guard);
  if (!isPlain(merged.onboarding)) merged.onboarding = Object.assign({}, DEFAULT_SETTINGS.onboarding);
  return merged;
}

export async function loadSettings() {
  let raw = null;
  try { raw = await idbGet('kv', 'settings'); } catch (e) { raw = null; }
  if (!raw) { try { raw = JSON.parse(localStorage.getItem(LS_SETTINGS) || 'null'); } catch (e) { raw = null; } }
  return normalizeSettings(raw);
}

export async function saveSettings(settings) {
  const clean = normalizeSettings(settings);
  try { await idbPut('kv', 'settings', clean); } catch (e) { /* зеркало ниже */ }
  try { localStorage.setItem(LS_SETTINGS, JSON.stringify(clean)); } catch (e) { /* квота */ }
  return clean;
}

export async function getProjects() {
  let list = [];
  try { list = await idbAll('projects'); } catch (e) { list = []; }
  if (!list || !list.length) {
    try {
      const m = JSON.parse(localStorage.getItem(LS_PROJECTS) || '[]');
      if (Array.isArray(m)) list = m;
    } catch (e) { list = []; }
  }
  return (list || []).filter((p) => p && p.id).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export async function saveProject(project) {
  const item = Object.assign({}, project);
  if (!item.id) item.id = 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  if (!item.createdAt) item.createdAt = Date.now();
  item.updatedAt = Date.now();
  try { await idbPut('projects', item.id, item); } catch (e) { /* зеркало */ }
  try {
    const all = await getProjects();
    localStorage.setItem(LS_PROJECTS, JSON.stringify(all.filter((p) => p.id !== item.id).concat([item])));
  } catch (e) { /* ignore */ }
  return item;
}

export async function deleteProject(id) {
  try { await idbDel('projects', id); } catch (e) { /* ignore */ }
  try { await idbDel('chats', id); } catch (e) { /* ignore */ }
  try {
    const all = (await getProjects()).filter((p) => p.id !== id);
    localStorage.setItem(LS_PROJECTS, JSON.stringify(all));
  } catch (e) { /* ignore */ }
  return true;
}

export async function getChat(projectId) {
  if (!projectId) return [];
  try {
    const list = await idbGet('chats', projectId);
    return Array.isArray(list) ? list : [];
  } catch (e) { return []; }
}

export async function saveChat(projectId, messages) {
  if (!projectId) return false;
  const trimmed = (messages || []).slice(-CHAT_LIMIT);
  try { await idbPut('chats', projectId, trimmed); return true; } catch (e) { return false; }
}

export async function clearChat(projectId) {
  if (!projectId) return false;
  try { await idbDel('chats', projectId); return true; } catch (e) { return false; }
}

export async function saveDraft(projectId, text) {
  if (!projectId) return false;
  try { await idbPut('drafts', projectId, String(text || '')); return true; } catch (e) { return false; }
}

export async function getDraft(projectId) {
  if (!projectId) return '';
  try {
    const v = await idbGet('drafts', projectId);
    return typeof v === 'string' ? v : '';
  } catch (e) { return ''; }
}

/* ---------- снапшоты для отката ---------- */

export async function saveSnapshot(projectId, snapshot) {
  const snap = Object.assign({}, snapshot);
  if (!snap.id) snap.id = 's_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  snap.projectId = projectId;
  snap.createdAt = snap.createdAt || Date.now();
  try {
    await idbPut('snapshots', snap.id, snap);
    const all = (await idbAll('snapshots')).filter((s) => s && s.projectId === projectId)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    while (all.length > SNAP_LIMIT) {
      const old = all.shift();
      try { await idbDel('snapshots', old.id); } catch (e) { /* ignore */ }
    }
  } catch (e) { /* снапшот не критичен для работы */ }
  return snap;
}

export async function getSnapshot(id) {
  if (!id) return null;
  try { return (await idbGet('snapshots', id)) || null; } catch (e) { return null; }
}

export async function listSnapshots(projectId) {
  try {
    const all = await idbAll('snapshots');
    return (all || []).filter((s) => s && s.projectId === projectId).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  } catch (e) { return []; }
}

export async function deleteSnapshot(id) {
  try { await idbDel('snapshots', id); return true; } catch (e) { return false; }
}

/* ---------- Web Crypto ---------- */

function bytesToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function cryptoOk() { return !!(window.crypto && window.crypto.subtle && window.crypto.getRandomValues); }

async function deriveKey(password, salt) {
  const base = await crypto.subtle.importKey('raw', te.encode(String(password)), { name: 'PBKDF2' }, false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function encryptJSON(obj, password) {
  if (!cryptoOk()) throw new Error('Web Crypto недоступен (нужен HTTPS-контекст)');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(JSON.stringify(obj)));
  return { salt: bytesToBase64(salt), iv: bytesToBase64(iv), data: bytesToBase64(cipher) };
}

export async function decryptJSON(doc, password) {
  if (!cryptoOk()) throw new Error('Web Crypto недоступен (нужен HTTPS-контекст)');
  if (!doc || !doc.salt || !doc.iv || !doc.data) throw new Error('Повреждённый зашифрованный файл');
  const key = await deriveKey(password, base64ToBytes(doc.salt));
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(doc.iv) }, key, base64ToBytes(doc.data));
  } catch (e) { throw new Error('Неверный пароль или повреждённый файл'); }
  return JSON.parse(td.decode(plain));
}

export async function exportAll(password) {
  const settings = await loadSettings();
  const projects = await getProjects();
  const chats = {};
  for (let i = 0; i < projects.length; i++) chats[projects[i].id] = await getChat(projects[i].id);
  const snapshots = [];
  for (let i = 0; i < projects.length; i++) {
    const list = await listSnapshots(projects[i].id);
    list.slice(0, 10).forEach((s) => snapshots.push(s));
  }
  const payload = { app: 'gitsmith-ai', schema: 2, exportedAt: new Date().toISOString(), settings, projects, chats, snapshots };
  const pwd = String(password || '').trim();
  if (!pwd) return { app: 'gitsmith-ai', schema: 2, encrypted: false, exportedAt: payload.exportedAt, payload };
  const box = await encryptJSON(payload, pwd);
  return {
    app: 'gitsmith-ai', schema: 2, encrypted: true, kdf: 'PBKDF2-SHA256-150000',
    cipher: 'AES-GCM-256', exportedAt: payload.exportedAt,
    salt: box.salt, iv: box.iv, data: box.data
  };
}

export async function importAll(doc, password) {
  if (!doc || typeof doc !== 'object') throw new Error('Некорректный JSON-файл');
  let payload;
  if (doc.encrypted) {
    const pwd = String(password || '').trim();
    if (!pwd) throw new Error('Файл зашифрован — введи пароль');
    payload = await decryptJSON(doc, pwd);
  } else payload = doc.payload || doc;
  if (!payload || typeof payload !== 'object') throw new Error('В файле нет данных приложения');

  await saveSettings(normalizeSettings(payload.settings || {}));
  const projects = Array.isArray(payload.projects) ? payload.projects : [];
  for (let i = 0; i < projects.length; i++) {
    const p = projects[i];
    if (p && p.owner && p.repo) await saveProject(p);
  }
  const chats = payload.chats && typeof payload.chats === 'object' ? payload.chats : {};
  const keys = Object.keys(chats);
  for (let i = 0; i < keys.length; i++) await saveChat(keys[i], Array.isArray(chats[keys[i]]) ? chats[keys[i]] : []);
  const snaps = Array.isArray(payload.snapshots) ? payload.snapshots : [];
  for (let i = 0; i < snaps.length; i++) {
    if (snaps[i] && snaps[i].id && snaps[i].projectId) {
      try { await idbPut('snapshots', snaps[i].id, snaps[i]); } catch (e) { /* ignore */ }
    }
  }
  return { projects: projects.length, chats: keys.length, snapshots: snaps.length };
}
