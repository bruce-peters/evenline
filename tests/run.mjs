// Runs tests.html in headless Chrome or Edge and prints the table.
//   node --experimental-websocket tests/run.mjs
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const exe = [process.env.BROWSER_EXE, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => p && existsSync(p));
if (!exe) { console.error('No Chrome or Edge found. Set BROWSER_EXE.'); process.exit(2); }

const page = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'tests.html')).href;
const profile = mkdtempSync(join(tmpdir(), 'evenline-test-')), port = 9300 + Math.floor(Math.random() * 500);
const browser = spawn(exe, ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', `--remote-debugging-port=${port}`, page], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let code = 1;
try {
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page' && t.url.startsWith('file:')); } catch {}
  }
  if (!target) throw new Error('The browser did not start.');
  const ws = new WebSocket(target.webSocketDebuggerUrl), waiting = new Map();
  await new Promise((r) => { ws.onopen = r; });
  ws.onmessage = (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m.result?.result?.value); };
  let id = 0;
  const evaluate = (expression) => new Promise((r) => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } })); });
  const end = Date.now() + 300000;
  while (Date.now() < end && await evaluate('document.title') !== 'done') await sleep(500);
  console.log(await evaluate('[...document.querySelectorAll("#rows tr")].map(r=>[...r.cells].map(c=>c.textContent).join(" | ")).join("\\n")'));
  const summary = await evaluate('document.getElementById("summary").textContent');
  console.log('\n' + summary);
  code = summary === 'All passed' ? 0 : 1;
  ws.close();
} catch (err) { console.error(err.message); }
browser.kill();
await sleep(500);
try { rmSync(profile, { recursive: true, force: true }); } catch {}
process.exit(code);
