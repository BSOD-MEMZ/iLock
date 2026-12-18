#!/usr/bin/env node
'use strict';
/*
 * Mock-server test for the auth_invalid recovery path:
 *   existing credentials + enrollmentKey available
 *     -> server says auth_invalid
 *     -> agent clears credentials and reconnects with the enrollment key
 *     -> server enrolls it and returns new credentials
 *     -> later reconnect uses the new credentials and no enrollment key.
 *
 * It also verifies state.json preserves unknown fields and that the delayed
 * auth reconnect timer does not fire after a successful welcome.
 *
 * Run: node tests/enrollment_test.js
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
const { MiniWsServer } = require('./mini_ws_server');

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
    throw new Error('iLockAgent.exe is already running. Close it before running enrollment_test.js.');
  }
}

async function main() {
  ensureNoRunningAgent();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ilock-agent-enroll-'));
  const dataDir = path.join(temp, 'iLockClient');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({
    deviceId: 'old-device',
    deviceSecret: 'old-secret',
    unknownKeepMe: 'yes',
  }, null, 2));

  const server = new MiniWsServer();
  const connections = [];
  const log = [];
  let seq = 0;
  server.on('connection', (conn) => {
    connections.push(conn);
    conn.on('text', (text) => {
      let msg;
      try { msg = JSON.parse(text); } catch (e) { return; }
      log.push({ seq: ++seq, conn, msg });
    });
  });
  let cursor = 0;
  const waitServer = async (predicate, timeoutMs, label) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      while (cursor < log.length) {
        const entry = log[cursor++];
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
  let failed = false;
  try {
    const port = await server.listen(0);
    const env = {
      ...process.env,
      APPDATA: temp,
      ILOCK_SERVER_URL: `http://127.0.0.1:${port}`,
      ILOCK_ENROLLMENT_KEY: 'boot-key-123',
      ILOCK_UI_EXE: path.join(temp, 'missing-ui-for-test.exe'),
    };
    agent = spawn(AGENT, [], { env, stdio: 'ignore', windowsHide: true });

    const conn1 = await waitConnection(1, 5000);
    const hello1 = (await waitServer((e) => e.conn === conn1 && e.msg.type === 'hello', 5000, 'hello #1')).msg;
    assert(hello1.deviceId === 'old-device', 'hello1.deviceId');
    assert(hello1.secret === 'old-secret', 'hello1.secret');
    assert(!Object.prototype.hasOwnProperty.call(hello1, 'enrollmentKey'),
      'hello1 should not include enrollmentKey while a deviceId is present');
    const machineId = hello1.machineId;
    assert(typeof machineId === 'string' && machineId.length > 0, 'hello1.machineId');

    // Simulate a server database reset / invalid credentials.
    conn1.sendJson({ type: 'error', code: 'auth_invalid', message: 'credentials no longer valid' });
    await sleep(80);
    conn1.close(4003, 'invalid');

    const conn2 = await waitConnection(2, 6000);
    const hello2 = (await waitServer((e) => e.conn === conn2 && e.msg.type === 'hello', 5000, 'hello #2')).msg;
    assert(hello2.deviceId === '', 'hello2.deviceId should be cleared');
    assert(hello2.secret === '', 'hello2.secret should be cleared');
    assert(hello2.enrollmentKey === 'boot-key-123', 'hello2.enrollmentKey');
    assert(hello2.machineId === machineId, 'hello2.machineId stable');

    conn2.sendJson({
      type: 'welcome', deviceId: 'new-device', secret: 'new-secret',
      state: { locked: false, source: 'none' },
      config: { schedules: [], timezone: 'Asia/Shanghai' },
    });

    // The auth_invalid handler schedules a reconnect 2s later, but a welcome
    // must cancel it. Wait past that point and make sure no extra connection
    // was made.
    await sleep(1600);
    assert(connections.length === 2, `unexpected extra connection after welcome (${connections.length})`);

    conn2.close(1001, 'refresh');
    const conn3 = await waitConnection(3, 6000);
    const hello3 = (await waitServer((e) => e.conn === conn3 && e.msg.type === 'hello', 5000, 'hello #3')).msg;
    assert(hello3.deviceId === 'new-device', 'hello3.deviceId');
    assert(hello3.secret === 'new-secret', 'hello3.secret');
    assert(!Object.prototype.hasOwnProperty.call(hello3, 'enrollmentKey'),
      'hello3 should not include enrollmentKey');
    assert(hello3.machineId === machineId, 'hello3.machineId stable');

    await sleep(200);
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
    assert(saved.deviceId === 'new-device', 'state.json deviceId');
    assert(saved.deviceSecret === 'new-secret', 'state.json deviceSecret');
    assert(saved.enrollmentKey === '', 'state.json enrollmentKey cleared');
    assert(saved.unknownKeepMe === 'yes', 'state.json unknown field preserved');
    assert(saved.lastScheduleCache && saved.lastScheduleCache.timezone === 'Asia/Shanghai',
      'state.json schedule cache');

    const agentLog = fs.readFileSync(path.join(dataDir, 'client.log'), 'utf8');
    assert(/server error auth_invalid/.test(agentLog), 'log missing auth_invalid');
    assert(/server welcome/.test(agentLog), 'log missing welcome');

    // Clean shutdown (also confirms the connection layer unblocks promptly).
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(__dirname, 'wm_close_agent.ps1')], { timeout: 8000, stdio: 'ignore' });
    await sleep(300);
    if (agent.exitCode === null) {
      await Promise.race([new Promise((resolve) => agent.once('exit', resolve)), sleep(6000)]);
    }
    assert(agent.exitCode === 0, `agent did not exit cleanly after WM_CLOSE (exitCode=${agent.exitCode})`);
    agent = null;

    console.log('PASS enrollment: auth_invalid -> clear creds -> enroll with key -> new creds, ' +
      'timer cancellation, state preservation, clean shutdown');
  } catch (err) {
    failed = true;
    console.error('FAIL enrollment:', err.message);
    try {
      const logPath = path.join(dataDir, 'client.log');
      if (fs.existsSync(logPath)) console.error('--- agent log ---\n' + fs.readFileSync(logPath, 'utf8'));
    } catch (e) { /* ignore */ }
  } finally {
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
  console.error('FAIL enrollment:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
