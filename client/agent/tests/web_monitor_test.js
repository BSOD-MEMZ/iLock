#!/usr/bin/env node
'use strict';
/*
 * Regression test for the native agent's background website-alert monitor.
 *
 * A Chromium History database is seeded in a throw-away LOCALAPPDATA with:
 *   - a recent visit to a blocked host (example.com) plus an allowed host;
 *   - a visit 3 minutes ago to another blocked host (recent.example.com),
 *     which must still be caught after the server enables the rule;
 *   - an old visit (10 minutes ago) outside the history look-back window.
 * The mock server pushes webMonitor {enabled:true, patterns:["example.com"]}.
 * The agent must report only the recent blocked host over the WebSocket
 * (`web:report`) from the `history` source, without reporting the old visit or
 * the allowed host.
 *
 * Run: node tests/web_monitor_test.js
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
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
    throw new Error('iLockAgent.exe is already running. Close it before running this test.');
  }
}

function startMockServer(patterns) {
  const server = new MiniWsServer();
  server.reports = [];
  server.hellos = [];
  server.on('connection', (conn) => {
    conn.on('text', (text) => {
      let msg; try { msg = JSON.parse(text); } catch { return; }
      if (msg.type === 'hello') {
        server.hellos.push(msg);
        conn.sendJson({
          type: 'welcome',
          deviceId: 'web-test-device',
          secret: 'web-test-secret',
          name: msg.name || 'WEB-TEST',
          serverTime: new Date().toISOString(),
          state: { locked: false, source: 'none', scheduleId: null, scheduleName: null,
            scheduleEnd: null, override: null, overrideUntil: null, nextChangeAt: null, nextLocked: null },
          config: { schedules: [], timezone: 'Asia/Shanghai', schoolName: 'Test School',
            webMonitor: { enabled: true, patterns }, unlockEnabled: true,
            unlockDurationMinutes: 15, serverTime: new Date().toISOString() },
        });
      } else if (msg.type === 'web:report') {
        server.reports.push(msg);
      }
    });
  });
  return server;
}

async function main() {
  ensureNoRunningAgent();
  if (!fs.existsSync(AGENT)) throw new Error('agent binary missing: ' + AGENT);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ilock-agent-web-'));
  const localAppData = path.join(temp, 'Local');
  const historyDir = path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default');
  fs.mkdirSync(historyDir, { recursive: true });
  const historyPath = path.join(historyDir, 'History');
  const db = new DatabaseSync(historyPath);
  db.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, last_visit_time INTEGER)');
  const insert = db.prepare('INSERT INTO urls(url, title, last_visit_time) VALUES (?, ?, ?)');
  const now = BigInt(Date.now());
  const recent = (now + 11644473600000n) * 1000n;
  const threeMinutesAgo = (now - 3n * 60n * 1000n + 11644473600000n) * 1000n;
  const old = (now - 10n * 60n * 1000n + 11644473600000n) * 1000n;
  insert.run('https://example.com/video', 'Video - Example', recent);
  insert.run('https://allowed.test/', 'Allowed', recent);
  insert.run('https://recent.example.com/', 'Recent Visit', threeMinutesAgo);
  insert.run('https://old.example.com/', 'Old Visit', old);
  db.close();

  const server = startMockServer(['example.com', 'recent.example.com']);
  const env = {
    ...process.env,
    APPDATA: temp,
    LOCALAPPDATA: localAppData,
    ILOCK_SERVER_URL: '',
    ILOCK_UI_EXE: path.join(temp, 'missing-ui-for-test.exe'),
    ILOCK_SHELL_GUARD: '0',
    ILOCK_DISCOVERY: '0',
  };
  let agent = null;
  let failed = false;
  try {
    const port = await server.listen(0);
    env.ILOCK_SERVER_URL = 'http://127.0.0.1:' + port;
    agent = spawn(AGENT, [], { env, stdio: 'ignore', windowsHide: true });
    const deadline = Date.now() + 25000;
    while (!server.reports.length && Date.now() < deadline) await sleep(100);
    assert(server.reports.length > 0, 'no web:report received');
    const report = server.reports[0];
    assert(Array.isArray(report.items), 'web:report.items must be an array');
    const hosts = report.items.map((item) => item.host);
    assert(hosts.includes('example.com'), 'reported hosts: ' + JSON.stringify(hosts));
    assert(hosts.includes('recent.example.com'), 'recent history must be caught: ' + JSON.stringify(hosts));
    assert(!hosts.includes('allowed.test'), 'allowed host must not be reported: ' + JSON.stringify(hosts));
    assert(!hosts.includes('old.example.com'), 'old history visit must not be reported: ' + JSON.stringify(hosts));
    const item = report.items.find((entry) => entry.host === 'example.com');
    assert(item.source === 'history', 'source must be history: ' + JSON.stringify(item));
    assert(item.pattern === 'example.com', 'pattern must be the matched rule: ' + JSON.stringify(item));
    assert(item.title === 'Video - Example', 'title preserved: ' + JSON.stringify(item));
    assert(typeof item.ts === 'string' && item.ts.length > 0, 'ts must be present');
    try {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', path.join(__dirname, 'wm_close_agent.ps1')], { timeout: 8000, stdio: 'ignore' });
    } catch (e) {}
    for (let i = 0; i < 30 && agent.exitCode === null; i++) await sleep(150);
    agent = null;
    console.log('PASS web_monitor: recent blocked history reported once; allowed and old visits ignored');
  } catch (err) {
    failed = true;
    console.error('FAIL web_monitor:', err && err.stack ? err.stack : err);
    try {
      const logPath = path.join(temp, 'iLockClient', 'client.log');
      if (fs.existsSync(logPath)) console.error('--- agent log ---\n' + fs.readFileSync(logPath, 'utf8'));
    } catch (e) {}
  } finally {
    if (agent) { try { agent.kill(); } catch (e) {} }
    await server.close();
    if (!process.env.ILOCK_KEEP_TEST_TEMP) {
      try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) {}
    } else {
      console.log('kept temp dir:', temp);
    }
    process.exitCode = failed ? 1 : 0;
  }
}

main().catch((err) => { console.error('FAIL web_monitor:', err && err.stack ? err.stack : err); process.exitCode = 1; });
