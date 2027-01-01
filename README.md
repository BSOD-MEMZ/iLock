# iLock · 教室一体机管理系统

一套用于**课堂纪律管理**的教室电脑集中控制系统：Python 服务端提供 Web 管理面板；
学生机常驻一个轻量的原生 C++ 托盘代理，Electron 只在锁屏、设置或老师消息弹窗时按需启动。
服务端只与原生代理通过 WebSocket 通信，Electron 进程不连接服务器。

> 定位：在课间 / 自习等时段自动锁定学生机屏幕，让老师可以集中查看每台学生机的实时画面、
> 发送通知、远程开关机，并在学生访问受限网站时静默告警（不拦截、不让学生察觉）。

```
┌──────────────────────────┐      HTTP / WebSocket      ┌───────────────────────────┐
│  Python 服务端           │  ◄──────────────────────►   │  iLockAgent.exe (C++17)   │
│  FastAPI + uvicorn       │   ws://server/ws/admin      │  常驻托盘代理              │
│  · /api/* 管理接口       │   ws://server/ws/client     │  · 连接、离线排程、锁屏状态 │
│  · 管理面板静态页面       │                             │  · 托盘、设置同步、画面采集 │
│  SQLite (data/ilock.db)  │                             │  · 按需启停 Electron       │
└──────────────────────────┘                             └────────────┬──────────────┘
                                                                      │ 命名管道
                                                                      ▼
                                                         ┌───────────────────────────┐
                                                         │  iLockClient.exe (Electron)│
                                                         │  仅在锁屏/设置/消息时运行   │
                                                         │  · 锁屏、bouncer、解锁      │
                                                         │  · 设置、老师消息弹窗       │
                                                         │  · 不连接服务器             │
                                                         └───────────────────────────┘
```

## 功能一览

| 模块 | 说明 |
| --- | --- |
| 设备监控 | 顶部 commandbar + 左侧缩略图网格，右侧显示选中学生机的详细属性（含当前连接 IP 与客户端上报的全部本机 IP）；仅当管理员打开监控页面时才向学生机请求画面（**不是 VNC**，画面在浏览器里渲染）。右侧栏可用右上角叉号收起，选中设备后恢复 |
| 用户中心 | 管理员可修改登录用户名与头像（头像在浏览器内裁剪压缩为 192×192），入口在右上角用户菜单 |
| 锁定计划 | 可创建多个计划（星期 + 时间段，支持跨午夜），可绑定到指定学生机；计划在服务端计算并推送，客户端缓存并在离线时按时执行 |
| 远程控制 | 锁定 / 解锁（可设临时解锁时长）、远程关机、远程重启、禁用设备、删除设备记录 |
| 学生密码解锁 | 管理员设置 4~64 位纯数字解锁密码；学生在锁屏界面通过 LineageOS 风格 PIN 键盘/密码输入后临时解锁，并自动通知管理员 |
| 请求解锁 | 锁屏 PIN 界面底部的「紧急呼叫」位替换为「请求解锁」；学生可填写解锁理由（对下答案 / 回个消息 / 放个课件 / 还没下课，也可自定义，允许留空）；服务端生成高优先级 `unlock_request` 事件，管理员面板在所有页面和弹窗上方常驻显示审批 snackbar（允许 / 拒绝 / 查看详情），也可在通知中心处理；设备解锁后申请过期，snackbar 自动隐藏 |
| 网站警报 | 服务端维护域名规则；原生代理每 10 秒在后台采集浏览器历史、Windows DNS 缓存与前台窗口标题，命中后上报，**不拦截访问、不提示学生**，详见「后台网站监测」 |
| 通知中心 | 学生机掉线、密码解锁、访问受限网站、锁屏异常、退出程序、卸载程序等事件记录；`notify` 事件实时 toast 提醒，退出/卸载与解锁申请在页面隐藏时还可通过浏览器桌面通知在 Windows 弹出（需页面保持打开，详见「已知限制」） |
| 老师消息 | 管理员可向单台/全部学生机发送消息：锁定时进入锁屏通知堆栈，未锁定时弹出独立通知窗；该弹窗**始终置顶**（screen-saver 层），不会被学生当前窗口盖住；离线学生机的消息由服务端排队，上线后立即补发，学生端也会持久化最近 50 条 |
| 全局壁纸与个性化策略 | 管理员可在「系统设置」上传全局锁屏壁纸（学生端强制使用，移除后恢复各自选择），并开启「锁定学生个性化功能」以禁用学生端的壁纸、主题、虚化/压暗与锁屏组件编辑；「系统设置」按 基础 / 锁屏与个性化 / 实时画面 / 用户数据 分页 |
| 学生端安装 | 管理面板提供单文件安装程序 `iLockSetup.exe`（Inno Setup），欢迎页可填写机器名称和服务器 IP（IP 留空则通过局域网 UDP 自动发现），随后写入 `bootstrap.json` 并加入集控；安装器写入开机自启动、开始菜单、桌面快捷方式与卸载项。旧的 `install.ps1` / `install.cmd` 仍作为全自动兜底保留 |
| 管理端安装 | `server/scripts/pack.ps1` 生成 `iLockServerSetup.exe`（Inno Setup）：安装向导允许选择安装目录、阅读并同意 EULA、选择桌面快捷方式，内置便携 Python 与 iLock 服务端，注册 LocalSystem 的 `iLockServer` 开机自启服务，创建开始菜单「iLock 管理面板」快捷方式（`http://127.0.0.1:8000/`），并放行 TCP 8000 / UDP 47800 防火墙端口 |
| 版本更新（OTA） | 完全静默、默认启用：管理面板没有任何更新入口，也不会出现更新相关通知。服务端按检查间隔从主发布源（`http://123.56.69.24/iLock/manifest.json`）拉取签名清单，失败时回退到 Netlify 备用源，自动验签、下载并校验服务端/学生端包；`iLockServerLauncher.exe` 负责版本目录的自动切换、健康检查与失败回滚，学生在未锁定且无设置/消息窗口时由静默更新器切换版本，新版本连不回服务器会自动回滚。学生端包只通过服务端局域网地址分发，不直接访问发布源 |
| 远程卸载 | 管理端可在设备侧栏、设备详情或批量栏对在线学生机执行「卸载学生端」。按机器安装的客户端由 LocalSystem 的 `iLockService` 验证服务器一次性授权后清理并调用 Inno 卸载器；按用户安装的客户端由代理启动当前用户清理器。程序、服务、开机启动、快捷方式、卸载项与本机数据都会被清理，离线设备不会执行 |
| 退出与卸载保护 | 学生右键托盘「退出 iLock」或从控制面板卸载时，必须输入当前锁屏密码；在线校验通过后服务端写入不可忽略的 `client_exit` / `client_uninstall` 通知（实时 toast、未读徽标、通知中心，页面隐藏时还尝试系统桌面通知）。离线时，已缓存服务端离线校验器的设备可用当前解锁密码本地校验（不产生服务端通知）；从未同步过校验器的已纳管设备离线时不予放行 |
| 首次使用向导 | 管理端首次登录自动打开全屏使用向导（之后可从右上角用户菜单「使用向导」重看）；欢迎页沿用 PixelMusic 的 Compose SetupScreen 布局语言（标题/测试版胶囊、双层动态正弦波和随步骤形变旋转的扩展 FAB 底栏），插画为 iLock 原创的「教师控制台锁定学生机」矢量场景；向导含「导入用户数据」页（对照 PixelMusic 的备份恢复页），之后用逐步卡片教老师安装学生端、设置解锁密码、新建计划和日常使用 |
| 用户数据备份 | 「系统设置 → 用户数据」可导出/导入全量 JSON（v2）：管理员账号与密码哈希、学生解锁密码哈希、学生机（含 IP/本机 IP、machineId、密钥哈希、禁用与覆盖状态）、锁屏计划、消息与投递状态、通知历史、网站警报规则、系统设置和全局壁纸；迁移到新电脑后导入即可继续使用，登录会话不会导出 |
| 原生学生端 | `iLockAgent.exe` 是唯一常驻进程：原生 C++17，无 GUI，负责托盘、WebSocket、离线计划与锁屏状态、设置同步、屏幕采集，以及按需启动/销毁 Electron UI；`iLockClient.exe` 仅在需要窗口时运行 |
| 锁屏界面 | 按 LineageOS 22.2（Android 15）SystemUI 的 tablet split-shade 几何还原：左侧双行大时钟与日期、右侧通知堆栈（28dp 不透明通知卡、无 blur、无栏目标题/分组标题）、无通知且无媒体时大时钟居中；单栏/双栏切换有过渡动画。正在播放卡片位于右栏顶部，含播放/暂停、进度、上/下一首与隐藏叉号；切歌时标题/艺术家滑动切换，播放键形变，操作按钮带卡片级 ripple。状态栏增加天气组件（Open-Meteo，默认株洲，可在设置中搜索城市候选并选择）与音量图标（Wi-Fi 左侧天气、音量按顺序排列），可整套停靠右上或右下；点状态栏音量图标或媒体卡片右上角「这台电脑」胶囊会展开同一个 LineageOS 22.2 `MediaOutputDialog` 音量卡片：原胶囊/图标先隐藏，其幽灵从原位飞出，整张卡片（表面与内容）作为一个整体缩放到最终位置，卡片与胶囊表面在过渡中叠化，关闭时再整体回到来源；有 SMTC 时卡片配色由当前封面的取色生成。音量条写 Windows 主输出，左侧固定显示音量图标/拖动百分比。通知支持滑动删除（系统通知会按 tag/group/appId 从 Windows 通知中心移除；无法定位的通知在 iLock 中持久隐藏）与展开/收起；新通知直接进入列表，不再弹顶部提示。解锁使用 Android 15 PIN bouncer（无自造标题/图标/返回箭头、AOSP 形变 PIN 点与退格动画、Material You 键盘、紧急呼叫位替换为请求解锁）；右下角「安全键盘」开关会把 3×4 键盘缩到 30%、移到屏幕底部居中并打乱数字顺序；锁屏 → bouncer 带过渡动画。锁屏输入框（请求解锁理由）以及锁定时可打开的设置页输入框点击后会弹出 LineageOS 22.2 Material You 风格的屏幕键盘：按平板/横竖屏分别取 dp 比例，横屏键盘高度取 46% 上限，平板宽度带 4% 左右留白，含 3 槽候选条、`?123` 与更多符号页、Shift/长按备选与退格连删；中文拼音输入复用 pinyin-ime（MIT）离线词库；锁屏为覆盖主显示器的无边框窗口，不强制置顶；锁定期间原生代理会隐藏 Windows 任务栏；学生可自定义壁纸、组件、明暗主题、时钟等；主题色固定使用与壁纸联动的莫奈取色 |
| 系统通知展示 | 锁屏/设置窗口启动时，由 Electron UI 进程只读读取当前用户的 Windows 通知中心数据库（`wpndatabase.db`），解析 `Type='toast'` 且 handler 已在 Windows 通知设置中注册的通知并直接加入锁屏「系统通知」列表；运行期间定时刷新，通知被系统清除后同步消失。在锁屏上划掉系统通知时，会通过 WinRT 通知历史按 tag/group/appId 请求 Windows 删除通知中心里的对应通知；无法删除的通知（例如没有 tag）会在 iLock 中持久隐藏，不再重新出现。原生代理不参与此能力 |

