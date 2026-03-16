import { spawn } from 'node:child_process';
import process from 'node:process';

function runNodeScript(script, args = [], options = {}) {
  return spawn('node', [script, ...args], {
    stdio: 'inherit',
    env: process.env,
    ...options,
  });
}

const args = process.argv.slice(2);

console.log('[AgentPilot] Launching browser with CDP...');
const chrome = runNodeScript('scripts/launch-chrome.mjs');
chrome.on('exit', (code) => {
  if (code && code !== 0) process.exit(code);
});

setTimeout(() => {
  console.log('[AgentPilot] Starting API + agent...');
  const agent = runNodeScript('scripts/run-agent.mjs', args);
  agent.on('exit', (code) => process.exit(code ?? 0));
}, 1200);
