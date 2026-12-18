#!/usr/bin/env node
'use strict';
/*
 * Regression test for runtime server configuration through the agent UI pipe.
 *
 * Starts an agent with legacy device credentials but an empty server URL,
 * configures it via connection.set-server, and verifies:
 *   - the first URL preserves existing credentials;
 *   - invalid URLs are rejected without changing the connection;
 *   - changing servers with an enrollment key clears old credentials and sends
 *     the new key.
 *
 * Run: node tests/server_config_test.js
 */
const net = require('net');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
const { MiniWsServer } = require('./mini_ws_server');

const PIPE = '\\\\.\\pipe\\iLockAgentUI';
const AGENT = path.join(path.resolve(__dirname, '..'), 'bin', 'iLockAgent.exe');

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function assert(condition, message) { if (!condition) throw new Error(message); }

function ensureNoRunningAgent() {
  let out = '';
  try {
    out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq iLockAgent.exe', '/NH'], { encoding: 'utf8' });
  } catch (e) { return; }
  if (/iLockAgent\.exe/i.test(out)) {
    throw new Error('iLockAgent.exe is already running. Close it before running this test.');
  }
}

function connectPipe(timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(PIPE);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('connect timeout')); }, timeoutMs);
    socket.once('connect', () => { clearTimeout(timer); socket.removeAllListeners('error'); resolve(socket); });
    socket.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

class UiClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.queue = [];
    this.waiters = [];
    this.all = [];
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      this.buffer += chunk;
      for (;;) {
        const i = this.buffer.indexOf('\n');
        if (i < 0) break;
        const line = this.buffer.slice(0, i).replace(/\r$/, '');
        this.buffer = this.buffer.slice(i + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        this.all.push(msg);
        const waiter = this.waiters.shift();
        if (waiter) { clearTimeout(waiter.timer); waiter.resolve(msg); }
        else this.queue.push(msg);
      }
    });
  }
  send(obj) { this.socket.write(JSON.stringify(obj) + '\n'); }
  readNext(timeoutMs = 3000) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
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
      if (remaining <= 0) throw new Error('timeout waiting for ' + (label || 'message'));
      const msg = await this.readNext(remaining);
      if (predicate(msg)) return msg;
    }
  }
  close() { try { this.socket.end(); this.socket.destroy(); } catch (e) {} }
}

function rpc(client, id, method, params) {
  client.send({ type: 'rpc', id, method, params: params || {} });
  return client.waitFor((m) => m.type === 'rpc-result' && m.id === id, 6000, method);
}

function startMockServer(log) {
  const server = new MiniWsServer();
  server.on('connection', (conn) => {
    let hello = null;
    let connectionNumber = 0;
    conn.on('text', (text) => {
      let msg; try { msg = JSON.parse(text); } catch { return; }
      if (msg.type !== 'hello') return;
      hello = msg;
      connectionNumber += 1;
      log.push({ connectionNumber, hello: msg });
      conn.sendJson({
        type: 'welcome',
        deviceId: 'legacy-device', secret: 'legacy-secret', name: 'TEST', serverTime: new Date().toISOString(),
        state: { locked: false, source: 'none', scheduleId: null, scheduleName: null, scheduleEnd: null, override: null, overrideUntil: null, nextChangeAt: null, nextLocked: null },
        config: { schedules: [], timezone: 'Asia/Shanghai', lockNotice: 'Notice', schoolName: 'Test School', webMonitor: { enabled: false, patterns: [] }, unlockEnabled: true, unlockDurationMinutes: 15, serverTime: new Date().toISOString() },
      });
    });
  });
  return server;
}

