# iLock OTA 方案建议

> **发布源（0.2.4+）**：主源已改为裸 IP 静态镜像 `http://123.56.69.24/iLock/manifest.json`，Netlify 站点保留为备用源。主源服务器没有可用的备案域名，只能用裸 IP 提供访问，因此主源是 HTTP；清单 Ed25519 签名和包 SHA-256 校验不变。下文以 Netlify 为例的域名、HTTPS、分卷和部署描述仍适用于两个源，实际发布命令见 README。
>
> **实现状态（0.2.0+）**：本文件描述的流程已落地：服务端清单验签、ETag 缓存、包大小/SHA-256 校验、`data/updates/` 缓存、分卷包校验与拼接、`releases\<version>\app` 版本目录、`iLockServerLauncher.exe` 自动切换/健康检查/回滚，以及学生端 `iLockAgent.exe` 下载、`iLockUpdater.exe` 切换、`iLockService` 特权更新和失败回滚均已实现。OTA 现为**静默且默认启用**：管理面板没有更新入口，服务端不产生任何更新公告或失败事件（只写服务端日志），学生端在未锁定且无窗口时静默切换版本。实际文件命名、接口和发布命令以仓库根目录 [README.md](../README.md#ota-更新服务端自动切换回滚学生端静默更新) 为准；下文保留原始设计推演，部分早期目录名（如 `launcher\iLockServerLauncher.exe`）与开发顺序已随实现调整。
>
> 目标：服务器定时检查签名清单，发现新版本后校验、暂存并静默切换到新服务端；服务端再把同一批学生端安装包通过局域网分发给所有学生机，学生端同样静默更新。整个过程不应依赖学生操作，也不应让一次网络故障或错误发布把教室机器变砖。

## 1. 总体结构

推荐把 **Netlify 只当作控制面和发布源**，而不是让学生机直接访问它：

```
CI（构建 + 离线私钥签名）
        │
        ▼
Netlify：manifest.json + server-<version>.zip + client-<version>.zip
        │  定时 HTTPS + ETag 拉取
        ▼
教室服务端（唯一需要外网的机器）
  · 校验清单签名与包的 SHA-256
  · 暂存服务端包，必要时更新自身
  · 把学生端包缓存到本机 / 局域网地址
  · 通过 WebSocket 通知学生端更新
        │  局域网下载
        ▼
学生机 iLockAgent / iLockClient
  · 校验 SHA-256（和清单签名）
  · 更新器替换版本目录
  · 健康检查失败自动回滚
```

这样做的原因：

- 学生机通常处于校园局域网，可能没有外网；不能让 50 台机器各自去下载 150 MB 的包。
- 服务端只需要成功下载一次，之后学生端全部从局域网拉取；Netlify 带宽和超时风险都小得多。
- 只让学生在服务端看到更新包，也便于统一灰度、限速和记录更新结果。

## 2. 发布清单与签名

不要让服务器“看到一个 zip 就覆盖自己”。至少需要一份带版本的清单，并由 CI 用**离线私钥**签名：

```json
{
  "schema": 1,
  "channel": "stable",
  "publishedAt": "2026-12-18T12:00:00Z",
  "server": {
    "version": "0.2.0",
    "url": "https://xxtsoft.top/support/iLock/server-0.2.0.zip",
    "sha256": "<hex>",
    "size": 12345678
  },
  "client": {
    "version": "0.2.0",
    "sha256": "<full zip sha256>",
    "size": 159000000,
    "parts": [
      {"url": "https://xxtsoft.top/support/iLock/client-0.2.0.zip.part1", "sha256": "<hex>", "size": 83886080},
      {"url": "https://xxtsoft.top/support/iLock/client-0.2.0.zip.part2", "sha256": "<hex>", "size": 75113920}
    ]
  },
  "signature": "<Ed25519 base64>"
}
```

`parts` 是可选的：包超过 `--max-part-bytes`（默认 80 MiB）时，
`tools/release/make_manifest.py` 会自动拆分。签名覆盖清单内每个分卷的地址、大小和
SHA-256；服务端逐段校验后拼接，再校验完整 ZIP 的 SHA-256。这样既支持 GitHub 等
单文件有上限的静态托管，也保持发布内容端到端受签名保护。

签名对象是去掉 `signature` 后的规范化 JSON（或直接签原始字节），并带固定域分隔前缀，例如 `ilock-release-v1\n`。服务端和客户端**只内置公钥**，私钥只存在于 CI 的受保护 secret 或离线签名机器。

安全要求：

- 只允许 `https://`，并且把清单域名写死在服务端；跟随时必须限制跳转目标的域名。
- 验签失败、版本没有严格递增、SHA-256 不匹配、包大小超限，一律拒绝。
- 不要把“更新包 ZIP”交给任意解压逻辑；校验后检查每个条目（拒绝 `..`、绝对路径、符号链接、异常大文件）。
- 配置 `channel`（stable / beta）和 `minFromVersion`，避免从过旧版本一步跨越不兼容的迁移。
- Netlify 站点、服务器、学生端都必须假设“也许已被入侵”；私钥不落在 Netlify，也不落在教室服务端。

## 3. 服务端自更新

当前服务端是“源码目录 + `.venv`，由 `start.bat` 启动”。不建议在进程运行时覆盖 `ilock_server/` 和 `web/`，也不建议让服务器重启自己后期待某个外部脚本再把它拉起来。推荐引入一个**稳定的启动器 + 版本目录**：

```text
C:\iLock\
  launcher\iLockServerLauncher.exe      # 稳定，很少更新
  releases\0.1.0\ilock_server\...
  releases\0.2.0\ilock_server\...
  active.json                           # {"version":"0.2.0"}
  data\                                 # 与代码分离：ilock.db、配置、壁纸、更新缓存
```

启动器负责：

1. 读取 `active.json`，用隔离的 `ILOCK_DATA_DIR=C:\iLock\data` 启动对应版本。
2. 服务端 OTA 后台任务检查清单元数据，下载并校验服务端包，解压到 `releases\<new>\`，写 `pending.json`（版本、SHA、发布时间、回滚点）。
3. 服务端通过 `POST /api/ota/apply`（管理员或配置的自动策略触发）向启动器请求切换；服务端以正常退出码退出。
4. 启动器把 `active.json` 原子地切到新版本，启动并轮询 `/api/health`：
   - 新版本在限定时间内健康检查通过 → 保留新版本，保留上一版；
   - 启动失败或健康检查失败 → 切回上一版并上报失败原因。
5. 数据库迁移前先做快照：`sqlite3 ilock.db "VACUUM INTO 'backup/ilock-<version>-<timestamp>.db'"`；数据目录永远不参与替换。

依赖问题：如果发布包还依赖 Python 包，建议二选一：

- 发布包内置固定版本的 wheelhouse，启动器在 `releases\<version>\.venv` 环境里安装（无需外网）；或
- 用 PyInstaller 打成 onedir 的独立服务端，彻底避免 `pip`/Python 环境差异。

无论哪种，数据库结构迁移必须尽量向前兼容；回滚时如果新版本已经做过不可逆迁移，回滚会失败。因此破坏性迁移需要分两次发布（先兼容旧 schema 的写入，再在下个版本删除旧列）。

建议把服务端作为 Windows 服务运行（NSSM/WinSW，或自带启动器注册为服务），这样升级重启后能自动拉起，不依赖某个登录用户的桌面会话。若继续用 `start.bat`，至少把 `start.bat` 改成“启动启动器”，而不是直接启动 Python。

### 自动检查的策略

- 每 5～10 分钟检查一次，加随机抖动；带 `If-None-Match`/`ETag`，失败用指数退避。
- 清单拉取、服务端包下载、学生端包下载分开重试，不要把三者绑在同一个超时里。
- 尽量避开上课/锁定时间：服务端被重启时，学生端的离线计划仍会继续生效，但正在进行的实时画面、消息和设置连接会短暂中断。建议“自动下载、维护窗口应用”（可配置在夜间或管理员点击“立即应用”）；如果坚持完全静默，至少要保留回滚和健康检查。
- 管理员面板不显示任何更新信息（静默 OTA）；检查/切换/回滚结果只写入服务端日志与 `data/update/` 下的状态文件，需要排查时用 `GET /api/ota/status`。

## 4. 学生端静默更新

### 4.1 谁负责下载

`iLockAgent.exe` 是唯一常驻进程，应该由它负责：

1. 服务端确认“服务端已经是新版本且学生端版本低于目标版本”。
2. 服务端通过 WebSocket 发更新通知（或学生端在每次 hello 里上报版本，由服务端决定）：
   ```json
   {
     "type": "update",
     "version": "0.2.0",
     "url": "/api/updates/client/0.2.0.zip",
     "sha256": "<hex>",
     "size": 159000000
   }
   ```
   `url` 指向**本机服务端**，由服务端校验并缓存 Netlify 下载来的学生端包。服务端应限制同时下载的客户端数量，避免刚上课时 50 台机器一起打满带宽。
3. Agent 用 WinHTTP 下载到临时目录（支持断点续传和超时），校验 SHA-256 与 ZIP 内容，记录 `update-pending.json`。
4. **不要在锁屏期间替换 UI 进程**。以下时刻应延迟：当前锁定中、有老师消息弹窗、正在上传解锁请求。等解锁后立即执行；若学生机长期不关机且一直处于计划锁定中，可以设定一个“最迟在某个非关键时间”策略，但默认宁可延后也不要突然销毁锁屏。
5. Agent 启动独立更新器，自己退出；更新器等待进程退出、替换、重启 agent；新 agent 成功连接服务器并上报新版本后，服务器才认为该设备更新成功。

### 4.2 文件替换与权限

首次安装由 `client/installer/ilock.iss` 生成的 Inno Setup 安装器负责；OTA 不应重复运行安装器，仍在版本目录内完成。`bootstrap.json` 等共享配置应放在版本目录之外（当前 agent 从 exe 同目录读取它，落地版本目录时需要一并调整这个路径，`state.json` 在 `%APPDATA%\iLockClient` 不受影响）。按机器安装还会注册 LocalSystem 的 `iLockService`；OTA 更新必须让特权更新器先停服务或由服务负责切换，不能直接覆盖正在运行的 `iLockService.exe`，更新后也应重新验证服务注册。服务 exe 与其他发布二进制一样需要 Authenticode 签名。

Windows 不能覆盖正在运行的 exe，因此必须有独立更新器和版本目录：

```text
C:\Program Files\iLockClient\
  iLockLauncher.exe / iLockUpdater.exe   # 安装时写入的稳定小工具
  versions\0.1.0\...
  versions\0.2.0\...
  active.txt
```

更新器从 `versions\<new>` 启动或切换 `active.txt`，旧版本留作回滚。更新器自身也可能需要更新，所以每次从新包中取更新器到临时目录运行，或者让启动器保持极小而少更新。

**权限是这里最容易踩的坑。** 当前安装脚本在管理员权限下安装到 `C:\Program Files\iLockClient`，但常驻 agent 是以普通学生用户运行的，它没有权限替换 Program Files 下的文件。静默更新不能靠更新时弹 UAC。可选方案：

- **推荐简化**：安装到每个用户可写的 `%LOCALAPPDATA%\Programs\iLockClient`，或者在安装时为 `iLockClient` 目录授予当前用户修改权限。这样 agent 可以直接更新；代价是学生理论上也能替换文件（但当前方案本来就不构成安全边界，README 已说明）。
- **保留 Program Files**：安装脚本额外创建“最高权限”的计划任务或一个 SYSTEM 权限的更新服务，由它以特权替换文件，再通知用户会话重启 agent。不要尝试在更新时临时提权。

学生端在线记录里上报 `clientVersion` 和更新失败原因。失败版本应进入退避，避免无限“下载失败 → 重试 → 再失败”循环；服务端可以按版本统计成功率，必要时暂停某个版本的批量推送。

### 4.3 回滚与灰度

- 首次激活新版本前保留上一个版本目录；新 agent 60 秒内没有连回服务器（或健康检查失败）则自动切回旧版；服务端记录事件。
- 建议先把一小部分学生机作为灰度样本（例如管理员手动勾选的设备或按教室分批），确认连接、锁屏、设置、消息弹窗都正常后再推送全部设备。即使最终目标是“全部静默”，这个开关也很有价值。
- 服务端先更新自身并健康检查，再推送学生端；服务端没成功切换之前不要动学生端。

## 5. 与现有 iLock 代码的衔接点

| 位置 | 需要增加的内容 |
| --- | --- |
| `server/ilock_server/` | 新增 `ota.py`：后台轮询、签名验证、下载缓存、暂存、健康检查/回滚；`/api/ota/status`、`/api/ota/check`、`/api/ota/apply`；管理面板展示与手动触发。 |
| 服务端配置/数据 | `ota_enabled`、`ota_manifest_url`、`ota_channel`、公钥、最后检查结果、最后一次更新版本；发布包和缓存放在 `data/updates/`（不放进会被替换的代码目录）。 |
| `client/agent/` | `update` 消息处理、下载校验、更新延迟条件、启动更新器、更新结果上报；hello 里上报 agent 版本（当前已有 `version` 字段可继续用）。 |
| `client/` 打包 | `package.json`/exe 版本、包内 `release.json`（版本/平台/文件清单）；发布 zip 统一由 CI 生成，并同时产出服务端包与学生端包。 |
| 签名基础设施 | CI 用离线私钥签名清单；服务器和学生端只保留公钥。发布时先生成清单再上传。 |

当前服务端已有 `device.client_version`、`/api/health` 和 WebSocket 推送，这些都可以直接复用。

## 6. 建议的落地顺序

1. **先做可验证的发布流水线**：CI 生成 versioned 的 server/client ZIP、`manifest.json`、SHA-256 和签名；Netlify 只做静态托管。用测试域名跑通“发布 → 服务端校验下载”。
2. **服务端下载与校验，不自动切换**：增加 OTA 状态 API 和管理面板，先让管理员确认包完整，再手动触发切换。验证启动器 + 版本目录 + 回滚。
3. **服务端自动应用**：在 2 稳定后加维护窗口/自动应用。
4. **学生端更新器**：先解决安装权限和 Program Files 写入问题，再接入 agent 的下载/延迟/回滚。先灰度，最后全量。
5. **可观测性**：更新事件、失败重试、版本分布；之后再做更强的灰度策略。

最后强调两点：不要让学生端直接依赖 Netlify 的可用性和带宽；不要让“下载一个 ZIP 并覆盖运行目录”成为没有签名校验和回滚的路径。对教室这种“一次性影响很多台机器”的场景，**签名 + 缓存 + 版本目录 + 健康检查回滚**比更新速度更重要。
