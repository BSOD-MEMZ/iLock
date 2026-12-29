#!/usr/bin/env node
'use strict';
/*
 * Password-gated tray exit test for the native agent.
 *
 * Covers the security-critical part of the "退出 iLock" flow:
 *   - RPC `security.confirm {action:"exit", password}` forwards
 *     `action:authorize {requestId, action:"exit", password}` to the server;
 *   - a server rejection (wrong password) is passed back to the UI and the
 *     agent keeps running;
 *   - an accepted password makes the agent exit even while the device is
 *     locked (the lock-screen password is the gate, not the lock state);
 *   - no unlock attempt / unlock request is sent along the way.
 *
 * The tray click itself is a Win32 popup menu and is not automated here; the
 * tray callback calls OpenExitConfirm, whose UI-facing half is exercised by
 * the RPCs below.
 *
 * Run: node tests/exit_confirm_test.js
 */
const net = require('net');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
const { MiniWsServer } = require('./mini_ws_server');

const PIPE = '\\\\.\\pipe\\iLockAgentUI';
const ROOT = path.resolve(__dirname, '..');
const AGENT = path.join(ROOT, 'bin', 'iLockAgent.exe');

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function assert(cond, message) { if (!cond) throw new Error(message); }

function ensureNoRunningAgent() {
  let out = '';
  try {
    out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq iLockAgent.exe', '/NH'], { encoding: 'utf8' });
  } catch (e) { return; }
  if (/iLockAgent\.exe/i.test(out)) {
    throw new Error('iLockAgent.exe is already running. Close it before running exit_confirm_test.js.');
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
      try { message = JSON.parse(line); } catch (e) { continue; }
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
  send(obj) { this.socket.write(JSON.stringify(obj) + '\n'); }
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
      if (remaining <= 0) throw new Error(`timeout waiting for ${label || 'UI message'}`);
      const message = await this.readNext(remaining);
      if (predicate(message)) return message;
    }
  }
  close() {
    try { this.socket.end(); } catch (e) {}
    try { this.socket.destroy(); } catch (e) {}
  }
}

function rpc(client, id, method, params) {
  client.send({ type: 'rpc', id, method, params: params || {} });
  return client.waitFor((m) => m.type === 'rpc-result' && m.id === id, 12000, method);
}

function welcomeFor(deviceId, secret) {
  return {
    type: 'welcome',
    deviceId,
    secret,
    serverTime: new Date().toISOString(),
    state: {
      // Deliberately locked: a student may use the current lock-screen
      // password to exit from the tray while the screen is locked.
      locked: true, source: 'manual', scheduleId: null, scheduleName: null, scheduleEnd: null,
      override: 'lock', overrideUntil: null, nextChangeAt: null, nextLocked: true,
    },
    config: {
      schedules: [], timezone: 'Asia/Shanghai', schoolName: 'Test School',
      webMonitor: { enabled: false, patterns: [] }, unlockEnabled: true,
      unlockDurationMinutes: 15, serverTime: new Date().toISOString(),
    },
  };
}

