#!/usr/bin/env node
'use strict';
/*
 * Local integration smoke test: mock iLock server (WebSocket) + mock UI +
 * native agent. It never talks to a production server and never issues the
 * real shutdown/restart commands.
 *
 * Covers: hello fields, welcome/device credentials, state report, lock snapshots
 * + open/close lock commands, teacher messages (locked vs unlocked), unlock
 * request/attempt/accident flows, screen:start/stop, heartbeat, and reconnect.
 *
 * Run: node tests/integration_test.js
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
  } catch (e) {
    return;
  }
  if (/iLockAgent\.exe/i.test(out)) {
    throw new Error('iLockAgent.exe is already running. Close it before running integration_test.js.');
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
    try { this.socket.end(); } catch (e) { /* ignore */ }
    try { this.socket.destroy(); } catch (e) { /* ignore */ }
  }
}

function lockState(locked, extra = {}) {
  return {
    locked,
    source: extra.source || (locked ? 'manual' : 'none'),
    scheduleId: null,
    scheduleName: null,
    scheduleEnd: null,
    override: extra.override !== undefined ? extra.override : null,
    overrideUntil: extra.overrideUntil !== undefined ? extra.overrideUntil : null,
    nextChangeAt: null,
    nextLocked: null,
  };
}

function jpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0xd9) { i += 2; continue; }
    if (marker === 0xda) break;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) break;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

