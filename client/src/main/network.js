"use strict";
/**
 * Windows network status for the lock-screen status bar.
 *
 * Uses the WinRT connection profile (the same source Windows uses for the
 * taskbar network flyout) instead of faking a static Wi-Fi glyph:
 *   - IsWlanConnectionProfile  -> Wi-Fi, with GetSignalBars() (1..5)
 *   - Ethernet profile         -> Ethernet icon
 *   - no Internet connectivity -> hide the icon entirely
 */
const { execFile } = require("child_process");

const CACHE_MS = 4000;
let cache = { at: 0, value: null };
let inflight = null;

const POWERSHELL_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  "[Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType=WindowsRuntime] | Out-Null",
  "$p=[Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()",
  "if($null -eq $p){ @{connected=$false}|ConvertTo-Json -Compress; exit }",
  "$level=0; try { $level=[int]$p.GetNetworkConnectivityLevel() } catch {}",
  "$sig=0; try { $v=$p.GetSignalBars(); if($null -ne $v){ $sig=[int]$v } } catch {}",
  "$ifType=0; try { $ifType=[int]$p.NetworkAdapter.IanaInterfaceType } catch {}",
  "@{connected=$true; internet=($level -eq 3); wlan=[bool]$p.IsWlanConnectionProfile; signal=$sig; ifType=$ifType} | ConvertTo-Json -Compress",
].join("; ");

function mapSignal(bars) {
  const n = Number.isFinite(bars) ? Math.max(0, Math.min(5, Math.round(bars))) : 0;
  if (n <= 0) return 1;
  // Windows reports 1..5 bars; Android/Lineage status bar has 4 Wi-Fi levels.
  return Math.max(1, Math.min(4, Math.ceil(n * 4 / 5)));
}

function queryWindowsNetwork() {
  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      resolve({ kind: "none", internet: false, signal: 0 });
      return;
    }
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", POWERSHELL_SCRIPT],
      { windowsHide: true, timeout: 8000, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err) { resolve({ kind: "none", internet: false, signal: 0 }); return; }
        let raw;
        try { raw = JSON.parse(String(stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "{}"); }
        catch (e) { resolve({ kind: "none", internet: false, signal: 0 }); return; }
        if (!raw || !raw.connected || !raw.internet) {
          resolve({ kind: "none", internet: false, signal: 0 });
          return;
        }
        if (raw.wlan) {
          resolve({ kind: "wifi", internet: true, signal: mapSignal(Number(raw.signal)) });
        } else if (Number(raw.ifType) === 6) {
          resolve({ kind: "ethernet", internet: true, signal: 4 });
        } else {
          // Unknown transport (VPN, cellular dongle, ...): keep the status bar clean.
          resolve({ kind: "none", internet: false, signal: 0 });
        }
      },
    );
  });
}

async function getNetworkStatus() {
  const now = Date.now();
  if (cache.value && now - cache.at < CACHE_MS) return cache.value;
  if (inflight) return inflight;
  inflight = queryWindowsNetwork()
    .then((value) => {
      cache = { at: Date.now(), value };
      return value;
    })
    .catch(() => ({ kind: "none", internet: false, signal: 0 }))
    .finally(() => { inflight = null; });
  return inflight;
}

module.exports = { getNetworkStatus, mapSignal };
