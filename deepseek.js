// DeepSeek web chat client — direct HTTP with auto PoW solving.
require('dotenv').config();
const axios = require('axios');
const { solveChallenge, powHeader } = require('./pow');

const BASE = process.env.DEEPSEEK_WEB_BASE || 'https://chat.deepseek.com';
const TOKEN = process.env.DEEPSEEK_WEB_TOKEN;
const COOKIES = process.env.DS_COOKIES || '';
const DEVICE_ID = process.env.DS_DEVICE_ID || '';
const SHUMEI_DEVICE_ID = process.env.DS_SHUMEI_DEVICE_ID || '';
const SESSION_ID = process.env.DS_CHAT_SESSION_ID || '';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

// Anti-bot risk tokens. The web client fetches short-lived tokens from two
// isomorphic endpoints (TTL in the x-hif-ttl response header, default 600s) and
// sends them on the SSE completion request only. Missing them flags the request
// as a non-official client → 40303 captcha challenge.
const HIF_ENDPOINTS = {
  leim: process.env.DS_HIF_LEIM_URL || 'https://hif-leim.deepseek.com/query',
  dliq: process.env.DS_HIF_DLIQ_URL || 'https://hif-dliq.deepseek.com/query',
};
const HIF_TTL_FALLBACK = 600; // seconds
const HIF_REFRESH_MARGIN = 20; // seconds before expiry to refresh early
const HIF_BACKOFF_MIN = 30; // seconds after a failed fetch
const HIF_BACKOFF_MAX = 600;

const hifCache = {}; // key -> { value, expiresAt }
const hifBackoff = {}; // key -> { until, delay }
const hifInflight = {}; // key -> Promise<string|null>

async function fetchHifToken(key) {
  const url = HIF_ENDPOINTS[key];
  if (!url) return null;
  const now = Date.now();
  if (hifBackoff[key] && hifBackoff[key].until > now) {
    return hifCache[key]?.value || null;
  }
  if (hifInflight[key]) return hifInflight[key];
  hifInflight[key] = (async () => {
    try {
      const resp = await axios.get(url, {
        headers: {
          accept: '*/*',
          origin: BASE,
          referer: `${BASE}/`,
          'user-agent': UA,
        },
        timeout: 8000,
        validateStatus: () => true,
      });
      const value = resp.data?.data?.biz_data?.value;
      if (resp.status !== 200 || !value) throw new Error(`HTTP ${resp.status}`);
      let ttl = Number(resp.headers?.['x-hif-ttl']);
      if (!Number.isFinite(ttl) || ttl <= 0) ttl = HIF_TTL_FALLBACK;
      const ttlMs = Math.max(ttl - HIF_REFRESH_MARGIN, 30) * 1000;
      hifCache[key] = { value: String(value), expiresAt: Date.now() + ttlMs };
      delete hifBackoff[key];
      if (process.env.DEBUG_HIF) console.log(`[hif] ${key} refreshed (ttl ${ttl}s)`);
      return hifCache[key].value;
    } catch (err) {
      const prev = hifBackoff[key]?.delay || HIF_BACKOFF_MIN / 2;
      const delay = Math.min(prev * 2, HIF_BACKOFF_MAX);
      hifBackoff[key] = { delay, until: Date.now() + delay * 1000 };
      if (process.env.DEBUG_HIF) console.log(`[hif] ${key} fetch failed (${err.message}), backoff ${delay}s`);
      // keep serving the stale token if we have one (matches web client behavior)
      return hifCache[key]?.value || null;
    } finally {
      delete hifInflight[key];
    }
  })();
  return hifInflight[key];
}

async function getHifHeaders() {
  const get = async (key) => {
    const c = hifCache[key];
    if (c && c.expiresAt > Date.now()) return c.value;
    return fetchHifToken(key);
  };
  const [leim, dliq] = await Promise.all([get('leim'), get('dliq')]);
  const headers = {};
  if (leim) headers['x-hif-leim'] = leim;
  if (dliq) headers['x-hif-dliq'] = dliq;
  return headers;
}

