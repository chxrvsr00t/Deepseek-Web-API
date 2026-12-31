// DeepSeekHashV1 PoW solver — extracts the original sponge module from the
// DeepSeek web worker bundle and runs it directly in Node (no browser needed).
const fs = require('fs');
const path = require('path');

const WORKER_PATH = process.env.DS_WORKER_PATH || path.join(__dirname, 'ds_worker.js');

let _handler = null;

function getHandler() {
  if (_handler) return _handler;

  const src = fs.readFileSync(WORKER_PATH, 'utf8');
  const START = 'g=c(p()),y=t=>{';
  const END = ',f={};function s(t)';
  const sIdx = src.indexOf(START);
  const eIdx = src.indexOf(END);
  if (sIdx < 0 || eIdx < 0 || eIdx <= sIdx) {
    throw new Error('PoW worker markers not found in ' + WORKER_PATH);
  }
  // slice from module body to just before the module's closing braces
  const code = src.slice(sIdx, eIdx).slice(0, -2);

  // Mocks the module expects: buffer pkg (o), interop helper (c), copy-fn factory (p)
  const mocks = `
    var o = { hp: { allocUnsafe: (n) => Buffer.alloc(n), from: (s, e) => Buffer.from(s, e) } };
    var copyFn = (t, e) => (r, n) => { const i = 2 * n, j = 2 * e; r[i] = t[j]; r[i + 1] = t[j + 1]; };
    var p = () => copyFn;
    var c = (mod) => ({ default: mod });
  `;

  _handler = new Function(mocks + code + '\n;return onmessage;')();
  return _handler;
}

/**
 * Solve a DeepSeek PoW challenge.
 * @param {object} challenge - {algorithm, challenge, salt, difficulty, signature, expire_at|expireAt}
 * @returns {{algorithm, challenge, salt, answer, signature}}
 */
function solveChallenge(challenge) {
  const handler = getHandler();
  const ch = { ...challenge };
  // API returns expire_at; the worker expects expireAt
  if (ch.expireAt === undefined && ch.expire_at !== undefined) ch.expireAt = ch.expire_at;

  let result = null;
  const prevPost = global.postMessage;
  global.postMessage = (m) => { result = m; };
  try {
    handler({ data: { type: 'pow-challenge', challenge: ch } });
  } finally {
    global.postMessage = prevPost;
  }

  if (!result || result.type !== 'pow-answer') {
    const err = result && result.error;
    throw new Error('PoW solve failed: ' + (err && (err.message || String(err))) || JSON.stringify(result));
  }
  return result.answer;
}

/** Build the x-ds-pow-response header value (base64 JSON) */
function powHeader(answer, targetPath = '/api/v0/chat/completion') {
  return Buffer.from(JSON.stringify({ ...answer, target_path: targetPath })).toString('base64');
}

module.exports = { solveChallenge, powHeader };