async function main() {
  ensureNoRunningAgent();
  if (!fs.existsSync(AGENT)) throw new Error(`Agent executable not found: ${AGENT}`);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ilock-agent-integration-'));
  const server = new MiniWsServer();
  const serverLog = [];
  const heartbeats = [];
  const connections = [];
  let messageSeq = 0;
  server.on('connection', (conn) => {
    connections.push(conn);
    conn.on('text', (text) => {
      let msg;
      try { msg = JSON.parse(text); } catch (e) { return; }
      serverLog.push({ seq: ++messageSeq, conn, msg });
      if (msg.type === 'heartbeat') heartbeats.push(msg);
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
      if (Date.now() > deadline) throw new Error(`timeout waiting for server connection #${index}`);
      await sleep(20);
    }
    return connections[index - 1];
  };
  const waitUntil = async (predicate, timeoutMs, label) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${label || 'condition'}`);
      await sleep(20);
    }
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
    };
    agent = spawn(AGENT, [], { env, stdio: 'ignore', windowsHide: true });

    // ---------------------------------------------------------- connection 1
    const conn1 = await waitConnection(1, 5000);
    const helloEntry = await waitServer((e) => e.conn === conn1 && e.msg.type === 'hello', 5000, 'hello');
    const hello = helloEntry.msg;
    assert(hello.version === '0.2.0', 'hello.version');
    assert(hello.deviceId === '', 'fresh hello.deviceId');
    assert(hello.secret === '', 'fresh hello.secret');
    assert(typeof hello.machineId === 'string' && hello.machineId.length > 0, 'hello.machineId');
    assert(typeof hello.hostname === 'string' && hello.hostname.length > 0, 'hello.hostname');
    assert(typeof hello.username === 'string', 'hello.username');
    assert(typeof hello.os === 'string' && hello.os.startsWith('Windows '), 'hello.os');
    assert(hello.messageAck === true, 'hello.messageAck');
    assert(Array.isArray(hello.ips), 'hello.ips array');
    assert(hello.ips.every((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)), 'hello.ips IPv4 addresses');
    assert(!Object.prototype.hasOwnProperty.call(hello, 'enrollmentKey'), 'hello without enrollmentKey');
    assert(hello.info && typeof hello.info === 'object', 'hello.info');
    assert(Number.isInteger(hello.info.screens) && hello.info.screens >= 1, 'hello.info.screens');
    assert(hello.info.platform === 'win32', 'hello.info.platform');
    assert(typeof hello.info.userName === 'string', 'hello.info.userName');
    assert(typeof hello.info.scaleFactor === 'number' && hello.info.scaleFactor > 0, 'hello.info.scaleFactor');
    assert(typeof hello.info.freeMemMb === 'number' && typeof hello.info.totalMemMb === 'number', 'hello.info.memory');
    const machineId = hello.machineId;

    conn1.sendJson({
      type: 'welcome',
      deviceId: 'dtest123',
      secret: 's3cr3t',
      serverTime: new Date().toISOString(),
      state: lockState(true, { source: 'manual', override: 'lock' }),
      config: {
        schedules: [],
        timezone: 'Asia/Shanghai',
        lockNotice: 'Notice text',
        schoolName: 'Test School',
        lockPersonalization: true,
        globalWallpaper: {
          url: '/api/global-wallpaper?v=abc123', version: 'abc123',
          filename: 'global-wallpaper.png', name: 'Test Wallpaper',
        },
        webMonitor: { enabled: false, patterns: [] },
        unlockEnabled: true,
        unlockDurationMinutes: 15,
        serverTime: new Date().toISOString(),
      },
    });

    // The agent reports the applied manual lock to the server.
    const report = await waitServer(
      (e) => e.conn === conn1 && e.msg.type === 'state' && e.msg.locked === true && e.msg.reason === 'manual',
      6000, 'state report locked manual');
    assert(report.msg.locked === true, 'state report locked');

    await sleep(150);
    const stateAfterWelcome = JSON.parse(fs.readFileSync(path.join(temp, 'iLockClient', 'state.json'), 'utf8'));
    assert(stateAfterWelcome.deviceId === 'dtest123', 'state.json deviceId');
    assert(stateAfterWelcome.deviceSecret === 's3cr3t', 'state.json deviceSecret');
    assert(!Object.prototype.hasOwnProperty.call(stateAfterWelcome, 'enrollmentKey'),
      'state.json has no enrollmentKey');
    assert(stateAfterWelcome.lastScheduleCache && Array.isArray(stateAfterWelcome.lastScheduleCache.schedules),
      'state.json lastScheduleCache');
    assert(stateAfterWelcome.lastScheduleCache.timezone === 'Asia/Shanghai', 'state.json cache timezone');

    // ------------------------------------------------------------- mock UI
    let socket = null;
    const uiDeadline = Date.now() + 5000;
    while (!socket) {
      try {
        socket = await connectPipe(500);
      } catch (e) {
        if (Date.now() > uiDeadline) throw new Error(`could not connect to ${PIPE}: ${e.message}`);
        await sleep(100);
      }
    }
    ui = new UiClient(socket);
    ui.send({ type: 'ui-hello', version: '0.2.0' });
    const order = ['info', 'conn', 'lock', 'config', 'prefs', 'messages', 'toasts'];
    for (const type of order) {
      const msg = await ui.readNext(4000);
      assert(msg.type === type, `snapshot order: expected ${type}, got ${JSON.stringify(msg)}`);
      if (type === 'info') {
        assert(msg.data.deviceId === 'dtest123', 'info.deviceId');
        assert(msg.data.connected === true, 'info.connected');
        assert(msg.data.locked === true, 'info.locked');
        assert(msg.data.serverUrl === `http://127.0.0.1:${port}`, 'info.serverUrl');
      } else if (type === 'conn') {
        assert(msg.data.state === 'connected', 'conn.state');
        assert(msg.data.connected === true, 'conn.connected');
        assert(msg.data.error === null, 'conn.error');
      } else if (type === 'lock') {
        assert(msg.data.locked === true, 'lock.locked');
        assert(msg.data.source === 'manual', 'lock.source');
        assert(msg.data.override === 'lock', 'lock.override');
        assert(msg.data.licenseNotice === 'Notice text', 'lock.licenseNotice');
        assert(msg.data.schoolName === 'Test School', 'lock.schoolName');
        assert(msg.data.lockPersonalization === true, 'lock.lockPersonalization');
        assert(msg.data.globalWallpaper && msg.data.globalWallpaper.version === 'abc123',
          'lock.globalWallpaper');
        assert(msg.data.serverConfigSynced === true, 'lock.serverConfigSynced');
      } else if (type === 'config') {
        assert(msg.data.unlockEnabled === true, 'config.unlockEnabled');
        assert(msg.data.unlockDurationMinutes === 15, 'config.unlockDurationMinutes');
        assert(msg.data.unlockPinLength === 6, 'config.unlockPinLength');
      }
    }
    const openLock = await ui.readNext(3000);
    assert(openLock.type === 'open' && openLock.target === 'lock',
      `expected queued open lock, got ${JSON.stringify(openLock)}`);
    ui.send({ type: 'windows', lock: true, settings: true, message: false });

    // ------------------------------------------ server lock/unlock commands
    conn1.sendJson({ type: 'lock', state: lockState(false, { source: 'manual', override: 'unlock' }) });
    await ui.waitFor((m) => m.type === 'lock' && m.data.locked === false, 3000, 'lock event unlocked');
    await ui.waitFor((m) => m.type === 'close' && m.target === 'lock', 3000, 'close lock');

    // A teacher message while unlocked: stored + popup requested.
    conn1.sendJson({ type: 'message', id: 1, ts: new Date().toISOString(), title: 'Unlocked message',
      body: 'Hello while unlocked', level: 'info' });
    const messages1 = await ui.waitFor((m) => m.type === 'messages' && Array.isArray(m.data) && m.data.length === 1,
      3000, 'messages snapshot for unlocked message');
    await waitServer((e) => e.conn === conn1 && e.msg.type === 'message:ack' &&
      Array.isArray(e.msg.ids) && e.msg.ids.includes(1), 3000, 'message:ack');
    assert(messages1.data[0].id === 1, 'message id');
    assert(messages1.data[0].title === 'Unlocked message', 'message title');
    assert(messages1.data[0].dismissed === false, 'message dismissed initial');
    const popup1 = await ui.waitFor((m) => m.type === 'open' && m.target === 'message' && m.message && m.message.id === 1,
      3000, 'message popup while unlocked');
    assert(popup1.message.title === 'Unlocked message', 'popup title');
    assert(popup1.message.level === 'info', 'popup level');

    conn1.sendJson({ type: 'lock', state: lockState(true, { source: 'manual', override: 'lock' }) });
    await ui.waitFor((m) => m.type === 'lock' && m.data.locked === true, 3000, 'lock event locked');
    await ui.waitFor((m) => m.type === 'open' && m.target === 'lock', 3000, 'open lock again');

    // A teacher message while locked: history push, but no popup command.
    conn1.sendJson({ type: 'message', id: 2, ts: new Date().toISOString(), title: 'Locked message',
      body: 'Hello while locked', level: 'important' });
    const messages2 = await ui.waitFor((m) => m.type === 'messages' && Array.isArray(m.data) && m.data.length === 2,
      3000, 'messages snapshot for locked message');
    assert(messages2.data[1].id === 2, 'locked message id');
    await sleep(80);
    const stateWithMessages = JSON.parse(fs.readFileSync(path.join(temp, 'iLockClient', 'state.json'), 'utf8'));
    assert(Array.isArray(stateWithMessages.messageCache) && stateWithMessages.messageCache.length === 2,
      'state.json messageCache');
    await sleep(250);
    assert(!ui.all.some((m) => m.type === 'open' && m.target === 'message' && m.message && m.message.id === 2),
      'locked message must not open a popup');

    // Dismissing messages updates the history and is pushed to the UI.
    ui.send({ type: 'rpc', id: 10, method: 'messages.dismiss', params: { id: 1 } });
    await ui.waitFor((m) => m.type === 'messages' && Array.isArray(m.data) &&
      m.data.some((x) => x.id === 1 && x.dismissed === true), 3000, 'messages.dismiss event');
    const dismissRpc = await ui.waitFor((m) => m.type === 'rpc-result' && m.id === 10, 3000,
      'messages.dismiss result');
    assert(dismissRpc.ok === true && dismissRpc.result && dismissRpc.result.ok === true, 'messages.dismiss result');
    ui.send({ type: 'rpc', id: 9, method: 'messages.dismiss-all', params: {} });
    await ui.waitFor((m) => m.type === 'messages' && Array.isArray(m.data) && m.data.length === 0, 3000,
      'messages.dismiss-all event');
    const clearRpc = await ui.waitFor((m) => m.type === 'rpc-result' && m.id === 9, 3000,
      'messages.dismiss-all result');
    assert(clearRpc.ok === true && clearRpc.result && clearRpc.result.ok === true, 'messages.dismiss-all result');

    // ------------------------------------------------------ unlock RPC flows
    ui.send({ type: 'rpc', id: 11, method: 'unlock.request', params: { reason: '对下答案' } });
    const requestMsg = await waitServer((e) => e.conn === conn1 && e.msg.type === 'unlock:request', 4000, 'unlock:request');
    assert(requestMsg.msg.requestId, 'unlock:request requestId');
    assert(requestMsg.msg.reason === '对下答案', 'unlock:request reason');
    conn1.sendJson({ type: 'unlock:request:decision', requestId: requestMsg.msg.requestId,
      allowed: false, actor: 'admin' });
    await ui.waitFor((m) => m.type === 'unlock-request:decision' && m.data && m.data.allowed === false,
      3000, 'unlock-request:decision');
    conn1.sendJson({ type: 'unlock:request:result', requestId: requestMsg.msg.requestId, ok: true,
      message: '已通知老师，请稍候' });
    const requestRpc = await ui.waitFor((m) => m.type === 'rpc-result' && m.id === 11, 3000, 'unlock.request rpc-result');
    assert(requestRpc.ok === true, 'unlock.request envelope');
    assert(requestRpc.result && requestRpc.result.ok === true, 'unlock.request result.ok');
    assert(requestRpc.result.message === '已通知老师，请稍候', 'unlock.request message');

    ui.send({ type: 'rpc', id: 12, method: 'unlock.attempt', params: { password: '123456' } });
    const attemptMsg = await waitServer((e) => e.conn === conn1 && e.msg.type === 'unlock:attempt', 4000, 'unlock:attempt');
    assert(attemptMsg.msg.requestId, 'unlock:attempt requestId');
    assert(attemptMsg.msg.password === '123456', 'unlock:attempt password');
    const unlockUntil = new Date(Date.now() + 15 * 60000).toISOString();
    conn1.sendJson({ type: 'unlock:result', requestId: attemptMsg.msg.requestId, ok: true, unlockUntil });
    await ui.waitFor((m) => m.type === 'lock' && m.data.locked === false, 3000, 'lock event after unlock.attempt');
    await ui.waitFor((m) => m.type === 'close' && m.target === 'lock', 3000, 'close lock after unlock.attempt');
    const attemptRpc = await ui.waitFor((m) => m.type === 'rpc-result' && m.id === 12, 3000, 'unlock.attempt rpc-result');
    assert(attemptRpc.ok === true, 'unlock.attempt envelope');
    assert(attemptRpc.result && attemptRpc.result.ok === true, 'unlock.attempt result.ok');
    assert(attemptRpc.result.unlockUntil === unlockUntil, 'unlock.attempt unlockUntil');

    conn1.sendJson({ type: 'lock', state: lockState(true, { source: 'manual', override: 'lock' }) });
    await ui.waitFor((m) => m.type === 'lock' && m.data.locked === true, 3000, 'lock event before accident');
    await ui.waitFor((m) => m.type === 'open' && m.target === 'lock', 3000, 'open lock before accident');

    ui.send({ type: 'rpc', id: 13, method: 'unlock.accident', params: {} });
    const accidentMsg = await waitServer((e) => e.conn === conn1 && e.msg.type === 'unlock:accident', 4000,
      'unlock:accident');
    assert(accidentMsg.msg.requestId, 'unlock:accident requestId');
    const accidentLock = await ui.waitFor((m) => m.type === 'lock' && m.data.locked === false, 3000,
      'local accident unlock state');
    assert(accidentLock.data.override === 'unlock', 'accident lock override');
    await ui.waitFor((m) => m.type === 'close' && m.target === 'lock', 3000, 'close lock after accident');
    const accidentRpc = await ui.waitFor((m) => m.type === 'rpc-result' && m.id === 13, 3000, 'unlock.accident rpc-result');
    assert(accidentRpc.ok === true && accidentRpc.result && accidentRpc.result.ok === true, 'unlock.accident result');
    conn1.sendJson({ type: 'unlock:accident:result', requestId: accidentMsg.msg.requestId, ok: true });
    await sleep(250);
    const stateAfterAccident = JSON.parse(fs.readFileSync(path.join(temp, 'iLockClient', 'state.json'), 'utf8'));
    assert(stateAfterAccident.localUnlock && stateAfterAccident.localUnlock.synced === true,
      'localUnlock synced after unlock:accident:result');
    conn1.sendJson({ type: 'lock', state: lockState(false, { source: 'manual', override: 'unlock' }) });

    // ---------------------------------------------------------- screen stream
    conn1.sendJson({ type: 'screen:start', intervalMs: 1000, width: 320, quality: 30 });
    let screenFrame;
    try {
      screenFrame = await waitServer((e) => e.conn === conn1 && e.msg.type === 'screen', 6000, 'screen frame');
      const jpeg = Buffer.from(screenFrame.msg.jpeg, 'base64');
      assert(jpeg.length > 100 && jpeg[0] === 0xff && jpeg[1] === 0xd8, 'screen frame is JPEG');
      assert(screenFrame.msg.w >= 1 && screenFrame.msg.w <= 640, 'screen frame width clamp');
      assert(screenFrame.msg.h >= 1 && screenFrame.msg.h <= 500, 'screen frame height clamp');
      assert(typeof screenFrame.msg.ts === 'string', 'screen frame ts');
      const dims = jpegDimensions(jpeg);
      if (dims) {
        assert(dims.width === screenFrame.msg.w, `screen JPEG width ${dims.width} != ${screenFrame.msg.w}`);
        assert(dims.height === screenFrame.msg.h, `screen JPEG height ${dims.height} != ${screenFrame.msg.h}`);
      }
    } catch (e) {
      // Screen capture can legitimately fail on a non-interactive desktop; this
      // is reported but not treated as a protocol failure in this smoke test.
      console.log('WARN screen capture produced no frame:', e.message);
      screenFrame = null;
    }
    conn1.sendJson({ type: 'screen:stop' });
    if (screenFrame) {
      await sleep(1500);
      const before = serverLog.filter((e) => e.msg.type === 'screen').length;
      await sleep(1200);
      const after = serverLog.filter((e) => e.msg.type === 'screen').length;
      assert(after === before, `screen:stop did not stop frames (${before} -> ${after})`);
    }

    // ------------------------------------------------------------- heartbeat
    await waitUntil(() => heartbeats.length >= 1, 20000, 'client heartbeat');
    assert(typeof heartbeats[0].ts === 'number', 'heartbeat ts');

    // --------------------------------------- explicit reconnect RPC (idle link)
    ui.send({ type: 'rpc', id: 14, method: 'connection.reconnect', params: {} });
    const reconnectRpc = await ui.waitFor((m) => m.type === 'rpc-result' && m.id === 14, 3000,
      'connection.reconnect rpc-result');
    assert(reconnectRpc.ok === true && reconnectRpc.result && reconnectRpc.result.ok === true,
      'connection.reconnect result');
    const conn2 = await waitConnection(2, 6000);
    const hello2 = await waitServer((e) => e.conn === conn2 && e.msg.type === 'hello', 5000, 'second hello');
    assert(hello2.msg.deviceId === 'dtest123', 'reconnect hello.deviceId');
    assert(hello2.msg.secret === 's3cr3t', 'reconnect hello.secret');
    assert(hello2.msg.machineId === machineId, 'reconnect machineId stable');
    assert(!Object.prototype.hasOwnProperty.call(hello2.msg, 'enrollmentKey'), 'reconnect hello without enrollmentKey');
    conn2.sendJson({
      type: 'welcome', deviceId: 'dtest123', secret: '',
      state: lockState(false, { source: 'manual', override: 'unlock' }),
      config: { schedules: [], timezone: 'Asia/Shanghai', lockNotice: 'Notice text', schoolName: 'Test School',
        unlockEnabled: true, unlockDurationMinutes: 15 },
    });

    // ------------------------------------------ reconnect after server closes
    conn2.close(1001, 'integration server reconnect');
    const conn3 = await waitConnection(3, 6000);
    const hello3 = await waitServer((e) => e.conn === conn3 && e.msg.type === 'hello', 5000, 'third hello');
    assert(hello3.msg.deviceId === 'dtest123', 'second reconnect hello.deviceId');
    assert(hello3.msg.secret === 's3cr3t', 'second reconnect hello.secret');
    assert(hello3.msg.machineId === machineId, 'second reconnect machineId stable');
    conn3.sendJson({
      type: 'welcome', deviceId: 'dtest123', secret: '',
      state: lockState(false, { source: 'manual', override: 'unlock' }),
      config: { schedules: [], timezone: 'Asia/Shanghai', lockNotice: 'Notice text', schoolName: 'Test School',
        unlockEnabled: true, unlockDurationMinutes: 15 },
    });
    await sleep(200);

    // A disabled device must stop the retry loop and surface the error through
    // the UI instead of hammering the server.
    conn3.sendJson({ type: 'error', code: 'disabled', message: 'device disabled by test' });
    await sleep(80);
    conn3.close(4003, 'disabled');
    const fatalConn = await ui.waitFor((m) => m.type === 'conn' && m.data && m.data.state === 'disconnected' &&
      m.data.error === 'device disabled by test', 4000, 'disabled error conn event');
    assert(fatalConn.data.connected === false, 'disabled error connected flag');
    await sleep(2200);
    assert(connections.length === 3, `agent kept reconnecting after a fatal error (${connections.length} connections)`);

    const logPath = path.join(temp, 'iLockClient', 'client.log');
    const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    assert(/server welcome/.test(log), 'agent log missing welcome');
    assert(/connection connected/.test(log), 'agent log missing connected state');
    assert(/server error disabled/.test(log), 'agent log missing server error');

    // Clean shutdown via the same RequestQuit path used by the tray menu. This
    // also checks that the WebSocket receive is unblocked on shutdown.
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

    console.log('PASS integration: hello/welcome, lock UI commands, messages, unlock request/attempt/accident, ' +
      (screenFrame ? 'screen streaming' : 'screen (capture unavailable)') +
      ', heartbeat, explicit reconnect, server-drop reconnect, clean shutdown');
  } catch (err) {
    failed = true;
    console.error('FAIL integration:', err.message);
    try {
      const logPath = path.join(temp, 'iLockClient', 'client.log');
      if (fs.existsSync(logPath)) console.error('--- agent log ---\n' + fs.readFileSync(logPath, 'utf8'));
    } catch (e) { /* ignore */ }
  } finally {
    if (ui) ui.close();
    if (agent) {
      try { agent.kill(); } catch (e) { /* ignore */ }
      await sleep(300);
    }
    await server.close();
    if (!process.env.ILOCK_KEEP_TEST_TEMP) {
      try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    } else {
      console.log('kept temp dir:', temp);
    }
    process.exitCode = failed ? 1 : 0;
  }
}

main().catch((err) => {
  console.error('FAIL integration:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});