const baseHeaders = {
  authorization: `Bearer ${TOKEN}`,
  'content-type': 'application/json',
  origin: BASE,
  referer: `${BASE}/`,
  'user-agent': UA,
  'x-client-bundle-id': 'com.deepseek.chat',
  'x-client-locale': 'en_US',
  'x-client-platform': 'web',
  'x-client-timezone-offset': String(-new Date().getTimezoneOffset() * 60),
  'x-client-version': '2.10.2',
  'x-device-id': DEVICE_ID,
  'x-device-model': '',
};

// Conversation state: keep parent_message_id chain within one session
const state = { sessionId: SESSION_ID, parentMessageId: 0, lastResponseId: null };

async function fetchPowHeader(targetPath = '/api/v0/chat/completion') {
  const resp = await axios.post(
    `${BASE}/api/v0/chat/create_pow_challenge`,
    { target_path: targetPath },
    { headers: { ...baseHeaders, cookie: COOKIES }, timeout: 30000 }
  );
  const challenge = resp.data?.data?.biz_data?.challenge;
  if (!challenge) throw new Error('no pow challenge: ' + JSON.stringify(resp.data).slice(0, 300));
  const answer = solveChallenge(challenge);
  return powHeader(answer, targetPath);
}

/** Parse DeepSeek SSE stream → {content, thinking, responseId} */
function parseStream(raw) {
  let content = '';
  let thinking = '';
  let responseId = null;
  let requestId = null;
  let finished = false;
  // Current response fragments (server sends full snapshots; deltas target the last one).
  // Types seen: RESPONSE, THINK (new) / THINKING (legacy), plus ignored types like SEARCH.
  let fragments = [];

  const isThink = (t) => t === 'THINK' || t === 'THINKING';
  const rebuild = () => {
    content = '';
    thinking = '';
    for (const f of fragments) {
      if (f.type === 'RESPONSE') content += f.content;
      else if (isThink(f.type)) thinking += f.content;
    }
  };
  const setFragments = (list) => {
    fragments = list.map((f) => ({ type: f.type, content: f.content || '' }));
    rebuild();
  };
  const appendLast = (delta) => {
    if (!delta) return;
    if (!fragments.length) { content += delta; return; }
    const f = fragments[fragments.length - 1];
    f.content += delta;
    if (f.type === 'RESPONSE') content += delta;
    else if (isThink(f.type)) thinking += delta;
  };

  const chunks = String(raw).split(/\n\n/);
  let lastPath = null; // continuation chunks: {"v":"..."} without p/o append to last patch
  for (const chunk of chunks) {
    const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
    if (!dataLine) continue;
    let data;
    try { data = JSON.parse(dataLine.slice(6)); } catch { continue; }

    // bare continuation: {"v":"..."} after an APPEND patch
    if (typeof data.v === 'string' && data.p === undefined && data.o === undefined) {
      if (lastPath === 'response/fragments/-1/content') appendLast(data.v);
      else if (lastPath === 'thinking/fragments/-1/content') thinking += data.v;
      continue;
    }

    // ready event carries message ids
    if (data.request_message_id !== undefined) {
      requestId = data.request_message_id;
      responseId = data.response_message_id;
      lastPath = null;
      continue;
    }

    // initial response payload with fragments
    if (data.v && data.v.response) {
      setFragments(data.v.response.fragments || []);
      lastPath = null;
      continue;
    }

    // fragments snapshot patch: {"p":"response/fragments","v":[...]}
    if (data.p === 'response/fragments' && Array.isArray(data.v)) {
      setFragments(data.v);
      lastPath = null;
      continue;
    }

    // patch ops
    if (data.p && data.o) {
      lastPath = null;
      if (data.p === 'response/fragments/-1/content' && data.o === 'APPEND') {
        appendLast(data.v);
        lastPath = data.p;
      } else if (data.p === 'thinking/fragments/-1/content' && data.o === 'APPEND') {
        thinking += data.v;
        lastPath = data.p;
      } else if (data.p === 'response/status' && data.v === 'FINISHED') {
        finished = true;
      } else if (data.p === 'response' && data.o === 'BATCH' && Array.isArray(data.v)) {
        for (const item of data.v) {
          if (item.p === 'quasi_status' && item.v === 'FINISHED') finished = true;
          if (item.p === 'message_id') responseId = item.v;
        }
      } else if (data.o === 'SET' && typeof data.v === 'object' && data.v && data.v.fragments) {
        setFragments(data.v.fragments);
      }
    }
  }

  return { content, thinking, responseId, requestId, finished };
}

