# iLock 多学生机模拟与业务逻辑测试报告

日期：2026-12-20　范围：服务端 WebSocket/HTTP 业务流、学生端常驻代理与按需 Electron UI 的资源占用

测试环境：Windows 11 x64，i7-1260P（16 逻辑核），16 GB RAM，1920×1080；Python 3.13（服务端 `.venv`）、Node.js 22、Electron 45、Windows PowerShell 5.1。服务端和模拟器跑在同一台机器，所有“CPU%”均为**一个逻辑核心的百分比**，不是整机百分比。

> 本报告中的模拟学生机是 `tools/sim/core.py` 中按 `iLockAgent` 协议实现的客户端（真实 WebSocket 握手、心跳、状态上报、消息 ACK、画面帧）。真实 C++ 代理和真实 Electron 锁屏另用 `real_agent_perf.py`、`ui_perf.py` 测量。

## 结论摘要

- 功能全流程（40 台模拟学生机）**71/71 项检查通过**；300 台规模场景 **6/6 项通过**。
- 修复了 **10 个业务/可靠性 bug**，其中较严重的：
  - 实时画面在设备重连后不会恢复；
  - “实时画面（全部）”在 64 台之后被服务端静默截断（取消订阅也只处理前 256 台）；
  - 离线判定时间设到 10 秒会把 15 秒心跳的正常学生机全部踢下线；
  - 密码解锁限速在重连后清零，8 次/连接可被重连绕过；
  - 保存设置失败时前面的字段已被写入且未下发给客户端；
  - 设备绑定计划在离线的学生机上不生效/反向生效（客户端缓存丢失了绑定信息）；
  - 篡改检测只在上报时比较，宽限期内唯一一次异常上报后再无上报就永远不会告警。
- 300 台规模下，服务端空闲仅占用 **约 1.0% 一个核心、99 MB 常驻内存**；300 台全部开启实时画面时，服务端每核心约 14% CPU 转发 **7.6 MB/s**；全量断线重连 300 台约 0.6 秒，无重复设备、无异常日志。**服务端不是瓶颈**。
- 真正的资源压力在**学生机锁屏**：实测 Electron 锁屏进程树稳定态工作集约 **628 MB**、私有提交约 **444 MB**；其中一个 PowerShell SMTC 轮询进程就占约 **188 MB**。在 4 GB 校园机上这是最大的优化点（详见“未解决问题”）。
- 常驻的 C++ 代理本身很轻：空闲 **12 MB / 0.3% 一个核心**，默认画面采集时 **约 1.1% 一个核心、峰值 20 MB**。

| 检查 | 结果 |
| --- | --- |
| `server\.venv\Scripts\python.exe -m pytest` | 75 passed |
| `client` 的 `npm test` | 9 passed |
| 原生代理 `build.ps1 -Tests` | 86 checks passed |
| `mock_ui.js` / `integration_test.js` / `unlock_verify_test.js` / `server_config_test.js` | 全部 PASS |
| `loadtest.py --scenario full --devices 40 --tamper` | 71 passed, 0 failed |
| `loadtest.py --scenario scale --devices 300` | 6 passed, 0 failed |

## 测试方法

`tools/sim/` 下新增了可复现的测试工具，详见 [tools/sim/README.md](../tools/sim/README.md)。

- 每次运行启动独立的真实服务端子进程（临时数据目录）和真实管理员 REST/WebSocket 会话。
- 学生机模拟器覆盖：登记/重连/密钥轮换、心跳、`lock`/`config`/`message`/`screen:*`/`unlock:*`/`command`/`ack`、`blocked`/`timeout`/`error`；支持断线重连、旧凭据重登记、设备绑定、失败密码、并发审批、离线消息等测试操作。
- `full` 场景覆盖：注册与去重、凭据轮换、计划创建/绑定/删除、手动锁定/解锁/清除覆盖、密码解锁与验证、失败限速、解锁申请允许/拒绝/过期/并发/未锁定、广播/定向/离线消息与 ACK、实时画面（多管理员、设备重连、取消订阅）、禁用/启用/删除、计划绑定、设置原子性、锁屏篡改；共 40 台设备。
- `scale` 场景：300 台设备同时在线、空闲采样、计划/批量指令、单机指令延迟、消息广播、300 台全部实时画面、全量断线重连风暴、重连后画面恢复；并记录服务端进程树 CPU/内存（按阶段取样）。

