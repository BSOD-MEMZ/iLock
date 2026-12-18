# iLock · 教室一体机管理系统

一套用于**课堂纪律管理**的教室电脑集中控制系统：Python 服务端提供 Web 管理面板，
Electron 学生端运行在学生机上，两者通过 WebSocket 实时通信。

> 定位：在课间 / 自习等时段自动锁定学生机屏幕，让老师可以集中查看每台学生机的实时画面、
> 发送通知、远程开关机，并在学生访问受限网站时静默告警（不拦截、不让学生察觉）。

```
┌──────────────────────────┐      HTTP / WebSocket      ┌───────────────────────────┐
│  Python 服务端           │  ◄──────────────────────►   │  Electron 学生端          │
│  FastAPI + uvicorn       │                             │  iLockClient.exe          │
│  · /api/* 管理接口       │   ws://server/ws/admin      │  · 锁屏 / 解锁             │
│  · /ws/client 学生端     │   ws://server/ws/client     │  · 实时画面（按需采集）     │
│  · 管理面板静态页面       │                             │  · 浏览器历史 / DNS 监测    │
│  SQLite (data/ilock.db)  │                             │  · Windows Toast 捕获      │
└──────────────────────────┘                             └───────────────────────────┘
```

## 功能一览

| 模块 | 说明 |
| --- | --- |
| 设备监控 | 顶部 commandbar + 左侧缩略图网格，右侧显示选中学生机的详细属性；仅当管理员打开监控页面时才向学生机请求画面（**不是 VNC**，画面在浏览器里渲染）。右侧栏可用右上角叉号收起，选中设备后恢复 |
| 用户中心 | 管理员可修改登录用户名与头像（头像在浏览器内裁剪压缩为 192×192），入口在右上角用户菜单 |
| 锁定计划 | 可创建多个计划（星期 + 时间段，支持跨午夜），可绑定到指定学生机；计划在服务端计算并推送，客户端缓存并在离线时按时执行 |
| 远程控制 | 锁定 / 解锁（可设临时解锁时长）、远程关机、远程重启、禁用设备、删除设备记录 |
| 学生密码解锁 | 管理员设置 4~64 位纯数字解锁密码；学生在锁屏界面通过 LineageOS 风格 PIN 键盘/密码输入后临时解锁，并自动通知管理员 |
| 请求解锁 | 锁屏 PIN 界面底部的「紧急呼叫」位替换为「请求解锁」；按下后服务端生成高优先级 `unlock_request` 事件并通知管理员，管理员可在通知中心一键「允许解锁」 |
| 网站警报 | 管理员维护域名规则；学生机静默检测浏览器历史、DNS 缓存与窗口标题，命中后上报，**不拦截访问、不提示学生** |
| 通知中心 | 学生机掉线、密码解锁、访问受限网站、锁屏异常等事件记录；高危事件实时弹窗提醒 |
| 学生端安装 | 服务端提供 `install.ps1` / `install.cmd`，学生机执行一行 `irm ... \| iex` 即可安装、连接并自动加入集控 |
| 锁屏界面 | 按 LineageOS 22.2（Android 15）SystemUI 的 tablet split-shade 几何还原：左侧双行大时钟与日期、右侧通知堆栈（28dp 不透明通知卡、无 blur、无栏目标题/分组标题）、无通知时大时钟居中；通知支持滑动删除与展开/收起；底部为锁图标与解锁入口。解锁使用 Android 15 PIN bouncer（无自造标题/图标/返回箭头、AOSP 形变 PIN 点与退格动画、Material You 键盘、紧急呼叫位替换为请求解锁）；锁屏 → bouncer 带过渡动画。全屏但不强制置顶（学生可自行开启置顶，避免挡住 ClassIsland 等软件）；学生可自定义壁纸、组件、明暗主题、时钟等；主题色固定使用与壁纸联动的莫奈取色 |
| 系统通知展示 | 通过读取 Windows 通知数据库（`wpndatabase.db`）捕获 Toast 并展示在锁屏界面上，避免错过重要通知 |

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
│  │  ├─ config.py / db.py     设置与 SQLite 封装
│  │  ├─ security.py           密码哈希（PBKDF2）、令牌
│  │  └─ __main__.py           启动入口（python -m ilock_server）
│  ├─ web/                     管理面板（原生 HTML/CSS/JS，无构建步骤）
│  ├─ static/downloads/        放置学生端安装包 zip（由 client/scripts/pack.js 生成）
│  ├─ tests/                   pytest 测试（计划、锁状态、API 与 WebSocket 集成）
│  ├─ requirements.txt
│  ├─ start.bat                一键启动（创建 venv 并启动）
│  └─ run.py
├─ client/                     Electron 学生端
│  ├─ src/main/                主进程：连接、锁屏窗口、截屏、Toast、Web 监测、系统操作、Windows 网络状态
│  ├─ src/preload/             contextBridge 暴露的受限 API
│  ├─ src/renderer/            锁屏、设置、老师消息弹窗
│  ├─ src/shared/              壁纸预设、计划回退逻辑、黑名单匹配、Toast 解析
│  ├─ tests/                   node --test 单元测试
│  ├─ scripts/pack.js          离线打包脚本（生成 dist/ 并发布 zip 到服务端）
│  └─ package.json
└─ tools/                      应用图标母版与生成脚本（tools/icons）、Material Web / Compose M3E 离线构建（tools/m3e）、UI 截图验证脚本（tools/ui，开发用）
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
> 如果换了机器/网卡导致局域网 IP 变化，学生端配置的服务器地址需要指向新地址（离线期间已安装
> 学生端仍会按缓存计划按时锁屏）。