## 目录结构

```
ilock/
├─ server/                     Python 服务端
│  ├─ ilock_server/
│  │  ├─ api.py                HTTP API、WebSocket、安装脚本、静态页面
│  │  ├─ runtime.py            连接管理、事件、指令下发、锁屏状态机
│  │  ├─ schedule_engine.py    锁屏计划计算（纯函数）
│  │  ├─ lock_state.py         手动覆盖 + 计划 → 最终锁定状态
│  │  ├─ blocklist.py          域名规则规范化与匹配
│  │  ├─ discovery.py          局域网 UDP 发现应答（47800）与服务端实例 ID
│  │  ├─ ota.py                OTA 清单验签/主备源回退/分卷下载、服务端包暂存与切换请求
│  │  ├─ uninstall.ps1         密码校验 + 通知服务端的卸载脚本（含 -GateOnly 模式）
│  │  ├─ config.py / db.py     设置与 SQLite 封装
│  │  ├─ security.py           密码哈希（PBKDF2）、令牌
│  │  └─ __main__.py           启动入口（python -m ilock_server）
│  ├─ web/                     管理面板（原生 HTML/CSS/JS，无构建步骤）
│  ├─ static/downloads/        放置学生端 zip 与 iLockSetup.exe（由 client/scripts/pack.js 生成）
│  ├─ installer/ilock-server.iss 管理端 Inno 安装器（开机服务、管理面板快捷方式）
│  ├─ service/                 iLockServerLauncher.exe：LocalSystem 启动器（版本切换/回滚）
│  ├─ scripts/pack.ps1         生成便携 Python 包、版本 ZIP 与 dist/iLockServerSetup.exe
│  ├─ tests/                   pytest 测试（计划、锁状态、API 与 WebSocket 集成、OTA）
│  ├─ requirements.txt
│  ├─ start.bat                一键启动（创建 venv 并启动）
│  └─ run.py
├─ client/                     Windows 学生端（原生代理 + 按需 Electron UI）
│  ├─ agent/                   C++17 常驻托盘代理：WinHTTP WebSocket、离线计划、托盘、
│  │                           屏幕采集、UI 进程管理；构建 `agent/bin/iLockAgent.exe`
│  ├─ src/main/                按需 Electron UI 进程：窗口生命周期、命名管道客户端、系统操作/网络状态
│  ├─ src/preload/             contextBridge 暴露的受限 API
│  ├─ src/renderer/            锁屏、设置、老师消息弹窗
│  ├─ src/shared/              壁纸预设、计划回退逻辑、黑名单匹配、Toast 解析
│  ├─ installer/ilock.iss      Inno Setup 单文件安装器（版本目录、卸载密码校验、启动项、快捷方式）
│  ├─ service/                 iLockService.exe：LocalSystem 卸载/更新服务（按机器安装时注册）
│  ├─ launcher/                iLockLauncher.exe（稳定启动入口）与 iLockUpdater.exe（静默更新器）
│  ├─ scripts/iLockUpdater.ps1 版本目录安装/回滚脚本（用户级与 LocalSystem 共用）
│  ├─ tests/                   node --test 单元测试
│  ├─ scripts/pack.js          构建原生代理 + 离线打包（生成版本 zip 与安装器并发布到服务端）
│  └─ package.json
└─ tools/                      应用图标母版与生成脚本（tools/icons）、壁纸母版（tools/wallpaper）、Material Web / Compose M3E 离线构建（tools/m3e）、UI 截图验证脚本（tools/ui，开发用）、OTA 清单签名工具（tools/release）
```

## 快速开始

### 1. 启动服务端

需要 Python 3.10+（开发环境使用 3.13）。

```powershell
cd server
.\start.bat
# 或者手动：
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m ilock_server
```

首次启动会（默认管理员密码 `123456`，学生端默认解锁密码也是 `123456`，请登录后尽快修改）：

- 在控制台打印**初始管理员账号**和默认密码 `123456`（同时写入 `server/data/initial_admin.txt`）；
- 创建 SQLite 数据库 `server/data/ilock.db`；
- 启动后访问 `http://127.0.0.1:8000/`（局域网地址也会打印在控制台），`start.bat` 会自动打开管理面板。

可用参数：`--host 0.0.0.0 --port 8000 --data-dir <目录> --open-browser`；
也可用环境变量 `ILOCK_ADMIN_USER` / `ILOCK_ADMIN_PASSWORD` 指定初始管理员（方便自动化部署）。

> **便携启动**：账号、设置、设备、计划、通知和事件全部在 `server/data/` 内。把整个 `server`
> 目录拷到普通老师电脑或 U 盘后，在装有 Python 3.10+ 的机器上双击 `start.bat` 即可继续使用，
> 不需要重新配置账号、计划或设备；若拷贝过来的 `.venv` 在当前机器不可用，脚本会自动重建它。
> 新安装的学生端会先直接探测当前部署的固定服务端地址 `10.0.68.207`，没有应答时再通过局域网 UDP 广播自动发现服务端（47800 端口，用 `/api/health` 的实例 ID 校验）并记住地址；服务端换 IP 后，同一份数据的学生机会在重连时重新发现。广播没有应答时，学生端首次发现和网络变化后的发现会再对本机活动的私有 IPv4 网段做一次有界单播探测（掩码不短于 `/20`，最多 4096 个地址）。广播跨不过 VLAN / 客户端隔离、单播探测也到不了时，可在学生端设置里手动填写地址，或用旧安装脚本把当前局域网地址写入 `serverUrls` 列表。教师机防火墙需允许 UDP 47800。离线期间学生端仍会按缓存计划按时锁屏。

> 服务器 API 本身是明文 HTTP。如果学生机与服务器不在同一可信局域网，请在前面加一层
> HTTPS 反向代理（例如 Caddy / nginx），并在管理面板「系统设置」里把「学生端连接地址」填成 https 地址，
> 这样生成的安装脚本会自动使用 https/wss。留空时会自动使用服务端的主局域网地址（即使面板是通过
> `127.0.0.1` 打开的）；换网络后也会随当前地址更新，无需重新配置。

### 2. 构建学生端安装包

```powershell
cd client
npm install                    # 需要 Node 20+，依赖 electron 与 @electron/asar
node node_modules/electron/install.js   # 若 electron.exe 尚未下载
npm run pack                   # 重新编译代理，生成 dist/、zip 与 iLockSetup.exe，并复制到 server/static/downloads/
```

> 打包需要 PATH 中有 MinGW 兼容的 `g++`/`clang++` 与 `windres`（LLVM-MinGW 可用）；
> `pack.js` 每次都会重新编译原生代理。它使用本地已下载的 Electron 运行时
> （`node_modules/electron/dist`）离线组装，不需要再次联网下载 Electron。
> 压缩包根目录同时包含常驻的 `iLockAgent.exe` 与按需启动的 `iLockClient.exe`。
> 打包时会将 `src/renderer/icon.ico` 写入两个 exe 的资源，因此资源管理器、
> 任务栏与开始菜单快捷方式显示的都是 iLock 应用图标。
> `pack.js` 还会编译 `iLockService.exe`，并与代理、Electron UI 一起放进 payload。
> `pack.js` 还需要 Inno Setup 6（会查找系统级安装位置、当前用户的 `%LOCALAPPDATA%\Programs\Inno Setup 6`，也可设置 `ILOCK_ISCC`），
> 以及 Inno Setup 语言目录中的 `ChineseSimplified.isl`（官方安装包不自带，可从 jrsoftware/issrc 的 `Files/Languages/Unofficial/ChineseSimplified.isl` 复制到 Inno Setup 的 `Languages` 目录），
> 并从同一份 payload 生成 `client/dist/iLockSetup.exe`；只需 zip 时设置 `ILOCK_SKIP_INSTALLER=1`。
> 发布前可通过 `ILOCK_SIGN_THUMBPRINT` 指定 Windows 证书存储中的代码签名证书，`pack.js` 会为
> `iLockAgent.exe`、`iLockClient.exe` 和安装器做 Authenticode 签名；设置 `ILOCK_REQUIRE_SIGN=1`
> 可让未签名构建直接失败。

把 `server/static/downloads/iLockSetup.exe` 与 `iLockClient-win32-x64.zip` 留在服务端即可
（`npm run pack` 会自动发布两者；也可以直接使用 `client/dist/` 中的产物）。

### 3. 构建管理端安装程序（服务端）

```powershell
cd server
powershell -ExecutionPolicy Bypass -File scripts\pack.ps1
# -> server/dist/iLockServerSetup.exe
# -> server/dist/iLockServer-<version>.zip（OTA 服务端包）
```

打包需要 Inno Setup 6（含 `ChineseSimplified.isl`，见上方学生端打包说明）与编译学生端代理相同的 MinGW 工具链（用于 `iLockServerLauncher.exe`），并先在 `server/.venv` 中装好 `requirements.txt`。安装包内置便携 Python 运行时与版本化的服务端代码，目标电脑不需要安装 Python。

安装程序会：

