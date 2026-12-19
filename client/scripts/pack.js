"use strict";
/**
 * Offline package build: copy the local Electron runtime (already downloaded
 * into node_modules/electron/dist) and add our app as resources/app.asar.
 * Avoids @electron/packager's network download of the Electron zip.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const asar = require("@electron/asar");
const { load: loadResEdit } = require("resedit/cjs");

const ROOT = path.join(__dirname, "..");
const PKG = require(path.join(ROOT, "package.json"));
// Allow packaging to a scratch directory when `dist/` is currently running
// (Windows locks the files of the installed client). Publishing still goes to
// the server download directory unless explicitly disabled.
const OUT = path.resolve(process.env.ILOCK_PACK_OUT || path.join(ROOT, "dist"));
const PUBLISH = process.env.ILOCK_PACK_PUBLISH !== "0";
const APP_DIR = path.join(OUT, "iLockClient-win32-x64");
const ELECTRON_DIST = path.join(ROOT, "node_modules", "electron", "dist");

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function buildAgent() {
  // The C++ tray agent is the resident part of the student client. Build it
  // for every package so the bundled binary can never drift from its sources.
  const script = path.join(ROOT, "agent", "build.ps1");
  if (!fs.existsSync(script)) throw new Error("native agent build script missing: " + script);
  execFileSync("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
  ], { cwd: path.join(ROOT, "agent"), stdio: "inherit" });
  const exe = path.join(ROOT, "agent", "bin", "iLockAgent.exe");
  if (!fs.existsSync(exe)) throw new Error("native agent was not produced: " + exe);
  return exe;
}

async function embedExeIcon(exePath, icoPath) {
  // Electron's stock executable still carries the Electron icon. Replace its
  // icon group with the iLock ico so Explorer, the taskbar and Start-menu
  // shortcuts all show the app icon, not just the BrowserWindow.
  const ResEdit = await loadResEdit();
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);
  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  if (!groups.length) throw new Error("no icon group found in Electron executable");
  for (const group of groups) {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
      res.entries, group.id, group.lang, iconFile.icons.map((icon) => icon.data),
    );
  }
  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
  console.log(`icon: embedded ${iconFile.icons.length} sizes into ${path.basename(exePath)}`);
}

async function main() {
  if (!fs.existsSync(path.join(ELECTRON_DIST, "electron.exe"))) {
    throw new Error("electron runtime missing; run `node node_modules/electron/install.js` in client/ first");
  }
  const agentExe = buildAgent();
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  copyDir(ELECTRON_DIST, APP_DIR);
  // Rename the launcher. Electron does not care about the exe name; it looks
  // for resources/app.asar next to it.
  fs.renameSync(path.join(APP_DIR, "electron.exe"), path.join(APP_DIR, "iLockClient.exe"));
  await embedExeIcon(
    path.join(APP_DIR, "iLockClient.exe"),
    path.join(ROOT, "src", "renderer", "icon.ico"),
  );
  const resources = path.join(APP_DIR, "resources");
  fs.rmSync(path.join(resources, "default_app.asar"), { force: true });
  // The agent looks for iLockClient.exe next to itself; both binaries share the
  // install root, matching the installer and bootstrap.json layout.
  fs.copyFileSync(agentExe, path.join(APP_DIR, "iLockAgent.exe"));
  console.log("agent:", path.join(APP_DIR, "iLockAgent.exe"), fs.statSync(agentExe).size);
  // Trim Chromium's locale packs down to the languages the app and its users
  // need. Missing locales fall back to en-US; dropping the other 50+ packs
  // removes ~45 MB of files and ~12 MB from the download zip.
  const localesDir = path.join(APP_DIR, "locales");
  const keepLocales = new Set(["en-US.pak", "zh-CN.pak", "zh-TW.pak"]);
  if (fs.existsSync(localesDir)) {
    let removed = 0;
    for (const name of fs.readdirSync(localesDir)) {
      if (keepLocales.has(name)) continue;
      fs.rmSync(path.join(localesDir, name), { force: true });
      removed++;
    }
    console.log(`locales: kept ${keepLocales.size}, removed ${removed}`);
  }
  // Build the app payload (only runtime sources, no dev dependencies).
  const stage = path.join(ROOT, ".pack-stage");
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(stage, "package.json"));
  copyDir(path.join(ROOT, "src"), path.join(stage, "src"));
  const pkg = JSON.parse(fs.readFileSync(path.join(stage, "package.json"), "utf8"));
  delete pkg.devDependencies;
  delete pkg.scripts;
  fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify(pkg, null, 2), "utf8");
  const asarPath = path.join(resources, "app.asar");
  await asar.createPackage(stage, asarPath);
  fs.rmSync(stage, { recursive: true, force: true });
  console.log("app.asar:", asarPath, fs.statSync(asarPath).size);
  // Setup zip for /download/client: exe + resources at the zip root.
  const zipPath = path.join(OUT, "iLockClient-win32-x64.zip");
  execFileSync("tar.exe", ["-a", "-cf", zipPath, "-C", APP_DIR, "."], { stdio: "inherit" });
  const mb = (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(1);
  console.log("zip:", zipPath, mb + " MB");
  // Copy to the server's download directory when it exists.
  if (PUBLISH) {
    const serverDl = path.join(ROOT, "..", "server", "static", "downloads");
    fs.mkdirSync(serverDl, { recursive: true });
    fs.copyFileSync(zipPath, path.join(serverDl, "iLockClient-win32-x64.zip"));
    console.log("published to", serverDl);
  } else {
    console.log("publish skipped (ILOCK_PACK_PUBLISH=0)");
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
