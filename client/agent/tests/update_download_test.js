#!/usr/bin/env node
'use strict';
/*
 * Silent-update download regression test.
 *
 * Starts the real agent from a temporary versioned install root, lets a mock
 * server send an `update` offer, and verifies that the package is downloaded
 * from the LAN URL and checked against its SHA-256. The temporary install has
 * no updater layout, so the agent must stop after downloading instead of
 * restarting itself.
 *
 * Run: node tests/update_download_test.js
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { MiniWsServer } = require('./mini_ws_server');

const ROOT = path.resolve(__dirname, '..');
const AGENT = path.join(ROOT, 'bin', 'iLockAgent.exe');

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function assert(condition, message) { if (!condition) throw new Error(message); }

function ensureNoRunningAgent() {
  let out = '';
  try {
    out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq iLockAgent.exe', '/NH'], { encoding: 'utf8' });
  } catch (e) { return; }
  if (/iLockAgent\.exe/i.test(out)) {
    throw new Error('iLockAgent.exe is already running. Close it before running update_download_test.js.');
  }
}

async function main() {
  ensureNoRunningAgent();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ilock-agent-update-'));
  const install = path.join(temp, 'install');
  const versionDir = path.join(install, 'versions', '0.2.0');
  const dataDir = path.join(temp, 'iLockClient');
  const agentExe = path.join(versionDir, 'iLockAgent.exe');
  fs.mkdirSync(versionDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.copyFileSync(AGENT, agentExe);
  fs.writeFileSync(path.join(install, 'active.json'), JSON.stringify({
    version: '0.2.0', previous: '', verified: true,
  }), 'utf8');

  const packageBytes = Buffer.concat([
    Buffer.from('PK\u0003\u0004iLock test package '), crypto.randomBytes(4096),
  ]);
  const packageSha = crypto.createHash('sha256').update(packageBytes).digest('hex');
  const packageServer = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Length': packageBytes.length,
      'Content-Type': 'application/zip',
    });
    res.end(packageBytes);
  });
  await new Promise((resolve) => packageServer.listen(0, '127.0.0.1', resolve));
  const packageUrl = `http://127.0.0.1:${packageServer.address().port}/client-0.3.0.zip`;

  const server = new MiniWsServer();
  let hello = null;
  server.on('connection', (conn) => {
    conn.on('text', (text) => {
      let msg; try { msg = JSON.parse(text); } catch (e) { return; }
      if (msg.type !== 'hello') return;
      hello = msg;
      conn.sendJson({
        type: 'welcome',
        deviceId: 'd-update-test',
        secret: 'update-secret',
        serverId: 's-update-test',
        name: msg.name || 'UPDATE-MACHINE',
        serverTime: new Date().toISOString(),
        state: {
          locked: false, source: 'none', scheduleId: null, scheduleName: null,
          scheduleEnd: null, override: null, overrideUntil: null,
          nextChangeAt: null, nextLocked: null,
        },
        config: {
          schedules: [], timezone: 'Asia/Shanghai', schoolName: 'Test',
          webMonitor: { enabled: false, patterns: [] }, unlockEnabled: false,
          unlockDurationMinutes: 15, serverTime: new Date().toISOString(),
        },
      });
      conn.sendJson({
        type: 'update',
        version: '0.3.0',
        url: packageUrl,
        sha256: packageSha,
        size: packageBytes.length,
        token: '0123456789abcdef0123456789abcdef',
      });
    });
  });

  let agent = null;
  try {
    const port = await server.listen(0);
    fs.writeFileSync(path.join(install, 'bootstrap.json'), JSON.stringify({
      serverUrl: `http://127.0.0.1:${port}`, deviceName: 'UPDATE-MACHINE',
    }), 'utf8');
    const env = {
      ...process.env,
      APPDATA: temp,
      ILOCK_DISCOVERY: '0',
      ILOCK_UI_EXE: path.join(temp, 'missing-ui-for-test.exe'),
      ILOCK_SHELL_GUARD: '0',
    };
    agent = spawn(agentExe, [], { env, stdio: 'ignore', windowsHide: true });

    const packagePath = path.join(dataDir, 'updates', 'client-0.3.0.zip');
    const deadline = Date.now() + 15000;
    for (;;) {
      if (hello && fs.existsSync(packagePath) && fs.statSync(packagePath).size === packageBytes.length) break;
      if (Date.now() > deadline) {
        throw new Error('agent did not download and verify the update package: ' +
          JSON.stringify({ hello: Boolean(hello), exists: fs.existsSync(packagePath) }));
      }
      await sleep(100);
    }
    assert(hello.clientUpdate === true, 'hello must advertise clientUpdate');
    const downloaded = fs.readFileSync(packagePath);
    assert(downloaded.equals(packageBytes), 'downloaded package bytes differ');
    assert(crypto.createHash('sha256').update(downloaded).digest('hex') === packageSha,
      'downloaded package SHA-256 differs');

    const logPath = path.join(dataDir, 'client.log');
    const deadlineLog = Date.now() + 5000;
    while (Date.now() < deadlineLog) {
      const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
      if (/update downloaded and verified: 0\.3\.0/.test(log)) break;
      await sleep(100);
    }
    const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    assert(/update downloaded and verified: 0\.3\.0/.test(log), 'missing verified log line');

    try {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', path.join(__dirname, 'wm_close_agent.ps1')], { timeout: 8000, stdio: 'ignore' });
    } catch (e) { /* ignore */ }
    for (let i = 0; i < 40 && agent.exitCode === null; i++) await sleep(150);
    assert(agent.exitCode === 0, 'agent did not exit cleanly after WM_CLOSE');

    console.log('PASS update_download: hello capability, update offer, LAN download, SHA-256 verification');
  } catch (err) {
    console.error('FAIL update_download:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
    try {
      const logPath = path.join(dataDir, 'client.log');
      if (fs.existsSync(logPath)) console.error('--- agent log ---\n' + fs.readFileSync(logPath, 'utf8'));
    } catch (e) { /* ignore */ }
  } finally {
    if (agent) { try { agent.kill(); } catch (e) { /* ignore */ } }
    await server.close();
    await new Promise((resolve) => packageServer.close(resolve));
    if (!process.env.ILOCK_KEEP_TEST_TEMP) {
      try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    } else {
      console.log('kept temp dir:', temp);
    }
  }
}

main().catch((err) => {
  console.error('FAIL update_download:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
