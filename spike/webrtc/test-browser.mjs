import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function until(check, timeout, label) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await delay(150);
  }
  throw new Error(`Timeout: ${label}`);
}

export async function openTestBrowser({ visible = false, url = 'http://127.0.0.1:8787/', commandTimeoutMs = 10_000 } = {}) {
  const profile = await mkdtemp(join(tmpdir(), 'link-vr-test-chrome-'));
  const chrome = spawn(process.env.LINKVR_CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    ...(visible ? [] : ['--headless=new']), '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    '--disable-features=WebRtcHideLocalIpsWithMdns', '--disable-background-networking',
    '--no-first-run', '--no-default-browser-check', '--window-size=1200,1000',
    `--user-data-dir=${profile}`, url,
  ], { stdio: 'ignore', windowsHide: !visible });
  let launchError;
  chrome.on('error', (error) => { launchError = error; });
  let ws;
  const close = () => {
    ws?.close();
    chrome.kill();
  };

  try {
    const port = await until(async () => {
      if (launchError) throw launchError;
      try { return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0]; }
      catch { return null; }
    }, 20_000, 'Chrome DevTools port');
    const tab = await until(async () => {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return tabs.find((entry) => entry.url === url);
    }, 20_000, 'Chrome tab');
    ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((done, fail) => {
      ws.addEventListener('open', done, { once: true });
      ws.addEventListener('error', fail, { once: true });
    });
    let nextId = 0;
    const pending = new Map();
    ws.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      const call = pending.get(message.id);
      if (!call) return;
      pending.delete(message.id);
      clearTimeout(call.timer);
      if (message.error) call.fail(new Error(message.error.message));
      else call.done(message.result);
    });
    const call = (method, params) => new Promise((done, fail) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        fail(new Error(`DevTools timeout: ${method}`));
      }, commandTimeoutMs);
      pending.set(id, { done, fail, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
    async function evaluate(expression, userGesture = false) {
      const response = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture });
      if (response.exceptionDetails) {
        throw new Error(response.exceptionDetails.exception?.description ?? 'Browser exception');
      }
      return response.result.value;
    }
    async function screenshot(path) {
      const { data } = await call('Page.captureScreenshot', { format: 'png' });
      await writeFile(path, Buffer.from(data, 'base64'));
    }
    return { call, evaluate, screenshot, close };
  } catch (error) {
    close();
    throw error;
  }
}