> 服务器 API 本身是明文 HTTP。如果学生机与服务器不在同一可信局域网，请在前面加一层
> HTTPS 反向代理（例如 Caddy / nginx），并在管理面板「系统设置」里把「服务器对外地址」填成 https 地址，
> 这样生成的安装脚本会自动使用 https/wss。

### 2. 构建学生端安装包

```powershell
cd client
npm install                    # 需要 Node 20+，依赖 electron 与 @electron/asar
node node_modules/electron/install.js   # 若 electron.exe 尚未下载
npm run pack                   # 生成 dist/iLockClient-win32-x64/ 与 zip，并复制到 server/static/downloads/
```

> `pack.js` 使用本地已下载的 Electron 运行时（`node_modules/electron/dist`）离线组装，
> 不需要再次联网下载 Electron。压缩包内的 `iLockClient.exe` 位于根目录。
> 打包时会将 `src/renderer/icon.ico` 写入 `iLockClient.exe` 的资源，因此资源管理器、
> 任务栏与开始菜单快捷方式显示的都是 iLock 应用图标。

把 `server/static/downloads/iLockClient-win32-x64.zip` 留在服务端即可（也可以直接在
`client/dist/` 里用 `npm run pack` 生成的 zip）。

### 3. 安装到学生机

在**管理面板 → 安装学生端**中复制 PowerShell 命令，例如：

```powershell
irm http://192.168.1.10:8000/install.ps1 -UseBasicParsing | iex
```

安装脚本会：

1. 下载 `/download/client` 的 zip 到临时目录并解压；
2. 以**管理员身份**运行时复制到 `C:\Program Files\iLockClient`（写入 HKLM 开机启动，所有用户可用）；
   没有管理员权限时安装到 `%LOCALAPPDATA%\Programs\iLockClient`（写入 HKCU 开机启动，仅当前用户）；
3. 写入 `bootstrap.json`（服务器地址 + 安装密钥）——无需学生输入任何信息；
4. 写入开机自启动（HKCU/HKLM 的 Run 项），创建开始菜单快捷方式；
5. 静默启动 `iLockClient.exe --autostart`，客户端连接服务器后自动登记并出现在管理面板。

安装密钥可在管理面板中「重置」，旧脚本会立即失效（已安装的客户端不受影响，会继续用设备密钥连接）。

### 4. 使用

1. 登录管理面板（默认账号在控制台 / `initial_admin.txt`）。
2. 在「系统设置」里先修改管理员密码（默认 `123456`）、检查**学生解锁密码**（默认 `123456`，必须为 4~64 位纯数字）和数据时区；在右上角「用户中心」可修改管理员用户名与头像。
3. 在「锁定计划」里新建计划，例如「周一至周五 17:00 - 18:20」。
4. 在「网站警报」里粘贴域名列表（每行一个，可直接贴网址，自动规范化）。
5. 在「设备监控」中点击学生机卡片：右侧出现实时画面与设备属性；顶部工具栏可以全选、
   批量锁定/解锁/关机/重启、发送消息。
