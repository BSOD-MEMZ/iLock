#!/usr/bin/env node
'use strict';
/*
 * Ordered multi-address failover test for the native agent.
 *
 *   bootstrap.serverUrls = [dead address, server A, server B]
 *
 *  1. The agent skips the dead address and connects to A; B must not be used.
 *  2. When A goes away, the agent tries the list in order and connects to B.
 *  3. When A's address is available again and B goes away, the agent returns
 *     to A (the first address in the list).
 *
 * Run: node tests/multi_server_test.js
 */
const net = require('net');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
const { MiniWsServer } = require('./mini_ws_server');

const AGENT = path.join(path.resolve(__dirname, '..'), 'bin', 'iLockAgent.exe');

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function assert(condition, message) { if (!condition) throw new Error(message); }

function ensureNoRunningAgent() {
  let out = '';
  try {
    out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq iLockAgent.exe', '/NH'], { encoding: 'utf8' });
  } catch (e) { return; }
  if (/iLockAgent\.exe/i.test(out)) {
    throw new Error('iLockAgent.exe is already running. Close it before running multi_server_test.js.');
  }
}

function closedPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

function lockState() {
  return {
    locked: false, source: 'none', scheduleId: null, scheduleName: null, scheduleEnd: null,
    override: null, overrideUntil: null, nextChangeAt: null, nextLocked: null,
  };
}

function welcome(deviceId, secret) {
  return {
    type: 'welcome', deviceId, secret, serverTime: new Date().toISOString(),
    state: lockState(),
    config: {
      schedules: [], timezone: 'Asia/Shanghai', schoolName: 'Test School',
      lockPersonalization: false, globalWallpaper: null, webMonitor: { enabled: false, patterns: [] },
      unlockEnabled: false, unlockDurationMinutes: 15, serverTime: new Date().toISOString(),
    },
  };
}

function mockServer(deviceId, secret) {
  const server = new MiniWsServer();
  server.hellos = [];
  server.on('connection', (conn) => {
    conn.on('text', (text) => {
      let msg;
      try { msg = JSON.parse(text); } catch (e) { return; }
      if (msg.type !== 'hello') return;
      server.hellos.push(msg);
      conn.sendJson(welcome(deviceId, secret));
    });
  });
  return server;
}

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + label);
    await sleep(25);
  }
}

async function main() {
  ensureNoRunningAgent();
  if (!fs.existsSync(AGENT)) throw new Error('agent binary missing: ' + AGENT);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ilock-agent-multi-'));
  const dataDir = path.join(temp, 'iLockClient');
  const agentDir = path.join(temp, 'agent');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  const exe = path.join(agentDir, 'iLockAgent.exe');
  fs.copyFileSync(AGENT, exe);

  const deadPort = await closedPort();
  const serverA = mockServer('cfg-device-a', 'cfg-secret-a');
  const serverB = mockServer('cfg-device-b', 'cfg-secret-b');
  const portA = await serverA.listen(0);
  const portB = await serverB.listen(0);
  const deadUrl = `http://127.0.0.1:${deadPort}`;
  const urlA = `http://127.0.0.1:${portA}`;
  const urlB = `http://127.0.0.1:${portB}`;
  fs.writeFileSync(path.join(agentDir, 'bootstrap.json'), JSON.stringify({
    deviceName: 'MultiServerTest', serverUrls: [deadUrl, urlA, urlB],
  }, null, 2));

  let agent = null;
  let serverA2 = null;
  let failed = false;
  try {
    const env = {
      ...process.env,
      APPDATA: temp,
      ILOCK_SERVER_URL: '',
      ILOCK_UI_EXE: path.join(temp, 'missing-ui-for-test.exe'),
      ILOCK_SHELL_GUARD: '0',
    };
    agent = spawn(exe, [], { env, stdio: 'ignore', windowsHide: true });

    // 1. dead -> A, without contacting B.
    await waitUntil(() => serverA.hellos.length >= 1, 12000, 'hello on server A');
    await sleep(400);
    assert(serverB.hellos.length === 0, 'server B must not be used while A is reachable');

    // State stores the ordered list even though only A was needed.
    const stateDeadline = Date.now() + 4000;
    let state = null;
    while (Date.now() < stateDeadline) {
      try {
        state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
        if (state.deviceId === 'cfg-device-a' && Array.isArray(state.serverUrls) &&
            state.serverUrls.length === 3) break;
      } catch (e) { /* being rewritten */ }
      await sleep(50);
    }
    assert(state && state.deviceId === 'cfg-device-a', 'agent did not record server A credentials');
    assert(state.serverUrls[0] === deadUrl && state.serverUrls[1] === urlA && state.serverUrls[2] === urlB,
      'state.serverUrls order: ' + JSON.stringify(state.serverUrls));
    assert(Array.isArray(serverA.hellos[0].ips), 'hello.ips must be present');

    // 2. A goes away: dead -> A (closed) -> B.
    await serverA.close();
    await waitUntil(() => serverB.hellos.length >= 1, 12000, 'failover to server B');

    // 3. Bring A's address back, then take B away: the agent starts again from
    //    the first configured address and returns to A.
    serverA2 = mockServer('cfg-device-a2', 'cfg-secret-a2');
    await serverA2.listen(portA);
    await serverB.close();
    await waitUntil(() => serverA2.hellos.length >= 1, 12000, 'ordered return to server A');
    assert(serverB.hellos.length >= 1, 'B handled the intermediate failover');

    console.log('PASS multi_server: ordered fallback dead->A->B, and back to A when A is reachable again; ' +
      'serverUrls persisted and hello reports local IPs');
  } catch (err) {
    failed = true;
    console.error('FAIL multi_server:', err && err.stack ? err.stack : err);
    try {
      const logPath = path.join(dataDir, 'client.log');
      if (fs.existsSync(logPath)) console.error('--- agent log ---\n' + fs.readFileSync(logPath, 'utf8'));
    } catch (e) {}
  } finally {
    if (agent) { try { agent.kill(); } catch (e) {} }
    if (serverA2) await serverA2.close();
    await serverA.close();
    await serverB.close();
    if (!process.env.ILOCK_KEEP_TEST_TEMP) {
      try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) {}
    } else {
      console.log('kept temp dir:', temp);
    }
    process.exitCode = failed ? 1 : 0;
  }
}

main().catch((err) => { console.error('FAIL multi_server:', err && err.stack ? err.stack : err); process.exitCode = 1; });
