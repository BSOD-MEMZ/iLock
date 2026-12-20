# iLock 多学生机模拟与性能测试工具

这些脚本用**真实启动的服务端** + 按 `iLockAgent` 协议说话的模拟学生机，对业务流和规模做黑盒测试；另有一组脚本测量学生机上的真实资源占用。

在仓库根目录执行，Python 使用服务端虚拟环境（已安装 `httpx`、`websockets`）：

```powershell
# 功能全流程（40 台模拟学生机，含 20 秒篡改宽限期检查）
server\.venv\Scripts\python.exe tools\sim\loadtest.py --scenario full --devices 40 --tamper

# 规模 / 性能（300 台，全部开启实时画面并做一次断线重连风暴）
server\.venv\Scripts\python.exe tools\sim\loadtest.py --scenario scale --devices 300
```

一次运行会启动临时服务端（数据目录在 `%TEMP%\ilock-sim-*`），所有管理员、设备和画面都由脚本驱动；结束时自动终止。`--json <path>` 可保存完整结果。

## 文件

| 文件 | 用途 |
| --- | --- |
| `core.py` | 服务端进程、管理员 WS、模拟代理、Windows 进程树 CPU/内存采样 |
| `loadtest.py` | `full`（业务流）和 `scale`（规模/性能）两个场景；每个检查项都有名字 |
| `probes.py` / `probes2.py` | 针对已发现问题的聚焦探针（实时画面恢复、64 台订阅、断线阈值、限速、并发审批等） |
| `desktop_perf.py` | 测量锁屏辅助进程：网络状态 PowerShell、SMTC PowerShell、`reg.exe` |
| `real_agent_perf.py` | 启动真实的 `client/agent/bin/iLockAgent.exe`，测空闲与画面采集占用 |
| `ui_perf.py` + `mock_agent_pipe.js` | 用临时应用副本 + 模拟代理管道测真实 Electron 锁屏进程树 |
| `final-*.json`、`baseline-scale-300.json`、`probes*-final.log`、`smtc-compare.json`、`ui-perf.json`、`real-agent-perf.json` | 本次调查的结果留档（多网卡 IP/多地址功能的功能验证结果见 `feature-full-40.json`） |

## 模拟代理的行为

`core.SimDevice` 是对 `client/agent` 服务端协议的克隆，而不是随便发消息：

- hello / welcome（含凭据轮换、`ips` 本机全部 IPv4 列表）、15 秒心跳、应答服务端 `ping`（修复后的代理行为，可用 `--no-respond-to-ping` 模拟旧代理）、收到 `lock` 后 1.5 秒上报 `state`；`report_ips()` 模拟网卡变化后在线更新 IP 列表；
- 老师消息后发送 `message:ack`，可统计重复补发；
- 收到 `screen:start` 按服务端给的间隔发送固定大小的合成 JPEG；`screen:stop` 停止；
- 收到 `shutdown` / `restart` 时断开（模拟关机）；解锁密码、验证、申请、审批结果、`blocked` / `timeout` 都走真实协议。

服务端运行在独立子进程中，测量的是服务端进程树本身；模拟器所在进程不计入 CPU/内存。`--devices` 为本次学生机数量，`--soak-seconds` / `--screen-soak-seconds` 控制稳定态和画面阶段的时长。

## 性能脚本注意事项

- `desktop_perf.py` 的结果取决于当时本机是否有媒体会话。本次记录是在本机 PotPlayer 处于**暂停**媒体会话时测得；无会话时轮询更轻，正在播放时 SMTC 轮询会回到 400 ms。
- `ui_perf.py` 会把 `client/src` 复制到临时目录并把 `userData` 指向临时目录（默认按 `%APPDATA%\iLockClient` 会改到真实学生端数据），运行约 30 秒真实 Electron 锁屏窗口后自动结束进程。运行前请确保没有别的程序占用 `\\.\pipe\iLockAgentUI`。
- `real_agent_perf.py` 使用临时 `APPDATA` 和 `bootstrap.json`，不会改写真实 `%APPDATA%\iLockClient`。需要先构建 `client/agent/bin/iLockAgent.exe`。
- CPU 百分比均为“一个逻辑核心的百分比”，不是整机百分比；本机为 16 线程 i7-1260P。

完整结论、修复记录和数字见 [docs/load-test-report.md](../../docs/load-test-report.md)。
