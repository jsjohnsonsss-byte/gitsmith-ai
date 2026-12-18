/* guard.js — санитайзер рендера, спойлеры кода, Diff Guard, тайминги */

const MAX_RENDER_CHARS = 24000;
const MAX_CODE_CHARS = 60000;
const COLLAPSE_LINES = 12;

export function escapeHTML(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeUrl(u) {
  const s = String(u || '').trim();
  if (/^https?:\/\/[^\s"'<>]+$/i.test(s)) return s;
  return '';
}

function inlineFormat(escaped) {
  let out = escaped;
  out = out.replace(/`([^`\n]{1,200})`/g, (m, code) => '<code class="inl">' + code + '</code>');
  out = out.replace(/\*\*([^*\n]{1,300})\*\*/g, '<b>$1</b>');
  out = out.replace(/\[([^\]\n]{1,120})\]\(([^)\s]{1,300})\)/g, (m, text, url) => {
    const u = safeUrl(url);
    return u ? '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + text + '</a>' : text;
  });
  return out;
}

function renderCodeBlock(lang, code) {
  const label = (lang || 'text').toLowerCase().slice(0, 12);
  const full = String(code == null ? '' : code);
  const shown = full.length > MAX_CODE_CHARS
    ? full.slice(0, MAX_CODE_CHARS) + '\n… [фрагмент обрезан для отображения]'
    : full;
  const lines = shown.split('\n').length;
  const long = lines > COLLAPSE_LINES || shown.length > 1400;
  return (
    '<details class="cb"' + (long ? '' : ' open') + '>' +
    '<summary class="cb__sum"><span class="cb__lang">' + escapeHTML(label + ' · ' + lines + ' стр.') +
    '</span><button class="cb__copy" type="button" data-copy-code="1">Копировать</button></summary>' +
    '<pre class="cb__pre"><code>' + escapeHTML(shown) + '</code></pre>' +
    '</details>'
  );
}

export function renderRichText(raw) {
  let text = String(raw == null ? '' : raw);
  if (text.length > MAX_RENDER_CHARS) {
    text = text.slice(0, MAX_RENDER_CHARS) + '\n\n… [сообщение обрезано для отображения]';
  }
  const fences = text.split('```');
  if (fences.length % 2 === 0) text += '\n```';

  const re = /```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out += inlineFormat(escapeHTML(text.slice(last, m.index)));
    out += renderCodeBlock(m[1], m[2]);
    last = m.index + m[0].length;
  }
  if (last < text.length) out += inlineFormat(escapeHTML(text.slice(last)));
  return out;
}

export function diffGuard(oldText, newText, task) {
  const oldLen = String(oldText == null ? '' : oldText).length;
  const newLen = String(newText == null ? '' : newText).length;
  if (oldLen === 0) return { blocked: false, removedPct: 0, oldLen, newLen, reason: '' };
  const removedPct = Math.round((1 - newLen / oldLen) * 100);
  const intent = String(task || '');
  const allowShrink = /(удали|удалить|сократи|сократить|убери|убрать|рефактор|перепиши|очисти|минимиз|remove|delete|shrink|rewrite|refactor|clean|minify)/i.test(intent);
  const blocked = removedPct >= 30 && !allowShrink;
  return {
    blocked,
    removedPct,
    oldLen,
    newLen,
    reason: blocked ? 'объём уменьшился на ' + removedPct + '% (' + oldLen + ' → ' + newLen + ' симв.)' : ''
  };
}

export function sanitizePath(p) {
  let s = String(p == null ? '' : p).trim();
  s = s.replace(/^["'`]+|["'`]+$/g, '');
  s = s.replace(/\\/g, '/');
  s = s.replace(/^\.\//, '');
  s = s.replace(/^\/+/, '');
  s = s.replace(/\/{2,}/g, '/');
  if (!s || s.indexOf('..') >= 0) return '';
  return s.slice(0, 300);
}

export async function sleep(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

export function backoffDelay(attempt, base, cap) {
  const b = base || 800;
  const c = cap || 12000;
  const exp = Math.min(c, b * Math.pow(2, Math.max(0, attempt - 1)));
  return Math.round(exp * (0.7 + Math.random() * 0.6));
}

export function isTransientStatus(status) {
  return status === 408 || status === 425 || status === 429 || status === 500 ||
    status === 502 || status === 503 || status === 504 || status === 0;
}

export function isAbort(err) {
  return !!err && (err.name === 'AbortError' || err.code === 'ABORT');
}

export function fmtNum(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) return (num / 1000000).toFixed(2) + 'M';
  if (num >= 1000) return (num / 1000).toFixed(1) + 'k';
  return String(num);
}

export function timeAgo(ts) {
  const d = Date.now() - (Number(ts) || 0);
  if (!ts) return '';
  if (d < 60000) return 'только что';
  if (d < 3600000) return Math.round(d / 60000) + ' мин назад';
  if (d < 86400000) return Math.round(d / 3600000) + ' ч назад';
  return Math.round(d / 86400000) + ' дн назад';
}

export function debounce(fn, ms) {
  let t = null;
  return function debounced() {
    const args = arguments;
    clearTimeout(t);
    t = setTimeout(() => fn.apply(null, args), ms);
  };
}

export function countLines(text) {
  const s = String(text || '');
  if (!s) return 0;
  return s.split('\n').length;
}
