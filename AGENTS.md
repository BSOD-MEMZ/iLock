# iLock 开发约定

## 界面文案与元素（长期约束）

界面要保持安静、直接。用户已明确要求不要再加“毫无意义的 label”。新增或修改任何可见元素时，优先删除和合并，而不是补充说明。

### 不要新增或保留

- 页面标题下的介绍性说明段落。
- 卡片或状态层里的装饰性小标题、解释句，只保留当前状态。
- 设置项、开关、输入框下方解释作用、实现细节、保存位置或同步方式的 `small` / `hint` / `st-hint` 文案。
- 壁纸缩略图上的名称标签，例如“银杏钟楼”；名称只放在 `aria-label` 中。
- 装饰性、重复性的状态胶囊和徽标，例如管理员侧栏的“实时 · 刚刚”绿点胶囊、功能卖点 chips。
- 与实际控件重复的入口，例如页面已有“新建消息”按钮，再放一个描述相同的卡片。
- “工作原理”“匹配规则”这类解释界面如何工作、数据如何保存的文档式卡片。
- 登录页的长篇产品介绍文案和功能卖点 chips。

### 可以保留

- 品牌名、品牌标语、页面标题、导航、分组标题、字段名与按钮文字；必要的单位、范围和约束。
- 用户决策需要的数据和状态：在线/离线、已连接、锁定中、数量、时间、计划变化。
- 最小化的空状态、加载/错误提示，以及确认、危险操作的必要说明。
- `aria-label`、`title` 和屏幕阅读器文本等可访问性名称。

### 判断方法

- 删掉这段文字后，用户是否仍知道下一步做什么？能，就不加。
- 一个控件需要解释才能理解时，改控件或默认值，而不是加说明文字。
- 新增元素必须能说明它替代了什么；优先删除、合并或做成默认行为。

## 局域网内已有生产服务端时

本机所在局域网可能有别的电脑正在运行生产环境 iLock 服务端，调试时注意不要干扰：

- 每份服务端安装有随机 `server_id`（`server\ilock_server\config.py`），学生端只绑定 `server_id` 匹配的服务端（`client\agent\agent_app.cpp`）。**严禁**把生产环境的数据或整个安装目录拷到调试环境复用，否则 `server_id` 会相同，生产学生端可能切到你的调试服务端。
- 学生端默认通过 UDP 47800 广播发现服务端（`server\ilock_server\discovery.py`），你的调试服务端会回应局域网里的所有探测。在局域网内调试学生端时，启动前设置 `ILOCK_DISCOVERY=0` 并把服务器地址固定为 `http://127.0.0.1:<端口>`；需要对局域网屏蔽时，在防火墙拦截本机 UDP 47800。
- 全新的、没有 `server_id` 也没有服务器地址的学生端，若生产服务端是局域网里唯一回应的服务端，会自动连上生产服务端并成为被其管理的机器；不要在共享局域网上直接运行未配置的学生端调试。
- 调试只在本机使用，不对外分发调试服务端地址；不要重启、结束或覆盖另一台电脑上的生产进程。

## 验证

- 学生端共享逻辑：`cd client; npm test`
- 服务端：`cd server; .\.venv\Scripts\python.exe -m pytest`
- 界面截图：`cd tools/ui; npm run shots -- --only=admin,settings`（需要 Edge 和运行中的服务端）
- 原生卸载/更新服务编译：`cd client/service; powershell -ExecutionPolicy Bypass -File build.ps1`
- 管理端启动器/安装包：`cd server; powershell -ExecutionPolicy Bypass -File scripts\pack.ps1`（重新编译 `iLockServerLauncher.exe`，生成 `server/dist/iLockServerSetup.exe`、`server/dist/iLockServer-<version>.zip`，内置便携 Python）
- OTA 发布（签名并上传 ECS 主源 `http://123.56.69.24/iLock`，同时写入 `D:\Dev\xxt85web\support\iLock` 的 Netlify 备用清单）：`powershell -ExecutionPolicy Bypass -File tools\release\publish.ps1`；签名私钥默认在 `%USERPROFILE%\.ilock\release-private-key.pem`（本机也接受 `D:\release-private-key.pem`），ECS SSH 私钥默认在 `D:\Misc\key.pem`；只验证签名/分卷而不上传用 `-SkipEcs`

## 打包交付

- 每次改完学生端，交付前必须打包，不能只交源码：`cd client; npm run pack`。命令会重新编译原生代理、`iLockService.exe`、`iLockLauncher.exe` 与 `iLockUpdater.exe`，生成 `client/dist/iLockClient-win32-x64.zip` 与 `iLockSetup.exe`，并发布到 `server/static/downloads/`。
- 如果 `client/dist` 被正在运行的客户端占用，使用仓库内的备用输出目录，不要写到 `%TEMP%` 或系统临时目录，并明确告知用户实际 zip 路径：`$env:ILOCK_PACK_OUT="D:\Dev\iLock\build\pack"; npm run pack`（`build/` 已加入 `.gitignore`）。
- 汇报完成前核对 zip 存在且时间戳为本次构建；需要用户测试时先给出包路径。

## 运行进程

- 可以随时结束并重启正在运行的 `iLockAgent`、`iLockClient`、`iLockService`、`iLockServerLauncher`、`iLockUpdater`、服务端 `python -m ilock_server` 进程，用于让改动生效或跑测试，无需先询问用户。
- 改完服务端要重启服务端；改完学生端要打包、替换正在运行的客户端目录并重启代理/客户端；重启后确认端口和进程已恢复。

## 提交

- 每完成一项改动并验证通过后直接 `git commit`，不要等用户再次提醒。