复现命令：

```powershell
server\.venv\Scripts\python.exe tools\sim\loadtest.py --scenario full --devices 40 --tamper --json tools\sim\final-full-40.json
server\.venv\Scripts\python.exe tools\sim\loadtest.py --scenario scale --devices 300 --json tools\sim\final-scale-300.json
```

## 已修复的 bug

### 1. 实时画面在设备重连后不恢复

- 复现：管理员订阅一台设备的画面；设备 WebSocket 重连；管理员（或页面的“设备上线”处理）再次发送 `screen:subscribe`。修复前设备收不到新的 `screen:start`，管理员收不到画面帧。
- 根因：设备断开时 `device_disconnected()` 删除了 `_screen_subs[device_id]`，但管理员连接上的 `admin.subscribed` 仍保留；重连后新 `DeviceConn.screen_active=False`，`subscribe_screens()` 又因 `device_id in admin.subscribed` 直接跳过，永远不会重新下发采集指令。
- 修复：屏幕订阅作为管理员意图在瞬断期间保留；`register_device()` 在新连接收到的 `welcome` 之后自动重新下发 `screen:start`；管理员退出、取消订阅、设备删除时清理。设备删除时同时调用 `forget_device()` 清掉该设备的订阅、`_last_lock_payload`、限速、篡改、网页告警去重等内存状态。
- 回归：`test_screen_stream_resumes_after_device_reconnect`；模拟器全流程和 300 台规模的“重连后画面恢复”检查。

### 2. “实时画面（全部）”超过 64 台被截断

- 复现：管理员一次 `screen:subscribe` 70/300 个设备 ID；修复前只有前 64 台收到 `screen:start`。取消订阅单条消息也只处理前 256 个 ID，如果订阅曾经成功，尾部设备会一直保持采集和转发。
- 根因：服务端消息处理里的 `[:64]` / `[:256]` 截断；管理面板的“实时画面”直接发送全部在线设备 ID，且没有任何分片。
- 修复：服务端把单条消息上限提高到 1024；`server/web/app.js` 所有屏幕订阅/取消订阅入口改走 `sendScreenMessage()`，分别按 64/256 个 ID 分片发送（同时兼容旧服务端）。
- 回归：`probes.py` 的 70 台单消息检查（70/70）；300 台规模场景（300/300 收到 `screen:start`，取消后全部停止）。

### 3. 离线判定时间小于心跳周期导致正常设备反复掉线

- 复现：设置 `offline_timeout_seconds=10`，用旧代理行为（15 秒心跳、不回应服务端 `ping`）的模拟设备连接；16 秒内服务端以 `timeout` 关闭连接。管理面允许 10 秒，而代理每 15 秒才发一次心跳，且不回复服务端应用层 `ping`。
- 修复：
  - 代理收到服务端 `ping` 时立即回一个 `heartbeat`（约每 6 秒刷新一次 `last_seen`）；
  - 服务端设置校验改为 **20~7200 秒**，ticker 同样以 20 秒为下限（保护旧版代理和旧数据库里已经保存的 10 秒配置）；管理面板输入框下限改为 20；uvicorn 协议级 ping 已关闭，避免它绕过管理员设置的离线判定时间提前断连。
- 回归：`test_settings_update_is_atomic` 校验 10 秒被拒绝、20 秒接受；`probes.py` 让不回复 ping 的旧式 15 秒心跳设备以 20 秒阈值在线 24 秒不超时。

### 4. 解锁密码错误次数在重连后清零

- 复现：同一台设备连续 8 次错误后第 9 次被限速；断开并以有效凭据重连后，又可继续尝试 8 次（实际可以无限重复）。限速原本挂在 `DeviceConn.unlock_attempts` 上。
- 修复：限速计数改存 `Runtime._unlock_rate[device_id]`（60 秒窗口、最多 8 次失败），设备重连不清零；`unlock:verify` 共用同一计数。设备删除时清理。
- 回归：`test_unlock_throttle_survives_reconnect`；`probes2.py` 断线前后均显示“尝试过于频繁”。

### 5. 禁用学生机时额外产生“已离线”告警

