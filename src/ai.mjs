/**
 * MiniMax 文字：全站共用標籤／短述／是否廣告空稿。
 * 不含會員資料；全文只在記憶體傳給模型。
 */

const TIMEOUT_MS = 90_000;
const BATCH = Math.max(1, Math.min(12, Number(process.env.AI_BATCH || 8)));
const MODEL = (process.env.MINIMAX_MODEL || 'MiniMax-M3.1-Flash').trim();

function minimaxBases() {
  const explicit = (process.env.MINIMAX_BASE_URL || '').trim().replace(/\/$/, '').replace(/\/v1$/, '');
  if (explicit) return [explicit];
  const region = (process.env.MINIMAX_REGION || 'auto').toLowerCase();
  if (region === 'global' || region === 'io') return ['https://api.minimax.io'];
  if (region === 'cn' || region === 'china') return ['https://api.minimaxi.com', 'https://api.minimax.cn'];
  return ['https://api.minimaxi.com', 'https://api.minimax.cn', 'https://api.minimax.io'];
}

function clip(s, max) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return t.slice(0, max);
}

function extractJsonArray(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1].trim() : raw;
  const start = body.indexOf('[');
  const end = body.lastIndexOf(']');
  if (start < 0 || end <= start) return null;
  try {
    const arr = JSON.parse(body.slice(start, end + 1));
    return Array.isArray(arr) ? arr : null;
  } catch {
    return null;
  }
}

async function chatOnce(base, key, messages) {
  const paths = ['/v1/text/chatcompletion_v2', '/v1/chat/completions'];
  let lastErr = 'chat_failed';
  for (const path of paths) {
    const payload = {
      model: MODEL,
      messages,
      stream: false,
      max_completion_tokens: 1800,
      max_tokens: 1800,
      temperature: 0.2,
      reasoning_effort: 'low',
      output_config: { effort: 'low' },
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(base + path, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const body = await res.text();
      if (res.status === 401 || res.status === 403) {
        lastErr = 'invalid_api_key_on_host';
        continue;
      }
      if (!res.ok) {
        lastErr = `http_${res.status}`;
        continue;
      }
      let j;
      try {
        j = JSON.parse(body);
      } catch {
        lastErr = 'bad_json';
        continue;
      }
      const statusCode = j?.base_resp?.status_code != null ? Number(j.base_resp.status_code) : 0;
      if (statusCode !== 0) {
        lastErr = j?.base_resp?.status_msg || `status_${statusCode}`;
        continue;
      }
      const content =
        j?.choices?.[0]?.message?.content ||
        j?.reply ||
        j?.output_text ||
        '';
      if (typeof content === 'string' && content.trim()) {
        return { ok: true, content: content.trim(), base, model: MODEL };
      }
      lastErr = 'empty_content';
    } catch (e) {
      lastErr = e?.message || String(e);
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: lastErr };
}

async function chat(messages) {
  const key = (process.env.MINIMAX_API_KEY || '').trim();
  if (!key) return { ok: false, error: 'missing_api_key' };
  let last = { ok: false, error: 'chat_failed' };
  for (const base of minimaxBases()) {
    last = await chatOnce(base, key, messages);
    if (last.ok) return last;
  }
  return last;
}

function normalizeRow(row, fallbackId) {
  const id = String(row?.id || fallbackId || '').trim();
  const tags = Array.isArray(row?.tags)
    ? row.tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 8)
    : [];
  const junk = Boolean(row?.junk);
  const junkReason = String(row?.junkReason || '').trim().slice(0, 80);
  let brief = clip(row?.brief || row?.summary || '', 120);
  return { id, tags, junk, junkReason, brief };
}

/**
 * 對一批稿（含記憶體正文）產出標籤／短述／junk。
 * @param {Array<{id:string,title:string,summary:string,category:string,body?:string,bodyFetched?:boolean}>} items
 */
export async function enrichBatch(items) {
  if (!items.length) return { ok: true, byId: {}, error: null };
  const key = (process.env.MINIMAX_API_KEY || '').trim();
  if (!key) {
    const byId = {};
    for (const it of items) {
      byId[it.id] = {
        id: it.id,
        tags: Array.isArray(it.tags) ? it.tags.slice(0, 6) : [],
        junk: false,
        junkReason: '',
        brief: clip(it.summary || '', 120),
      };
    }
    return { ok: false, byId, error: 'missing_api_key' };
  }

  const lines = items.map((it, i) => {
    const body = clip(it.body || '', 1400);
    const sum = clip(it.summary || '', 200);
    return [
      `#${i + 1} id=${it.id}`,
      `title: ${clip(it.title || '', 160)}`,
      `category: ${it.category || 'other'}`,
      `rss_summary: ${sum}`,
      `body_fetched: ${it.bodyFetched ? 'yes' : 'no'}`,
      body ? `body_excerpt: ${body}` : 'body_excerpt: (none)',
    ].join('\n');
  });

  const system = [
    '你是新聞策展助手。對每篇稿輸出 JSON 陣列，元素欄位：',
    'id, tags(字串陣列，繁中主題標籤，最多6個), junk(布林：廣告/公告/空稿/上市文件/權證則 true),',
    'junkReason(短字串), brief(一句繁中短述，最多80字)。',
    '只輸出 JSON 陣列，不要其他文字。',
  ].join('');

  const user = `請分析以下 ${items.length} 篇：\n\n${lines.join('\n\n')}`;
  const res = await chat([
    { role: 'system', content: system },
    { role: 'user', content: user },
  ]);

  const byId = {};
  for (const it of items) {
    byId[it.id] = {
      id: it.id,
      tags: Array.isArray(it.tags) ? it.tags.slice(0, 6) : [],
      junk: false,
      junkReason: '',
      brief: clip(it.summary || '', 120),
    };
  }

  if (!res.ok) return { ok: false, byId, error: res.error || 'chat_failed' };
  const arr = extractJsonArray(res.content);
  if (!arr) return { ok: false, byId, error: 'parse_failed' };

  for (const row of arr) {
    const n = normalizeRow(row, '');
    if (!n.id || !byId[n.id]) continue;
    const base = byId[n.id];
    byId[n.id] = {
      id: n.id,
      tags: n.tags.length ? n.tags : base.tags,
      junk: n.junk,
      junkReason: n.junkReason,
      brief: n.brief || base.brief,
    };
  }
  return { ok: true, byId, error: null };
}

export function aiBatchSize() {
  return BATCH;
}
