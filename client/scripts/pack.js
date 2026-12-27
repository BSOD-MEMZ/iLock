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

function copyDir(src, dest, include = () => true) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d, include);
    else if (include(s)) fs.copyFileSync(s, d);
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

function buildService() {
  // The privileged uninstall service is only registered by the per-machine
  // installer; it is still shipped in the shared payload so the package stays
  // a self-contained snapshot.
  const script = path.join(ROOT, "service", "build.ps1");
  if (!fs.existsSync(script)) throw new Error("service build script missing: " + script);
  execFileSync("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
  ], { cwd: path.join(ROOT, "service"), stdio: "inherit" });
  const exe = path.join(ROOT, "service", "bin", "iLockService.exe");
  if (!fs.existsSync(exe)) throw new Error("iLockService.exe was not produced: " + exe);
  return exe;
}

function buildLauncherTools() {
  // The stable launcher and updater live at the install root and survive
  // version switches; compile them with every package so they cannot drift.
  const script = path.join(ROOT, "launcher", "build.ps1");
  if (!fs.existsSync(script)) throw new Error("launcher build script missing: " + script);
  execFileSync("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
  ], { cwd: path.join(ROOT, "launcher"), stdio: "inherit" });
  const launcher = path.join(ROOT, "launcher", "bin", "iLockLauncher.exe");
  const updater = path.join(ROOT, "launcher", "bin", "iLockUpdater.exe");
  if (!fs.existsSync(launcher)) throw new Error("launcher was not produced: " + launcher);
  if (!fs.existsSync(updater)) throw new Error("updater was not produced: " + updater);
  return { launcher, updater };
}

function findInnoCompiler() {
  const fromEnv = process.env.ILOCK_ISCC;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const roots = [
    process.env["ProgramFiles(x86)"],
    process.env.ProgramFiles,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs") : "",
  ].filter(Boolean);
  for (const root of roots) {
    const candidate = path.join(root, "Inno Setup 6", "ISCC.exe");
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const found = execFileSync("where.exe", ["iscc.exe"], { encoding: "utf8" })
      .split(/\r?\n/).map((part) => part.trim()).filter(Boolean);
    if (found.length) return found[0];
  } catch {}
  return null;
}