6. 通知中心（铃铛 / 「通知中心」标签）集中展示掉线、解锁、网站警报等事件。
7. 学生端：锁定后打开锁屏底部「输入密码解锁」，进入 LineageOS 风格 PIN 键盘（只接受数字）；密码错误会抖动并清空形变点。若管理员未开启密码解锁，底部入口变为「请求解锁」，可直接向管理员发送申请（PIN 界面里的原紧急呼叫按钮同样为「请求解锁」）；
   锁定时仍可点击锁屏右上角设置按钮、系统托盘图标或开始菜单「iLock 学生端」快捷方式打开设置；
   未锁定时同样可从托盘/开始菜单打开。
   （“置顶显示”“保持焦点”等开关就在设置里，学生可以自行调整。应用启动与快捷关机/重启在锁定状态下仍不可用。）

## 配置与数据

- 所有数据都在 `server/data/`：`ilock.db` 与 `initial_admin.txt`。迁移服务器时复制整个 `server` 目录即可连同数据一起带走。
- 主要设置（在「系统设置」中修改）：
  - 时区（锁屏计划按此时区计算，默认 `Asia/Shanghai`）
  - 学生密码解锁时长（分钟，默认 15）
  - 解锁密码只允许 4~64 位 ASCII 数字（服务端 `PUT /api/unlock-password` 严格校验，旧的非数字密码无法再通过校验）
  - 离线判定时间（秒，默认 25）
  - 实时画面刷新间隔（毫秒，默认 1500）、缩略图宽度（默认 480，最高 640）与 JPEG 质量（默认 42，最高 50）；学生端还会强制把每帧缩放到高度不超过 500px 再发送
  - 锁屏寄语、学校名称、服务器对外地址
