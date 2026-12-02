/**
 * GitHub Actions 文章過濾：
 * RSS → 去重配額 → 本輪新稿讀全文（記憶體）→ MiniMax 標籤／短述 → 丟棄全文
 * → data/candidates.json + status.json（不含全文與金鑰）
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { extractArticle } from './extract.mjs';
import { enrichBatch, aiBatchSize } from './ai.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const SOURCES_PATH = join(ROOT, 'sources.json');
const OUT_PATH = join(ROOT, 'data', 'candidates.json');
const STATUS_PATH = join(ROOT, 'data', 'status.json');

const CONCURRENCY = 8;
const SOFT_CONCURRENCY = 2;
const GNEWS_CONCURRENCY = 2;
const ARTICLE_CONCURRENCY = 4;
const PER_SOURCE_TIMEOUT_MS = 12_000;
const ARTICLE_TIMEOUT_MS = 15_000;
const PER_SOURCE_MAX = 40;
const HARD_AGE_HOURS = 48;
const SOFT_AGE_HOURS = 168;
const PER_CATEGORY_QUOTA = 100;
const QUOTA_ORDER = ['hk', 'world', 'biz', 'tech', 'sport', 'edu', 'other'];
const QUOTAS = Object.fromEntries(QUOTA_ORDER.map((c) => [c, PER_CATEGORY_QUOTA]));
const TARGET_TOTAL = PER_CATEGORY_QUOTA * QUOTA_ORDER.length;
const SUMMARY_MAX = 280;
const FETCH_BODY_MAX = Math.max(10, Math.min(120, Number(process.env.FETCH_BODY_MAX || 80)));

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

function clip(text, max = SUMMARY_MAX) {
  const s = String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  return s.length <= max ? s : s.slice(0, max);
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function httpsUrl(url) {
  let u = decodeEntities(String(url || '').trim());
  if (!u) return '';
  if (u.startsWith('//')) u = 'https:' + u;
  if (u.toLowerCase().startsWith('http://')) u = 'https://' + u.slice(7);
  return u;
}

function normalizeUrl(url) {
  let u = httpsUrl(url);
  if (!u) return '';
  u = u.replace(/#.*$/, '');
  try {
    const parsed = new URL(u);
    parsed.hash = '';
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|mc_)/i.test(key)) parsed.searchParams.delete(key);
    }
    let out = parsed.toString();
    if (out.endsWith('/')) out = out.slice(0, -1);
    return out;
  } catch {
    return u.replace(/\/$/, '');
  }
}

function cleanTitle(title) {
  let t = String(title || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  t = t.replace(
    /\s+[-\u2013\u2014|｜]\s*(?:Yahoo(?:\s*(?:香港|財經|新聞|體育|科技))?|香港01|信報(?:網站)?|明報|經濟日報|端傳媒(?:Initium(?:\s*Media)?)?|中央社(?:\s*CNA)?|關鍵評論網|TNL(?:\s*The\s*News\s*Lens)?|eZone(?:\.hk)?|Hypebeast|SCMP|BBC(?:\s*News)?|TechCrunch|香港商报|體路(?:\s*Sportsroad)?)\s*$/iu,
    '',
  );
  const m = t.match(/^(.*)\s+[-\u2013\u2014]\s+([^\-\u2013\u2014]{2,28})$/u);
  if (m) {
    const tail = m[2].trim();
    if (
      /網站|新聞|Media|報|網|News|Daily|Times|Post/u.test(tail) ||
      (/^[\u4e00-\u9fffA-Za-z0-9 .·]{2,20}$/u.test(tail) && !/[：:？?]/.test(tail))
    ) {
      t = m[1].trim();
    }
  }
  return t.trim();
}

function unwrapGoogleNews(link, description = '') {
  const desc = String(description || '');
  const hrefRe = /href=["'](https?:\/\/[^"']+)["']/gi;
  let m;
  while ((m = hrefRe.exec(desc))) {
    const href = normalizeUrl(m[1].replace(/&amp;/g, '&'));
    if (!href) continue;
    try {
      const host = new URL(href).hostname.toLowerCase();
      if (!host || host.includes('google.') || host.includes('gstatic.')) continue;
      return href;
    } catch {
      continue;
    }
  }
  const n = normalizeUrl(link);
  if (n && !/news\.google\./i.test(n)) return n;
  return '';
}

function parseFeedDate(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const ts = Date.parse(s);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  return new Date(ts).toISOString();
}

function tagText(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = xml.match(re);
  if (!m) return '';
  return m[1]
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tagAttr(xml, tag, attr) {
  const re = new RegExp(`<${tag}[^>]*\\s${attr}=["']([^"']+)["'][^>]*/?>`, 'i');
  const m = xml.match(re);
  return m ? m[1].trim() : '';
}

function extractItems(xml) {
  const chunks = [];
  const itemRe = /<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi;
  let m;
  while ((m = itemRe.exec(xml))) chunks.push(m[0]);
  return chunks;
}

function parseRssItem(chunk) {
  const title = cleanTitle(tagText(chunk, 'title'));
  let link = tagText(chunk, 'link') || tagAttr(chunk, 'link', 'href');
  if (!link) {
    const linkTag = chunk.match(/<link[^>]*>/i);
    if (linkTag) link = tagAttr(linkTag[0], 'link', 'href');
  }
  const descRaw =
    (chunk.match(/<description[\s\S]*?<\/description>/i) || [''])[0] ||
    (chunk.match(/<summary[\s\S]*?<\/summary>/i) || [''])[0] ||
    '';
  const summary = clip(tagText(chunk, 'description') || tagText(chunk, 'summary') || tagText(chunk, 'content'));
  let imageUrl = '';
  const enc = chunk.match(/<enclosure[^>]*>/i);
  if (enc) {
    const u = tagAttr(enc[0], 'enclosure', 'url');
    const type = tagAttr(enc[0], 'enclosure', 'type');
    if (u && (!type || /image/i.test(type) || /\.(jpe?g|png|gif|webp|avif)(\?|$)/i.test(u))) {
      imageUrl = httpsUrl(u);
    }
  }
  if (!imageUrl) {
    const media = chunk.match(/<(?:media:content|media:thumbnail)[^>]*>/i);
    if (media) {
      imageUrl = httpsUrl(
        tagAttr(media[0], 'media:content', 'url') || tagAttr(media[0], 'media:thumbnail', 'url'),
      );
    }
  }
  if (!imageUrl) {
    const img = descRaw.match(/<img[^>]+src=["']([^"']+)["']/i);
    if (img && !/^data:/i.test(img[1])) imageUrl = httpsUrl(img[1]);
  }
  const publishedAt =
    parseFeedDate(tagText(chunk, 'pubDate')) ||
    parseFeedDate(tagText(chunk, 'updated')) ||
    parseFeedDate(tagText(chunk, 'published'));

  return { title, link: link.trim(), summary, imageUrl, publishedAt, descRaw };
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

function requestHeaders(url) {
  let referer = 'https://www.google.com/';
  try {
    const u = new URL(url);
    referer = `${u.protocol}//${u.host}/`;
  } catch {
    /* keep default */
  }
  return {
    'User-Agent': UA,
    Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.8, */*;q=0.5',
    'Accept-Language': 'zh-HK,zh-TW;q=0.9,zh;q=0.8,en-US;q=0.7,en;q=0.6',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    Referer: referer,
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'cross-site',
  };
}

async function fetchText(url, timeoutMs = PER_SOURCE_TIMEOUT_MS, retries = 2) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        redirect: 'follow',
        headers: requestHeaders(url),
      });
      if (res.status === 403 || res.status === 429 || res.status === 503) {
        lastErr = new Error(`HTTP ${res.status}`);
        await sleep(900 * (attempt + 1) + Math.floor(Math.random() * 500));
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      lastErr = e;
      if (attempt < retries && /aborted|HTTP 403|HTTP 429|HTTP 503/i.test(String(e?.message || e))) {
        await sleep(700 * (attempt + 1));
        continue;
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('fetch failed');
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length || 1) }, () => worker()));
  return out;
}

function categoryOf(source) {
  const c = String(source.category || '').toLowerCase();
  if (QUOTAS[c] != null) return c;
  const tags = Array.isArray(source.tags) ? source.tags : [];
  const blob = tags.join(' ');
  if (/體育|游泳|門球|sports|swim|gateball|奧運|足球|籃球/i.test(blob)) return 'sport';
  if (/\bSEN\b|特殊教育|教育|校園|學校/i.test(blob)) return 'edu';
  if (tags.includes('財經') || tags.includes('商業')) return 'biz';
  if (tags.includes('科技') || tags.includes('AI')) return 'tech';
  if (tags.includes('國際')) return 'world';
  if (tags.includes('香港') || tags.includes('本地')) return 'hk';
  return 'other';
}

function titleKey(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '')
    .slice(0, 80);
}

function makeId(sourceId, url) {
  const h = createHash('sha1').update(`${sourceId}|${url}`).digest('hex').slice(0, 16);
  return `f${h}`;
}

function candidateUrls(source) {
  const urls = [];
  const primary = String(source.url || '').trim();
  if (primary) urls.push(primary);
  const fallbacks = [];
  if (source.fallbackUrl) fallbacks.push(String(source.fallbackUrl).trim());
  if (Array.isArray(source.fallbackUrls)) {
    for (const u of source.fallbackUrls) fallbacks.push(String(u || '').trim());
  }
  for (const u of fallbacks) {
    if (u && !urls.includes(u)) urls.push(u);
  }
  return urls;
}

function parseItemsFromXml(source, xml) {
  const chunks = extractItems(xml);
  const items = [];
  const softCutoff = Date.now() - SOFT_AGE_HOURS * 3600 * 1000;
  let skippedGoogle = 0;
  for (const chunk of chunks) {
    if (items.length >= PER_SOURCE_MAX) break;
    const raw = parseRssItem(chunk);
    if (!raw.title) continue;
    let url = normalizeUrl(raw.link);
    if (/news\.google\./i.test(url || raw.link || '')) {
      url = unwrapGoogleNews(raw.link, raw.descRaw);
      if (!url) {
        skippedGoogle++;
        continue;
      }
    }
    if (!url || !/^https?:\/\//i.test(url)) continue;
    let publishedAt = raw.publishedAt;
    let ts = publishedAt ? Date.parse(publishedAt) : NaN;
    if (!Number.isFinite(ts)) {
      publishedAt = new Date().toISOString();
      ts = Date.now();
    }
    if (ts < softCutoff) continue;
    items.push({
      id: makeId(source.id, url),
      sourceId: source.id,
      sourceName: source.name,
      title: raw.title,
      summary: raw.summary,
      url,
      imageUrl: raw.imageUrl || '',
      publishedAt,
      category: categoryOf(source),
      language: source.language || 'zh-Hant',
      trustScore: Number(source.trustScore) || 0.7,
      tags: Array.isArray(source.tags) ? source.tags.slice() : [],
      _ts: ts,
    });
  }
  return { items, skippedGoogle };
}

async function ingestSource(source) {
  const label = source.name || source.url;
  const urls = candidateUrls(source);
  const errors = [];
  let usedUrl = '';
  let usedFallback = false;

  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    try {
      if (i > 0) await sleep(400 + Math.floor(Math.random() * 400));
      const xml = await fetchText(url);
      const { items, skippedGoogle } = parseItemsFromXml(source, xml);
      usedUrl = url;
      usedFallback = i > 0;
      if (items.length === 0 && /news\.google\./i.test(url)) {
        return {
          ok: true,
          label,
          items: [],
          error: null,
          warning: skippedGoogle > 0 ? `Google 新聞 0 則（解不出原文 ${skippedGoogle}）` : 'Google 新聞 0 則',
          usedUrl,
          usedFallback,
        };
      }
      return {
        ok: true,
        label,
        items,
        error: null,
        warning: usedFallback ? `改用備援源` : null,
        usedUrl,
        usedFallback,
      };
    } catch (e) {
      errors.push(`${url}: ${e?.message || String(e)}`);
    }
  }

  return {
    ok: false,
    label,
    items: [],
    error: errors.join(' | ') || '抓取失敗',
    warning: null,
    usedUrl: '',
    usedFallback: false,
  };
}

function emptyCatBags() {
  return Object.fromEntries(QUOTA_ORDER.map((c) => [c, []]));
}

function filterToQuota(all) {
  all.sort((a, b) => b._ts - a._ts);
  const seenUrl = new Set();
  const seenTitle = new Set();
  const unique = [];
  for (const it of all) {
    const uk = it.url.toLowerCase();
    const tk = titleKey(it.title);
    if (seenUrl.has(uk)) continue;
    if (tk && seenTitle.has(tk)) continue;
    seenUrl.add(uk);
    if (tk) seenTitle.add(tk);
    unique.push(it);
  }

  const perSource = new Map();
  const capped = [];
  for (const it of unique) {
    const n = perSource.get(it.sourceId) || 0;
    if (n >= PER_SOURCE_MAX) continue;
    perSource.set(it.sourceId, n + 1);
    capped.push(it);
  }

  const byCat = emptyCatBags();
  for (const it of capped) {
    const c = byCat[it.category] ? it.category : 'other';
    it.category = c;
    byCat[c].push(it);
  }

  const hardCutoff = Date.now() - HARD_AGE_HOURS * 3600 * 1000;
  const picked = [];
  const shortfall = {};

  for (const cat of QUOTA_ORDER) {
    const quota = QUOTAS[cat];
    const bag = byCat[cat] || [];
    const fresh = bag.filter((it) => it._ts >= hardCutoff);
    const older = bag.filter((it) => it._ts < hardCutoff);
    const chosen = [];
    for (const it of fresh) {
      if (chosen.length >= quota) break;
      chosen.push(it);
    }
    for (const it of older) {
      if (chosen.length >= quota) break;
      chosen.push(it);
    }
    shortfall[cat] = Math.max(0, quota - chosen.length);
    picked.push(...chosen);
  }

  picked.sort((a, b) => b._ts - a._ts);
  return { items: picked, shortfall };
}

function isGoogleSource(source) {
  return /news\.google\./i.test(String(source.url || ''));
}

function isSoftBlocked(source) {
  if (source.softBlock) return true;
  return /mingpao\.com|hket\.com|hkej\.com/i.test(String(source.url || ''));
}

async function loadPrevCandidates() {
  try {
    const j = JSON.parse(await readFile(OUT_PATH, 'utf8'));
    if (j && Array.isArray(j.items)) return j;
  } catch {
    /* empty */
  }
  return { generatedAt: '', items: [] };
}