function findSignTool() {
  const fromEnv = process.env.ILOCK_SIGNTOOL;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  try {
    const found = execFileSync("where.exe", ["signtool.exe"], { encoding: "utf8" })
      .split(/\r?\n/).map((part) => part.trim()).filter(Boolean);
    if (found.length) return found[0];
  } catch {}
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles].filter(Boolean);
  for (const root of roots) {
    const kits = path.join(root, "Windows Kits", "10", "bin");
    if (!fs.existsSync(kits)) continue;
    const versions = fs.readdirSync(kits).sort().reverse();
    for (const version of versions) {
      for (const arch of ["x64", "x86"]) {
        const candidate = path.join(kits, version, arch, "signtool.exe");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

// Authenticode signing is optional only because a certificate is not part of
// the repository. Set ILOCK_SIGN_THUMBPRINT to sign the two inner executables
// and the installer with the matching certificate from the Windows store.
// Set ILOCK_REQUIRE_SIGN=1 in release builds to reject unsigned artifacts.
function signFile(file) {
  const thumbprint = String(process.env.ILOCK_SIGN_THUMBPRINT || "").trim();
  if (!thumbprint) return false;
  const tool = findSignTool();
  if (!tool) throw new Error("signtool.exe not found; set ILOCK_SIGNTOOL or install the Windows SDK");
  const timestamp = process.env.ILOCK_SIGN_TIMESTAMP_URL || "http://timestamp.digicert.com";
  console.log("signing:", path.basename(file));
  execFileSync(tool, [
    "sign", "/sha1", thumbprint, "/fd", "SHA256", "/tr", timestamp, "/td", "SHA256", file,
  ], { stdio: "inherit" });
  return true;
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
  const serviceExe = buildService();
  const launcherTools = buildLauncherTools();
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
  fs.copyFileSync(serviceExe, path.join(APP_DIR, "iLockService.exe"));
  console.log("service:", path.join(APP_DIR, "iLockService.exe"), fs.statSync(serviceExe).size);
  // Stable root helpers travel inside the version package so both the Inno
  // installer and the "download/client" install script can place them at the
  // install root. OTA extracts the whole ZIP into versions\<version>; only the
  // real agent/UI are launched from there.
  fs.copyFileSync(launcherTools.launcher, path.join(APP_DIR, "iLockLauncher.exe"));
  fs.copyFileSync(launcherTools.updater, path.join(APP_DIR, "iLockUpdater.exe"));
  fs.copyFileSync(path.join(ROOT, "scripts", "iLockUpdater.ps1"),
    path.join(APP_DIR, "iLockUpdater.ps1"));
  fs.writeFileSync(path.join(APP_DIR, "release.json"), JSON.stringify({
    version: PKG.version,
    kind: "client",
    platform: "win32-x64",
    builtAt: new Date().toISOString(),
  }, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(OUT, "active.json"), JSON.stringify({
    version: PKG.version,
    previous: "",
    verified: true,
    updatedAt: new Date().toISOString(),
  }, null, 2) + "\n", "utf8");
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
  // Use installed CJK fonts on Windows. Keep the shared stylesheet import
  // intact, without shipping the web edition's 100+ unicode-range slices.
  const fonts = path.join("renderer", "vendor", "fonts");
  const sourceFonts = path.join(ROOT, "src", fonts);
  copyDir(path.join(ROOT, "src"), path.join(stage, "src"), (file) =>
    path.dirname(file) !== sourceFonts || !/^noto-sans-sc-\d+\.woff2$/.test(path.basename(file)));
  fs.writeFileSync(path.join(stage, "src", fonts, "noto-sans-sc.css"), `
@font-face {
  font-family: "Noto Sans SC";
  src: local("Noto Sans SC"), local("Noto Sans CJK SC"), local("Microsoft YaHei UI"), local("Microsoft YaHei");
  font-display: swap;
}
@font-face {
  font-family: "Noto Sans SC";
  font-weight: 700;
  src: local("Noto Sans SC Bold"), local("Noto Sans CJK SC Bold"), local("Microsoft YaHei UI Bold"), local("Microsoft YaHei Bold");
  font-display: swap;
}
`);
  const pkg = JSON.parse(fs.readFileSync(path.join(stage, "package.json"), "utf8"));
  delete pkg.devDependencies;
  delete pkg.scripts;
  fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify(pkg, null, 2), "utf8");
  const asarPath = path.join(resources, "app.asar");
  await asar.createPackage(stage, asarPath);
  fs.rmSync(stage, { recursive: true, force: true });
  console.log("app.asar:", asarPath, fs.statSync(asarPath).size);

  const signConfigured = Boolean(String(process.env.ILOCK_SIGN_THUMBPRINT || "").trim());
  if (!signConfigured) {
    console.log("signing: skipped (set ILOCK_SIGN_THUMBPRINT to sign release binaries)");
    if (process.env.ILOCK_REQUIRE_SIGN === "1") {
      throw new Error("ILOCK_REQUIRE_SIGN=1 but ILOCK_SIGN_THUMBPRINT is not configured");
    }
  }
  if (signConfigured) {
    signFile(path.join(APP_DIR, "iLockAgent.exe"));
    signFile(path.join(APP_DIR, "iLockClient.exe"));
    signFile(path.join(APP_DIR, "iLockService.exe"));
    signFile(path.join(APP_DIR, "iLockLauncher.exe"));
    signFile(path.join(APP_DIR, "iLockUpdater.exe"));
  }

  // Setup zip for /download/client: exe + resources at the zip root. The
  // Inno installer is built from the same APP_DIR so first-install and OTA
  // payloads cannot drift apart.
  const zipPath = path.join(OUT, "iLockClient-win32-x64.zip");
  execFileSync("tar.exe", ["-a", "-cf", zipPath, "-C", APP_DIR, "."], { stdio: "inherit" });
  const mb = (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(1);
  console.log("zip:", zipPath, mb + " MB");
  // The server reads this next to the download files to know which client
  // version it currently distributes (OTA update comparisons).
  const versionFile = path.join(OUT, "client-version.txt");
  fs.writeFileSync(versionFile, PKG.version + "\n", "utf8");

  let setupPath = "";
  if (process.env.ILOCK_SKIP_INSTALLER === "1") {
    console.log("installer: skipped (ILOCK_SKIP_INSTALLER=1)");
  } else {
    const iscc = findInnoCompiler();
    if (!iscc) {
      throw new Error("Inno Setup 6 compiler not found; install it or set ILOCK_ISCC (use ILOCK_SKIP_INSTALLER=1 for a zip-only build)");
    }
    const issPath = path.join(ROOT, "installer", "ilock.iss");
    const gateScript = path.join(ROOT, "..", "server", "ilock_server", "uninstall.ps1");
    execFileSync(iscc, [
      "/DPayloadDir=" + APP_DIR,
      "/DOutputDir=" + OUT,
      "/DGateScript=" + gateScript,
      "/DIconFile=" + path.join(ROOT, "src", "renderer", "icon.ico"),
      "/DAppVersion=" + PKG.version,
      issPath,
    ], { cwd: ROOT, stdio: "inherit" });
    setupPath = path.join(OUT, "iLockSetup.exe");
    if (!fs.existsSync(setupPath)) throw new Error("installer was not produced: " + setupPath);
    if (signConfigured) signFile(setupPath);
    const setupMb = (fs.statSync(setupPath).size / (1024 * 1024)).toFixed(1);
    console.log("installer:", setupPath, setupMb + " MB");
  }

  // Copy to the server's download directory when it exists.
  if (PUBLISH) {
    const serverDl = path.join(ROOT, "..", "server", "static", "downloads");
    fs.mkdirSync(serverDl, { recursive: true });
    fs.copyFileSync(zipPath, path.join(serverDl, "iLockClient-win32-x64.zip"));
    if (setupPath) fs.copyFileSync(setupPath, path.join(serverDl, "iLockSetup.exe"));
    fs.copyFileSync(versionFile, path.join(serverDl, "client-version.txt"));
    console.log("published to", serverDl);
  } else {
    console.log("publish skipped (ILOCK_PACK_PUBLISH=0)");
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