- 复现：管理员禁用一台在线设备；服务端发送 `blocked` 并关闭连接，随后又写入一条 `notify=1` 的 `device_offline` warning。批量禁用 N 台会多 N 条掉线告警。
- 修复：`device_disconnected()` 在设备行 `disabled=1` 时不再产生 `device_offline` 事件（`device_disabled` 事件已记录操作）。
- 回归：`test_disable_does_not_emit_offline_alarm`；全流程“禁用不产生多余离线告警”检查。

### 6. 保存系统设置部分失败时仍写入前面的字段

- 复现：`PUT /api/settings` 同时提交 `{"lockNotice":"X","unlockDurationMinutes":0}`；接口返回 400，但 `lockNotice` 已写入数据库，且由于后续校验失败没有执行 `push_config()`，在线学生机与服务器配置不一致，直到下一次配置推送。
- 修复：`put_settings()` 先校验并收集所有字段，全部合法后再写入并统一推送；任何字段非法时不修改任何设置。
- 回归：`test_settings_update_is_atomic`。

### 7. 设备未锁定时仍接受“请求解锁”

- 复现：未锁定的设备发送 `unlock:request`；修复前返回成功并生成 `pending` 事件（管理端弹出审批条），约 1.5 秒后又被 ticker 标记为 `expired`。
- 修复：`_handle_unlock_request()` 先计算当前锁定状态，未锁定时返回 `ok:false, error:"设备当前未处于锁定状态"`，不创建事件。
- 回归：`test_unlock_request_requires_locked_device`。

### 8. 设备未锁定时仍接受密码解锁

- 复现：未锁定的设备发送正确密码的 `unlock:attempt`；修复前返回成功，创建 15 分钟覆盖并记录“学生机已使用密码解锁”事件。
- 修复：`_handle_unlock_attempt()` 在密码校验通过后再次计算锁定状态，未锁定时返回错误，不改变覆盖、不记事件。`unlock:verify` 保持只读、不受此限制。
- 回归：`test_password_unlock_requires_locked_device`。

### 9. 设备绑定计划在离线缓存中丢失绑定关系

- 复现：创建只绑定设备 A 的计划；A 离线时按计划锁屏是正确的，但下发给所有设备的 `config.schedules` 里没有 `deviceIds`，客户端离线时会把所有计划都当作本机计划执行，于是未绑定设备 B 离线时也会被该计划锁屏。在线时服务端直接推 `lock`，问题被掩盖。
- 修复：
  - 服务端 `client_config()` 给每条计划带上 `deviceIds`（未绑定为 `null`）；
  - 代理在 `ApplyServerConfig()` 收到配置时调用 `schedule::SchedulesForDevice(schedules, deviceId)`，只把未绑定或绑定到本机的计划写入 `serverConfig_` 和 `lastScheduleCache`；
  - 旧版服务端没有该字段时按“全局计划”兼容处理。
- 回归：C++ `schedule_test.cpp` 新增绑定过滤用例（共 86 checks）；`server_config_test.js` 校验真实代理的 `lastScheduleCache` 只含“全局”和“自己的”计划；服务端测试校验 config 中带 `deviceIds`。

### 10. 篡改检测在宽限期内唯一一次异常上报后永远不会告警

- 复现：设备正常锁定后在 18 秒宽限期内上报 `locked:false`，之后不再上报（真实代理只在锁定状态变化时上报，不会周期性重复上报）。修复前服务端只在 `_handle_state_report()` 中比较，这次比较发生在宽限期内被忽略，之后 ticker 从不复查最近上报状态，`lock_tamper` 永远不会出现；模拟器 `full` 场景的篡改检查修复前确实是 0 条告警。
- 修复：抽出 `_check_lock_tamper()`，既在收到状态上报时调用，也由 ticker 对“当前连接且最近上报与期望仍不一致”的设备每 1.5 秒复查；保留 18 秒宽限期与 120 秒告警去重。
- 回归：`test_lock_tamper_detected_without_another_report`；模拟器 `full --tamper` 检查通过。

## 服务端规模与性能（300 台模拟学生机）

数据来源：[tools/sim/final-scale-300.json](../tools/sim/final-scale-300.json)。测试机为 16 核 i7-1260P；服务端为本机 Python 进程，模拟器同机运行，服务端资源单独按子进程树采样。

