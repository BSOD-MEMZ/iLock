#!/usr/bin/env node
'use strict';
/*
 * Regression test for runtime server configuration and key-less registration
 * through the agent UI pipe.
 *
 * The agent runs from a temp directory with a legacy bootstrap.json (server URL
 * + enrollmentKey) and a legacy state.json (device credentials + enrollmentKey):
 *   - bootstrap.json provides the first server URL and deviceName;
 *   - legacy enrollment keys in bootstrap/env/state are ignored and never sent;
 *   - a server URL different from the saved state clears old device
 *     credentials, so the first hello registers instead of reusing them;
 *   - invalid URLs are rejected without changing the connection;
 *   - saving the unchanged URL keeps the credentials issued by welcome;
 *   - switching servers clears credentials again and registers with the new
 *     server, and bootstrap.json is updated without the obsolete key.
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

function startMockServer(deviceId, secret) {
  const server = new MiniWsServer();
  server.hellos = [];
  server.on('connection', (conn) => {
    conn.on('text', (text) => {
      let msg; try { msg = JSON.parse(text); } catch { return; }
      if (msg.type !== 'hello') return;
      server.hellos.push(msg);
      // Like the real server: valid credentials reconnect without a new
      // secret; otherwise the device is (re)registered and gets credentials.
      const hasCreds = Boolean(msg.deviceId && msg.secret);
      conn.sendJson({
        type: 'welcome',
        deviceId: hasCreds ? msg.deviceId : deviceId,
        secret: hasCreds ? '' : secret,
        name: msg.name || 'TEST',
        serverTime: new Date().toISOString(),
        state: { locked: false, source: 'none', scheduleId: null, scheduleName: null,
          scheduleEnd: null, override: null, overrideUntil: null, nextChangeAt: null, nextLocked: null },
        config: { schedules: [], timezone: 'Asia/Shanghai', lockNotice: 'Notice', schoolName: 'Test School',
          webMonitor: { enabled: false, patterns: [] }, unlockEnabled: true,
          unlockDurationMinutes: 15, serverTime: new Date().toISOString() },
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
  const agentDir = path.join(temp, 'agent');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  const statePath = path.join(dataDir, 'state.json');
  const bootstrapPath = path.join(agentDir, 'bootstrap.json');
  const agentExe = path.join(agentDir, 'iLockAgent.exe');
  fs.copyFileSync(AGENT, agentExe);
  fs.writeFileSync(statePath, JSON.stringify({
    serverUrl: '', deviceId: 'legacy-device', deviceSecret: 'legacy-secret',
    enrollmentKey: 'legacy-state-key', deviceName: '', lastScheduleCache: null,
    localUnlock: null, unlockedUntil: 0, unknownKeepMe: 'yes',
  }, null, 2));

  const server1 = startMockServer('s1-device', 's1-secret');
  const server2 = startMockServer('s2-device', 's2-secret');
  const env = {
    ...process.env,
    APPDATA: temp,
    ILOCK_SERVER_URL: '',
    ILOCK_ENROLLMENT_KEY: 'legacy-env-key',
    ILOCK_UI_EXE: path.join(temp, 'missing-ui-for-test.exe'),
  };
  let agent = null;
  let client = null;
  let failed = false;
  try {
    const port1 = await server1.listen(0);
    const port2 = await server2.listen(0);
    const url1 = 'http://127.0.0.1:' + port1;
    const url2 = 'http://127.0.0.1:' + port2;
    fs.writeFileSync(bootstrapPath, JSON.stringify({
      serverUrl: url1, enrollmentKey: 'legacy-boot-key', deviceName: 'Bootstrap Name', keepMe: 'boot-extra',
    }, null, 2));

    const waitFor = async (predicate, timeoutMs, label) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (predicate()) return;
        if (Date.now() > deadline) throw new Error('timeout waiting for ' + label);
        await sleep(40);
      }
    };
    const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const waitForState = async (predicate, label) => {
      let last = null;
      const deadline = Date.now() + 5000;
      for (;;) {
        try {
          last = readState();
          if (predicate(last)) return last;
        } catch (e) { /* agent may be rewriting the file */ }
        if (Date.now() > deadline) throw new Error('timeout waiting for state.json: ' + label + ' last=' + JSON.stringify(last));
        await sleep(40);
      }
    };
    const readBootstrap = () => JSON.parse(fs.readFileSync(bootstrapPath, 'utf8'));
    const assertNoKey = (hello, label) => {
      assert(!Object.prototype.hasOwnProperty.call(hello, 'enrollmentKey'), label + ' must not send enrollmentKey');
    };

    agent = spawn(agentExe, [], { env, stdio: 'ignore', windowsHide: true });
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
    assert(snapshots.info.serverUrl === url1, 'bootstrap serverUrl in info snapshot: ' + snapshots.info.serverUrl);

    // 1. First hello: bootstrap URL changed from the saved state URL, so the
    // legacy credentials and keys are gone; the bootstrap deviceName is used.
    await waitFor(() => server1.hellos.length >= 1, 6000, 'first hello on server 1');
    const hello1 = server1.hellos[0];
    assert(hello1.deviceId === '', 'first hello clears legacy deviceId: ' + JSON.stringify(hello1));
    assert(hello1.secret === '', 'first hello clears legacy secret');
    assertNoKey(hello1, 'first hello');
    assert(hello1.name === 'Bootstrap Name', 'bootstrap deviceName used: ' + hello1.name);
    const machineId = hello1.machineId;
    assert(typeof machineId === 'string' && machineId.length > 0, 'hello.machineId');

    let state = await waitForState((s) => s.deviceId === 's1-device' && s.deviceSecret === 's1-secret',
      'server 1 welcome credentials');
    assert(state.serverUrl === url1, 'state.serverUrl after bootstrap');
    assert(state.unknownKeepMe === 'yes', 'unknown state field preserved');
    assert(!Object.prototype.hasOwnProperty.call(state, 'enrollmentKey'), 'legacy state enrollmentKey removed');
    assert(state.deviceName === 'Bootstrap Name', 'bootstrap deviceName saved');

    // 2. Invalid URLs are rejected without touching the configured server.
    const bad = await rpc(client, 101, 'connection.set-server', { serverUrl: 'not-a-url' });
    assert(bad.ok === false && /http/i.test(bad.error || ''), 'invalid URL rejected: ' + JSON.stringify(bad));
    const empty = await rpc(client, 102, 'connection.set-server', { serverUrl: '   ' });
    assert(empty.ok === false && /服务器地址/.test(empty.error || ''), 'empty URL rejected: ' + JSON.stringify(empty));
    assert(readState().serverUrl === url1, 'invalid URL must not change state.serverUrl');
    assert(server1.hellos.length === 1, 'invalid URL must not reconnect');

    // 3. Saving the same URL (trailing slash normalized) keeps credentials.
    const same = await rpc(client, 103, 'connection.set-server', { serverUrl: url1 + '/' });
    assert(same.ok === true && same.result.serverUrl === url1, 'same URL result: ' + JSON.stringify(same));
    assert(same.result.credentialsReset === false, 'unchanged URL must keep credentials');
    assert(same.result.bootstrapUpdated === true, 'bootstrap.json updated');
    await waitFor(() => server1.hellos.length >= 2, 6000, 'second hello on server 1');
    const hello2 = server1.hellos[1];
    assert(hello2.deviceId === 's1-device', 'reconnect hello.deviceId: ' + JSON.stringify(hello2));
    assert(hello2.secret === 's1-secret', 'reconnect hello.secret');
    assert(hello2.machineId === machineId, 'reconnect machineId stable');
    assertNoKey(hello2, 'reconnect hello');
    const boot1 = readBootstrap();
    assert(boot1.serverUrl === url1, 'bootstrap serverUrl kept: ' + JSON.stringify(boot1));
    assert(!Object.prototype.hasOwnProperty.call(boot1, 'enrollmentKey'), 'legacy bootstrap enrollmentKey dropped');
    assert(boot1.keepMe === 'boot-extra', 'unknown bootstrap field preserved');
    assert(boot1.deviceName === 'Bootstrap Name', 'bootstrap deviceName preserved');
    await waitForState((s) => s.serverUrl === url1 && s.deviceId === 's1-device', 'state after same-URL reload');

    // 4. Switching servers clears the old credentials and registers again.
    const switched = await rpc(client, 104, 'connection.set-server', { serverUrl: url2 });
    assert(switched.ok === true && switched.result.serverUrl === url2, 'switch result: ' + JSON.stringify(switched));
    assert(switched.result.credentialsReset === true, 'server switch must clear credentials');
    await waitFor(() => server2.hellos.length >= 1, 6000, 'first hello on server 2');
    const hello3 = server2.hellos[0];
    assert(hello3.deviceId === '', 'server switch clears old deviceId: ' + JSON.stringify(hello3));
    assert(hello3.secret === '', 'server switch clears old secret');
    assert(hello3.machineId === machineId, 'machineId stable across servers');
    assertNoKey(hello3, 'switched hello');
    state = await waitForState((s) => s.serverUrl === url2 && s.deviceId === 's2-device' && s.deviceSecret === 's2-secret',
      'server 2 welcome credentials');
    assert(state.unknownKeepMe === 'yes', 'unknown state field preserved after switch');
    assert(!Object.prototype.hasOwnProperty.call(state, 'enrollmentKey'), 'state has no enrollmentKey after switch');
    const boot2 = readBootstrap();
    assert(boot2.serverUrl === url2, 'bootstrap serverUrl updated: ' + JSON.stringify(boot2));
    assert(!Object.prototype.hasOwnProperty.call(boot2, 'enrollmentKey'), 'bootstrap key dropped after update');
    assert(boot2.keepMe === 'boot-extra', 'unknown bootstrap field preserved after update');
    assert(server1.hellos.length === 2, 'no stray reconnect to the old server');

    try {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', path.join(__dirname, 'wm_close_agent.ps1')], { timeout: 8000, stdio: 'ignore' });
    } catch (e) {}
    for (let i = 0; i < 30 && agent.exitCode === null; i++) await sleep(150);
    assert(agent.exitCode === 0, 'agent did not exit cleanly (exitCode=' + agent.exitCode + ')');
    agent = null;
    console.log('PASS server_config: legacy keys ignored; bootstrap URL/deviceName used; URL change clears ' +
      'credentials and re-registers; invalid URLs rejected; unchanged URL keeps credentials');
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
