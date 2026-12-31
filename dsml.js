// DSML ↔ OpenAI conversion
// DeepSeek web model emits tool calls in DSML format:
//   <｜｜DSML｜｜ calls>
//   <｜｜DSML｜｜ invoke name="execute">
//   <｜｜DSML｜｜ parameter name="code" string="true">...</｜｜DSML｜｜ parameter>
//   </｜｜DSML｜｜ invoke>
//   </｜｜DSML｜｜ calls>
// Tool results are sent back as:
//   <｜｜DSML｜｜ result name="execute">...</｜｜DSML｜｜ result>

const DSML = '｜｜'; // fullwidth bar pair used by DeepSeek
const OPEN_CALLS = `<${DSML}DSML${DSML} calls>`;
const CLOSE_CALLS = `</${DSML}DSML${DSML} calls>`;
const RE_INVOKE = new RegExp(
  `<${DSML}DSML${DSML} invoke name="([^"]+)">([\\s\\S]*?)</${DSML}DSML${DSML} invoke>`,
  'g'
);
const RE_PARAM = new RegExp(
  `<${DSML}DSML${DSML} parameter name="([^"]+)"(?:\\s+string="true")?>([\\s\\S]*?)</${DSML}DSML${DSML} parameter>`,
  'g'
);

let callSeq = 0;

/** Extract DSML tool calls from model output. Returns {text, toolCalls} */
function parseToolCalls(content = '') {
  const start = content.indexOf(OPEN_CALLS);
  if (start < 0) return { text: content, toolCalls: [] };

  const end = content.lastIndexOf(CLOSE_CALLS);
  if (end < 0) return { text: content, toolCalls: [] };

  const block = content.slice(start, end + CLOSE_CALLS.length);
  const text = (content.slice(0, start) + content.slice(end + CLOSE_CALLS.length)).trim();

  const toolCalls = [];
  let m;
  RE_INVOKE.lastIndex = 0;
  while ((m = RE_INVOKE.exec(block)) !== null) {
    const name = m[1];
    const paramsRaw = m[2];
    const args = {};
    RE_PARAM.lastIndex = 0;
    let p;
    while ((p = RE_PARAM.exec(paramsRaw)) !== null) {
      args[p[1]] = p[2];
    }
    toolCalls.push({
      id: `call_${Date.now()}_${callSeq++}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    });
  }

  return { text, toolCalls };
}

/** Serialize one assistant tool_calls message back to DSML */
function toolCallsToDSML(toolCalls = []) {
  let out = OPEN_CALLS;
  for (const tc of toolCalls) {
    let args = {};
    try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* keep {} */ }
    out += `<${DSML}DSML${DSML} invoke name="${tc.function.name}">`;
    for (const [k, v] of Object.entries(args)) {
      const isString = typeof v === 'string';
      out += `<${DSML}DSML${DSML} parameter name="${k}"${isString ? ' string="true"' : ''}>${
        isString ? v : JSON.stringify(v)
      }</${DSML}DSML${DSML} parameter>`;
    }
    out += `</${DSML}DSML${DSML} invoke>`;
  }
  out += CLOSE_CALLS;
  return out;
}

/** Serialize a tool result message to DSML */
function toolResultToDSML(name, content) {
  return `<${DSML}DSML${DSML} result name="${name}">${content}</${DSML}DSML${DSML} result>`;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p.text || p.content || ''))
      .join('');
  }
  return content == null ? '' : String(content);
}

/**
 * Serialize OpenAI messages (+ optional tools schema) into a single DeepSeek prompt.
 * @param {Array} messages - OpenAI-style messages
 * @param {Array} [tools] - OpenAI tools schema
 * @returns {string}
 */
function buildPrompt(messages = [], tools = []) {
  const parts = [];

  // tools schema → instructions the model can use to emit DSML
  if (tools.length) {
    const lines = tools.map((t) => {
      const fn = t.function || t;
      const params = fn.parameters
        ? JSON.stringify(fn.parameters)
        : '{}';
      return `- ${fn.name}: ${fn.description || ''}\n  parameters: ${params}`;
    });
    parts.push(
      `You have access to the following tools:\n${lines.join('\n')}\n\n` +
      `To call a tool, output a DSML block exactly in this form:\n` +
      `${OPEN_CALLS}\n` +
      `<${DSML}DSML${DSML} invoke name="TOOL_NAME">\n` +
      `<${DSML}DSML${DSML} parameter name="PARAM" string="true">VALUE</${DSML}DSML${DSML} parameter>\n` +
      `</${DSML}DSML${DSML} invoke>\n` +
      `${CLOSE_CALLS}\n` +
      `Only emit the DSML block (no surrounding prose) when you need a tool. ` +
      `After receiving tool results, give your final answer as plain text.`
    );
  }

  // map tool_call_id → tool name (for rendering results)
  const nameById = {};
  for (const m of messages) {
    for (const tc of m.tool_calls || []) nameById[tc.id] = tc.function.name;
  }

  const systemMsgs = [];
  for (const m of messages) {
    const role = m.role;
    if (role === 'system' || role === 'developer') {
      systemMsgs.push(textOf(m.content));
    } else if (role === 'user') {
      parts.push(`User: ${textOf(m.content)}`);
    } else if (role === 'assistant') {
      const t = textOf(m.content);
      if (t) parts.push(`Assistant: ${t}`);
      if (m.tool_calls && m.tool_calls.length) {
        parts.push(toolCallsToDSML(m.tool_calls));
      }
    } else if (role === 'tool') {
      const name = m.name || nameById[m.tool_call_id] || 'tool';
      parts.push(toolResultToDSML(name, textOf(m.content)));
      parts.push('Continue based on the tool output.');
    }
  }

  const sys = systemMsgs.filter(Boolean).join('\n\n');
  if (sys) parts.unshift(`System: ${sys}`);

  return parts.join('\n\n');
}

module.exports = { parseToolCalls, buildPrompt, toolCallsToDSML, toolResultToDSML };
