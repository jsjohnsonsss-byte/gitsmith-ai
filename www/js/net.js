/* net.js — универсальный сетевой слой.
   В APK: нативный CapacitorHttp (обход CORS, без preflight).
   В браузере: стандартный fetch + опциональный CORS-прокси.
   Стриминга нет намеренно: XML-протокол собирается целиком, а этапы показываются индикатором.

   Минимальный CORS-прокси для PWA (Cloudflare Worker, 12 строк) — если провайдер блокирует браузер:
     export default { async fetch(req) {
       const url = new URL(req.url).searchParams.get('url');
       if (!url) return new Response('url required', { status: 400 });
       const init = { method: req.method, headers: {} };
       for (const [k,v] of req.headers) if (!['host','origin','referer','content-length'].includes(k)) init.headers[k] = v;
       if (req.method !== 'GET' && req.method !== 'HEAD') init.body = await req.text();
       const r = await fetch(url, init);
       return new Response(await r.body, { status: r.status, headers: {
         'content-type': r.headers.get('content-type') || 'application/json',
         'access-control-allow-origin': '*' } });
     } };
   Сохрани шаблон вида  https://my-proxy.workers.dev/?url={url}  в настройках.
*/

const CAP_TIMEOUT_MAX = 300000;

export function isNative() {
  try {
    const C = window.Capacitor;
    return !!(C && typeof C.isNativePlatform === 'function' && C.isNativePlatform());
  } catch (e) {
    return false;
  }
}

function capHttp() {
  try {
    const C = window.Capacitor;
    if (C && C.Plugins && C.Plugins.CapacitorHttp) return C.Plugins.CapacitorHttp;
  } catch (e) { /* noop */ }
  return null;
}

export function abortError() {
  const e = new Error('Операция отменена');
  e.name = 'AbortError';
  return e;
}

export function isAbortError(err) {
  return !!err && (err.name === 'AbortError' || err.code === 'ABORT');
}

export function base64ToBytes(b64) {
  const bin = atob(String(b64 || '').replace(/[\r\n\s]/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function headersFrom(obj) {
  const map = {};
  if (!obj) return { get: () => undefined };
  if (typeof obj.get === 'function' && typeof obj.forEach === 'function') {
    return { get: (k) => obj.get(k) };
  }
  Object.keys(obj).forEach((k) => { map[String(k).toLowerCase()] = obj[k]; });
  return { get: (k) => (k ? map[String(k).toLowerCase()] : undefined) };
}

export function applyProxy(proxy, url) {
  const tpl = String(proxy || '').trim();
  if (!tpl) return url;
  if (tpl.indexOf('{url}') >= 0) return tpl.replace(/\{url\}/g, encodeURIComponent(url));
  return tpl.replace(/\/+$/, '') + (tpl.indexOf('?') >= 0 ? '&' : '?') + 'url=' + encodeURIComponent(url);
}

export async function universalFetch(url, options) {
  const o = options || {};
  const opts = {
    method: String(o.method || 'GET').toUpperCase(),
    headers: o.headers || {},
    body: o.body === undefined ? null : o.body,
    signal: o.signal || null,
    timeoutMs: Math.min(Number(o.timeoutMs) || 180000, CAP_TIMEOUT_MAX),
    proxy: String(o.proxy || '').trim(),
    responseType: o.responseType === 'arraybuffer' ? 'arraybuffer' : 'text'
  };

  const payload = opts.body == null
    ? null
    : (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));

  if (capHttp() && isNative()) return nativeFetch(url, Object.assign({}, opts, { payload: payload }));
  return browserFetch(url, Object.assign({}, opts, { payload: payload }));
}

async function browserFetch(url, o) {
  const target = o.proxy ? applyProxy(o.proxy, url) : url;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, o.timeoutMs);
  let extHandler = null;

  if (o.signal) {
    if (o.signal.aborted) { clearTimeout(timer); throw abortError(); }
    extHandler = () => ctrl.abort();
    o.signal.addEventListener('abort', extHandler, { once: true });
  }

  let res;
  try {
    res = await fetch(target, {
      method: o.method,
      headers: o.headers,
      body: o.payload,
      signal: ctrl.signal,
      cache: 'no-store',
      mode: 'cors',
      credentials: 'omit',
      redirect: 'follow'
    });
  } catch (err) {
    if (extHandler) o.signal.removeEventListener('abort', extHandler);
    clearTimeout(timer);
    if (err && err.name === 'AbortError') {
      if (timedOut) {
        const t = new Error('Таймаут: сервер не ответил за ' + Math.round(o.timeoutMs / 1000) + ' с');
        t.name = 'TimeoutError';
        t.transient = true;
        throw t;
      }
      throw abortError();
    }
    const net = new Error(o.proxy
      ? 'Сетевой сбой через прокси. Проверь прокси и интернет: ' + (err && err.message ? err.message : 'fetch failed')
      : 'Сеть недоступна или запрос заблокирован CORS. В APK используется нативный HTTP-слой, в браузере укажи CORS-прокси в настройках.');
    net.transient = true;
    net.code = 'NETWORK';
    throw net;
  }

  if (extHandler) o.signal.removeEventListener('abort', extHandler);
  clearTimeout(timer);

  let text = '';
  let bytes = null;
  try {
    if (o.responseType === 'arraybuffer') {
      const buf = await res.arrayBuffer();
      bytes = new Uint8Array(buf);
    } else {
      text = await res.text();
    }
  } catch (err) {
    if (err && err.name === 'AbortError') throw abortError();
    text = '';
  }

  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText || '',
    headers: headersFrom(res.headers),
    text: text,
    bytes: () => bytes,
    mode: o.proxy ? 'proxy' : 'direct'
  };
}

