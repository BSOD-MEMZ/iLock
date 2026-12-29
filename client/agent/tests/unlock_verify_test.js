#!/usr/bin/env node
'use strict';
/*
 * Read-only `unlock.verify` test for the native agent (settings Connection tab).
 *
 * Verifies the agent RPC / WS chain against a mock server:
 *   - `unlock.verify {password}` sends `unlock:verify {requestId, password}` and
 *     returns `{ok:true}` for a correct password;
 *   - server error strings are passed through (`密码不正确`,
 *     `管理员尚未设置学生解锁密码`);
 *   - a silent server times out after ~8 s and the pending state is cleared;
 *   - a disconnect while pending fails immediately;
 *   - an offline agent fails without sending anything;
 *   - none of these calls push lock UI events, mutate local lock state, or send
 *     unlock:attempt / unlock:accident / unlock:request to the server.
 *
 * Run: node tests/unlock_verify_test.js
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
    throw new Error('iLockAgent.exe is already running. Close it before running unlock_verify_test.js.');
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
      locked: false, source: 'none', scheduleId: null, scheduleName: null, scheduleEnd: null,
      override: null, overrideUntil: null, nextChangeAt: null, nextLocked: null,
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

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ilock-agent-verify-'));
  const dataDir = path.join(temp, 'iLockClient');
  const statePath = path.join(dataDir, 'state.json');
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
  const waitUntil = async (predicate, timeoutMs, label) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('timeout waiting for ' + (label || 'condition'));
      await sleep(20);
    }
  };
  const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));

  let agent = null;
  let ui = null;
  let failed = false;
  try {
    const port = await server.listen(0);
    const env = {
      ...process.env,
      APPDATA: temp,
      ILOCK_DISCOVERY: '0',
      ILOCK_SERVER_URL: `http://127.0.0.1:${port}`,
      ILOCK_UI_EXE: path.join(temp, 'missing-ui-for-test.exe'),
      ILOCK_SHELL_GUARD: '0',
    };
    agent = spawn(AGENT, [], { env, stdio: 'ignore', windowsHide: true });

    const conn1 = await waitConnection(1, 5000);
    await waitServer((e) => e.conn === conn1 && e.msg.type === 'hello', 5000, 'hello');
    conn1.sendJson(welcomeFor('verify-device', 'verify-secret'));

    // Connect the mock UI and consume the snapshot sequence.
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
    // Let the agent's initial state report and the welcome-driven lock/config
    // update settle so later assertions only see messages caused by the
    // verification calls. The initial `lock` snapshot and any welcome push are
    // expected; lock events/commands after this point would mean verify changed
    // the lock state.
    await waitServer((e) => e.msg.type === 'state', 9000, 'initial state report');
    await waitUntil(() => {
      try { return readState().deviceId === 'verify-device'; } catch (e) { return false; }
    }, 4000, 'welcome credentials persisted');
    await sleep(500);
    const snapshotMark = ui.all.length;
    const initialLocalUnlock = readState().localUnlock;

    const assertNoSideEffects = (uiMark, serverMark, label) => {
      const uiEvents = ui.all.slice(uiMark);
      assert(!uiEvents.some((m) => m.type === 'lock'), `${label}: unexpected lock UI event`);
      assert(!uiEvents.some((m) => m.type === 'open' && m.target === 'lock'), `${label}: unexpected open lock`);
      assert(!uiEvents.some((m) => m.type === 'close' && m.target === 'lock'), `${label}: unexpected close lock`);
      // A periodic state report is harmless; anything that could unlock the
      // device or notify an administrator is not.
      const sent = serverLog.slice(serverMark).map((e) => e.msg);
      const mutating = sent.filter((m) => ['unlock:attempt', 'unlock:accident', 'unlock:request']
        .includes(m.type));
      assert(mutating.length === 0, `${label}: unexpected mutating messages ${JSON.stringify(mutating)}`);
    };
    const verifyCall = async (id, password, replyBuilder, label) => {
      const uiMark = ui.all.length;
      const serverMark = serverLog.length;
      const promise = rpc(ui, id, 'unlock.verify', { password });
      const request = await waitServer((e) => e.msg.type === 'unlock:verify' && e.msg.password === password,
        4000, `${label} unlock:verify`);
      const keys = Object.keys(request.msg).sort();
      assert(JSON.stringify(keys) === JSON.stringify(['password', 'requestId', 'type']),
        `${label}: unexpected verify request keys ${JSON.stringify(keys)}`);
      assert(typeof request.msg.requestId === 'string' && request.msg.requestId.length > 0,
        `${label}: requestId missing`);
      if (replyBuilder) request.conn.sendJson(replyBuilder(request.msg.requestId));
      const reply = await promise;
      return { reply, uiMark, serverMark, request };
    };

    // 1. Correct password: read-only success, no unlock side effects.
    {
      const startedAt = Date.now();
      const { reply, uiMark, serverMark } = await verifyCall(201, '2468',
        (requestId) => ({ type: 'unlock:verify:result', requestId, ok: true }), 'verify ok');
      assert(reply.ok === true, 'verify ok envelope: ' + JSON.stringify(reply));
      assert(reply.result && reply.result.ok === true, 'verify ok result: ' + JSON.stringify(reply));
      assert(reply.result.unlockUntil === undefined, 'verify result must not carry unlockUntil');
      assert(Date.now() - startedAt < 3000, 'verify ok should be fast');
      await sleep(500);
      assertNoSideEffects(uiMark, serverMark, 'verify ok');
    }

    // 2. Wrong password and disabled password errors are passed through verbatim.
    {
      const { reply, uiMark, serverMark } = await verifyCall(202, '0000',
        (requestId) => ({ type: 'unlock:verify:result', requestId, ok: false, error: '密码不正确' }),
        'wrong password');
      assert(reply.ok === false, 'wrong password envelope: ' + JSON.stringify(reply));
      assert(reply.error === '密码不正确', 'wrong password error');
      assert(reply.result && reply.result.ok === false && reply.result.error === '密码不正确',
        'wrong password result shape: ' + JSON.stringify(reply.result));
      await sleep(300);
      assertNoSideEffects(uiMark, serverMark, 'wrong password');
    }
    {
      const { reply, uiMark, serverMark } = await verifyCall(203, '2468',
        (requestId) => ({ type: 'unlock:verify:result', requestId, ok: false,
          error: '管理员尚未设置学生解锁密码' }), 'disabled password');
      assert(reply.ok === false && reply.error === '管理员尚未设置学生解锁密码',
        'disabled password error passthrough: ' + JSON.stringify(reply));
      await sleep(300);
      assertNoSideEffects(uiMark, serverMark, 'disabled password');
    }

    // 3. A silent server times out after ~8 s; the pending request is cleared.
    {
      const startedAt = Date.now();
      const { reply, uiMark, serverMark } = await verifyCall(204, '2468', null, 'timeout');
      const elapsed = Date.now() - startedAt;
      assert(reply.ok === false, 'timeout envelope: ' + JSON.stringify(reply));
      assert(reply.error === '服务器响应超时', 'timeout error: ' + JSON.stringify(reply));
      assert(reply.result && reply.result.ok === false && reply.result.error === '服务器响应超时',
        'timeout result shape: ' + JSON.stringify(reply.result));
      assert(elapsed >= 6500 && elapsed <= 12000, `timeout took ${elapsed} ms`);
      await sleep(300);
      assertNoSideEffects(uiMark, serverMark, 'timeout');
    }
    {
      // After a timeout, the next verify request must work again.
      const { reply } = await verifyCall(205, '2468',
        (requestId) => ({ type: 'unlock:verify:result', requestId, ok: true }), 'verify after timeout');
      assert(reply.ok === true && reply.result && reply.result.ok === true,
        'verify after timeout: ' + JSON.stringify(reply));
    }

    // 4. A disconnect while a verify is pending fails immediately.
    {
      const startedAt = Date.now();
      const pending = rpc(ui, 206, 'unlock.verify', { password: '2468' });
      const request = await waitServer((e) => e.msg.type === 'unlock:verify' && e.msg.password === '2468',
        4000, 'disconnect verify request');
      request.conn.close(1001, 'drop during verify');
      const reply = await pending;
      const elapsed = Date.now() - startedAt;
      assert(reply.ok === false, 'disconnect envelope: ' + JSON.stringify(reply));
      assert(reply.error === '连接已断开，请稍后再试', 'disconnect error: ' + JSON.stringify(reply));
      assert(reply.result && reply.result.ok === false && reply.result.error === '连接已断开，请稍后再试',
        'disconnect result shape');
      assert(elapsed < 4000, `disconnect failure took ${elapsed} ms`);
    }

    // Wait for the automatic reconnect and restore the welcome.
    const conn2 = await waitConnection(2, 6000);
    await waitServer((e) => e.conn === conn2 && e.msg.type === 'hello', 5000, 'reconnect hello');
    const welcome = welcomeFor('verify-device', '');
    const crypto = require('node:crypto');
    const salt = crypto.randomBytes(16);
    const key = crypto.pbkdf2Sync('0246', salt, 260000, 32, 'sha256');
    const digest = crypto.createHash('sha256').update(key).digest('hex');
    welcome.config.offlineUnlock = { salt: salt.toString('hex'), iterations: 260000, digest };
    conn2.sendJson(welcome);
    await ui.waitFor((m) => m.type === 'conn' && m.data && m.data.connected === true, 4000,
      'reconnected conn event');
    await sleep(200);

    // 5. Offline checks must not create lock events or store the verifier in clear text.
    await server.close();
    await ui.waitFor((m) => m.type === 'conn' && m.data && m.data.connected === false, 5000,
      'disconnected conn event after server close');
    assert(readState().everConnected && readState().offlineUnlock, 'missing protected cache');
    assert(!JSON.stringify(readState()).includes(digest), 'plaintext verifier on disk');
    assert(!(await rpc(ui, 207, 'unlock.verify', { password: '2468' })).ok, 'wrong PIN');
    assert((await rpc(ui, 208, 'unlock.verify', { password: '0246' })).ok, 'correct PIN');

    // Global invariants: only verify requests (no unlock attempts/requests or
    // lock changes) and no local unlock was created.
    const types = serverLog.map((e) => e.msg.type);
    for (const t of ['unlock:attempt', 'unlock:accident', 'unlock:request']) {
      assert(!types.includes(t), `agent must not send ${t} for unlock.verify`);
    }
    assert(serverLog.filter((e) => e.msg.type === 'unlock:verify').length === 6,
      'expected exactly 6 verify requests');
    const uiAfterSnapshots = ui.all.slice(snapshotMark);
    assert(!uiAfterSnapshots.some((m) => m.type === 'lock' ||
      ((m.type === 'open' || m.type === 'close') && m.target === 'lock')),
      'verify must never push lock events or lock commands');
    const finalState = readState();
    assert(finalState.deviceId === 'verify-device', 'deviceId unchanged');
    assert(finalState.deviceSecret === 'verify-secret', 'deviceSecret unchanged');
    assert(finalState.localUnlock === initialLocalUnlock && finalState.localUnlock === null,
      'localUnlock must stay null');
    assert(!Object.prototype.hasOwnProperty.call(finalState, 'enrollmentKey'), 'no enrollmentKey in state');

    assert(!(await rpc(ui, 209, 'unlock.attempt', { password: '1111' })).ok, 'wrong unlock PIN');
    assert((await rpc(ui, 210, 'unlock.attempt', { password: '0246' })).ok, 'offline unlock');
    assert(readState().offlinePasswordUntil > Date.now(), 'missing unlock expiry');
    assert(!(await rpc(ui, 211, 'security.confirm', { action: 'exit', password: '1234' })).ok, 'wrong exit PIN');
    assert((await rpc(ui, 212, 'security.confirm', { action: 'exit', password: '0246' })).ok, 'offline exit');
    await sleep(300);
    if (agent.exitCode === null) {
      await Promise.race([new Promise((resolve) => agent.once('exit', resolve)), sleep(6000)]);
    }
    assert(agent.exitCode === 0, `agent did not exit cleanly after offline confirmation (exitCode=${agent.exitCode})`);
    agent = null;

    console.log('PASS unlock_verify: read-only verify ok/error passthrough, 8s timeout, reconnect after ' +
      'disconnect, offline verification, unlock and exit');
  } catch (err) {
    failed = true;
    console.error('FAIL unlock_verify:', err && err.stack ? err.stack : err);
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
  console.error('FAIL unlock_verify:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});

