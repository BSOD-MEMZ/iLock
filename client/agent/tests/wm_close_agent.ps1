# Posts WM_CLOSE to the running agent's hidden window so a test can exercise
# the same clean shutdown path as the tray's "退出 iLock" item (without needing
# to click the tray menu). The agent ignores WM_CLOSE while its screen is locked.
# FindWindow was observed to return 0 from Windows PowerShell for this hidden
# window, so enumerate top-level windows by class name instead.
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ILockAgentWindow {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
}
"@
$script:agentHwnd = [IntPtr]::Zero
$callback = [ILockAgentWindow+EnumProc]{
  param($h, $l)
  $sb = New-Object System.Text.StringBuilder 256
  [void][ILockAgentWindow]::GetClassName($h, $sb, 256)
  if ($sb.ToString() -ceq 'iLockAgentTrayWindow') {
    $script:agentHwnd = $h
    return $false
  }
  return $true
}
[void][ILockAgentWindow]::EnumWindows($callback, [IntPtr]::Zero)
if ($script:agentHwnd -eq [IntPtr]::Zero) { exit 2 }
if (-not [ILockAgentWindow]::PostMessage($script:agentHwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) { exit 3 }
exit 0