| 项目 | 结果 |
| --- | --- |
| 300 台并发登记 | 0.38 s（约 795 台/s，本机回环） |
| 300 台在线稳定态（5 s） | 服务端平均 **1.03% 一个核心**（峰值 9.3%），常驻内存 **98.9 MB**，期间管理员 WS 无消息 |
| `GET /api/state`（300 台） | 25.4 ms，返回 264 KB JSON |
| 创建 300 台生效的计划 | 299 ms |
| 批量解锁 / 锁定 300 台 | 309 ms / 281 ms（API 返回时所有设备已完成） |
| 单台锁定延迟（连续 30 次） | 平均 6.9 ms，最大 11.7 ms |
| 修改 / 删除计划 | 207 ms / 119 ms |
| 向 300 台广播消息 | 92.8 ms 发送完成；93.1 ms 所有模拟设备收到；94.2 ms 全部 ACK |
| 300 台全部开启实时画面（1 s 间隔、每帧约 20 KB） | 5.6 秒转发 1800 帧 / 45.8 MB（**7.63 MB/s**）；服务端阶段平均 **14.0% 一个核心**、峰值 30.8%，内存峰值 117.8 MB |
| 300 台同时断线再上线 | 重连 0.59 s（约 508 台/s）；服务端短时约 92% 一个核心；无重复设备、无异常日志 |
| 重连风暴对管理员 WS 的推送 | 600 条 `event` + 600 条 `device`（300 条离线告警 + 300 条上线事件） |
| 测试结束 | 300 台在线，常驻 138 MB，事件表 1538 行 |

结论与建议：

- 对数百台设备的教室部署，服务端还有充足余量。空闲成本主要来自每 1.5 秒一次的全设备锁状态计算和每 15 秒一次的心跳，300 台仅约 1% 一个核心。
- 最重的是“实时画面（全部）”：N 台学生机同时采集 + 中继给每个订阅的管理员，网络、服务端和每个学生机的 CPU 都线性增长。300 台时一个管理员就是 7.6 MB/s；真实教室若常态开启，建议限制为选中设备或降低刷新率。
- 一次断线/重启会对每个管理员产生约 `4N` 条 WebSocket 推送（N 条离线+上线事件各一条、N 条设备快照各一条）和 N 条未读离线告警；事件表目前**无保留策略**，会持续增长。建议后续考虑短暂离线合并/延迟告警和事件表清理。
- 修复前 300 台订阅只有 64 台有画面；修复后 300/300。修复前基线见 [tools/sim/baseline-scale-300.json](../tools/sim/baseline-scale-300.json)。

## 学生机性能（4 GB 内存目标）

### C++ 常驻代理（真实 `iLockAgent.exe`）

数据：[tools/sim/real-agent-perf.json](../tools/sim/real-agent-perf.json)。真实代理 + 临时 `APPDATA`，不启动 Electron。

| 场景 | CPU（一个核心） | 工作集 / 私有 |
| --- | --- | --- |
| 空闲（心跳、服务端 ping、托盘） | 平均 0.32% | 12.4 MB / 2.8 MB |
| 管理员打开该机实时画面，默认 1.5 s/帧、480 宽 | 平均 1.13% | 峰值 20.6 MB / 3.0 MB |

默认画面采集 10 秒收到 8 帧、167,824 字节（约 21 KB/帧）。常驻代理本身对 4 GB 机器非常友好。

### 锁屏 Electron 进程树（真实 UI，模拟代理管道）

数据：[tools/sim/ui-perf.json](../tools/sim/ui-perf.json)。用临时副本跑真实 Electron 锁屏窗口，模拟代理提供锁定快照；本机当时 PotPlayer 处于暂停的媒体会话（锁屏有媒体卡片），1920×1080。

稳定态（启动约 15 秒后采样 12 秒）：

| 进程 | 角色 | CPU（一个核心） | 工作集 |
| --- | --- | --- | --- |
| electron | main | 1.4% | 112.4 MB |
| electron | GPU | 0.3% | 158.8 MB |
| electron | renderer（锁屏） | 0.9% | 124.0 MB |
| electron | utility/network | 0.0% | 44.2 MB |
| powershell | SMTC 轮询 | 1.0% | 187.8 MB |
| conhost | 控制台 | 0.0% | 7.7 MB |
| 合计 | | **平均 3.76%**（峰值 12.45%） | 工作集峰值约 **638 MB**（结束时 627 MB），私有提交峰值 **443.9 MB** |