/** Sync parent_message_id from server (last message id in session) */
async function syncParent() {
  const resp = await axios.get(`${BASE}/api/v0/chat/history_messages`, {
    params: { chat_session_id: state.sessionId, frontend_version: '2.10.2' },
    headers: { ...baseHeaders, cookie: COOKIES },
    timeout: 30000,
    validateStatus: () => true,
  });
  const biz = resp.data?.data?.biz_data;
  if (!biz) throw new Error('history failed: ' + JSON.stringify(resp.data).slice(0, 300));
  const msgs = biz.chat_messages || [];
  const last = msgs.length ? msgs[msgs.length - 1].message_id : 0;
  state.parentMessageId = biz.chat_session?.current_message_id ?? last;
  return state.parentMessageId;
}

/**
 * Send a chat message, returns full assistant reply.
 * @param {string} prompt
 * @param {object} opts - {thinking?: boolean, search?: boolean, system?: string, fresh?: boolean}
 *   fresh=true → create a new chat session for this call (prompt carries full history)
 */
async function chat(prompt, opts = {}) {
  if (opts.fresh) {
    const sid = await createSession();
    if (!sid) throw new Error('failed to create chat session');
  } else if (!state.sessionId) {
    throw new Error('DS_CHAT_SESSION_ID not configured');
  }

  const fullPrompt = opts.system ? `${opts.system}\n\n${prompt}` : prompt;

  // Always start from the server's latest message id (fresh session keeps null parent)
  if (!opts.fresh) await syncParent();

  const doComplete = async () => {
    const [pow, hif] = await Promise.all([fetchPowHeader(), getHifHeaders()]);

    const payload = {
      chat_session_id: state.sessionId,
      parent_message_id: state.parentMessageId,
      model_type: null,
      prompt: fullPrompt,
      ref_file_ids: [],
      thinking_enabled: !!opts.thinking,
      search_enabled: !!opts.search,
      action: null,
      preempt: false,
      shumei_device_id: SHUMEI_DEVICE_ID,
    };

    const resp = await axios.post(`${BASE}/api/v0/chat/completion`, payload, {
      headers: { ...baseHeaders, cookie: COOKIES, ...hif, 'x-ds-pow-response': pow },
      responseType: 'text',
      transformResponse: [(d) => d],
      timeout: 180000,
      validateStatus: () => true,
    });

    if (resp.status !== 200) {
      throw new Error(`completion HTTP ${resp.status}: ${String(resp.data).slice(0, 300)}`);
    }
    const body = String(resp.data);
    if (body.trimStart().startsWith('{')) {
      // JSON error instead of SSE
      throw new Error('completion error: ' + body.slice(0, 300));
    }

    const parsed = parseStream(body);
    if (parsed.responseId) {
      state.parentMessageId = parsed.responseId;
    }
    if (!parsed.content && !parsed.thinking) {
      throw new Error('empty response: ' + body.slice(0, 300));
    }
    if (process.env.DEBUG_STREAM) {
      console.log('[ds] raw bytes:', body.length, '| parsed:', JSON.stringify(parsed.content.slice(0, 100)));
      console.log('[ds] raw tail:', JSON.stringify(body.slice(-600)));
    }
    return parsed;
  };

  try {
    return await doComplete();
  } catch (err) {
    // Stale parent id → re-sync once and retry
    if (/invalid message id/i.test(err.message)) {
      console.log('[ds] stale parent id, re-syncing...');
      await syncParent();
      return await doComplete();
    }
    throw err;
  }
}

/** Try to create a fresh chat session */
async function createSession() {
  const resp = await axios.post(
    `${BASE}/api/v0/chat_session/create`,
    { model_type: null },
    { headers: { ...baseHeaders, cookie: COOKIES }, timeout: 30000, validateStatus: () => true }
  );
  const bd = resp.data?.data?.biz_data;
  const sid = bd?.chat_session_id || bd?.chat_session?.id;
  if (sid) {
    state.sessionId = sid;
    state.parentMessageId = null; // new session → null parent
  }
  return sid || null;
}

function getState() {
  return { sessionId: state.sessionId, parentMessageId: state.parentMessageId };
}

module.exports = { chat, createSession, getState, fetchPowHeader, getHifHeaders };
