// On-demand machine translation for child-Agent self-reports.
// Nothing is sent anywhere until the user clicks the translate button.
// The original text always stays in fleet state and in the UI.

const cache = new Map();
const MAX_CHARS = 6000;
const MAX_CACHE = 40;

function chunksOf(text, max = 1400) {
  const out = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.45) cut = rest.lastIndexOf('. ', max) + 1;
    if (cut < max * 0.45) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

export async function translateText(raw, { fetchImpl = globalThis.fetch, timeoutMs = 12000 } = {}) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return { text: '', detected: '', provider: 'Google Translate', machine: true, cached: false };
  if (text.length > MAX_CHARS) throw new Error('TEXT_TOO_LONG');
  if (typeof fetchImpl !== 'function') throw new Error('FETCH_UNAVAILABLE');
  const cached = cache.get(text);
  if (cached) return { ...cached, cached: true };
  const pieces = [];
  let detected = '';
  for (const chunk of chunksOf(text)) {
    const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=' + encodeURIComponent(chunk);
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    if (!response || !response.ok) throw new Error('TRANSLATION_HTTP_' + (response ? response.status : 'NA'));
    const data = await response.json();
    if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('TRANSLATION_BAD_RESPONSE');
    if (!detected && typeof data[2] === 'string') detected = data[2];
    const translated = data[0].map((segment) => (Array.isArray(segment) && typeof segment[0] === 'string' ? segment[0] : '')).join('');
    pieces.push(translated);
  }
  const result = { text: pieces.join('').replace(/\n{3,}/g, '\n\n').trim(), detected, provider: 'Google Translate', machine: true, cached: false };
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(text, result);
  return result;
}
