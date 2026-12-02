/**
 * 從 HTML 抽正文（作業記憶體用；結果不寫入公開 JSON）。
 * 無額外依賴：meta / article / p 啟發式。
 */

const RESTRICTED = [
  'subscribe to continue',
  'subscription required',
  'paywall',
  'piano-paywall',
  'metered_paywall',
  'members only',
  '會員專享',
  '訂閱後閱讀',
  '付費閱讀',
  '登入後繼續',
  'login to continue',
  'create an account to read',
  'wirecutter-paywall',
  'regwall',
];

export function looksRestricted(html) {
  const h = String(html || '').toLowerCase();
  if (!h) return false;
  return RESTRICTED.some((n) => h.includes(n));
}

function metaContent(html, prop) {
  const re = new RegExp(
    `<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`,
    'i',
  );
  const m = html.match(re);
  if (m) return decodeEntities(m[1].trim());
  const re2 = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`,
    'i',
  );
  const m2 = html.match(re2);
  return m2 ? decodeEntities(m2[1].trim()) : '';
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripTags(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<(?:nav|footer|header|aside|form)[\s\S]*?<\/(?:nav|footer|header|aside|form)>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

function absoluteUrl(base, href) {
  const h = String(href || '').trim();
  if (!h || /^data:/i.test(h)) return '';
  if (h.startsWith('//')) return 'https:' + h;
  try {
    return new URL(h, base).toString();
  } catch {
    return '';
  }
}

function extractParagraphs(html) {
  const scopes = [];
  const article = html.match(/<article\b[\s\S]*?<\/article>/i);
  if (article) scopes.push(article[0]);
  const main = html.match(/<main\b[\s\S]*?<\/main>/i);
  if (main) scopes.push(main[0]);
  scopes.push(html);

  let best = [];
  for (const scope of scopes) {
    const paras = [];
    const re = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
    let m;
    while ((m = re.exec(scope))) {
      const t = stripTags(m[1]);
      if (t.length > 40) paras.push(t);
    }
    if (paras.length > best.length) best = paras;
    if (best.length >= 8) break;
  }
  return best;
}

/**
 * @returns {{ ok: boolean, title: string, text: string, imageUrl: string, canonicalUrl: string, restricted?: boolean, error?: string }}
 */
export function extractArticle(html, pageUrl) {
  const raw = String(html || '');
  if (!raw) return { ok: false, title: '', text: '', imageUrl: '', canonicalUrl: pageUrl, error: '空白 HTML' };
  if (looksRestricted(raw)) {
    return { ok: false, title: '', text: '', imageUrl: '', canonicalUrl: pageUrl, restricted: true, error: '疑似付費／登入牆' };
  }

  let title = metaContent(raw, 'og:title');
  if (!title) {
    const tm = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (tm) title = stripTags(tm[1]).slice(0, 300);
  }
  title = title.slice(0, 300);

  let canonical = pageUrl;
  const can = raw.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i)
    || raw.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i);
  if (can) {
    const abs = absoluteUrl(pageUrl, can[1]);
    if (abs) canonical = abs;
  }

  let imageUrl =
    metaContent(raw, 'og:image') ||
    metaContent(raw, 'twitter:image') ||
    metaContent(raw, 'og:image:url') ||
    '';
  if (imageUrl) imageUrl = absoluteUrl(pageUrl, imageUrl) || imageUrl;

  const paras = extractParagraphs(raw);
  const text = paras.join('\n\n').slice(0, 30000);
  return {
    ok: text.length >= 120,
    title: title || '',
    text,
    imageUrl: imageUrl || '',
    canonicalUrl: canonical,
    error: text.length >= 120 ? undefined : '正文不足',
  };
}