async function nativeFetch(url, o) {
  const plugin = capHttp();
  if (!plugin) return browserFetch(url, o);

  if (o.signal && o.signal.aborted) throw abortError();

  let res;
  try {
    res = await plugin.request({
      url: url,
      method: o.method,
      headers: o.headers,
      data: o.payload == null ? undefined : (o.payload === null ? undefined : safeJson(o.payload, o.headers)),
      responseType: o.responseType === 'arraybuffer' ? 'arraybuffer' : 'text',
      connectTimeout: Math.min(o.timeoutMs, 30000),
      readTimeout: o.timeoutMs,
      followRedirects: true
    });
  } catch (err) {
    if (o.signal && o.signal.aborted) throw abortError();
    const net = new Error('Нативный HTTP-слой: ' + (err && err.message ? err.message : 'сбой запроса'));
    net.transient = true;
    net.code = 'NETWORK';
    throw net;
  }

  if (o.signal && o.signal.aborted) throw abortError();

  const status = Number(res && res.status) || 0;
  let text = '';
  let bytes = null;

  if (o.responseType === 'arraybuffer') {
    if (typeof res.data === 'string') bytes = base64ToBytes(res.data);
    else if (res.data) bytes = new Uint8Array(0);
  } else if (typeof res.data === 'string') {
    text = res.data;
  } else if (res.data != null) {
    text = JSON.stringify(res.data);
  }

  return {
    ok: status >= 200 && status < 300,
    status: status,
    statusText: '',
    headers: headersFrom(res && res.headers),
    text: text,
    bytes: () => bytes,
    mode: 'native'
  };
}

function safeJson(payload, headers) {
  const ct = headers && (headers['Content-Type'] || headers['content-type']);
  if (ct && String(ct).toLowerCase().indexOf('json') >= 0) return payload;
  return payload;
}

export function netInfo(settings) {
  const native = isNative() && !!capHttp();
  const proxy = String((settings && settings.net && settings.net.proxyUrl) || '').trim();
  return {
    native: native,
    proxy: proxy,
    mode: native ? 'native' : proxy ? 'proxy' : 'direct',
    label: native
      ? 'APK · нативный HTTP (CORS обойдён)'
      : proxy
        ? 'PWA · через CORS-прокси'
        : 'PWA · прямые запросы (может блокировать CORS)'
  };
}

/* ---------------- ZIP: минимальный reader для логов Actions (только APK) ---------------- */

function u16(v, o) { return v.getUint16(o, true); }
function u32(v, o) { return v.getUint32(o, true); }

export async function unzipToText(bytes) {
  const out = [];
  if (!bytes || !bytes.byteLength) return out;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= 0 && i > bytes.byteLength - 66000; i--) {
    if (u32(view, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return out;

  const count = u16(view, eocd + 10);
  let offset = u32(view, eocd + 16);

  for (let n = 0; n < count && offset + 46 <= bytes.byteLength; n++) {
    if (u32(view, offset) !== 0x02014b50) break;
    const method = u16(view, offset + 10);
    const compSize = u32(view, offset + 20);
    const nameLen = u16(view, offset + 28);
    const extraLen = u16(view, offset + 30);
    const commentLen = u16(view, offset + 32);
    const localOff = u32(view, offset + 42);
    const name = new TextDecoder('utf-8').decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    offset += 46 + nameLen + extraLen + commentLen;

    if (localOff + 30 > bytes.byteLength) continue;
    if (u32(view, localOff) !== 0x04034b50) continue;
    const lNameLen = u16(view, localOff + 26);
    const lExtraLen = u16(view, localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > bytes.byteLength) continue;
    const raw = bytes.subarray(dataStart, dataStart + compSize);

    let decoded = null;
    if (method === 0) {
      decoded = raw;
    } else if (method === 8 && typeof DecompressionStream !== 'undefined') {
      try {
        const ds = new DecompressionStream('deflate-raw');
        const stream = new Blob([raw]).stream().pipeThrough(ds);
        const buf = await new Response(stream).arrayBuffer();
        decoded = new Uint8Array(buf);
      } catch (e) {
        decoded = null;
      }
    }
    if (decoded) out.push({ name: name, text: new TextDecoder('utf-8', { fatal: false }).decode(decoded) });
  }
  return out;
}
