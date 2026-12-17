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

const ROOT = path.join(__dirname, "..");
const PKG = require(path.join(ROOT, "package.json"));
const OUT = path.join(ROOT, "dist");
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

function main() {
  if (!fs.existsSync(path.join(ELECTRON_DIST, "electron.exe"))) {
    throw new Error("electron runtime missing; run `node node_modules/electron/install.js` in client/ first");
  }
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  copyDir(ELECTRON_DIST, APP_DIR);
  // Rename the launcher. Electron does not care about the exe name; it looks
  // for resources/app.asar next to it.
  fs.renameSync(path.join(APP_DIR, "electron.exe"), path.join(APP_DIR, "iLockClient.exe"));
  const resources = path.join(APP_DIR, "resources");
  fs.rmSync(path.join(resources, "default_app.asar"), { force: true });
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
  asar.createPackage(stage, asarPath).then(() => {
    fs.rmSync(stage, { recursive: true, force: true });
    console.log("app.asar:", asarPath, fs.statSync(asarPath).size);
    // Setup zip for /download/client: exe + resources at the zip root.
    const zipPath = path.join(OUT, "iLockClient-win32-x64.zip");
    execFileSync("tar.exe", ["-a", "-cf", zipPath, "-C", APP_DIR, "."], { stdio: "inherit" });
    const mb = (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(1);
    console.log("zip:", zipPath, mb + " MB");
    // Copy to the server's download directory when it exists.
    const serverDl = path.join(ROOT, "..", "server", "static", "downloads");
    fs.mkdirSync(serverDl, { recursive: true });
    fs.copyFileSync(zipPath, path.join(serverDl, "iLockClient-win32-x64.zip"));
    console.log("published to", serverDl);
  }).catch((e) => { console.error(e); process.exit(1); });
}

main();
