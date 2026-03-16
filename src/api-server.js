/**
 * OpenAI-compatible API server for Cursor
 * Exposes /v1/chat/completions - forwards to ChatGPT Web (CDP)
 */

import http from 'http';
import * as chatgptWeb from './chatgpt-web-client.js';
import * as xmlTools from './xml-tools.js';
import bridge from './bridge.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, '..', 'config.json');

function loadConfig() {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
  return JSON.parse(raw);
}

// agent_loop.py poll cache: key = agentId (default "default"), value = { text, generating, updatedAt }
const _replyCache = {};

// Match intermediate state (search/think/browse); supports "ChatGPT says: ..." style prefix
const _INTERMEDIATE_RE = [
  /正在搜索/, /正在思考/, /正在浏览/, /正在查找/,
  /Searching/i, /Thinking/i, /Looking up/i, /Browsing/i,
];

function _isIntermediate(text) {
  if (!text) return true;
  // Task complete (highest priority); accept both EN and legacy CN
  if (text.includes('✅ Task complete') || text.includes('Task complete:') ||
      text.includes('✅ 任务完成') || text.includes('任务完成：')) return false;
  if (text.trim().length < 20) return true;
  const cleaned = text.trim().replace(/^[\s\S]{0,30}?ChatGPT\s*[^\n]*[：:]\s*/i, '').trim();
  return _INTERMEDIATE_RE.some(r => r.test(cleaned));
}

function getContentFromItem(item) {
  if (typeof item.content === 'string') return item.content;
  if (Array.isArray(item.content)) {
    const parts = item.content
      .filter(c => c.type === 'text' || c.type === 'input_text')
      .map(c => c.text || '');
    return parts.join('\n').trim() || (item.content[0]?.text ?? '');
  }
  return '';
}

function getLastUserContent(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m.role || m.role_name;
    if (role === 'user' || role === 'human') {
      return getContentFromItem(m) || '';
    }
  }
  return '';
}

function inputToMessages(input) {
  if (!Array.isArray(input)) return [];
  return input.map(item => ({
    role: item.role || item.role_name || 'user',
    content: getContentFromItem(item) || (typeof item.content === 'string' ? item.content : ''),
  })).filter(m => m.content);
}

const VALIDATION_PROBES = ['hi', 'hello', 'test', 'ping', 'you are a test assistant', 'just say hi'];
function isValidationProbe(text) {
  const t = (text || '').toLowerCase().trim();
  return VALIDATION_PROBES.some(p => t === p || t.startsWith(p + ' ') || t.includes('test'));
}

async function handleChatCompletions(body) {
  const { model = 'gpt-4', stream = false } = body;
  let messages = body.messages;
  if (!messages?.length && body.input) {
    messages = inputToMessages(body.input);
  }
  if (!messages?.length) {
    messages = body.messages || body.input || [];
  }
  if (!Array.isArray(messages) || !messages.length) {
    return { error: { message: 'messages is required' }, status: 400 };
  }

  let text = getLastUserContent(messages);
  if (!text.trim()) {
    return { error: { message: 'No user message content' }, status: 400 };
  }

  const hasTools = !!(body.tools?.length);
  if (hasTools) {
    text = 'Answer directly in plain text only. Do not use tools, XML, <function_calls>, or <invoke>. Just reply with your answer.\n\n' + text;
  }

  const config = loadConfig();
  const cdp = config?.llm?.cdp ?? {};

  if (isValidationProbe(text)) {
    const data = {
      id: 'chatcmpl-' + Date.now(),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello! AgentPilot ready.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 5, total_tokens: 6 },
    };
    return { data, stream, id: data.id, content: 'Hello! AgentPilot ready.' };
  }

  try {
    const result = await chatgptWeb.chat(text, {
      cdpUrl: cdp.url ?? 'http://127.0.0.1:9222',
      chatgptUrl: cdp.chatgptUrl ?? 'https://chatgpt.com/',
      pollIntervalMs: cdp.replyPollIntervalMs ?? 500,
      pollTimeoutMs: cdp.replyPollTimeoutMs ?? 120000,
      pageReadyTimeoutMs: cdp.pageReadyTimeoutMs ?? 15000,
    });

    let content = result.text || '';
    if (hasTools) {
      content = xmlTools.stripToolCalls(content) || content;
    }

    const id = 'chatcmpl-' + Date.now();
    const response = {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: model,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content,
        },
        finish_reason: 'stop',
      }],
      usage: {
        prompt_tokens: Math.ceil(text.length / 4),
        completion_tokens: Math.ceil(content.length / 4),
        total_tokens: 0,
      },
    };
    response.usage.total_tokens = response.usage.prompt_tokens + response.usage.completion_tokens;

    return { data: response, stream, id, content };
  } catch (err) {
    return {
      error: { message: err.message || 'ChatGPT Web request failed' },
      status: 500,
    };
  }
}