- 学生端数据目录：`%APPDATA%\iLockClient\`（`state.json`、`prefs.json`、`client.log`、`wallpapers/`）。

## 设计说明

### 界面设计

- 管理面板、登录页与学生端（设置、老师消息弹窗、锁屏解锁）的按钮、文本输入框、选择框、对话框、菜单、过滤器芯片、开关、复选框、单选按钮、滑块、卡片和进度指示均使用本地打包的 **@material/web 2.5.0** 组件。统计卡、设备卡、空状态、表格/说明面板、设置分区和登录卡都是 `md-*-card`，项目 CSS 只负责布局；管理面板内不再使用浏览器原生日期/时间/下拉等表单控件。
- 管理面板支持 **跟随系统 / 浅色 / 深色** 三种主题：右上角按钮可一键切换，系统设置中也可选择；偏好保存在浏览器 `localStorage`。`compose-m3e.css` 以 `:root[data-theme]` 显式覆盖完整 light/dark 色板与 elevation，因此可与系统主题独立。
- 计划编辑的时间选择使用自研 **`m3e-time-picker`**（`server/web/m3e-time-picker.js`）：Material 3 dial time picker 的 24 小时双环小时盘 + 分钟盘，支持点击/拖动、小时分钟切换和键盘操作，由 `md-dialog`、`md-text-button` 与 M3E tokens 组成；不再调用浏览器自带的 `<input type="time">`。
- 配色、圆角、字体与动效改为官方 Material 3 值：`tools/m3e/compose-m3e.css` 从 Jetpack Compose Material3 移植了 baseline light/dark `ColorScheme`、`ShapeTokens`（4/8/12/16/20/28/32/48/full）、15 个 baseline + 15 个 Emphasized 字阶，以及 `MotionScheme.expressive()` 的弹簧曲线（由冻结的 stiffness/damping 参数采样成 CSS `linear()`）。所以界面整体从自定义紫/青调色板回到官方 M3 baseline 角色，强调层次由 Emphasized 字阶和容器色承担。
- Material Web 与 Compose M3E 样式以离线文件形式 vendored 到 `server/web/vendor/` 和 `client/src/renderer/vendor/`，运行时不访问 CDN。更新时在 `tools/m3e/` 下执行 `npm install && npm run build`；详见 `tools/m3e/README.md`。
- 锁屏按 LineageOS 22.2（Android 15）的 `SplitShadeKeyguardBlueprint` / `KeyguardStatusView` 实现：50% 竖向 guideline 左时钟右通知；双行大时钟在左半屏水平/垂直居中，日期靠左上（`ClockSection` 的 wrap_content + 上下约束行为）；没有通知时大时钟按 `KeyguardClockInteractor` 的 `clockShouldBeCentered` 规则居中到全屏。通知卡是 28dp 圆角 Material You `surfaceContainerHigh` **不透明**表面，无边框、无毛玻璃、无栏目标题、无分组标题；支持像 SystemUI 一样左右滑动移除，点击卡片（右侧有展开箭头）平滑展开/收起最多三行的正文；窄屏（及竖屏）堆叠为单列并可滚动。
- 解锁界面复刻 Android 15 bouncer：没有 SystemUI 里不存在的标题、锁图标、提示文案或返回箭头。6 个 30dp 空心 PIN 位；输入数字时使用 AOSP 完整的 6 个 `pin_dot_shape_*_avd`（含 AVD 原生 clover / silhouette 双层的凹形路径中间帧，67ms 停留 + 283ms morph 至实心点）；退格使用 `pin_dot_delete_avd`（满圆收缩的同时空心环放大并淡入，动画结束帧本身即空心环，不再换一次节点，因此不会闪空环）。键盘按 `NumPadAnimator` 从整圆（圆角半径 1/2）按压缩成圆角方块（半径 1/4），颜色从 surfaceContainerHigh 过渡到 primaryFixed/onPrimaryFixed，松开 417ms 回弹。密码总长最多 64 位，超过 6 位时 PIN 点横向滚动。锁屏与 bouncer 之间使用 300ms 交叉淡出/淡入，bouncer 内容从 12px 下方轻微缩放滑入；出错时只显示消息区。
- PIN 位下方是隐藏的原生密码输入框与物理键盘输入；管理员设置的 4~64 位纯数字密码可输入，按 Enter 提交，服务端与输入框都会过滤非数字字符。原来的 `keyguard_eca` 紧急呼叫按钮位置改成「请求解锁」（tertiaryFixed 圆角胶囊）；服务端事件类型为 `unlock_request`，通知中心可直接「允许解锁」。按 Enter 打开 bouncer，Esc 或点击遮罩关闭；版本不再在 bouncer 顶部放置自造标题/图标。
- 莫奈取色：学生端始终使用与壁纸联动的莫奈取色（不再提供固定强调色选项）。内置渐变壁纸在 `presets.js` 中带有 `seed`，自定义图片由主进程给出种子色，再由官方 `@material/material-color-utilities` 的 `SchemeTonalSpot` 生成明暗两套 Material You 色板（`tools/m3e/monet.js` 与 `monet-node.cjs`）。自定义图片在主进程通过 `nativeImage` 缩放到 128px 后用 `QuantizerCelebi + Score` 提取种子，不依赖网络。被选中的色板会注入锁屏 Bouncer、通知表面、时间/状态强调色，以及设置内的实时预览。更换壁纸时自动刷新整套配色。
- 学生端设置的实时预览同步展示新的双行时钟、分栏/居中规则、通知卡与课堂小组件；时钟秒数、12/24 小时制、小组件开关仍完全受设置控制。学生端不再提供毛玻璃强度：锁屏通知、锁屏小组件、heads-up popup 与其实时预览全部使用 AOSP 的不透明表面（旧版本保存的 `glass` 值会被忽略/保留但不再生效）。学生不能选择固定主色：主题色固定使用默认的莫奈取色（随壁纸自动重算），只保留明暗主题选择。
- **图标**：管理面板、锁屏、学生端设置与老师消息弹窗的图标统一改为离线打包的 **Material Symbols Rounded**（可变图标字体，`tools/m3e/compose-m3e.css` 的 `.mi` / `.mi-*`）。锁屏状态栏使用 LineageOS 22.2 的真实状态栏图标：WiFi 采用 `core/res/res/drawable/ic_wifi_signal_1..4.xml` 的四级扇形矢量，以太网采用 `stat_sys_ethernet_fully.xml`；信号来自 Windows 连接配置（1~5 格映射到四级），无 Internet 时隐藏图标，不再显示绿点，也不显示左上角运营商/学校文字。界面中不再保留手绘的 Feather 风格 SVG。图标子集当前包含 34 个字形，全部在 `tools/m3e/fonts/material-symbols-rounded.woff2` 中离线提供。
- **字体**：整套界面改用 Android / Pixel 字体栈，全部离线内嵌：Roboto（正文，Apache-2.0）、Noto Sans SC（中文，101 个 `unicode-range` 分片，SIL OFL）、Roboto Mono（IP/时间等等宽值，SIL OFL）、Google Sans Flex（品牌标题与展示字，可变轴 `opsz` / `wght` / `ROND`，SIL OFL）。中文不再回落到 Windows 的 Microsoft YaHei 等本机字体（仅在缺少对应分片时作为最后兜底）。
- **锁屏大时钟**：使用 Pixel 的 Google Sans Flex，`font-variation-settings: "ROND" 100`（最大圆角）、字重 500，并让 `opsz` 随字号自动变化；学生端设置预览使用同一字体设置。
- **应用图标**：重新设计为 Google 自家产品风格——Google Blue 渐变圆角方形、白色 Material 实心锁与四色 Google 锁孔；母版在 `tools/icons/icon.svg`，生成脚本为 `tools/make_icon.py`（需要 `pillow` 与 `resvg-py`），会同时更新 `tools/icons/`、学生端渲染进程与服务器静态目录，并供 `pack.js` 嵌入可执行文件。

### 锁定状态机

1. **手动优先**：管理员或学生密码触发的 `manual lock` / `manual unlock` 优先于计划。
2. `manual lock` 未设到期时间时一直生效；设了到期时间则到期自动解除。
3. `manual unlock`（管理员解锁）带到期时间时，到期后按计划重新计算；不带到期时间时，
   一直保持解锁，**直到下一个计划锁定窗口开始**。这样的设计避免管理员在计划时段内解锁后
   一秒又被重新锁上。
4. 学生用密码解锁等价于一次有时长（管理员配置，默认 15 分钟）的手动解锁，并会记录
   `password_unlock` 事件通知管理员。
5. 学生端在断网时会用本地缓存的上次计划继续计算（与服务端规则一致），并按 `nextChangeAt` 设置边界定时器；因此即使服务器关机或被带走，学生机也会在计划时间点按时锁屏，重连后再同步状态。
6. 服务端每 1.5 秒重新评估所有设备，状态变化即向客户端推送 `lock` 消息；客户端每 5 秒本地刷新（另加上述边界定时器提高精度）。
7. 客户端会定期上报自己的锁定状态；如果与期望不一致（超过宽限期），服务端会产生
   `lock_tamper` 高危事件。注意：这只是尽力而为的检测，无法阻止学生通过任务管理器结束进程。

### 实时画面（不是 VNC）

- 管理面板只在**监控页可见且管理员订阅**时才向学生端发送 `screen:start`；
  取消订阅、关闭页面或隐藏标签页都会发送 `screen:stop`。
- 学生端用 `desktopCapturer` 抓取主屏缩略图（JPEG），通过 WebSocket 传给服务端，
  服务端只转发给正在订阅该设备的浏览器连接。
- 这样设计是把 WebSocket 通道当传输层，画面渲染和管理都在管理员浏览器里完成，
  学生端不提供任何可被学生直接利用的远程控制通道。

### 网站警报（只看不拦）

- 学生端每 10 秒扫描：Chromium 系浏览器（Edge / Chrome / Brave / 360 / QQ 浏览器等）的
  `History` 数据库、Firefox 的 `places.sqlite`、Windows DNS 缓存以及当前前台窗口标题/进程名。
- 命中规则后通过 WebSocket 上报 `web:report`；服务端做 10 分钟同设备同域名的去重。
- **不会**修改 hosts/防火墙/DNS，不拦截任何访问，也不在学生端显示任何与监测有关的界面。
- 规则匹配（服务端与学生端实现一致）：
  - `bilibili.com` 匹配自身及所有子域名（`www.bilibili.com`、`live.bilibili.com`）
  - 不匹配 `notbilibili.com` 或 `bilibili.com.evil.cn`
  - 输入时会自动去掉协议、路径、`www.` 与 `*.`；不含点号的条目会被忽略
- 局限性：无痕模式不会留下历史记录（但访问行为通常仍会出现在 DNS 缓存或窗口标题中，
  浏览器私密窗口的标题也会被读到）；不同浏览器的数据库格式可能随版本变化，监测失败时静默跳过。

### 系统通知捕获

- 学生端通过 Node 内置的 `node:sqlite` 只读打开当前用户的通知数据库：
  `%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db`，读取 `Notification` 表中
  `Type='toast'` 的记录，解析其中的 Toast XML（`<text>` 元素）与来源应用。
- 只读取启动后新到达的通知；按通知 Tag 去重；保留 30 分钟，最多 30 条。
- 在锁屏界面「系统通知」卡片中展示；收到新通知时在锁屏右上角弹出 6.5 秒的小提示，
  点击可关闭。
- 若数据库被系统短暂锁定，会跳过本轮、下轮重试；不可用时静默降级。
- 说明：这是读取 Windows 通知记录，不是系统级的 `UserNotificationListener`（后者只对打包的
  UWP/MSIX 应用开放），因此**不需要**额外安装 winsdk 也能工作。

### 锁屏界面与防作弊边界

- 锁屏是一个无边框全屏 Electron 窗口，默认**不置顶**（可在设置中开启「锁定界面置顶」），
  这样 ClassIsland 等本身置顶的软件仍能浮在锁屏上方。
- 从后台弹出时为了绕过 Windows 前台锁定限制，会短暂设为 topmost，700ms 后恢复用户偏好，
  并重新占据全屏（同时盖住任务栏）。
- 锁定期间会用 `globalShortcut` 尽力吞掉 `Alt+F4`、`Alt+Tab`、`Win+D`、`F11` 等快捷键，
  并阻止页面导航/刷新；`Escape` 保留给快捷键关闭 bouncer/焦点操作。但这**不是**安全边界：学生仍可通过任务管理器结束进程。
  若需要更强的管控，请在 Windows 侧配合组策略/AppLocker 或把学生端注册为系统服务。
- 设置窗口在锁定状态下也允许打开（锁屏右上角设置按钮、系统托盘或开始菜单快捷方式）；窗口会浮在锁屏上方，关闭后回到锁屏。应用启动与快捷关机/重启在锁定状态下仍不可用。
- **应急退出（维护者）**：在锁屏正常界面（未打开解锁弹层）依次快速点击**左上角两次、再左下角两次**（相邻两次 ≤1.7 秒、整套 ≤5 秒），会立即解除本次锁定；服务端会记录一条「学生机意外退出锁定」事件并提醒管理员（管理员看到的是“意外退出”，不是密码解锁）。界面不提供任何提示、文案或入口，此行为只写在本维护文档中。

### 学生端设置

- **外观**：8 个内置壁纸 + 自定义图片（本地文件会被复制到数据目录，离线可用）、主题
  （跟随壁纸/深色/浅色）、固定莫奈取色、壁纸虚化与压暗（通知/小组件表面不再有毛玻璃强度设置）。
- **锁屏组件**：大时钟、日期、锁屏寄语、锁定原因、锁定计划卡片、老师消息卡片、
  系统通知卡片均可开关；24 小时制、显示秒数、自定义短句。
- **锁屏行为**：置顶显示、尽量保持焦点、查看解锁说明、快捷关机/重启。
- **运行状态**：连接与设备信息、最近老师消息与系统通知。
- 设置窗口不再提供「连接」与「应用」页；服务器地址由安装脚本 / `bootstrap.json` 下发。

## 测试

```powershell
# 服务端
cd server
.\.venv\Scripts\python.exe -m pytest

