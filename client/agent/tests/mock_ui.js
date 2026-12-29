#!/usr/bin/env node
'use strict';
/*
 * Mock Electron UI for the native iLock agent.
 *
 * It starts a throw-away agent (temp APPDATA, no server, a non-existent UI exe
 * path), connects to \\.\pipe\iLockAgentUI, verifies the snapshot sequence and
 * exercises prefs RPCs, window-state messages and second-instance handling.
 *
 * Run:  node tests/mock_ui.js
 *
 * IMPORTANT: the agent's single-instance mutex is per login session. Close any
 * running iLockAgent.exe before running this test (the script checks this).
 */
const net = require('net');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFileSync } = require('child_process');

const PIPE = '\\\\.\\pipe\\iLockAgentUI';
const ROOT = path.resolve(__dirname, '..');
const AGENT = path.join(ROOT, 'bin', 'iLockAgent.exe');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function ensureNoRunningAgent() {
  let out = '';
  try {
    out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq iLockAgent.exe', '/NH'], { encoding: 'utf8' });
  } catch (e) {
    return;
  }
  if (/iLockAgent\.exe/i.test(out)) {
    throw new Error('iLockAgent.exe is already running. Close it before running mock_ui.js, then retry.');
  }
}

function connectPipe(timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(PIPE);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error('connect timeout'));
    }, timeoutMs);
    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners('error');
      resolve(socket);
    });
    socket.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    });
  });
}

class UiClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.queue = [];
    this.waiters = [];
    this.all = [];
    this.closed = false;
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._onClose());
    socket.on('error', () => this._onClose());
  }

  _onData(chunk) {
    this.buffer += chunk.toString('utf8');
    for (;;) {
      const index = this.buffer.indexOf('\n');
      if (index < 0) return;
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch (e) {
        continue;
      }
      this.all.push(message);
      if (this.waiters.length) {
        const waiter = this.waiters.shift();
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        this.queue.push(message);
      }
    }
  }

  _onClose() {
    this.closed = true;
    while (this.waiters.length) {
      const waiter = this.waiters.shift();
      clearTimeout(waiter.timer);
      waiter.reject(new Error('UI pipe closed while waiting for a message'));
    }
  }

  send(obj) {
    this.socket.write(JSON.stringify(obj) + '\n');
  }

  readNext(timeoutMs = 3000) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.reject(new Error('UI pipe is closed'));
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error('timeout waiting for UI message'));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  async waitFor(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timeout waiting for ${label || 'message'}`);
      const message = await this.readNext(remaining);
      if (predicate(message)) return message;
    }
  }

  close() {
    try { this.socket.end(); } catch (e) { /* ignore */ }
    try { this.socket.destroy(); } catch (e) { /* ignore */ }
  }
}

async function main() {
  ensureNoRunningAgent();
  if (!fs.existsSync(AGENT)) throw new Error(`Agent executable not found: ${AGENT} (run build.ps1 first)`);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ilock-agent-mockui-'));
  const env = {
    ...process.env,
    APPDATA: temp,
    ILOCK_SERVER_URL: '',
    ILOCK_DISCOVERY: '0',
    ILOCK_UI_EXE: path.join(temp, 'missing-ui-for-test.exe'),
    ILOCK_SHELL_GUARD: '0',
  };
  let agent = null;
  let client = null;
  let failed = false;

  try {
    agent = spawn(AGENT, [], { env, stdio: 'ignore', windowsHide: true });
    let exitInfo = null;
    agent.on('exit', (code, signal) => { exitInfo = { code, signal }; });

    let socket = null;
    const deadline = Date.now() + 5000;
    while (!socket) {
      try {
        socket = await connectPipe(500);
      } catch (e) {
        if (Date.now() > deadline) throw new Error(`could not connect to ${PIPE}: ${e.message}`);
        await sleep(100);
      }
    }
    client = new UiClient(socket);
    client.send({ type: 'ui-hello', version: '0.2.3' });

    // 1. Snapshot order is part of the protocol contract.
    const expectedOrder = ['info', 'conn', 'lock', 'config', 'prefs', 'messages', 'toasts'];
    const snapshots = [];
    for (const type of expectedOrder) {
      const message = await client.readNext(4000);
      assert(message.type === type, `snapshot order: expected "${type}", got ${JSON.stringify(message)}`);
      snapshots.push(message);
    }
    const info = snapshots[0].data;
    const conn = snapshots[1].data;
    const lock = snapshots[2].data;
    const config = snapshots[3].data;
    assert(info.version === '0.2.2', 'info.version');
    assert(info.connected === false, 'info.connected');
    assert(info.isDev === false, 'info.isDev');
    assert(info.locked === false, 'info.locked');
    assert(info.serverUrl === '', 'info.serverUrl');
    assert(conn.state === 'unconfigured', `conn.state: ${conn.state}`);
    assert(conn.connected === false, 'conn.connected');
    assert(lock.locked === false, 'lock.locked');
    assert(lock.source === 'none', 'lock.source');
    assert(config.unlockPinLength === 6, 'config.unlockPinLength');
    assert(config.unlockDurationMinutes === 15, 'config.unlockDurationMinutes');
    assert(snapshots[4].data && typeof snapshots[4].data === 'object', 'prefs object');
    assert(Array.isArray(snapshots[5].data), 'messages array');
    assert(Array.isArray(snapshots[6].data), 'toasts array');

    // The agent was started without a server URL and should have queued
    // "open settings"; the queued open command must follow the snapshots.
    const queuedOpen = await client.readNext(3000);
    assert(queuedOpen.type === 'open' && queuedOpen.target === 'settings',
      `expected queued open settings, got ${JSON.stringify(queuedOpen)}`);

    // 2. prefs.set / prefs.get (opaque extra keys must survive).
    client.send({
      type: 'rpc', id: 1, method: 'prefs.set',
      params: { prefs: { alwaysOnTop: true, keepFocus: false, mockUnknownKey: 'kept' } },
    });
    const prefsSet = await client.waitFor((m) => m.type === 'rpc-result' && m.id === 1, 3000, 'prefs.set result');
    assert(prefsSet.ok === true, 'prefs.set envelope');
    assert(prefsSet.result.alwaysOnTop === true, 'prefs.set alwaysOnTop');
    assert(prefsSet.result.keepFocus === false, 'prefs.set keepFocus');
    assert(prefsSet.result.mockUnknownKey === 'kept', 'prefs.set unknown key');
    assert(client.all.some((m) => m.type === 'prefs' && m.data && m.data.mockUnknownKey === 'kept'),
      'prefs event was not emitted');

    client.send({ type: 'rpc', id: 2, method: 'prefs.get', params: {} });
    const prefsGet = await client.waitFor((m) => m.type === 'rpc-result' && m.id === 2, 3000, 'prefs.get result');
    assert(prefsGet.ok === true, 'prefs.get envelope');
    assert(prefsGet.result.alwaysOnTop === true, 'prefs.get alwaysOnTop');
    assert(prefsGet.result.keepFocus === false, 'prefs.get keepFocus');
    assert(prefsGet.result.mockUnknownKey === 'kept', 'prefs.get unknown key');

    const prefsPath = path.join(temp, 'iLockClient', 'prefs.json');
    const prefsOnDisk = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    assert(prefsOnDisk.mockUnknownKey === 'kept', 'prefs.json unknown key');
    assert(prefsOnDisk.alwaysOnTop === true, 'prefs.json alwaysOnTop');

    // 3. Window-state tracking: report a settings window. Then trigger a
    // second agent instance, which must signal the first via WM_COPYDATA and
    // exit; the first should ask its UI to open settings.
    client.send({ type: 'windows', lock: false, settings: true, message: false });
    await sleep(200);

    const second = spawn(AGENT, [], { env, stdio: 'ignore', windowsHide: true });
    let secondExit = null;
    second.on('exit', (code, signal) => { secondExit = { code, signal }; });
    const secondDeadline = Date.now() + 5000;
    while (!secondExit && Date.now() < secondDeadline) await sleep(50);
    if (!secondExit) {
      second.kill();
      throw new Error('second agent instance did not exit');
    }
    assert(secondExit.code === 0, `second agent exit code ${secondExit.code}`);
    const secondOpen = await client.waitFor((m) => m.type === 'open' && m.target === 'settings', 3000,
      'open settings from second instance');
    assert(secondOpen.target === 'settings', 'second instance target');

    // 4. All windows closed while unlocked: the agent must eventually send
    // quit (after its short grace period). The mock process is not treated as
    // owned, so the agent cannot terminate it; we just verify the command.
    client.send({ type: 'windows', lock: false, settings: false, message: false });
    const quit = await client.waitFor((m) => m.type === 'quit', 7000, 'quit after all windows closed');
    assert(quit.type === 'quit', 'quit type');

    // 5. The agent still answers RPCs after asking the UI to exit.
    client.send({ type: 'rpc', id: 3, method: 'messages.list', params: {} });
    const listResult = await client.waitFor((m) => m.type === 'rpc-result' && m.id === 3, 3000, 'messages.list');
    assert(listResult.ok === true && Array.isArray(listResult.result), 'messages.list result');

    const logPath = path.join(temp, 'iLockClient', 'client.log');
    const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    assert(/agent initialized/.test(log), 'agent log missing initialization line');
    assert(/ui: hello/.test(log), 'agent log missing ui hello');

    // 6. Clean shutdown: WM_CLOSE to the hidden window follows the same
    // RequestQuit -> Shutdown path as the tray's "退出 iLock" item.
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(__dirname, 'wm_close_agent.ps1')], { timeout: 8000, stdio: 'ignore' });
    await sleep(300);
    if (agent.exitCode === null) {
      await Promise.race([
        new Promise((resolve) => agent.once('exit', resolve)),
        sleep(6000),
      ]);
    }
    assert(agent.exitCode === 0, `agent did not exit cleanly after WM_CLOSE (exitCode=${agent.exitCode})`);
    agent = null;

    console.log('PASS mock_ui: snapshot order, prefs.set/get, windows tracking, second-instance, ' +
      'UI-exit quit, clean shutdown');
  } catch (err) {
    failed = true;
    console.error('FAIL mock_ui:', err.message);
    try {
      const logPath = path.join(temp, 'iLockClient', 'client.log');
      if (fs.existsSync(logPath)) console.error('--- agent log ---\n' + fs.readFileSync(logPath, 'utf8'));
    } catch (e) { /* ignore */ }
  } finally {
    if (client) client.close();
    if (agent) {
      try { agent.kill(); } catch (e) { /* ignore */ }
      await sleep(300);
    }
    if (!process.env.ILOCK_KEEP_TEST_TEMP) {
      try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    } else {
      console.log('kept temp dir:', temp);
    }
    process.exitCode = failed ? 1 : 0;
  }
}

main().catch((err) => {
  console.error('FAIL mock_ui:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});