function listLocalSkills() {
  const skillsDir = path.join(__dirname, '..', 'agent', 'skills');
  if (!fs.existsSync(skillsDir)) return [];
  const out = [];
  for (const file of fs.readdirSync(skillsDir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const raw = fs.readFileSync(path.join(skillsDir, file), 'utf-8');
      const skill = JSON.parse(raw);
      out.push({
        name: skill.name ?? file.replace(/\.json$/, ''),
        description: skill.description ?? '',
        patterns: skill.patterns ?? [],
        success_count: skill.success_count ?? 0,
        last_used: skill.last_used ?? '',
      });
    } catch (_) {}
  }
  return out.sort((a, b) => (b.success_count ?? 0) - (a.success_count ?? 0));
}

function platformCapabilities() {
  const isWin = process.platform === 'win32';
  return {
    platform: process.platform,
    commands: isWin ? ['powershell', 'cmd', 'python', 'file_op'] : ['bash', 'python', 'file_op'],
    webFeatures: {
      chat: true,
      openaiCompat: true,
      mcp: true,
      agent: true,
      skills: true,
    },
  };
}



function listMcpTools() {
  return [
    {
      name: 'ask_chatgpt',
      source: 'src/mcp-server.js',
      description: 'Call ChatGPT web once and return complete response',
      inputSchema: { message: 'string' },
    },
  ];
}

function normalizeAutomationActions(actions = []) {
  if (!Array.isArray(actions)) return [];
  return actions.map((a, idx) => ({
    index: idx,
    action: a?.action,
    url: a?.url,
    selector: a?.selector,
    text: a?.text,
    timeoutMs: a?.timeoutMs,
    path: a?.path,
  }));
}

async function runWebAutomation(payload = {}) {
  const { actions = [], validateOnly = false, cdpUrl } = payload;
  const normalized = normalizeAutomationActions(actions);
  if (!normalized.length) {
    return { ok: false, status: 400, error: 'actions is required' };
  }

  const unsupported = normalized.filter(a => !['goto', 'click', 'type', 'waitForSelector', 'extractText', 'screenshot'].includes(a.action));
  if (unsupported.length) {
    return { ok: false, status: 400, error: 'Unsupported actions: ' + unsupported.map(a => a.action).join(', ') };
  }

  if (validateOnly) {
    return { ok: true, data: { validateOnly: true, actions: normalized } };
  }

  const config = loadConfig();
  const finalCdp = cdpUrl || config?.llm?.cdp?.url || 'http://127.0.0.1:9222';

  let puppeteer;
  try {
    puppeteer = (await import('puppeteer-core')).default;
  } catch (e) {
    return { ok: false, status: 500, error: 'puppeteer-core not available: ' + e.message };
  }

  let browser;
  try {
    browser = await puppeteer.connect({ browserURL: finalCdp, defaultViewport: null });
  } catch (e) {
    return { ok: false, status: 500, error: 'Cannot connect to CDP: ' + e.message };
  }

  const artifacts = [];
  const extracted = [];
  try {
    const pages = await browser.pages();
    const page = pages[0] || await browser.newPage();

    for (const step of normalized) {
      const timeout = Number(step.timeoutMs) || 15000;
      if (step.action === 'goto') {
        if (!step.url) throw new Error('goto requires url');
        await page.goto(step.url, { waitUntil: 'domcontentloaded', timeout });
      } else if (step.action === 'click') {
        if (!step.selector) throw new Error('click requires selector');
        await page.waitForSelector(step.selector, { timeout });
        await page.click(step.selector);
      } else if (step.action === 'type') {
        if (!step.selector) throw new Error('type requires selector');
        await page.waitForSelector(step.selector, { timeout });
        await page.type(step.selector, step.text ?? '');
      } else if (step.action === 'waitForSelector') {
        if (!step.selector) throw new Error('waitForSelector requires selector');
        await page.waitForSelector(step.selector, { timeout });
      } else if (step.action === 'extractText') {
        if (!step.selector) throw new Error('extractText requires selector');
        await page.waitForSelector(step.selector, { timeout });
        const value = await page.$eval(step.selector, el => (el.innerText || el.textContent || '').trim());
        extracted.push({ selector: step.selector, text: value });
      } else if (step.action === 'screenshot') {
        const out = step.path || `automation-${Date.now()}.png`;
        await page.screenshot({ path: out, fullPage: true });
        artifacts.push(out);
      }
    }

    return { ok: true, data: { actions: normalized, extracted, artifacts } };
  } catch (e) {
    return { ok: false, status: 500, error: e.message };
  } finally {
    await browser.disconnect().catch(() => {});
  }
}

