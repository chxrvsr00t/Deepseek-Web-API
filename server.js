require('dotenv').config();
const express = require('express');
const ds = require('./deepseek');
const { buildPrompt, parseToolCalls } = require('./dsml');

const app = express();
app.use(express.json({ limit: '10mb' }));

const { BRIDGE_TOKEN, PORT = 3000 } = process.env;

function auth(req, res, next) {
  const token =
    (req.headers.authorization || '').replace(/^Bearer\s+/i, '') ||
    req.query.token ||
    req.body?.token;
  if (token !== BRIDGE_TOKEN) return res.status(401).json({ error: 'unauthorized' });
  next();
}

// ── OpenAI-compatible endpoint ────────────────────────
app.post('/v1/chat/completions', auth, async (req, res) => {
  const { messages, stream = false, tools, ...body } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: { message: 'messages required' } });
  }

  try {
    const prompt = buildPrompt(messages, tools);
    const t0 = Date.now();
    // fresh session per request: prompt carries full history
    const result = await ds.chat(prompt, {
      fresh: true,
      thinking: body.thinking ?? body.model === 'deepseek-reasoner',
      search: !!body.search,
    });
    const ms = Date.now() - t0;

    const { text, toolCalls } = parseToolCalls(result.content);
    console.log(`[chat] ${ms}ms, ${result.content.length} chars, ${toolCalls.length} tool_calls`);

    const model = body.model || 'deepseek-chat';
    const completionText = text || (toolCalls.length ? null : result.content);
    const usage = {
      prompt_tokens: 0,
      completion_tokens: Math.ceil(result.content.length / 4),
      total_tokens: Math.ceil(result.content.length / 4),
    };

    if (stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      const id = `chatcmpl-${Date.now()}`;
      const created = Math.floor(Date.now() / 1000);
      const chunk = (delta, finish = null) =>
        `data: ${JSON.stringify({
          id, object: 'chat.completion.chunk', created, model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      res.write(chunk({ role: 'assistant', content: completionText || '' }));
      if (toolCalls.length) {
        res.write(chunk({ tool_calls: toolCalls }));
      }
      res.write(chunk({}, toolCalls.length ? 'tool_calls' : 'stop'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const message = { role: 'assistant', content: completionText };
    if (toolCalls.length) message.tool_calls = toolCalls;

    res.json({
      id: `chatcmpl-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
      usage,
    });
  } catch (err) {
    console.error('[bridge] error:', err.message);
    res.status(500).json({ error: { message: err.message } });
  }
});

// ── Make.com webhooks ─────────────────────────────────
app.post('/webhook/make', auth, async (req, res) => {
  try {
    const { prompt, system_prompt, model = 'deepseek-chat' } = req.body;
    if (!prompt) return res.status(400).json({ success: false, error: 'prompt required' });

    const result = await ds.chat(prompt, { system: system_prompt });
    res.json({ success: true, result: result.content, model });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/webhook/make/batch', auth, async (req, res) => {
  try {
    const items = req.body.items || req.body.prompts || [];
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: 'items[] required' });
    }
    const results = [];
    for (const item of items) {
      const prompt = typeof item === 'string' ? item : item.prompt;
      try {
        const r = await ds.chat(prompt, { system: typeof item === 'object' ? item.system_prompt : undefined });
        results.push({ success: true, result: r.content });
      } catch (e) {
        results.push({ success: false, error: e.message });
      }
    }
    res.json({ success: true, results });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', upstream: ds.getState(), uptime: process.uptime() });
});

app.listen(PORT, () => {
  console.log(`deepseek-bridge → http://localhost:${PORT}`);
  console.log('upstream session:', JSON.stringify(ds.getState()));
});