启动阶段（进程启动约 8 秒后开始采样 10 秒）曾观察到：平均 22.43% 一个核心、峰值 62.41%、工作集峰值 691.5 MB。每次开始锁屏都会重新启动 Electron，因此这一阶段的卡顿/内存峰值会在每次锁屏时重复出现；旧式机械盘/低端 CPU 上会更慢。

### 辅助进程

数据：[tools/sim/desktop-perf.json](../tools/sim/desktop-perf.json)、[tools/sim/smtc-compare.json](../tools/sim/smtc-compare.json)。

| 项目 | 优化前 | 优化后 |
| --- | --- | --- |
| SMTC 轮询（媒体暂停，稳定态 3 s 预热后 8 s） | 13.2% 一个核心，峰值 RSS 211.9 MB | **2.6% 一个核心，峰值 RSS 206.2 MB** |
| SMTC 轮询（进程启动到 12 s，含启动） | 平均 25.77% 一个核心，峰值 RSS 215 MB | 平均 7.07~7.44% 一个核心，峰值 RSS 206 MB |
| SMTC 控制辅助进程 | 随锁屏立即启动一个常驻 PowerShell（约 72 MB） | **改为首次使用媒体控制时才启动** |
| 网络状态查询（每次 PowerShell 启动） | 0.2~0.5 s，峰值 RSS 约 60~70 MB，期间占 1~2.5 个核心 | 查询本身的成本不变，但触发频率从**每 10 秒**改为**每 60 秒**，并在 `online`/`offline` 事件时立即刷新 |
| 通知中心应用 ID 查询（`reg.exe`） | 约 0.03~0.06 s，2~4 MB | 不变，成本可忽略 |

优化内容：

- `smtc.js` 不再在启动时立即拉起第二个 PowerShell 控制进程；
- `smtc.ps1` 按是否存在媒体/是否正在播放自适应轮询间隔（无会话 2 s、有会话但未播放 1 s、播放中 400 ms），并且只在曲目变化或封面缺失时读取/哈希缩略图，不再每 1.2 秒重复读取封面；
- `lock.js` 的网络状态定时刷新从 10 秒改为 60 秒，并监听浏览器 `online`/`offline` 事件。

**重要提醒**：SMTC 轮询进程的内存（约 190 MB 私有、206 MB 工作集）并没有被上述 CPU 优化解决。它只在锁屏存在期间运行，但在 4 GB 机器上仍是常驻代理之外的最大单进程占用。锁屏时 Electron 约有 450 MB 私有提交、加上这个 PowerShell 约 190 MB，合计约 630~690 MB 工作集；如果学生后台还开着浏览器/播放器，容易触发换页。

## 建议的后续优化（未在本次改动）

1. **把 SMTC 轮询从 PowerShell 5.1 换成一个轻量原生/C# 助手**（事件驱动或 1 Hz），或并入 C++ 代理通过管道提供给 UI。仅这一项就能在锁屏时省掉约 190 MB 和一次 PowerShell 启动，是 4 GB 学生机上收益最大的一步。
2. 网络状态查询也尽量从“每次起 PowerShell”改为代理内原生查询/事件通知；当前 60 秒一次仍有 70 MB 的瞬时峰值。
3. 通知中心（ToastCapture）在 `Electron main` 里每 5 秒读一次 SQLite、并同步执行 `reg.exe`；本次测得 `reg.exe` 本身很轻，但如要追求更低占用，可以延长应用白名单缓存并在主进程外计算。
4. 服务端可以考虑给 `events` 增加保留上限/清理，并在大量设备同时离线时合并告警，避免长年运行后 SQLite 无界增长和通知中心被瞬时刷屏。
5. 批量指令目前会对每台设备生成一条 `device` 推送和一条事件记录（300 台就发给管理员 600 条 WS 消息）；如果管理面板在低配教师机上出现卡顿，可改为批量更新/合并事件。

## 未修复的观察与限制