function webConsoleHtml() {
  return `<!doctype html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AgentPilot Web Console</title>
  <style>
    body{font-family:system-ui,Arial;padding:20px;max-width:900px;margin:0 auto}
    textarea{width:100%;min-height:120px}
    button{margin-right:8px;margin-top:8px}
    pre{background:#111;color:#0f0;padding:12px;white-space:pre-wrap;border-radius:8px}
  </style>
</head>
<body>
  <h2>AgentPilot Web Console</h2>
  <p>支持本地语音输入（浏览器 Web Speech API）与 Chat 请求。</p>
  <textarea id="msg" placeholder="输入任务，或点击语音输入"></textarea><br/>
  <button id="voiceBtn">🎤 语音输入</button>
  <button id="sendBtn">发送 /chat</button>
  <button id="stopVoiceBtn">停止语音</button>
  <pre id="out">ready</pre>
  <script>
    const out = document.getElementById('out');
    const msg = document.getElementById('msg');
    let rec = null;

    function log(v){ out.textContent = typeof v === 'string' ? v : JSON.stringify(v,null,2); }

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SpeechRecognition) {
      rec = new SpeechRecognition();
      rec.lang = navigator.language || 'zh-CN';
      rec.interimResults = true;
      rec.continuous = true;
      rec.onresult = (event) => {
        let finalText = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const t = event.results[i][0].transcript;
          if (event.results[i].isFinal) finalText += t;
        }
        if (finalText) {
          msg.value = (msg.value ? msg.value + ' ' : '') + finalText.trim();
        }
      };
      rec.onerror = (e) => log('voice error: ' + e.error);
    } else {
      log('当前浏览器不支持 Web Speech API，建议使用 Chrome。');
    }

    document.getElementById('voiceBtn').onclick = () => {
      if (!rec) return log('语音不可用');
      rec.start();
      log('语音识别已启动，请说话...');
    };
    document.getElementById('stopVoiceBtn').onclick = () => {
      if (rec) rec.stop();
      log('语音识别已停止');
    };
    document.getElementById('sendBtn').onclick = async () => {
      const message = msg.value.trim();
      if (!message) return log('请输入内容');
      log('请求中...');
      const r = await fetch('/chat', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ message })
      });
      const j = await r.json();
      log(j);
    };
  </script>
</body>
</html>`;
}

function getPathname(url) {
  try {
    let p = new URL(url || '/', 'http://localhost').pathname;
    return p.replace(/\/+$/, '') || '/';  // 去除尾部斜杠，避免 /chat/ 导致 404
  } catch (_) {
    return ((url || '/').split('?')[0]).replace(/\/+$/, '') || '/';
  }
}