# 学生端
cd client
npm test

# 界面截图验证（需要 Edge + 一个运行中的服务端）
cd tools/ui
npm install
npm run shots            # 全部页面
npm run shots -- --only=lock,settings,admin,message

# 重新生成应用图标（开发时）
python -m pip install pillow resvg-py
python tools/make_icon.py
```

`tools/ui/ui-shots.mjs` 通过 `window.ILock` 的确定性 mock 渲染真实的锁屏、设置、老师消息页面，并登录管理面板截图；默认使用本机 Edge，可用 `EDGE_PATH` 指定浏览器，用 `ILOCK_URL` 指定服务端地址。输出在 `tools/ui/shots/`。

服务端测试覆盖：计划引擎（跨午夜、校验、边界）、锁状态（手动覆盖优先、解锁到下一次计划、
绑定设备、重叠窗口）、黑名单匹配、以及基于真实 uvicorn + WebSocket 的集成测试
（登记/重连、指令与状态上报、密码解锁与限速、网站上报去重、计划推送、消息、画面转发、
事件已读、安装脚本、篡改检测等）。

- 右侧栏仅在「设备监控」中显示；切换到其它页面时侧栏自动隐藏。

## 已知限制

- 学生端只支持 Windows 10/11 x64；Toast 捕获与 DNS 缓存查询依赖 Windows。
- 服务端默认使用 HTTP（没有内置 TLS）；跨不可信网络请加反向代理。
- 远程关机/重启依赖 `shutdown.exe`，需要运行学生端的 Windows 用户有权限；执行后学生机断线，
  服务端会以 180 秒（关机）/150 秒（重启）的宽限期将其视为预期离线，不产生掉线告警。
- 解锁密码哈希（PBKDF2-SHA256）保存在服务端配置中；管理面板默认只绑定本机/局域网，
  请勿直接暴露到公网。
- 服务端发起的「锁定」目前不会阻止学生使用其他输入设备/软件，仅是屏幕覆盖层面的管控。
- 计划时间段跨越午夜时，星期指的是**开始时间所在的那一天**（例如周五 22:00–06:00
  会持续到周六早上 6 点）。
