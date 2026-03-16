import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEBUG_PORT = process.env.AGENTPILOT_CDP_PORT || '9222';
const USER_DATA_DIR = process.env.AGENTPILOT_CHROME_PROFILE || path.join(os.tmpdir(), 'agentpilot-chrome-profile');
const CHATGPT_URL = process.env.AGENTPILOT_CHATGPT_URL || 'https://chatgpt.com/';

function findChromeExecutable() {
  const envPath = process.env.CHROME_PATH || process.env.GOOGLE_CHROME_BIN;
  if (envPath && fs.existsSync(envPath)) return envPath;

  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium-browser',
          '/usr/bin/chromium',
          '/snap/bin/chromium',
          '/usr/bin/microsoft-edge',
        ];

  return candidates.find((p) => fs.existsSync(p));
}

const executable = findChromeExecutable();
if (!executable) {
  console.error('Chrome/Chromium not found. Set CHROME_PATH then rerun.');
  process.exit(1);
}

fs.mkdirSync(USER_DATA_DIR, { recursive: true });
const args = [
  `--remote-debugging-port=${DEBUG_PORT}`,
  `--user-data-dir=${USER_DATA_DIR}`,
  '--no-first-run',
  '--no-default-browser-check',
  CHATGPT_URL,
];

const child = spawn(executable, args, {
  detached: true,
  stdio: 'ignore',
});
child.unref();

console.log(`Launched browser: ${executable}`);
console.log(`CDP: http://127.0.0.1:${DEBUG_PORT}`);
console.log(`Open and login if needed: ${CHATGPT_URL}`);