1. 依次显示欢迎、许可协议（[EULA.txt](EULA.txt)）、安装目录、附加任务（是否创建桌面快捷方式）、准备和完成页面，安装目录可改为任意位置（默认 `C:\Program Files\iLockServer`）；静默安装仍可使用 `/VERYSILENT /DIR=...`；
2. 注册并启动 LocalSystem、开机自启的 `iLockServer` 服务，即 `iLockServerLauncher.exe`。它负责选择 `releases\<version>\app`、健康检查和更新切换（停止/卸载时自动结束其 Python 子进程）；
3. 创建开始菜单「iLock 管理面板」快捷方式（可选创建桌面快捷方式），指向 `http://127.0.0.1:8000/`；
4. 添加入站防火墙规则 TCP 8000（管理面板/学生端 API）与 UDP 47800（局域网发现）；
5. 把构建时的 `iLockSetup.exe`、`iLockClient-win32-x64.zip` 放到 `data\downloads`，管理面板可直接分发；
6. 保留 `data\` 下的数据库与下载文件，升级时覆盖程序、卸载时移除服务/程序但保留数据。

支持 Inno Setup 的 `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART` 静默安装。安装完成后首次启动会自动创建管理员（默认账号 `admin`，默认密码 `123456`，请登录后立即修改）。

### 4. 安装到学生机

在**管理面板 → 安装学生端**中下载 `iLockSetup.exe`，拷到学生电脑上运行。

安装器会：

1. 在欢迎页填写**机器名称**和**服务器 IP**：机器名称默认取当前计算机名（升级安装会预填 `bootstrap.json` 中的旧值），服务器 IP 可留空让代理自动发现；写入 `{app}\bootstrap.json`。静默安装可用 `/MACHINENAME=... /SERVERIP=...` 传入。
2. 请求一次管理员权限，按机器安装到 `C:\Program Files\iLockClient`（HKLM 开机启动，公共开始菜单/桌面快捷方式）并注册 LocalSystem 的 `iLockService` 卸载服务；加 `/CURRENTUSER` 参数时仅安装到当前用户（`%LOCALAPPDATA%\Programs\iLockClient`，HKCU），不注册服务。
3. 停止正在运行的 `iLockAgent`/`iLockClient` 并覆盖程序文件，保留 `state.json`、`bootstrap.json` 与设备身份；清理旧脚本安装写入的启动项和卸载项。
4. 安装完成后启动 `iLockAgent.exe`；`/VERYSILENT` 静默安装不立即启动，下次登录由开机启动项拉起。
5. 代理优先使用安装器写入的服务器 IP；留空时先直接探测当前部署的固定地址 `10.0.68.207`，再通过局域网 UDP 47800 发现服务端，用 `/api/health` 的实例 ID 校验后保存地址并自动登记。安装密钥不再需要；教师机防火墙需允许 UDP 47800。服务端换 IP 后（同一份数据、同一实例 ID）学生机会重新发现。
6. 从「设置 → 应用」卸载时，卸载器调用 `uninstall.ps1 -GateOnly` 验证当前锁屏密码：在线时经 `POST /api/client/action` 记录 `client_uninstall` 通知；服务器不可达时改用本机缓存的离线校验器（不产生服务端通知）。通过后才删除文件、快捷方式、开机启动项和卸载项；取消或验证失败会中止卸载。

没有管理员权限的机器可用旧的 `install.ps1` / `install.cmd`（管理面板「脚本安装」中仍提供）。它们**全程无交互**：自动下载并解压安装包、把当前访问地址（脚本生成的 `serverUrls` 列表）写入 `bootstrap.json`、创建开机启动/快捷方式/卸载项并启动代理；机器名称直接使用 Windows 计算机名，不单独询问。`/CURRENTUSER` 与旧脚本的当前用户模式都只对当前 Windows 账户生效。

不需要安装密钥或人工审核：学生机安装并连接服务器后会自动登记加入集控；之后使用设备密钥重连。管理员可在设备列表中禁用或删除设备；禁用设备无法重新加入。托盘「退出 iLock」同样会打开密码确认窗口；在线时服务端校验并写入 `client_exit` 通知，离线时使用缓存的离线校验器校验；通过后学生机随即退出（锁定状态下也可以，只要密码正确）。卸载时的密码校验通过 `POST /api/client/action` 使用本机 `state.json` 中的设备凭据完成；服务器不可达时改用离线校验器，两者都不依赖代理正在运行。

### 5. 使用

1. 登录管理面板（默认账号在控制台 / `initial_admin.txt`）。第一次登录会自动进入使用向导：换电脑的话先在「导入用户数据」页选择旧电脑导出的文件，也可以跳过，再按底部大按钮一步步完成安装学生端、设置解锁密码、新建锁屏计划；以后可从右上角头像菜单「使用向导」重新打开。
2. 在「系统设置」里检查**学生解锁密码**（默认 `123456`，必须为 4~64 位纯数字）和数据时区；在「锁屏与个性化」页可上传全局壁纸、开启「锁定学生个性化功能」；「用户数据」页可导出/导入全量用户数据。系统设置按 基础 / 锁屏与个性化 / 实时画面 / 用户数据 分页；在右上角「用户中心」可修改管理员用户名、头像与登录密码。
3. 在「锁定计划」里新建计划，例如「周一至周五 17:00 - 18:20」。
4. 在「网站警报」里粘贴域名列表（每行一个，可直接贴网址，自动规范化）；保存后立即推送给在线学生机。
5. 在「设备监控」中点击学生机卡片：右侧出现实时画面与设备属性；顶部工具栏可以全选、
   批量锁定/解锁/关机/重启、发送消息。
6. 通知中心（铃铛 / 「通知中心」标签）集中展示掉线、解锁、网站警报、学生退出程序、学生卸载程序等事件。学生在线用正确锁屏密码退出或卸载时也会产生带 `notify` 的事件；离线校验不会产生服务端事件。面板打开时会立即弹出 toast，未读徽标和通知中心会保留记录。
7. 学生端：锁定后打开锁屏底部「输入密码解锁」，进入 LineageOS 风格 PIN 键盘（只接受数字）；密码错误会抖动并清空形变点。若管理员未开启密码解锁，底部入口变为「请求解锁」，可直接向管理员发送申请（PIN 界面里的原紧急呼叫按钮同样为「请求解锁」）；
   锁定时仍可点击锁屏状态栏（默认右上，可在设置中停靠右下）的设置按钮、系统托盘图标或开始菜单「iLock 学生端」快捷方式打开设置；
   未锁定时同样可从托盘/开始菜单打开。每次进入设置的「连接」页都需要先输入锁屏密码验证，离开该页后重新上锁。
   （“置顶显示”“保持焦点”等开关就在设置里，学生可以自行调整。应用启动与快捷关机/重启在锁定状态下仍不可用。托盘「退出 iLock」始终可点，已纳管设备需要输入当前锁屏密码；在线成功退出时管理员收到通知，离线时需本机已有缓存的离线校验器才可验证，且不产生服务端通知。）
8. 学生从「设置 → 应用」卸载 iLock 学生端时，会先弹出锁屏密码窗口；在线时由服务器校验并记录一条通知，服务器不可达时使用本机缓存的离线校验器校验（不记录服务端通知），通过后再移除客户端。尚未纳管的新安装可直接卸载；已纳管设备若既没有缓存的离线校验器、又无法由服务器完成校验（服务器不可达、设备被禁用或凭据无效），则无法通过该卸载项完成卸载（这是有意的保护行为，需先恢复连接/设备状态）。

### 6. 远程卸载学生端

在「设备监控」中打开设备侧栏、设备详情或勾选多台学生机后，点击「卸载学生端」并确认即可。该指令只对在线设备执行：

- **按机器安装**：代理把服务器下发的一次性授权交给 `iLockService`。服务先确认调用进程是安装目录下的 `iLockAgent.exe`，再把授权和设备凭据发给服务端校验；通过后停止 iLock 进程、清理所有 Windows 账户的客户端数据/快捷方式/HKCU 项，并启动 Inno 卸载器删除程序、服务、ARP 与公共快捷方式。
- **按用户安装**：没有系统服务可用，由代理把自身复制到临时目录并以 `--uninstall-cleanup` 启动，在当前用户权限下删除该账户的程序、数据、快捷方式和 HKCU 项。
- 管理员发起的卸载不需要学生锁屏密码；设备上的本地卸载仍保留原来的密码校验。服务器会记录「已发送远程卸载指令」，设备离线时记录「学生机已卸载」。执行失败时设备会回传 `ack`，通知中心显示「指令失败」并保留设备在线。
- 该能力随本次新版学生端一起交付；旧版客户端会被服务器拒绝并提示“客户端不支持远程卸载，请先更新学生端”，需要重新运行新安装器。

## 配置与数据

- 所有数据都在 `server/data/`：`ilock.db` 与 `initial_admin.txt`。迁移服务器时复制整个 `server` 目录即可连同数据一起带走。
- 「系统设置 → 用户数据」导出的是 JSON 全量备份（`format: "ilock-admin-config"`，当前 `version: 2`）：管理员账号（用户名、密码哈希、头像）、学生解锁密码哈希、全部学生机记录（名称、主机名、IP、本机 IP、machineId、设备密钥哈希、禁用/锁定覆盖状态、首次/最后在线时间等）、锁屏计划（含 ID、设备绑定与时间戳）、消息与逐设备投递状态、通知历史、网站警报规则、系统设置和全局壁纸（base64 内嵌）。登录会话不导出；导入后当前操作会话保留，其他管理员会话失效，在线学生机全部断开后按导入记录重连（导入后显示为离线，直到学生机重新连上）。旧版 `version: 1` 的部分配置文件仍可导入。文件包含登录/设备密钥哈希，请妥善保管。
- 主要设置（在「系统设置」中修改）：
  - 时区（锁屏计划按此时区计算，默认 `Asia/Shanghai`）
  - 学生密码解锁时长（分钟，默认 15）
  - 解锁密码只允许 4~64 位 ASCII 数字（服务端 `PUT /api/unlock-password` 严格校验，旧的非数字密码无法再通过校验）
  - 离线判定时间（秒，默认 25，可设 20~7200；不得短于学生端心跳口径，否则会把正常在线的学生机误判为离线）
  - 离线提醒延迟（秒，默认 30，可设 0~3600；短于该时间的断线重连不产生通知，同一轮反复掉线只提醒一次）
  - 实时画面刷新间隔（毫秒，默认 1500）、缩略图宽度（默认 480，最高 640）与 JPEG 质量（默认 42，最高 50）；学生端还会强制把每帧缩放到高度不超过 500px 再发送
  - 学生端连接地址（留空自动选择服务端的主局域网地址）
- 学生端数据目录：`%APPDATA%\iLockClient\`（`state.json`、`prefs.json`、`policy.json`、`device.json`、`client.log`、`wallpapers/`，以及按需 Electron UI 的 Chromium 缓存）。`state.json` 里的 `lastScheduleCache` 保存离线计划、`messageCache` 保存最近 50 条老师消息，`offlineUnlock` 保存服务端下发的离线校验器（DPAPI 加密，只有成功连接服务器并收到配置后才会写入）；`policy.json` 缓存最近一次服务端下发的全局壁纸/个性化策略，供离线启动时回退使用；`wallpapers/global-<version>.*` 是下载后的全局壁纸。
- 全局壁纸文件保存在服务端 `server/data/global-wallpaper.*`，公开下载地址为 `/api/global-wallpaper`；管理员在「系统设置 → 锁屏与个性化」上传/移除。

## 设计说明

### 最小客户端架构

- **唯一常驻进程**：`iLockAgent.exe`（`client/agent/`，C++17、无可见窗口、静态链接运行库）负责托盘、WebSocket 连接与重连、离线计划计算、锁屏状态、预置配置/偏好同步、屏幕采集、解锁请求、远程关机/重启和界面进程生命周期。它只依赖 Windows 系统 DLL，不再依赖 Electron 或 Node。
- **按需 Electron**：`iLockClient.exe` 就是 Electron 壳，但只在锁屏、设置窗口或老师消息弹窗需要时由代理启动。UI 项目没有 WebSocket/服务端连接代码；连接状态、锁屏状态、偏好、消息等都通过命名管道 `\\.\pipe\iLockAgentUI` 的逐行 JSON 快照和 RPC 获得。解锁后锁屏窗口被销毁，没有其他窗口时 Electron 主进程立即退出；代理也有 3 秒兜底退出与 1 秒强制终止。锁屏期间如果 UI 崩溃/断管，代理会重新拉起 UI。锁屏期间任务栏由代理用 `ShowWindow` 隐藏 `Shell_TrayWnd`，并让当前会话的 `explorer.exe` 退出（移除开始菜单、操作中心等触摸手势仍可触发的系统壳层），每秒复查一次；解锁、代理退出或锁屏界面 30 秒内不可用时恢复任务栏并重新启动 `explorer.exe`。代理锁定时会另起 `iLockLauncher.exe --taskbar-guard`；代理自身崩溃或被结束时，它结束残留的锁屏 UI、恢复任务栏并启动 `explorer.exe`。
- **托盘**：右键菜单包含打开设置、锁屏置顶、保持焦点和退出；「退出 iLock」不再直接退出，而是让 Electron 弹出锁屏密码确认窗口：在线时代理把密码经 `action:authorize` 发给服务端校验并记录 `client_exit` 通知后才退出，离线时改用 `state.json` 中 DPAPI 保护的离线校验器校验（锁屏状态下也可用正确密码退出）。第二个 `iLockAgent.exe`（例如开始菜单快捷方式）不会启动新实例，而是通知现有实例打开设置。Windows 启动项指向 `iLockAgent.exe`，不再在登录时启动 Electron。
- **构建与打包**：`client/agent/build.ps1` 生成 `iLockAgent.exe`；`client/scripts/pack.js` 每次打包都会重新编译代理，并把 `iLockAgent.exe` 与 `iLockClient.exe` 一起放进安装包根目录，再从同一份 payload 生成 Inno Setup 单文件安装器 `iLockSetup.exe`，同时发布 zip 与安装器。安装器会停止/替换两个进程并清理旧版启动项和卸载项；支持 Authenticode 签名（见「构建学生端安装包」）。
- **身份与网络地址**：服务端首次登记时为每台学生机生成唯一 `deviceId` 和 `deviceSecret`（保存在 `state.json`），另在 `device.json` 中保存稳定的 `machineId`。**IP 不是身份的一部分**：学生机 IP 变化后重连仍按 `deviceId`/`deviceSecret` 识别为同一台设备，只更新 IP 字段；凭据失效时服务端按 `machineId` 复用原记录并轮换密钥。代理在 `hello` 中上报所有活动适配器的本机 IPv4（`ips`），网络接口变化时再发送 `ips` 更新；服务端存库并在设备属性中显示“本机 IP”。`bootstrap.json`/`state.json` 支持有序的 `serverUrls` 列表；没有可用地址或断线时，代理还会向局域网广播发现请求（UDP 47800），用 `/api/health` 返回的服务器实例 ID 校验后自动更新地址，因此同一服务端换 IP 后无需重装。多个地址应指向同一台服务端，新增/移除同一服务端的地址不会清除设备凭据，切换到完全不同的地址集合才会重新登记。
- **包与 UI 通信**：`iLockClient.exe` 始终通过固定管道连接；初次连接发送 `ui-hello`，代理按 `info → conn → lock → config → prefs → messages → toasts` 顺序发送快照，再发送排队的 `open lock / settings / message / exit-confirm` 命令。UI 的 `prefs.set` 会写回代理，托盘开关与设置窗口共享同一份状态；设置窗口的「连接」页通过 `connection.set-server` 更新代理的服务器地址列表并立即重连。退出确认窗口会把 `confirm` 状态并入 `windows` 报告，确保确认期间 UI 不会被误判为“无窗口”而退出。
- **离线与重连**：学生端离线时使用 `lastScheduleCache` 继续按时锁屏，并使用 `messageCache` 展示最近的老师消息；已纳管的设备只有在本机缓存了服务端下发的 `offlineUnlock` 后，才能离线用当前解锁密码完成解锁、设置页连接校验、托盘退出和本地卸载。服务端为每台设备记录消息投递队列，离线（或发送后未确认）的消息在重连 `welcome` 之后立即补发。代理注册网络接口变化通知，网络恢复时跳过重连退避立即连接，并同步上报最新的本机 IP 列表；应答服务端 ping 的 heartbeat 会携带离线校验器的 salt，与服务端当前解锁密码不一致时重新推送 `config` 刷新该缓存；`welcome/config` 中的最新计划与策略随即生效。
- **系统 Toast 捕获**：旧版常驻 Electron 里的「读取 Windows 通知数据库展示系统 Toast」没有搬进 C++ 代理，而是留在按需启动的 Electron UI 进程：每次锁屏/设置窗口启动时只读打开 `wpndatabase.db`（必要时读取 db/WAL/SHM 的私有快照），把当前通知中心里仍有效的 Toast 展示在锁屏上，并每 5 秒轮询；代理无需运行该后台能力。旧版 Electron 的「浏览器历史 / DNS 缓存 / 前台窗口网站警报」仍**未迁移**，网页警报服务端规则与接口保留。详见「已知限制」。

### 界面设计

- 管理面板、登录页与学生端（设置、老师消息弹窗、锁屏解锁）的按钮、文本输入框、选择框、对话框、菜单、过滤器芯片、开关、复选框、单选按钮、滑块、卡片和进度指示均使用本地打包的 **@material/web 2.5.0** 组件。统计卡、设备卡、空状态、表格/说明面板、设置分区和登录卡都是 `md-*-card`，项目 CSS 只负责布局；管理面板内不再使用浏览器原生日期/时间/下拉等表单控件。
- 管理面板支持 **跟随系统 / 浅色 / 深色** 三种主题：右上角按钮可一键切换，系统设置中也可选择；偏好保存在浏览器 `localStorage`。`compose-m3e.css` 以 `:root[data-theme]` 显式覆盖完整 light/dark 色板与 elevation，因此可与系统主题独立。
- 计划编辑的时间选择使用自研 **`m3e-time-picker`**（`server/web/m3e-time-picker.js`）：Material 3 dial time picker 的 24 小时双环小时盘 + 分钟盘，支持点击/拖动、小时分钟切换和键盘操作，由 `md-dialog`、`md-text-button` 与 M3E tokens 组成；不再调用浏览器自带的 `<input type="time">`。
- 配色、圆角、字体与动效改为官方 Material 3 值：`tools/m3e/compose-m3e.css` 从 Jetpack Compose Material3 移植了 baseline light/dark `ColorScheme`、`ShapeTokens`（4/8/12/16/20/28/32/48/full）、15 个 baseline + 15 个 Emphasized 字阶，以及 `MotionScheme.expressive()` 的弹簧曲线（由冻结的 stiffness/damping 参数采样成 CSS `linear()`）。所以界面整体从自定义紫/青调色板回到官方 M3 baseline 角色，强调层次由 Emphasized 字阶和容器色承担。
- Material Web 与 Compose M3E 样式以离线文件形式 vendored 到 `server/web/vendor/` 和 `client/src/renderer/vendor/`，运行时不访问 CDN。更新时在 `tools/m3e/` 下执行 `npm install && npm run build`；详见 `tools/m3e/README.md`。
- 锁屏按 LineageOS 22.2（Android 15）的 `SplitShadeKeyguardBlueprint` / `KeyguardStatusView` 实现：50% 竖向 guideline 左时钟右通知；双行大时钟在左半屏水平/垂直居中，日期靠左上（`ClockSection` 的 wrap_content + 上下约束行为）；没有通知且没有媒体时大时钟按 `KeyguardClockInteractor` 的 `clockShouldBeCentered` 规则居中到全屏。右侧栏以 `flex-basis` + 淡入淡出在单栏/双栏间过渡；播放卡片固定在右栏顶部，可点叉号隐藏当前卡片（同曲目不再出现；换曲或会话结束后恢复），隐藏最后一张时右栏自动收起。通知卡是 28dp 圆角 Material You `surfaceContainerHigh` **不透明**表面，无边框、无毛玻璃、无栏目标题、无分组标题；支持像 SystemUI 一样左右滑动移除，点击卡片（右侧有展开箭头）平滑展开/收起最多三行的正文；窄屏（及竖屏）堆叠为单列并可滚动。状态栏天气、音量、Wi-Fi、设置作为一组停在右上或右下；音量卡片按 `media_output_dialog.xml` / `media_output_list_item_advanced.xml` 还原（472dp、28dp 圆角、72dp 封面、64dp 设备行、30dp 选中行圆角、64dp 图标区、音量百分比拖动提示）。打开时来源胶囊/图标先隐藏（`volume-source-hidden`），其幽灵从原位沿与卡片相同的 bounds 飞出；卡片表面与内容作为一个整体缩放，不再先显示空卡片再让内容单独淡入。500ms `cubic-bezier(.2,0,0,1)` 来自 `DialogTransitionAnimator` 的 emphasized 曲线；卡片与来源幽灵两种表面在完整 500ms 内线性叠化，来源标签打开 90ms 退场、关闭时延后 200ms 用 183ms `(0,0,.6,1)` 淡入，因此窗口不会缩到底后才突然换成胶囊颜色。存在 SMTC 会话时，`applyCardPalette()` 用封面 `artSeed` 通过 Monet 生成卡片配色；无媒体或封面时回落到当前壁纸 Monet。设备行色条从 64px 图标区右侧开始，音量图标和百分比始终可见。状态来自与 SMTC 助手同一个 PowerShell 进程的 Core Audio 快照。
- 解锁界面复刻 Android 15 bouncer：没有 SystemUI 里不存在的标题、锁图标、提示文案或返回箭头。6 个 30dp 空心 PIN 位；输入数字时使用 AOSP 完整的 6 个 `pin_dot_shape_*_avd`（含 AVD 原生 clover / silhouette 双层的凹形路径中间帧，67ms 停留 + 283ms morph 至实心点）；退格使用 `pin_dot_delete_avd`（满圆收缩的同时空心环放大并淡入，动画结束帧本身即空心环，不再换一次节点，因此不会闪空环）。键盘按 `NumPadAnimator` 从整圆（圆角半径 1/2）按压缩成圆角方块（半径 1/4），颜色从 surfaceContainerHigh 过渡到 primaryFixed/onPrimaryFixed，松开 417ms 回弹。密码总长最多 64 位，超过 6 位时 PIN 点横向滚动。锁屏与 bouncer 之间使用 300ms 交叉淡出/淡入，bouncer 内容从 12px 下方轻微缩放滑入；出错时只显示消息区。
- PIN 位下方是隐藏的原生密码输入框与物理键盘输入；管理员设置的 4~64 位纯数字密码可输入，按 Enter 提交，服务端与输入框都会过滤非数字字符。原来的 `keyguard_eca` 紧急呼叫按钮位置改成「请求解锁」（tertiaryFixed 圆角胶囊）；服务端事件类型为 `unlock_request`，通知中心可直接「允许解锁」。密码页右下角的「安全键盘」开关会把 3×4 键盘以 240ms 动画缩到 30% 并移动到屏幕底部居中，10 个数字随机重排（删除与确认键位置固定），其他内容布局不动；关闭后恢复标准键盘。按 Enter 打开 bouncer，Esc 或点击遮罩关闭；版本不再在 bouncer 顶部放置自造标题/图标。
- 莫奈取色：学生端始终使用与壁纸联动的莫奈取色（不再提供固定强调色选项）。内置图片壁纸随 `src/renderer/wallpapers/` 打包，`presets.js` 中带有从图片提取的 `seed`（可用 `tools/wallpaper/` 下的母版重新提取），自定义图片由按需启动的 Electron UI 进程给出种子色，再由官方 `@material/material-color-utilities` 的 `SchemeTonalSpot` 生成明暗两套 Material You 色板（`tools/m3e/monet.js` 与 `monet-node.cjs`）。自定义图片在该 UI 进程通过 `nativeImage` 缩放到 128px 后用 `QuantizerCelebi + Score` 提取种子，不依赖网络。被选中的色板会注入锁屏 Bouncer、通知表面、时间/状态强调色，以及设置内的实时预览。更换壁纸时自动刷新整套配色。
- 学生端设置的实时预览同步展示新的双行时钟、分栏/居中规则、通知卡、课堂小组件、天气与状态栏停靠位置；时钟秒数、12/24 小时制、小组件开关仍完全受设置控制。学生端不再提供毛玻璃强度：锁屏通知、锁屏小组件与其实时预览全部使用 AOSP 的不透明表面（旧版本保存的 `glass` 值会被忽略/保留但不再生效）。学生不能选择固定主色：主题色固定使用默认的莫奈取色（随壁纸自动重算），只保留明暗主题选择。
- **图标**：管理面板、锁屏、学生端设置与老师消息弹窗的图标统一改为离线打包的 **Material Symbols Rounded**（可变图标字体，`tools/m3e/compose-m3e.css` 的 `.mi` / `.mi-*`）。锁屏状态栏使用 LineageOS 22.2 的真实状态栏图标：WiFi 采用 `core/res/res/drawable/ic_wifi_signal_1..4.xml` 的四级扇形矢量，以太网采用 `stat_sys_ethernet_fully.xml`；信号来自 Windows 连接配置（1~5 格映射到四级），无 Internet 时隐藏图标，不再显示绿点，也不显示左上角运营商/学校文字。界面中不再保留手绘的 Feather 风格 SVG。天气图标来自 [WeatherMaster](https://github.com/PranshulGG/WeatherMaster) 的 `weather_*.xml`，由 `tools/weather-icons/convert.py` 转为 `client/src/renderer/weather/*.svg`（GPL-3.0，许可证与来源见该目录 `NOTICE.txt` / `LICENSE-WeatherMaster.txt`）。图标子集当前包含 34 个字形，全部在 `tools/m3e/fonts/material-symbols-rounded.woff2` 中离线提供；构建脚本会把该 32 KB 字体以 `data:` URL 内嵌进生成的 `compose-m3e.css`，因此即使单独的字库请求丢失，图标也不会退化成方框。学生端渲染页面的 CSP 已显式允许 `font-src 'self' data:`。
- **字体**：整套界面改用 Android / Pixel 字体栈，全部离线内嵌：Roboto（正文，Apache-2.0）、Noto Sans SC（中文，101 个 `unicode-range` 分片，SIL OFL）、Roboto Mono（IP/时间等等宽值，SIL OFL）、Google Sans Flex（品牌标题与展示字，可变轴 `opsz` / `wght` / `ROND`，SIL OFL）。中文不再回落到 Windows 的 Microsoft YaHei 等本机字体（仅在缺少对应分片时作为最后兜底）。
- **锁屏大时钟**：使用 Pixel 的 Google Sans Flex，`font-variation-settings: "ROND" 100`（最大圆角）、字重 500，并让 `opsz` 随字号自动变化；学生端设置预览使用同一字体设置。
- **应用图标**：重新设计为 Google 自家产品风格——Google Blue 渐变圆角方形、白色 Material 实心锁与四色 Google 锁孔；母版在 `tools/icons/icon.svg`，生成脚本为 `tools/make_icon.py`（需要 `pillow` 与 `resvg-py`），会同时更新 `tools/icons/`、学生端渲染进程与服务器静态目录，并供 `pack.js` 嵌入可执行文件。
- **首次使用向导**：`server/web/welcome-art.js` 内嵌 iLock 原创矢量插画：教师控制台上的大锁标志通过虚线连接三台已锁定的学生屏幕，配合时钟、绿植和书本点出课堂场景；颜色全部引用当前主题的 Material 3 color roles，亮暗主题自动适配。`welcome-root` 的页面结构、标题/胶囊、双层正弦波、分页滑动、随 `page % 3` 形变的底栏 FAB 以及 `page * 360°` 旋转/反向旋转图标都按 PixelMusic 的 Compose `SetupScreen` 和 `SetupBottomBar` 硬写 CSS 还原。第二屏对照 PixelMusic 的「Do you have a backup?」页做成「导入用户数据」：图标拼贴、主按钮选择文件并导入、`没有旧数据，从零开始` 跳过；导入成功后直接跳到完成页。首次登录后自动打开，右上角关闭或最后一步完成后写入 `localStorage["ilock.welcomeDone"]`，之后可从用户菜单「使用向导」重看。

### 锁定状态机

1. **手动优先**：管理员或学生密码触发的 `manual lock` / `manual unlock` 优先于计划。
2. `manual lock` 未设到期时间时一直生效；设了到期时间则到期自动解除。
3. `manual unlock`（管理员解锁）带到期时间时，到期后按计划重新计算；不带到期时间时，
   一直保持解锁，**直到下一个计划锁定窗口开始**。这样的设计避免管理员在计划时段内解锁后
   一秒又被重新锁上。
4. 学生用密码解锁等价于一次有时长（管理员配置，默认 15 分钟）的手动解锁，并会记录
   `password_unlock` 事件通知管理员。
5. 学生端在断网时会用本地缓存的上次计划继续计算（与服务端规则一致，且只缓存适用于本机或未绑定设备的计划），并按 `nextChangeAt` 设置边界定时器；因此即使服务器关机或被带走，学生机也会在计划时间点按时锁屏，重连后再同步状态。
6. 服务端每 1.5 秒重新评估所有设备，状态变化即向客户端推送 `lock` 消息；客户端每 5 秒本地刷新（另加上述边界定时器提高精度）。
7. 客户端会在锁定状态变化及连接后上报自己的锁定状态；服务端持续比对最近一次上报与期望状态，超过宽限期仍不一致时产生 `lock_tamper` 高危事件（即使客户端在那之后不再上报）。注意：这只是尽力而为的检测，无法阻止学生通过任务管理器结束进程。

### 解锁申请与管理员提醒

- 锁屏的「请求解锁」先打开理由面板：4 个预设（对下答案 / 回个消息 / 放个课件 / 还没下课）会填入可编辑的文本框，也允许留空直接发送。代理把理由随 `unlock:request` 转发给服务端。
- 服务端把申请保存为高优先级 `unlock_request` 事件，`data` 中带 `requestId / reason / deviceName / status`（`pending / allowed / denied / expired`）。管理面板通过 `GET /api/unlock-requests` 和 WebSocket 的 `event_updated` 保持待审批列表，`POST /api/unlock-requests/{eventId}` 以 `allow` 或 `deny` 审批；允许时复用正常的解锁指令与审计，拒绝时向学生端下发决定并在锁屏提示。
- 申请只在发起时的那段锁定中有效：设备随后解锁（计划时段结束、学生用密码解锁、管理员手动解锁、意外解锁等）时，服务端会把仍为 `pending` 的申请标为 `expired` 并通过 `event_updated` 推送；常驻 snackbar、浏览器桌面通知与审批按钮随之消失，事件记录中显示「已过期」。管理员若在过期瞬间点击审批，接口返回 409「该申请已过期」。
- 管理员面板在 `#unlock-request-root` 渲染常驻 snackbar（允许 / 拒绝 / 查看详情），不随页面切换消失；若此时打开了设置等模态框，snackbar 会被移入该模态框的 top layer 内容槽，确保可见且按钮可点。除实时事件推送外，面板还会根据设备解锁更新立即剔除对应请求，并在有请求时每 4 秒回退查询一次待审批列表；被旧快照覆盖的过期请求不会重新出现。
- 管理员焦点不在面板（页面隐藏或窗口失焦）时，可用浏览器 Notification API 在 Windows 弹出系统通知；命令栏的显示器图标用于开启/关闭，权限与开关状态保存在浏览器内。点击通知会回到面板并打开申请详情。

### 退出与卸载保护

- 托盘「退出 iLock」始终可点（包括锁定状态）。已纳管设备会通过 `open target=exit-confirm` 让 Electron 打开独立的密码确认窗口；从未连接过服务器的设备尚未纳管，可直接退出。
- 在线时，窗口通过 `security.confirm` RPC 把 `action:authorize {action:"exit", password}` 转发给服务端；服务端用与学生解锁相同、按设备计数的密码校验和限速规则，**密码正确时也会**写入 `client_exit`（warning，`notify=true`）事件，然后代理才在约 350ms 后退出。
- 离线时，代理改用 `state.json` 中受 DPAPI 保护的 `offlineUnlock` 校验当前解锁密码，通过后直接退出，不产生 `client_exit` 事件；没有该缓存的已纳管设备会被拒绝。
- 「设置 → 应用」的卸载项由 Inno 卸载器提供。卸载器在删除文件前运行安装时写入的 `uninstall.ps1 -GateOnly`：它先显示一个置顶的 WPF 密码窗口（Windows PowerShell 5.1 兼容）。在线时用 `state.json` 中的 `deviceId`/`deviceSecret` 调用 `POST /api/client/action`（`action:"uninstall"`），密码正确时服务端写入 `client_uninstall`（danger，`notify=true`）事件；服务器不可达时，脚本改用本机缓存的 `offlineUnlock` 校验当前解锁密码，通过后继续卸载但不产生服务端通知。取消、校验失败或没有可用离线校验器时会中止卸载。通过后卸载器停止两个 iLock 进程、停止卸载服务，删除快捷方式、开机启动项、卸载项、安装目录以及 `%APPDATA%\iLockClient` / `%LOCALAPPDATA%\iLockClient`。旧脚本安装的客户端仍运行同一脚本的完整卸载模式。
- 管理端远程卸载走另一条授权路径：服务器通过设备 WebSocket 下发一次性随机令牌，把设备标记为预期离线；按机器安装时 `iLockService` 先校验调用方镜像，再通过 `POST /api/client/uninstall/authorize` 校验令牌和设备凭据。只有通过校验后，SYSTEM 权限的卸载器才会跳过密码窗口并执行卸载；普通用户直接运行卸载器仍会看到密码窗口。按用户安装则由代理启动的临时清理器完成，不经过系统服务。
- 在线密码校验通过服务端 `Runtime.authorize_device_action()`（退出与设置页通道）和 `POST /api/client/action`（卸载器）进行；密码错误、设备被禁用或凭据无效时，服务端不会产生“已退出/已卸载”的通知，也不会退回离线校验。离线时，托盘退出、设置页连接校验和本地卸载使用同一份 DPAPI 保护的 `offlineUnlock` 在本地校验，不产生服务端通知；没有该缓存的已纳管设备无法完成离线退出/卸载。管理面板的 `client_exit` / `client_uninstall` 实时 toast、未读角标、通知中心记录和页面失焦/隐藏时的浏览器桌面通知只对在线成功事件产生。

### 用户数据备份与迁移

- `GET /api/config/export` 返回 `format="ilock-admin-config"`、`version=2` 的全量 JSON：`admins`（用户名/密码哈希/头像）、`settings`（含服务器实例 ID、`unlockPasswordHash`、登录有效期与上传限制）、`devices`（IP、本机 IP、machineId、设备密钥哈希、禁用与覆盖状态等）、`schedules`（保留 ID、设备绑定与时间）、`messages`、`messageDeliveries`、`events`、`blocklist` 和 `globalWallpaper`（名称/MIME/base64）；`counts` 汇总各类数量。学生机在线状态、上报状态和登录会话不入库/不导出，导入后在线状态从离线重新开始；通知历史与消息历史完整保留。
- `POST /api/config/import` 先完整校验每个字段和引用（时区、时间、范围、域名规则、壁纸魔数/大小、密码哈希格式、设备密钥哈希格式、投递记录引用等），任何字段无效都不会写入；SQLite 事务内一次性替换设置、计划、设备、消息/投递、通知和管理员账号。导入后保留当前管理员的行 ID 与会话，但账号资料/密码切换为文件中的主账号（优先按当前用户名匹配，否则取文件中的第一个账号）；其他管理员会话被清理并断开。所有学生机连接会断开，导入后的设备记录等待学生机重连；用导入的 `secret_hash`/`machineId` 可继续识别原学生机，无需重新登记。旧版 `version=1` 文件仍按原逻辑只更新设置/计划/网站警报/壁纸并在在线学生机上重推配置。
- 管理面板的「系统设置 → 用户数据」和首次使用向导的「导入用户数据」页都使用同一套导出/导入逻辑：导出为浏览器下载（含敏感凭据提示），导入前弹出确认并展示文件包含的管理员账号、学生机、计划、消息和通知数量。向导页导入成功后直接跳到完成页（对应 PixelMusic 备份恢复页的行为）。
- **换电脑的地址问题**：全量备份也保存服务器实例 ID，新电脑导入后实例 ID 保持不变；装有带自动发现版本的学生端即使旧地址失效，也能通过局域网发现找到新地址并沿用原设备凭据重连。导入不含 `serverId` 的旧备份、或网络禁止 UDP 广播时，仍需要在学生端设置里改为新地址。地址不变时直接重连。

### 实时画面（不是 VNC）

- 管理面板只在**监控页可见且管理员订阅**时才向学生端发送 `screen:start`；
  取消订阅、关闭页面或隐藏标签页都会发送 `screen:stop`。
- 原生代理用 GDI 抓取主屏缩略图并用 GDI+ 编码为 JPEG，通过 WebSocket 传给服务端；
  服务端只转发给正在订阅该设备的浏览器连接。当前首版只采集主显示器。
- 这样设计是把 WebSocket 通道当传输层，画面渲染和管理都在管理员浏览器里完成，
  学生端不提供任何可被学生直接利用的远程控制通道。

### 系统通知捕获（Electron UI 进程）

`iLockAgent.exe` 不承担通知数据库读取；它在打开锁屏或设置窗口时按需启动的
`iLockClient.exe` 会在启动时读取当前用户的 Windows 通知中心：

- 只读打开 `%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db`，
  `Notification` 与 `NotificationHandler` 联查，取 `Type='toast'` 且尚未过期、最近 7 天内的记录；
  仅保留 handler 在 `HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings`
  中已注册的通知，避免把 WNS 写入但 Windows 通知中心不展示的孤立记录当成系统通知；
- 解析 Toast XML 的标题/正文/来源应用，按到达时间倒序展示在锁屏「系统通知」卡片区域，
  新通知直接进入锁屏堆栈，不再弹出顶部提示；
- 每 5 秒刷新一次；若 WpnService 拒绝共享连接，则复制 db/WAL/SHM 到临时目录读取私有快照；
- 读取始终使用只读连接，不会直接改写通知数据库；
- 在锁屏上划掉系统通知时，通过 `ToastNotificationManager.History.Remove(tag, group, appId)` 请求 Windows 把对应通知从通知中心移除（`tag`、`group`、`appId` 来自通知记录）。通知缺少 `tag` 或 Windows 拒绝删除时，把通知 ID 写入 `%APPDATA%\iLockClient\toast-hidden.json` 持久隐藏；等 Windows 真正移除该通知后再自动清理隐藏记录。

学生端设置中「最近系统通知」也读取同一份列表。

### 后台网站监测（网站警报）

`iLockAgent.exe` 每 10 秒在后台执行一次网站监测，全部在本地完成、只读，不修改 hosts / 防火墙 / DNS，不拦截访问，也不在学生端显示任何监测界面。来源：

- Chromium 系浏览器（Edge / Chrome / Chromium / Brave / 360 / QQ 浏览器等）各用户配置目录的 `History` 数据库（`urls` 表，只读打开）；
- Firefox 的 `places.sqlite`（`moz_places` 表）；
- Windows DNS 客户端缓存（`Get-DnsClientCache`，可发现无痕窗口等未写入历史记录的域名）；
- 当前前台窗口标题中出现的域名。

命中服务端下发的域名规则后，代理通过 WebSocket 发送 `web:report`（包含 `host`、`url`、`title`、`source`、`pattern`、`ts`），服务端按「设备 + 域名 + 来源」10 分钟内去重并生成 `web_alert` 通知。代理侧对同一域名也做 30 分钟节流，避免持续打开的页面反复上报；仅在已连接服务器且服务端开启「网站监测」并配置了规则时扫描。扫描在独立线程执行，不阻塞托盘和锁屏；记录停留在本地，不上报未命中的浏览历史。

`toasts` 快照/RPC 仍保留在协议中，但 Electron 侧已改用本地通知数据库读取。

### 锁屏界面与防作弊边界

- 锁屏是一个尺寸严格等于主显示器 `bounds` 的无边框 Electron 窗口（不是 Windows 原生全屏），
  默认**不置顶**（可在设置中开启「锁定界面置顶」），这样 ClassIsland 等本身置顶的软件仍能浮在锁屏上方。
- 锁定期间由原生代理隐藏 Windows 任务栏（`Shell_TrayWnd` 与各显示器的 `Shell_SecondaryTrayWnd`），
  解锁或代理退出时恢复；因此非置顶锁屏也能盖住任务栏，打开设置窗口时任务栏同样保持隐藏。
  代理会记住自己隐藏过的任务栏窗口，启动时也会修复上一次崩溃遗留的隐藏状态。
- 从后台弹出时为了绕过 Windows 前台锁定限制，会短暂设为 topmost，700ms 后恢复用户偏好，
  并重新把窗口贴合到主显示器 `bounds`。
- 锁定期间会用 `globalShortcut` 尽力吞掉 `Alt+F4`、`Alt+Tab`、`Win+D`、`F11` 等快捷键，
  并阻止页面导航/刷新；`Escape` 保留给快捷键关闭 bouncer/焦点操作。但这**不是**安全边界：学生仍可通过任务管理器结束进程。
  若需要更强的管控，请在 Windows 侧配合组策略/AppLocker 或把学生端注册为系统服务。
- 设置窗口在锁定状态下也允许打开（锁屏右上角设置按钮、系统托盘或开始菜单快捷方式）；窗口会浮在锁屏上方，关闭后回到锁屏。应用启动与快捷关机/重启在锁定状态下仍不可用。
- **应急退出（维护者）**：在锁屏正常界面（未打开解锁弹层）依次快速点击**左上角两次、再左下角两次**（相邻两次 ≤1.7 秒、整套 ≤5 秒），会立即解除本次锁定；服务端会记录一条「学生机意外退出锁定」事件并提醒管理员（管理员看到的是“意外退出”，不是密码解锁）。界面不提供任何提示、文案或入口，此行为只写在本维护文档中。

### 学生端设置

- **外观**：5 个内置图片壁纸（来自 `tools/wallpaper/`，`main.webp` 为默认）+ 自定义图片
  （本地文件会被复制到数据目录，离线可用）、主题（跟随壁纸/深色/浅色）、固定莫奈取色、
  壁纸虚化与压暗（通知/小组件表面不再有毛玻璃强度设置）。修改壁纸、主题、虚化/压暗和自定义
  图片地址后，预览与已打开的锁屏会立即刷新；自定义图片地址在输入停顿约 600ms 后自动应用。
- **管理员策略**：服务端可下发全局壁纸，学生端锁屏强制使用（学生自己的壁纸选择仍保留在本地，
  移除全局壁纸后恢复）；「锁定学生个性化功能」开启后，外观与锁屏组件控件变为只读，主进程也会
  拒绝这些字段的写入，但置顶/焦点等行为设置仍可调整。
- **锁屏组件**：大时钟、日期、锁定原因、锁定计划卡片、老师消息卡片、
  系统通知卡片、天气均可开关；天气城市用 Open-Meteo 搜索并返回候选列表后选择（默认株洲）；24 小时制、显示秒数、自定义短句。
- **状态栏与音量**：天气、音量、Wi-Fi、设置的状态栏图标整组停靠右上或右下；点击音量图标或媒体卡片「这台电脑」胶囊打开 LineageOS 音量卡片，拖动设备音量条调整 Windows 主输出。
- **锁屏行为**：置顶显示、尽量保持焦点、解锁状态、快捷关机/重启。
- **运行状态**：连接与设备信息、最近老师消息与系统通知。
- **连接**：可手动填写一个或多个服务器地址（每行一个，按顺序逐个尝试；例如直接启动打包目录、临时切换服务端）。每次进入「连接」页都必须先输入锁屏密码；在线时由服务端只读校验，离线时使用本机缓存的离线校验器校验（都不会解锁设备或产生事件）；离开该页后验证失效，未配置服务器地址时可直接设置。代理通过 `connection.set-server` 立即按新地址列表重连，并把 `serverUrl`/`serverUrls` 写入 `state.json`（安装目录有 `bootstrap.json` 时也会尽力同步）；正常安装由安装器通过自动发现获得地址，旧脚本则写入 `bootstrap.json`。设置窗口不再提供「应用」页。

## 测试

```powershell
# 服务端
cd server
.\.venv\Scripts\python.exe -m pytest

# 学生端渲染/共享逻辑
cd client
npm test

# C++ 原生代理（需要 LLVM-MinGW 或 MinGW 的 g++/windres 在 PATH）
cd agent
powershell -ExecutionPolicy Bypass -File build.ps1 -Tests
node tests/mock_ui.js
node tests/integration_test.js
node tests/unlock_verify_test.js
node tests/exit_confirm_test.js
node tests/server_config_test.js
node tests/multi_server_test.js
node tests/web_monitor_test.js

# 打包学生端（重新编译 agent + 卸载服务，生成 zip 与 Inno Setup 安装器，并发布到 server/static/downloads）
cd ..
npm run pack
# 如果 client/dist 正在运行导致目录被占用，换成仓库内的备用输出目录（build/ 已被 git 忽略）：
$env:ILOCK_PACK_OUT="D:\Dev\iLock\build\pack"; npm run pack

# 界面截图验证（需要 Edge + 一个运行中的服务端）
cd tools/ui
npm install
npm run shots            # 全部页面
npm run shots -- --only=lock,settings,admin,message,confirm

# 重新生成应用图标（开发时）
python -m pip install pillow resvg-py
python tools/make_icon.py
```

`tools/ui/ui-shots.mjs` 通过 `window.ILock` 的确定性 mock 渲染真实的锁屏、设置、老师消息、退出确认页面，并登录管理面板截图（含首次使用向导各页和用户数据页）；默认使用本机 Edge，可用 `EDGE_PATH` 指定浏览器，用 `ILOCK_URL` 指定服务端地址。默认浏览器上下文预设 `ilock.welcomeDone=1` 以保持其它管理页面无遮挡，随后通过头像菜单「使用向导」打开向导截图。输出在 `tools/ui/shots/`。

多学生机模拟（真实服务端子进程 + 按代理协议说话的模拟学生机）在仓库根目录运行：

```powershell
# 完整业务流（40 台，含篡改宽限期检查）
server\.venv\Scripts\python.exe tools\sim\loadtest.py --scenario full --devices 40 --tamper
# 规模/性能（300 台，全部实时画面 + 断线重连风暴）
server\.venv\Scripts\python.exe tools\sim\loadtest.py --scenario scale --devices 300
```

结果与结论见 [docs/load-test-report.md](docs/load-test-report.md)，工具说明见 [tools/sim/README.md](tools/sim/README.md)。

服务端测试覆盖：计划引擎（跨午夜、校验、边界）、锁状态（手动覆盖优先、解锁到下一次计划、
绑定设备、重叠窗口）、黑名单匹配、以及基于真实 uvicorn + WebSocket 的集成测试
（登记/重连、指令与状态上报、密码解锁与限速、网站上报去重、计划推送、消息、画面转发、
事件已读、安装/卸载脚本、退出与卸载密码校验及管理员通知、全量用户数据导出与跨服务器迁移（管理员凭据、学生机身份/重连、解锁密码哈希、消息与通知）、旧版 v1 配置导入兼容及无效文件的原子回滚、
篡改检测、实时画面重连恢复、跨重连解锁限速、设置原子更新、
设备绑定计划在客户端缓存中的过滤、多网卡本机 IP 上报与安装脚本地址列表等）。

- 右侧栏仅在「设备监控」中显示；切换到其它页面时侧栏自动隐藏。
- 系统设置弹窗顶部有 基础 / 锁屏与个性化 / 实时画面 / 用户数据 四个 tab；上传/移除全局壁纸是即时生效的独立操作，「锁定学生个性化功能」随「保存设置」提交。服务端会把全局壁纸与个性化策略随 `config`/`lock` 推送给学生端，并在每次锁屏/设置窗口启动时由 Electron 读取。

## OTA 更新（服务端自动切换/回滚、学生端静默更新）

服务端把静态站点上的 **Ed25519 签名清单**作为发布源，主源是 `http://123.56.69.24/iLock/manifest.json`，
备用源是 `https://xxtsoft.top/support/iLock/manifest.json`；新安装默认预填这两个地址和本项目公钥
（见 `server/ilock_server/config.py`）。主源服务器没有可用的备案域名，只能用裸 IP 提供访问，因此主源是 HTTP；清单签名与
包 SHA-256 仍会强制校验，所以能证明发布内容没有被改动。OTA 是**静默且默认启用**的：没有管理界面入口，
也没有任何面向管理员或学生的更新提示（升级安装时旧的 `ota_enabled=false` 会在启动
时自动迁移为启用）。服务端按检查间隔自动执行：

1. 从主源拉取清单（主源失败时尝试备用源），验签并按 `If-None-Match` 缓存；
2. 自动下载服务端/学生端包到 `data/updates`，逐段和整体校验 SHA-256；
3. 把服务端包安全解压到 `releases\<version>\app`，写 `data\update\apply.json`；
4. `iLockServerLauncher.exe`（注册为 `iLockServer` 服务）停止旧服务端进程，原子切换
   `active.json` 并启动新版本，轮询 `GET /api/health`；45 秒内未通过则切回上一版本，
   写入 `data\update\result.json`。同一版本自动切换失败后不会在每个检查周期重复尝试，
   除非发布新版本；
5. 学生端包通过 `GET /api/updates/client/<version>.zip` 在局域网分发。学生端 hello
   上报版本和 `clientUpdate: true`；服务端通过 WebSocket 发送
   `{type:"update", version, url, sha256, size, token}`；
6. `iLockAgent.exe` 在后台下载校验，等到**未锁定、没有设置/消息/退出确认窗口**时启动
   `iLockUpdater.exe`。更新器通过 `iLockService`（LocalSystem，校验服务器一次性 token）
   或用户级目录写入权限把 ZIP 解压到 `versions\<version>` 并切换 `active.json`，再启动新版本；
   新版本 90 秒内没有连回服务器则回滚上一版本。失败版本会被记住，不会自动重复安装。

更新包格式：

- 服务端包是 ZIP，根目录含 `release.json`（`version`、`kind:"server"`）、`ilock_server/`、`web/`；
  `server/scripts/pack.ps1` 同时生成 `server/dist/iLockServer-<version>.zip`（供 OTA）和
  `server/dist/iLockServerSetup.exe`（首次安装/兜底升级）。
- 学生端包是 `client/dist/iLockClient-win32-x64.zip`，根目录含 `release.json`、
  `iLockAgent.exe`、`iLockClient.exe` 等；其中也带稳定根目录工具（启动器、更新器、更新脚本）。
- 启动器/更新器/`iLockService.exe` 本身不通过 OTA 替换；它们由安装器更新。服务端共享
  便携 Python runtime，服务端依赖变化仍需重新运行安装器。

运维 API（仅管理员令牌调用，界面上没有入口）：

- `GET /api/ota/status` — 当前/可用版本、缓存、启动器状态和最近切换结果
- `PUT /api/ota/config` — 主清单地址 / 备用清单地址 / 通道 / 检查间隔 / 自动应用 / 发布公钥
- `POST /api/ota/check` — 立即拉取并验签
- `POST /api/ota/download` — `{"target":"server"|"client"}`，校验后写入 `data/updates`
- `POST /api/ota/stage` / `POST /api/ota/apply` — 手动暂存/切换服务端更新
- `GET /api/updates/client/<version>.zip` — 局域网下载已校验的学生端包
- `POST /api/client/update/authorize` — `iLockService` 校验学生端更新 token

### 无外网 / U 盘离线 OTA

主源和备用源都不可用（例如主源服务器维护、Netlify 额度用尽）时，仍可把已签名的发布目录带过去：

1. 在发布机执行 `tools\release\publish.ps1 -SkipEcs -PublishDir <U盘>\iLockUpdate`。
   清单里的 URL 仍指向 IP 源；离线包按文件名取文件，因此 U 盘更新不访问网络。
2. 把 U 盘插到管理端服务器上。服务端每 5 秒检查各盘符根目录的
   `<盘符>:\iLockUpdate\manifest.json`；发现新的签名清单后自动按原有流程验签、校验
   SHA-256、缓存并应用服务端包，同时缓存学生端包并通过局域网分发。
3. 更新完成后拔掉 U 盘即可。U 盘里只需 `manifest.json` 和同目录下的
   `server-*.zip`、`client-*.zip`（或分卷 `.partN`），布局与 `publish.ps1` 输出一致。
   无效签名、损坏文件或被篡改的分卷都会被拒绝。


### 已有服务端切换到 IP 源

0.2.4 之前的服务端仍把 Netlify 当主源；Netlify 额度用尽时它拉不到 0.2.4 的清单，
因此无法自己完成迁移。已有服务端任选一种方式切换一次，之后就能自动升级：

1. 运行新的 `server/dist/iLockServerSetup.exe` 覆盖安装（保留 `data`）。0.2.4 启动时把
   旧的 Netlify 默认地址迁到 IP 主源，并保留 Netlify 作为备用源。
2. 用管理员令牌调用一次 `PUT /api/ota/config`，只改主源地址：

   ```powershell
   $login = Invoke-RestMethod -Method Post http://<服务端>:8000/api/auth/login `
     -ContentType 'application/json' -Body '{"username":"admin","password":"<密码>"}'
   Invoke-RestMethod -Method Put http://<服务端>:8000/api/ota/config `
     -Headers @{ Authorization = "Bearer $($login.token)" } -ContentType 'application/json' `
     -Body '{"manifestUrl":"http://123.56.69.24/iLock/manifest.json"}'
   ```

   服务端下次检查（默认 10 分钟）会从 IP 源拉到 0.2.4 并自动升级；升级后备用源也会生效。
3. 按上一节做一次 U 盘离线包，插到服务端。旧版完成升级后同样会迁移到 IP 源。


### 发布一次更新

清单签名对象是去掉 `signature` 字段、按键排序的紧凑 JSON，前缀 `ilock-release-v1\n`，
Ed25519 签名 Base64 放在 `signature`。清单结构见 [docs/ota.md](docs/ota.md)。

1. 提升版本号：`server/ilock_server/__init__.py`、`client/package.json`（及
   `client/package-lock.json`）、`client/agent/agent_messages.h` 中的 `kAgentVersion`。
2. 构建两边的包：

   ```powershell
   cd client; npm run pack
   cd ..\server; powershell -ExecutionPolicy Bypass -File scripts\pack.ps1
   ```

3. 签名并发布到 IP 主源，同时把 Netlify 备用清单写到网站仓库目录：

   ```powershell
   powershell -ExecutionPolicy Bypass -File tools\release\publish.ps1
   ```

   默认会生成两份独立签名的清单：主清单的包 URL 指向 `http://123.56.69.24/iLock`，
   备用清单指向 `https://xxtsoft.top/support/iLock`，两边使用同一组包文件。
   主源通过 SSH 发布：先上传到站根目录的临时目录，在校验包文件与清单之后原子切换
   `manifest.json`，删除旧版分卷，并通过 HTTP 回读清单逐字节比对。脚本还会用服务端
   内置的生产公钥验证私钥，临时密钥生成的清单会被拒绝上传。

   需要的本机文件：

   - 发布私钥：`%USERPROFILE%\.ilock\release-private-key.pem`（也可放在
     `D:\release-private-key.pem`）；可用 `ILOCK_RELEASE_KEY` / `-PrivateKey` 覆盖。
   - ECS SSH 私钥：`D:\Misc\key.pem`；可用 `ILOCK_OTA_KEY` / `-EcsKey` 覆盖。

   主源由 `123.56.69.24` 的 nginx 提供，站点配置保存在 `tools/release/nginx-ota.conf`
   （部署到 `/etc/nginx/conf.d/ilock-ota.conf`，文件目录为 `/var/www/ilock-ota/iLock`）。

   备用清单、`server-<版本>.zip` 与 `client-<版本>.zip` 仍写入
   `D:\Dev\xxt85web\support\iLock`。GitHub 拒绝超过 100 MiB 的单文件，因此学生端 ZIP
   （当前约 148 MiB）会被自动拆成 `.part1`、`.part2` 等分卷；清单的 `parts` 字段和签名
   固定每个分卷的 SHA-256，服务端下载后逐段校验再拼接成完整 ZIP。

   想先验证签名与分卷流程而不发布到正式位置时，传 `-SkipEcs -PublishDir <临时目录>`
   配合 `-PrivateKey <临时密钥>` 和 `-BaseUrl`；临时密钥签出的清单不能发布到正式目录。

4. 在 `xxt85web` 仓库提交并 push `support/iLock/`，Netlify 额度恢复后备用源才会生效；
   主源在上一步已经即时生效。第一次使用前需生成一次签名密钥：

   ```powershell
   server\.venv\Scripts\python.exe tools\release\make_manifest.py keygen `
     --private-key "$env:USERPROFILE\.ilock\release-private-key.pem" `
     --public-key-out "$env:USERPROFILE\.ilock\release-public-key.txt"
   ```

   私钥只留在本机/CI，绝不提交到任何仓库或 Netlify。**不要直接把两个原始 ZIP 放进
   `support/iLock` 就 push**：没有更新 `manifest.json` 和签名，服务端不会接受；客户端
   ZIP 还会被 GitHub 的 100 MiB 限制拒绝。

> 旧版（0.1.0）服务端/学生端没有版本目录与稳定启动器，无法由 OTA 自己升级到本版本。
> 需要先运行一次新的 `iLockServerSetup.exe` / `iLockSetup.exe`，之后才能使用自动切换与静默更新。

## 已知限制

- 管理面板的 Windows 桌面通知使用浏览器 Notification API，需要管理面板保持打开，并运行在**安全上下文**（`http://127.0.0.1` / `http://localhost` 或 HTTPS）。通过 `http://局域网IP` 打开时浏览器不会授予通知权限，此时仍会在页面内显示常驻 snackbar；需要桌面通知时请给管理面板配置 HTTPS 反向代理，或直接在服务器本机用 localhost 打开。
- 学生端只支持 Windows 10/11 x64。当前 Electron 45（Chromium 156）仍可在 1507/1511 上运行，但 Chromium 从 161 起要求 Windows 10 1809（build 17763），后续 Electron 升级会随之失去支持；升级 Electron 前必须先把这些机器升到 1809 或更高版本。
- 网站警报为尽力而为：被其他程序独占的浏览器 `History`/`places.sqlite` 可能读取失败（下一轮会重试），只支持上述浏览器与 Windows；不检测非浏览器程序的网络访问，也不拦截。代理仅在连接服务器、服务端开启网站监测且配置了规则时扫描。
- 首版屏幕采集只覆盖主显示器；面向锁定/安全桌面或多显示器的采集尚未验证。
- 屏幕键盘按 LineageOS 22.2 LatinIME 的 dp/横竖屏比例实现，中文输入使用 pinyin-ime 的拼音引擎与 google 词典；不包含英文联想、表情和语音输入。它只在 iLock 自己的锁屏/设置窗口中生效，不替代系统级输入法。屏幕键盘的几何、颜色与图标来自 LineageOS LatinIME（Apache-2.0，见 `client/src/renderer/vendor/lineage-latinime.NOTICE`），拼音引擎与词典来自 pinyin-ime（MIT，见 `client/src/renderer/vendor/pinyin-ime.LICENSE`）。
- 打包后的 `iLockAgent.exe` 与 `iLockClient.exe` 必须在同一个版本目录；代理按相对路径启动 UI。稳定根目录只放 `iLockLauncher.exe`、`iLockUpdater.exe`、`iLockService.exe`、`bootstrap.json`、`active.json` 与 `versions\`。
- 自动发现会先直接探测当前部署的固定服务端地址 `10.0.68.207`，再使用 UDP 47800 的局域网广播；广播没有应答时，首次发现和网络变化后的发现会对本机活动的私有 IPv4 网段做有界单播探测（掩码不短于 `/20`，最多 4096 个地址）。跨 VLAN、客户端隔离或教师机防火墙未放行时仍可能失败，此时可用旧安装脚本预置地址，或在学生端设置里手动填写。同一网络存在多个 iLock 服务端且本机没有已记录的实例 ID 时，代理不会自动挑选。
- 远程卸载只对在线设备生效；旧版客户端（没有新的卸载服务/清理器）会收到服务器拒绝提示，需要重新安装新版学生端。按机器安装由 `iLockService` 清理所有账户的数据，按用户安装的临时清理器只清理当前 Windows 账户。
- 安装流程不再调用 PowerShell；卸载密码校验仍由 `uninstall.ps1 -GateOnly`（WPF + Windows PowerShell 5.1）完成。未配置代码签名证书的构建生成的 `iLockSetup.exe` 未做 Authenticode 签名，Windows SmartScreen 可能提示“未知发布者”。
- OTA 的版本目录与切换从 0.2.0 才开始存在：0.1.0 服务端/学生端不能由 OTA 自己升级到本版本，需要先运行一次新的 `iLockServerSetup.exe` / `iLockSetup.exe`。稳定根目录的启动器、更新器、`iLockService.exe` 与便携 Python runtime 也只在安装器中更新，不随 OTA 版本切换而替换。
- 服务端 OTA 包与安装器共享便携 Python runtime：新版本若新增 Python 依赖，必须随安装器发布（OTA 切换后可能因缺少依赖被回滚）。
- 自动应用服务端更新会重启服务端并短暂断开所有学生机连接；OTA 静默运行、没有界面开关，如需人工介入可用 `PUT /api/ota/config` 关闭 `autoApply` 后走下载/暂存/应用的运维 API。
- OTA 主源是裸 IP 的 HTTP（备用源 Netlify 为 HTTPS）。清单与包仍强制验证 Ed25519 签名和 SHA-256，但能阻断网络的人可以让服务端更新失败，或重放旧清单（无法伪造新包）。需要抗重放或更高可用性时，应给发布源配置已备案域名和 HTTPS，再把 `ota_manifest_url` 改成域名地址。
- 学生端静默更新的健康检查依赖新版本在 90 秒内连回服务端；服务器不可达时更新会回滚并在下一版推出前不再自动尝试同一版本。按用户安装且没有 `iLockService` 的客户端只能更新当前用户可写的安装目录。
- 管理端安装包内置 `server/.venv` 的 site-packages 与基础 Python 运行时，体积较大；未配置 `ILOCK_SIGN_THUMBPRINT` 时 `iLockServerSetup.exe` 与 `iLockServerLauncher.exe` 未做 Authenticode 签名。
- 离线密码校验（解锁、设置页连接校验、托盘退出、本地卸载）使用 `state.json` 中受 DPAPI 保护的 `offlineUnlock`。该缓存只在成功收到服务端 `welcome`/`config` 后写入；从旧版本升级后尚未重新连接过服务器的已纳管设备没有这份缓存，离线时无法完成这些操作，需要先连接服务器。在线校验被服务端拒绝（密码错误、设备被禁用等）时不会退回离线校验；离线校验不会产生 `client_exit` / `client_uninstall` 服务端通知。从未连接过服务器的设备尚未纳管，可直接退出/卸载。
- 管理端首次使用向导记录在浏览器 `localStorage`，换浏览器/清空站点数据后会再次自动显示。
- 服务端默认使用 HTTP（没有内置 TLS）；跨不可信网络请加反向代理。
- 远程关机/重启依赖 `shutdown.exe`，需要运行学生端的 Windows 用户有权限；执行后学生机断线，
  服务端会以 180 秒（关机）/150 秒（重启）的宽限期将其视为预期离线，不产生掉线告警。
- 解锁密码哈希（PBKDF2-SHA256）保存在服务端配置中；管理面板默认只绑定本机/局域网，
  请勿直接暴露到公网。
- 服务端发起的「锁定」目前不会阻止学生使用其他输入设备/软件，仅是屏幕覆盖层面的管控。
- 计划时间段跨越午夜时，星期指的是**开始时间所在的那一天**（例如周五 22:00–06:00
  会持续到周六早上 6 点）。