async function fetchArticleBody(item) {
  try {
    const html = await fetchText(item.url, ARTICLE_TIMEOUT_MS, 1);
    const extracted = extractArticle(html, item.url);
    if (extracted.restricted) {
      return { bodyFetched: false, body: '', imageUrl: item.imageUrl || '', error: extracted.error };
    }
    const imageUrl = item.imageUrl || extracted.imageUrl || '';
    if (extracted.ok && extracted.text) {
      return { bodyFetched: true, body: extracted.text, imageUrl, error: null };
    }
    return { bodyFetched: false, body: '', imageUrl, error: extracted.error || '正文不足' };
  } catch (e) {
    return { bodyFetched: false, body: '', imageUrl: item.imageUrl || '', error: e?.message || String(e) };
  }
}

async function main() {
  const allSources = JSON.parse(await readFile(SOURCES_PATH, 'utf8'));
  if (!Array.isArray(allSources) || !allSources.length) {
    throw new Error('sources.json 空白或格式錯誤');
  }
  const disabled = allSources.filter((s) => s && s.enabled === false);
  const sources = allSources.filter((s) => s && s.enabled !== false);
  if (disabled.length) {
    console.log(`略過已停用來源 ${disabled.length} 個`);
  }
  if (!sources.length) throw new Error('沒有啟用中的來源');

  const prev = await loadPrevCandidates();
  const prevById = new Map();
  for (const it of prev.items || []) {
    if (it?.id) prevById.set(it.id, it);
  }

  const gSources = sources.filter((s) => isGoogleSource(s));
  const softSources = sources.filter((s) => !isGoogleSource(s) && isSoftBlocked(s));
  const otherSources = sources.filter((s) => !isGoogleSource(s) && !isSoftBlocked(s));

  console.log(`抓取 ${otherSources.length} 個一般來源…`);
  const otherResults = await mapPool(otherSources, CONCURRENCY, (src) => ingestSource(src));
  console.log(`抓取 ${softSources.length} 個易擋來源…`);
  await sleep(400);
  const softResults = await mapPool(softSources, SOFT_CONCURRENCY, (src) => ingestSource(src));
  console.log(`抓取 ${gSources.length} 個 Google 新聞來源…`);
  await sleep(500);
  const gResults = await mapPool(gSources, GNEWS_CONCURRENCY, (src) => ingestSource(src));
  const results = [...otherResults, ...softResults, ...gResults];

  const errors = [];
  const warnings = [];
  const all = [];
  let okSources = 0;
  let failSources = 0;
  let fallbackUsed = 0;

  for (const r of results) {
    if (!r.ok) {
      failSources++;
      errors.push(`${r.label}: ${r.error}`);
      console.warn('FAIL', r.label, r.error);
      continue;
    }
    okSources++;
    if (r.usedFallback) fallbackUsed++;
    if (r.warning) {
      warnings.push(`${r.label}: ${r.warning}`);
      console.warn('WARN', r.label, r.warning);
    }
    console.log('OK', r.label, r.items.length, r.usedFallback ? '(fallback)' : '');
    all.push(...r.items);
  }

  const { items: quotaItems, shortfall } = filterToQuota(all);

  // 沿用上一輪已有 AI 訊號；只對新 id 抓正文
  const needBody = [];
  for (const it of quotaItems) {
    const old = prevById.get(it.id);
    if (old && (old.aiBrief || old.bodyFetched === true || old.bodyFetched === false) && Array.isArray(old.aiTags)) {
      it.aiTags = old.aiTags;
      it.aiBrief = old.aiBrief || '';
      it.bodyFetched = Boolean(old.bodyFetched);
      it.junk = Boolean(old.junk);
      it.junkReason = old.junkReason || '';
      if (!it.imageUrl && old.imageUrl) it.imageUrl = old.imageUrl;
      if (old.summary && (!it.summary || it.summary.length < old.summary.length)) {
        it.summary = clip(old.summary);
      }
      continue;
    }
    needBody.push(it);
  }

  const toFetch = needBody.slice(0, FETCH_BODY_MAX);
  console.log(`本輪新稿 ${needBody.length}，抓正文上限 ${FETCH_BODY_MAX}（實際 ${toFetch.length}）…`);

  let bodyOk = 0;
  let bodyFail = 0;
  await mapPool(toFetch, ARTICLE_CONCURRENCY, async (it) => {
    const got = await fetchArticleBody(it);
    it._body = got.body || '';
    it.bodyFetched = Boolean(got.bodyFetched);
    if (got.imageUrl && !it.imageUrl) it.imageUrl = got.imageUrl;
    if (got.bodyFetched) bodyOk++;
    else bodyFail++;
    return got;
  });

  // AI：只分析本輪有抓／需新訊號的稿
  const needAi = toFetch.filter((it) => !it.aiBrief);
  const batchSize = aiBatchSize();
  let aiOk = 0;
  let aiFail = 0;
  const aiErrors = [];

  for (let i = 0; i < needAi.length; i += batchSize) {
    const chunk = needAi.slice(i, i + batchSize);
    const payload = chunk.map((it) => ({
      id: it.id,
      title: it.title,
      summary: it.summary,
      category: it.category,
      tags: it.tags,
      body: it._body || '',
      bodyFetched: Boolean(it.bodyFetched),
    }));
    console.log(`AI 批次 ${Math.floor(i / batchSize) + 1}：${chunk.length} 篇`);
    const res = await enrichBatch(payload);
    if (!res.ok) {
      aiFail += chunk.length;
      if (res.error) aiErrors.push(res.error);
    } else {
      aiOk += chunk.length;
    }
    for (const it of chunk) {
      const row = res.byId[it.id];
      if (!row) continue;
      const mergedTags = [...new Set([...(it.tags || []), ...(row.tags || [])])].slice(0, 10);
      it.tags = mergedTags;
      it.aiTags = row.tags || [];
      it.aiBrief = row.brief || clip(it.summary, 120);
      it.junk = Boolean(row.junk);
      it.junkReason = row.junkReason || '';
      if (row.brief && (!it.summary || it.summary.length < 40)) {
        it.summary = clip(row.brief, SUMMARY_MAX);
      }
    }
    // 立刻丟棄正文
    for (const it of chunk) {
      delete it._body;
    }
  }

  // 未進本輪抓正文的新稿：至少標未讀正文
  for (const it of needBody) {
    if (it.aiBrief == null) {
      it.aiTags = Array.isArray(it.tags) ? it.tags.slice(0, 6) : [];
      it.aiBrief = clip(it.summary, 120);
      it.bodyFetched = Boolean(it.bodyFetched);
      it.junk = Boolean(it.junk);
      it.junkReason = it.junkReason || '';
    }
    delete it._body;
  }

  const publicItems = quotaItems.map((it) => {
    const {
      _ts,
      trustScore,
      _body,
      ...rest
    } = it;
    return {
      id: rest.id,
      sourceId: rest.sourceId,
      sourceName: rest.sourceName,
      title: rest.title,
      summary: clip(rest.summary || rest.aiBrief || '', SUMMARY_MAX),
      url: rest.url,
      imageUrl: rest.imageUrl || '',
      publishedAt: rest.publishedAt,
      category: rest.category,
      language: rest.language || 'zh-Hant',
      tags: Array.isArray(rest.tags) ? rest.tags.slice(0, 10) : [],
      aiTags: Array.isArray(rest.aiTags) ? rest.aiTags.slice(0, 8) : [],
      aiBrief: clip(rest.aiBrief || '', 120),
      bodyFetched: Boolean(rest.bodyFetched),
      junk: Boolean(rest.junk),
      junkReason: rest.junkReason || '',
    };
  });

  const byCat = Object.fromEntries(QUOTA_ORDER.map((c) => [c, 0]));
  let junkCount = 0;
  let fetchedCount = 0;
  for (const it of publicItems) {
    byCat[it.category] = (byCat[it.category] || 0) + 1;
    if (it.junk) junkCount++;
    if (it.bodyFetched) fetchedCount++;
  }

  const generatedAt = new Date().toISOString();
  const payload = {
    generatedAt,
    count: publicItems.length,
    target: TARGET_TOTAL,
    targetPerCategory: PER_CATEGORY_QUOTA,
    categories: byCat,
    shortfall,
    bodyFetched: fetchedCount,
    junkCount,
    errors: errors.slice(0, 20),
    warnings: warnings.slice(0, 20),
    items: publicItems,
  };

  const status = {
    generatedAt,
    count: publicItems.length,
    target: TARGET_TOTAL,
    targetPerCategory: PER_CATEGORY_QUOTA,
    categories: byCat,
    shortfall,
    sourcesTotal: allSources.length,
    sourcesEnabled: sources.length,
    sourcesDisabled: disabled.length,
    sourcesOk: okSources,
    sourcesFail: failSources,
    fallbackUsed,
    bodyFetchOk: bodyOk,
    bodyFetchFail: bodyFail,
    bodyFetchMax: FETCH_BODY_MAX,
    aiOk,
    aiFail,
    junkCount,
    bodyFetched: fetchedCount,
    errors: errors.slice(0, 30),
    warnings: warnings.slice(0, 30),
    aiErrors: aiErrors.slice(0, 10),
  };

  await mkdir(dirname(OUT_PATH), { recursive: true });
  await writeFile(OUT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  await writeFile(STATUS_PATH, JSON.stringify(status, null, 2) + '\n', 'utf8');
  console.log(`寫入 ${OUT_PATH}：${publicItems.length} 則`, byCat);
  console.log(
    `正文 ok=${bodyOk} fail=${bodyFail}；AI ok=${aiOk} fail=${aiFail}；junk=${junkCount}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
