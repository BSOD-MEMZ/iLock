# iLock 开发约定

## 界面文案与元素（长期约束）

界面要保持安静、直接。用户已明确要求不要再加“毫无意义的 label”。新增或修改任何可见元素时，优先删除和合并，而不是补充说明。

### 不要新增或保留

- 页面标题下的介绍性说明段落。
- 卡片或状态层里的装饰性小标题、解释句（例如锁屏通知上方的“锁屏寄语”、关机层里的“请耐心等待”），只保留当前状态。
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

## 验证

- 学生端共享逻辑：`cd client; npm test`
- 服务端：`cd server; .\.venv\Scripts\python.exe -m pytest`
- 界面截图：`cd tools/ui; npm run shots -- --only=admin,settings`（需要 Edge 和运行中的服务端）
- 原生卸载/更新服务编译：`cd client/service; powershell -ExecutionPolicy Bypass -File build.ps1`
- 管理端启动器/安装包：`cd server; powershell -ExecutionPolicy Bypass -File scripts\pack.ps1`（重新编译 `iLockServerLauncher.exe`，生成 `server/dist/iLockServerSetup.exe`、`server/dist/iLockServer-<version>.zip`，内置便携 Python）
- OTA 发布（签名并写入 `D:\Dev\xxt85web\support\iLock`）：`powershell -ExecutionPolicy Bypass -File tools\release\publish.ps1`；签名私钥默认在 `%USERPROFILE%\.ilock\release-private-key.pem`

## 打包交付

- 每次改完学生端，交付前必须打包，不能只交源码：`cd client; npm run pack`。命令会重新编译原生代理、`iLockService.exe`、`iLockLauncher.exe` 与 `iLockUpdater.exe`，生成 `client/dist/iLockClient-win32-x64.zip` 与 `iLockSetup.exe`，并发布到 `server/static/downloads/`。
- 如果 `client/dist` 被正在运行的客户端占用，使用临时输出目录并明确告知用户实际 zip 路径：`$env:ILOCK_PACK_OUT="$env:TEMP\ilock-pack"; npm run pack`。
- 汇报完成前核对 zip 存在且时间戳为本次构建；需要用户测试时先给出包路径。

## 运行进程

- 可以随时结束并重启正在运行的 `iLockAgent`、`iLockClient`、`iLockService`、`iLockServerLauncher`、`iLockUpdater`、服务端 `python -m ilock_server` 进程，用于让改动生效或跑测试，无需先询问用户。
- 改完服务端要重启服务端；改完学生端要打包、替换正在运行的客户端目录并重启代理/客户端；重启后确认端口和进程已恢复。

## 提交

- 每完成一项改动并验证通过后直接 `git commit`，不要等用户再次提醒。