async function main() {
  ensureNoRunningAgent();
  if (!fs.existsSync(AGENT)) throw new Error('agent binary missing: ' + AGENT);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ilock-agent-config-'));
  const dataDir = path.join(temp, 'iLockClient');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({
    serverUrl: '', deviceId: 'legacy-device', deviceSecret: 'legacy-secret', enrollmentKey: '',
    deviceName: '', lastScheduleCache: null, localUnlock: null, unlockedUntil: 0,
  }, null, 2));
  const server1Log = [];
  const server2Log = [];
  const server1 = startMockServer(server1Log);
  const server2 = startMockServer(server2Log);
  const env = { ...process.env, APPDATA: temp, ILOCK_SERVER_URL: '', ILOCK_ENROLLMENT_KEY: '', ILOCK_UI_EXE: path.join(temp, 'missing-ui-for-test.exe') };
  let agent = null;
  let client = null;
  let failed = false;
  try {
    const port1 = await server1.listen(0);
    const port2 = await server2.listen(0);
    agent = spawn(AGENT, [], { env, stdio: 'ignore', windowsHide: true });
    let socket = null;
    const connectDeadline = Date.now() + 7000;
    while (!socket) {
      try { socket = await connectPipe(600); }
      catch (e) {
        if (Date.now() > connectDeadline) throw new Error('could not connect to ' + PIPE + ': ' + e.message);
        await sleep(100);
      }
    }
    client = new UiClient(socket);
    client.send({ type: 'ui-hello', version: '0.1.0' });
    const snapshots = {};
    for (const type of ['info', 'conn', 'lock', 'config', 'prefs', 'messages', 'toasts']) {
      const msg = await client.readNext(4000);
      assert(msg.type === type, 'snapshot order: expected ' + type + ', got ' + msg.type);
      snapshots[type] = msg.data;
    }
    assert(snapshots.info.deviceId === 'legacy-device', 'legacy deviceId snapshot');
    assert(snapshots.conn.state === 'unconfigured', 'initial connection unconfigured');
    const queued = await client.readNext(3000);
    assert(queued.type === 'open' && queued.target === 'settings', 'queued open settings');
    await sleep(300);

    const bad = await rpc(client, 101, 'connection.set-server', { serverUrl: 'not-a-url', enrollmentKey: '' });
    assert(bad.ok === false && /http/i.test(bad.error || ''), 'invalid URL rejected: ' + JSON.stringify(bad));
    const stateAfterBad = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
    assert(stateAfterBad.serverUrl === '', 'invalid URL must not change state.serverUrl');

    const first = await rpc(client, 102, 'connection.set-server', { serverUrl: 'http://127.0.0.1:' + port1 + '/', enrollmentKey: '' });
    assert(first.ok === true && first.result.serverUrl === 'http://127.0.0.1:' + port1, 'first set-server result: ' + JSON.stringify(first));
    assert(first.result.credentialsReset === false, 'first URL must preserve legacy credentials');
    for (let i = 0; i < 40 && !server1Log.length; i++) await sleep(100);
    assert(server1Log.length === 1, 'agent did not connect to server 1');
    assert(server1Log[0].hello.deviceId === 'legacy-device', 'legacy deviceId sent');
    assert(server1Log[0].hello.secret === 'legacy-secret', 'legacy secret sent');
    assert(!Object.prototype.hasOwnProperty.call(server1Log[0].hello, 'enrollmentKey'), 'no enrollment key for legacy credentials');
    await sleep(500);
    const stateAfterFirst = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
    assert(stateAfterFirst.serverUrl === 'http://127.0.0.1:' + port1, 'state.serverUrl after first config');

    const second = await rpc(client, 103, 'connection.set-server', { serverUrl: 'http://127.0.0.1:' + port2, enrollmentKey: 'new-enroll-key' });
    assert(second.ok === true && second.result.credentialsReset === true, 'second set-server result: ' + JSON.stringify(second));
    for (let i = 0; i < 40 && !server2Log.length; i++) await sleep(100);
    assert(server2Log.length === 1, 'agent did not connect to server 2');
    assert(server2Log[0].hello.deviceId === '', 'old deviceId cleared when server changed');
    assert(server2Log[0].hello.enrollmentKey === 'new-enroll-key', 'new enrollment key sent');
    await sleep(300);
    const stateAfterSecond = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
    assert(stateAfterSecond.serverUrl === 'http://127.0.0.1:' + port2, 'state.serverUrl after second config');

    try {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', path.join(__dirname, 'wm_close_agent.ps1')], { timeout: 8000, stdio: 'ignore' });
    } catch (e) {}
    for (let i = 0; i < 30 && agent.exitCode === null; i++) await sleep(150);
    console.log('PASS server_config: first URL preserves legacy credentials; invalid URLs rejected; ' +
      'server switch with enrollment key clears credentials and sends the new key');
  } catch (err) {
    failed = true;
    console.error('FAIL server_config:', err && err.stack ? err.stack : err);
    try {
      const logPath = path.join(dataDir, 'client.log');
      if (fs.existsSync(logPath)) console.error('--- agent log ---\n' + fs.readFileSync(logPath, 'utf8'));
    } catch (e) {}
  } finally {
    if (client) client.close();
    if (agent) { try { agent.kill(); } catch (e) {} }
    await server1.close();
    await server2.close();
    if (!process.env.ILOCK_KEEP_TEST_TEMP) {
      try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) {}
    } else {
      console.log('kept temp dir:', temp);
    }
    process.exitCode = failed ? 1 : 0;
  }
}

main().catch((err) => { console.error('FAIL server_config:', err && err.stack ? err.stack : err); process.exitCode = 1; });