- **手动锁定带到期时间**：`POST /api/devices/command` 的 `durationMinutes` 只对 `unlock` 生效；`lock` 会忽略它，管理面板也没有入口。README 中“设了到期时间则到期自动解除”的描述与实现不符（`probe` 中 `override_until` 为 null）。建议以后要么支持定时手动锁定，要么修正文档。
- **离线消息队列上限**：`flush_pending_messages()` 一次最多补发 200 条；如果一台设备离线期间累计超过 200 条老师消息，第一次重连只收到前 200 条，需要再重连一次才收到剩余（`probes2.py --messages` 验证：205 条分两次连接收齐）。
- **禁用/删除与无密钥登记**：删除设备后客户端会按 `machineId` 自动登记成新设备；学生若清空本机 `state.json`/`device.json`（身份重置），也可以作为全新设备重新加入。没有安装密钥的架构下，这与 README 中“禁用设备无法重新加入”的绝对表述不一致，属于设计取舍。
- **篡改检测仍是尽力而为**：它依赖代理的自报状态，无法阻止学生结束进程或直接改内存。
- **管理面板本身未做浏览器侧性能分析**：服务端 300 台、批量操作会向浏览器推送大量消息，本次只测了服务端和 WS 流量，没有对低配教师机浏览器渲染耗时做 profiling。
- 本次真实 UI 性能测量使用开发版 Electron 运行时和模拟代理；真实打包版（`iLockClient.exe` + `app.asar`）在资源占用上应与测量接近，但未在低端 4 GB 实机上复测。
- 测试环境自带一个暂停的 PotPlayer 媒体会话；无媒体会话时 SMTC 轮询会更轻，正在播放时 CPU 会回升到 400 ms 轮询口径。本次没有在“正在播放视频”状态下做长时间采样，以免打断当前桌面的媒体播放。

## 产物清单

- 测试工具与用法：[tools/sim/README.md](../tools/sim/README.md)
- 全流程结果：[tools/sim/final-full-40.json](../tools/sim/final-full-40.json)
- 规模结果：[tools/sim/final-scale-300.json](../tools/sim/final-scale-300.json)、修复前基线：[tools/sim/baseline-scale-300.json](../tools/sim/baseline-scale-300.json)
- 聚焦探针输出：[tools/sim/probes-final.log](../tools/sim/probes-final.log)、[tools/sim/probes2-final.log](../tools/sim/probes2-final.log)
- 辅助进程/学生机测量：[tools/sim/desktop-perf.json](../tools/sim/desktop-perf.json)、[tools/sim/smtc-compare.json](../tools/sim/smtc-compare.json)、[tools/sim/ui-perf.json](../tools/sim/ui-perf.json)、[tools/sim/real-agent-perf.json](../tools/sim/real-agent-perf.json)
- 服务端回归：[tools/sim/final-pytest.log](../tools/sim/final-pytest.log)
- 学生端已重新打包：[client/dist/iLockClient-win32-x64.zip](../client/dist/iLockClient-win32-x64.zip)，并同步到 [server/static/downloads/iLockClient-win32-x64.zip](../server/static/downloads/iLockClient-win32-x64.zip)（146.6 MB）。

## 追加更新：多网卡 IP 与多服务器地址（2026-12-20）

在上述测试之后又实现并验证了：

- 学生机 `hello` 上报所有活动网卡的本机 IPv4（`ips`），在线时网卡变化再发 `ips` 更新；服务端持久化并在设备属性/搜索中显示“本机 IP”。设备身份仍由 `deviceId`/`deviceSecret`（或首次失效时的 `machineId`）确定，IP 变化不会产生新设备。
- 安装脚本把访问地址与服务端其余局域网 IPv4 组成有序 `serverUrls` 写入 `bootstrap.json`（同时保留 `serverUrl` 兼容旧代理）；代理按顺序逐个尝试，一个地址失败立即试下一个，全部失败后才进入重连退避；设置页的服务器地址改为每行一个地址。
- 同一服务端地址集合的增删/重排保留设备凭据，切换到完全不同的地址集合才清除凭据重新登记；`state.json` 与 `bootstrap.json` 都会保存 `serverUrls`。
- 新增回归：服务端 `test_device_reports_all_local_ips`、`test_reconnect_from_changed_ip_keeps_identity`、更新后的 `test_install_scripts`；代理新增 `tests/multi_server_test.js`（dead → A → B，A 恢复后再回到 A），并扩展 `server_config_test.js`。服务端测试现为 **77 passed**；模拟器 `full` 场景新增“上线 ip 列表”和“在线 ip 更新”检查（40 台设备、含篡改检查时 **73 项全部通过**，见 [tools/sim/feature-full-40.json](../tools/sim/feature-full-40.json)）。