async function main() {
  ensureNoRunningAgent();
  if (!fs.existsSync(AGENT)) throw new Error('Agent executable not found: ' + AGENT);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ilock-agent-exit-'));
  const dataDir = path.join(temp, 'iLockClient');
  const server = new MiniWsServer();
  const serverLog = [];
  const connections = [];
  server.on('connection', (conn) => {
    connections.push(conn);
    conn.on('text', (text) => {
      let msg;
      try { msg = JSON.parse(text); } catch (e) { return; }
      serverLog.push({ conn, msg });
    });
  });

  let cursor = 0;
  const waitServer = async (predicate, timeoutMs, label) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      while (cursor < serverLog.length) {
        const entry = serverLog[cursor++];
        if (predicate(entry)) return entry;
      }
      if (Date.now() > deadline) throw new Error(`timeout waiting for server message: ${label || ''}`);
      await sleep(20);
    }
  };
  const waitConnection = async (index, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (connections.length < index) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for connection #${index}`);
      await sleep(20);
    }
    return connections[index - 1];
  };

  let agent = null;
  let ui = null;
  let failed = false;
  try {
    const port = await server.listen(0);
    const env = {
      ...process.env,
      APPDATA: temp,
      ILOCK_SERVER_URL: `http://127.0.0.1:${port}`,
      ILOCK_UI_EXE: path.join(temp, 'missing-ui-for-test.exe'),
      ILOCK_SHELL_GUARD: '0',
    };
    agent = spawn(AGENT, [], { env, stdio: 'ignore', windowsHide: true });
    const agentExited = new Promise((resolve) => agent.once('exit', (code) => resolve(code)));

    const conn1 = await waitConnection(1, 5000);
    await waitServer((e) => e.conn === conn1 && e.msg.type === 'hello', 5000, 'hello');
    conn1.sendJson(welcomeFor('exit-device', 'exit-secret'));

    let socket = null;
    const uiDeadline = Date.now() + 5000;
    while (!socket) {
      try { socket = await connectPipe(500); }
      catch (e) {
        if (Date.now() > uiDeadline) throw new Error(`could not connect to ${PIPE}: ${e.message}`);
        await sleep(100);
      }
    }
    ui = new UiClient(socket);
    ui.send({ type: 'ui-hello', version: '0.2.3' });
    for (const type of ['info', 'conn', 'lock', 'config', 'prefs', 'messages', 'toasts']) {
      const msg = await ui.readNext(4000);
      assert(msg.type === type, `snapshot order: expected ${type}, got ${JSON.stringify(msg)}`);
    }
    // Wait until the locked welcome has been applied. The pending open-lock
    // command must say nothing about confirmation.
    await waitServer((e) => e.msg.type === 'state', 9000, 'initial state report');
    await sleep(500);
    assert(agent.exitCode === null, 'agent should be running before confirmation');

    // 1. Wrong password: forwarded to the server, error returned, agent alive.
    {
      const promise = rpc(ui, 11, 'security.confirm', { action: 'exit', password: '0000' });
      const request = await waitServer((e) => e.msg.type === 'action:authorize' && e.msg.action === 'exit',
        4000, 'action:authorize exit');
      assert(request.msg.password === '0000', 'password must be forwarded unchanged');
      assert(typeof request.msg.requestId === 'string' && request.msg.requestId.length > 0,
        'action requestId missing');
      assert(JSON.stringify(Object.keys(request.msg).sort()) ===
        JSON.stringify(['action', 'password', 'requestId', 'type']),
      'unexpected action:authorize keys: ' + JSON.stringify(Object.keys(request.msg)));
      request.conn.sendJson({
        type: 'action:authorize:result', requestId: request.msg.requestId,
        ok: false, error: '密码不正确',
      });
      const reply = await promise;
      assert(reply.ok === false && reply.error === '密码不正确',
        'wrong-password envelope: ' + JSON.stringify(reply));
      assert(reply.result && reply.result.ok === false && reply.result.error === '密码不正确',
        'wrong-password result shape: ' + JSON.stringify(reply.result));
      await sleep(800);
      assert(agent.exitCode === null, 'agent must not exit after a wrong password');
    }

    // 2. Cancelling the dialog releases the pending prompt without exiting.
    {
      const reply = await rpc(ui, 12, 'security.cancel', { action: 'exit' });
      assert(reply.ok === true, 'cancel envelope: ' + JSON.stringify(reply));
      await sleep(500);
      assert(agent.exitCode === null, 'agent must not exit after cancelling the dialog');
    }

    // 3. Correct password while locked: RPC succeeds then the agent exits.
    {
      ui.send({ type: 'windows', lock: true, settings: false, message: false, confirm: true });
      const promise = rpc(ui, 13, 'security.confirm', { action: 'exit', password: '2468' });
      const request = await waitServer((e) => e.msg.type === 'action:authorize' && e.msg.action === 'exit'
        && e.msg.password === '2468', 4000, 'action:authorize correct password');
      request.conn.sendJson({ type: 'action:authorize:result', requestId: request.msg.requestId, ok: true });
      const reply = await promise;
      assert(reply.ok === true, 'success envelope: ' + JSON.stringify(reply));
      assert(reply.result && reply.result.ok === true, 'success result: ' + JSON.stringify(reply.result));
      const code = await Promise.race([agentExited, sleep(6000).then(() => 'timeout')]);
      assert(code === 0, `agent did not exit cleanly after confirmation (code=${code})`);
      agent = null;
      const quit = ui.all.find((m) => m.type === 'quit');
      assert(Boolean(quit), 'UI should receive a quit command');
    }

    const types = serverLog.map((e) => e.msg.type);
    for (const t of ['unlock:attempt', 'unlock:request', 'unlock:accident']) {
      assert(!types.includes(t), `agent must not send ${t} for tray exit`);
    }
    assert(serverLog.filter((e) => e.msg.type === 'action:authorize').length === 2,
      'expected exactly two action:authorize requests');

    console.log('PASS exit_confirm: wrong password rejected, cancel safe, accepted password exits while locked');
  } catch (err) {
    failed = true;
    console.error('FAIL exit_confirm:', err && err.stack ? err.stack : err);
    try {
      const logPath = path.join(dataDir, 'client.log');
      if (fs.existsSync(logPath)) console.error('--- agent log ---\n' + fs.readFileSync(logPath, 'utf8'));
    } catch (e) {}
  } finally {
    if (ui) ui.close();
    if (agent) {
      try { agent.kill(); } catch (e) {}
      await sleep(300);
    }
    await server.close();
    if (!process.env.ILOCK_KEEP_TEST_TEMP) {
      try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) {}
    } else {
      console.log('kept temp dir:', temp);
    }
    process.exitCode = failed ? 1 : 0;
  }
}

main().catch((err) => {
  console.error('FAIL exit_confirm:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});

