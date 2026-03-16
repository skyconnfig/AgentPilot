import { spawn } from 'node:child_process';
import http from 'node:http';
import process from 'node:process';

function requestHealth(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get('http://127.0.0.1:3000/health', (res) => {
      resolve(res.statusCode && res.statusCode < 500);
      res.resume();
    });
    req.on('error', () => resolve(false));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function ensureApi() {
  const healthy = await requestHealth();
  if (healthy) return null;

  console.log('Starting API server...');
  const api = spawn('node', ['src/api-server.js'], {
    stdio: 'inherit',
    env: process.env,
  });

  for (let i = 0; i < 20; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 500));
    // eslint-disable-next-line no-await-in-loop
    if (await requestHealth()) return api;
  }

  return api;
}

const args = process.argv.slice(2);
const pyCmd = process.platform === 'win32' ? 'python' : (process.env.PYTHON || 'python3');

const apiProc = await ensureApi();
const py = spawn(pyCmd, ['agent/agent_loop.py', ...args], {
  stdio: 'inherit',
  env: process.env,
});

py.on('exit', (code) => {
  if (apiProc && !apiProc.killed) {
    apiProc.kill('SIGTERM');
  }
  process.exit(code ?? 0);
});