const server = http.createServer(async (req, res) => {
  const pathname = getPathname(req.url);
  console.log('[%s] %s %s', new Date().toISOString().slice(11, 19), req.method, pathname);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/v1/models')) {
    const models = [
      { id: 'gpt-4o', object: 'model', created: Date.now() },
      { id: 'gpt-4o-mini', object: 'model', created: Date.now() },
      { id: 'gpt-4', object: 'model', created: Date.now() },
      { id: 'gpt-4-turbo', object: 'model', created: Date.now() },
      { id: 'gpt-3.5-turbo', object: 'model', created: Date.now() },
    ];
    res.writeHead(200);
    res.end(JSON.stringify({ object: 'list', data: models }));
    return;
  }

  if (req.method === 'POST' && pathname === '/v1/chat/completions') {
    let body = '';
    for await (const chunk of req) body += chunk;
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch (_) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
      return;
    }
    if (!parsed.messages && parsed.input) {
      console.log('[chat] Cursor Responses API format (input) detected, converting to messages');
    }

    const result = await handleChatCompletions(parsed);
    if (result.error) {
      res.writeHead(result.status || 500);
      res.end(JSON.stringify({ error: result.error }));
      return;
    }
    if (result.stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      const content = result.content || '';
      const chunkSize = 50;
      for (let i = 0; i < content.length; i += chunkSize) {
        const chunk = content.slice(i, i + chunkSize);
        const sse = {
          id: result.id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: parsed.model || 'gpt-4o',
          choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
        };
        res.write('data: ' + JSON.stringify(sse) + '\n\n');
      }
      const done = {
        id: result.id,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: parsed.model || 'gpt-4o',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      };
      res.write('data: ' + JSON.stringify(done) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200);
    res.end(JSON.stringify(result.data));
    return;
  }

  if (req.method === 'POST' && (pathname === '/chat' || pathname === '/v1/chat')) {
    let body = '';
    for await (const chunk of req) body += chunk;
    let parsed;
    try {
      parsed = body ? JSON.parse(body) : {};
    } catch (_) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
      return;
    }
    const { message, newChat, agentId = 'default' } = parsed;
    if (!message?.trim()) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: { message: 'message is required' } }));
      return;
    }
    _replyCache[agentId] = { text: '', generating: true, updatedAt: Date.now() };
    try {
      const result = await bridge.chat(message, { newChat: !!newChat });
      const text = result?.result ?? '';
      const intermediate = _isIntermediate(text);
      _replyCache[agentId] = { text, generating: intermediate, updatedAt: Date.now() };
      if (intermediate) {
        console.warn(`  [poll] agentId=${agentId} intermediate (len=${text.length}), keeping generating:true`);
        console.warn(`  [poll]    "${text.slice(0, 60).replace(/\n/g, ' ')}"`);
        _pollDomUntilFinal(agentId).catch(e =>
          console.error('  [poll] DOM poll error:', e.message)
        );
      }
      res.writeHead(200);
      res.end(JSON.stringify(result));
    } catch (e) {
      _replyCache[agentId] = { text: '', generating: false, updatedAt: Date.now() };
      res.writeHead(500);
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

// Background DOM poll: after bridge returns intermediate state, keep reading page until final reply
async function _pollDomUntilFinal(agentId, maxMs = 240_000) {
  const config = loadConfig();
  const cdp = config?.llm?.cdp ?? {};
  const cdpUrl = cdp.url ?? 'http://127.0.0.1:9222';
  const POLL_MS = 1500;
  const deadline = Date.now() + maxMs;

  let puppeteer;
  try {
    puppeteer = (await import('puppeteer-core')).default;
  } catch (e) {
    console.error('  [DOM poll] puppeteer-core not available:', e.message);
    if (_replyCache[agentId]) _replyCache[agentId].generating = false;
    return;
  }

  let browser;
  try {
    browser = await puppeteer.connect({ browserURL: cdpUrl, defaultViewport: null });
  } catch (e) {
    console.error('  [DOM poll] Cannot connect to CDP:', e.message);
    if (_replyCache[agentId]) _replyCache[agentId].generating = false;
    return;
  }

  console.log(`  [DOM poll] agentId=${agentId}, max wait ${maxMs/1000}s`);

  try {
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, POLL_MS));

      const pages = await browser.pages();
      const chatPages = pages.filter(p => p.url().includes('chatgpt.com'));
      if (!chatPages.length) continue;
      let page = chatPages.find(p => true);
      for (const p of chatPages) {
        try {
          const hasStop = await p.evaluate(() => !!document.querySelector('[data-testid="stop-button"]'));
          if (hasStop) { page = p; break; }
        } catch (_) {}
      }
      try { await page.bringToFront(); } catch (_) {}

      const text = await page.evaluate(() => {
        const els = document.querySelectorAll('[data-message-author-role="assistant"]');
        if (!els.length) return '';
        return (els[els.length - 1]?.innerText || '').trim();
      }).catch(() => '');

      if (!text) continue;

      const stillGenerating = await page.evaluate(() =>
        !!document.querySelector('[data-testid="stop-button"]')
      ).catch(() => false);

      console.log(`  [DOM轮询] generating=${stillGenerating} len=${text.length}: ${text.slice(0,60).replace(/\n/g,' ')}`);

      if (!stillGenerating && !_isIntermediate(text)) {
        _replyCache[agentId] = { text, generating: false, updatedAt: Date.now() };
        console.log(`  [DOM poll] agentId=${agentId} got final reply len=${text.length}`);
        return;
      }
      if (_replyCache[agentId]) {
        _replyCache[agentId].text = text;
        _replyCache[agentId].updatedAt = Date.now();
      }
    }
  } finally {
    await browser.disconnect().catch(() => {});
  }

  if (_replyCache[agentId]) {
    _replyCache[agentId].generating = false;
    console.warn(`  [DOM poll] agentId=${agentId} timeout, forcing generating=false`);
  }
}

  // GET /poll?agentId=default — agent_loop.py polls for latest reply
  if (req.method === 'GET' && pathname === '/poll') {
    const agentId = new URL(req.url, 'http://localhost').searchParams.get('agentId') ?? 'default';
    const cached = _replyCache[agentId] ?? { text: '', generating: false, updatedAt: 0 };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, ...cached }));
    return;
  }


  if (req.method === 'GET' && pathname === '/v1/features') {
    const skills = listLocalSkills();
    const tools = listMcpTools();
    const data = {
      ...platformCapabilities(),
      endpoints: ['/chat', '/poll', '/v1/chat/completions', '/v1/models', '/v1/features', '/v1/capabilities', '/v1/skills', '/v1/mcp/tools', '/v1/web/automate', '/web'],
      skillsCount: skills.length,
      mcpToolsCount: tools.length,
      supportsWebAutomation: true,
      supportsVoiceInputInWebConsole: true,
    };
    res.writeHead(200);
    res.end(JSON.stringify({ object: 'agentpilot.features', data }));
    return;
  }

  if (req.method === 'GET' && pathname === '/v1/skills') {
    const skills = listLocalSkills();
    res.writeHead(200);
    res.end(JSON.stringify({ object: 'list', data: skills }));
    return;
  }


  if (req.method === 'GET' && pathname === '/web') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(webConsoleHtml());
    return;
  }

  if (req.method === 'GET' && pathname === '/v1/mcp/tools') {
    const tools = listMcpTools();
    res.writeHead(200);
    res.end(JSON.stringify({ object: 'list', data: tools }));
    return;
  }

  if (req.method === 'GET' && pathname === '/v1/capabilities') {
    const skills = listLocalSkills();
    const tools = listMcpTools();
    const data = {
      ...platformCapabilities(),
      endpoints: ['/chat', '/poll', '/v1/chat/completions', '/v1/models', '/v1/features', '/v1/skills', '/v1/mcp/tools', '/v1/web/automate', '/web'],
      skillsCount: skills.length,
      mcpToolsCount: tools.length,
      supportsWebAutomation: true,
      supportsVoiceInputInWebConsole: true,
    };
    res.writeHead(200);
    res.end(JSON.stringify({ object: 'agentpilot.capabilities', data }));
    return;
  }

  if (req.method === 'POST' && pathname === '/v1/web/automate') {
    let body = '';
    for await (const chunk of req) body += chunk;
    let parsed;
    try {
      parsed = body ? JSON.parse(body) : {};
    } catch (_) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
      return;
    }
    const result = await runWebAutomation(parsed);
    if (!result.ok) {
      res.writeHead(result.status || 500);
      res.end(JSON.stringify({ ok: false, error: result.error }));
      return;
    }
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true, ...result.data }));
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: { message: 'Not found' } }));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '127.0.0.1', () => {
  console.log('AgentPilot API: http://127.0.0.1:' + PORT);
  console.log('  POST /chat - agent dialog (agent_loop.py)');
  console.log('');
  console.log('Cursor: Base URL must be PUBLIC (Cursor routes via api2.cursor.sh)');
  console.log('  Run: npm run ngrok');
  console.log('  Then set Base URL = https://YOUR-NGROK-URL/v1');
  console.log('  API Key = ollama');
}).on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('');
    console.error('Port ' + PORT + ' in use. Free it with:');
    console.error('  npm run api:stop');
    console.error('');
    process.exit(1);
  }
  throw err;
});
