# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0 a minor version can
contain breaking changes; the plugin wraps DSH terminal services that are not published
extension points, so a DSH minor release may need a plugin release.

## [Unreleased]

### Fixed

- **Windows 启动器的 stdin 所有权（#99）**：`bin/dsh-ssh.mjs` 在启动 ssh 前暂停 readline 并恢复 Raw Mode，避免父进程与子进程争抢密码、命令和全屏输入；只有退出并返回菜单时才恢复读取。新增大段输入原样到达、退出后菜单指令仍可读取的回归测试；真实 Windows conpty 未在本机覆盖。

## [0.15.1] - 2026-12-28

### Changed

- **对齐 DSH 0.4.0-rc.1**：`engines.dsh` 与相关 peer 范围放宽到 `<0.5.0-0`，CI / release workflow 固定 0.4.0-rc.1（Cordis 4.3.0、schemastery 3.21.0）。设置页的 Remote 命名空间同时监听 0.4 的 `remote:<name>` 与旧版 `remote.<name>`，同一服务只绑定一次，保留旧 DSH 兼容性。0.4.0-rc.1 peer 包下 320 项测试通过（0.3.0-rc.5 为 318 项）；rc1025 真实装载、终端、文件与命令完成标记通过，rc1026 设置页更新检查通过。

### Fixed

- **DSH 0.4 更新检查恢复**：Remote 网关要求 `pluginManager/listBundles` 带一个 `options` 参数，零参调用会在发包前被拒绝。安装来源读取与安装后版本复核都改为 `listBundles({})`，修复设置页误报「暂时读不到插件管理器」。

## [0.15.0] - 2026-12-27

### Fixed

- **命令结束标记（完成检测）修复——不再只能等到超时**：
  - 远端 `PROMPT_COMMAND` 发出的 OSC 结束标记被切在两个 PTY chunk 之间时，原扫描会把它整个丢掉，
    `remote_run` 收不到结束事件，只能等 `timeout_ms` 到了才返回。现在跨块的标记会在下一块补齐
    （15 字节标记任意位置切开都能识别）。
  - 多行命令会被交互 shell 逐行执行、每行结束各发一个标记，原逻辑在第一行结束时就返回 `done`，
    后续行仍在终端里继续跑、还会打乱下一次命令的归属。现在多行命令包成 `{ ... }` 一个复合命令，
    整段结束才返回，回显整块跳过；单行命令的输入与显示不变。
  - OSC 校准失败时，`doEnsureFraming` 在尝试前就把 `framing` 设成了 `sentinel`，导致 `__dsh`
    函数框架兜底永远走不到、只能落到 inline；现在按 `osc → __dsh 函数 → inline` 正常回退。
  - inline 兜底的尾标记原先与命令拼在同一行，命令里的 `#` 注释会把尾标记一起注释掉、只能超时
    （如 `echo HI # note`）。现在开始/结束标记与 `{ ... }` 命令块各占一行。
  - 远端 `PROMPT_COMMAND` 钩子被覆盖或丢失后（`source ~/.bashrc`、嵌套 shell 等），之后每条命令
    都只能等到超时。现在 `remote_run` 超时且屏幕已回到提示符时，会如实说明「没有收到 shell
    结束标记」并重置探测，下一条命令自动重装钩子。

### Changed

- **对齐 DSH 0.3.0**：`engines.dsh` 从 `>=0.2.1-rc.2 <0.3.0-0` 放宽为 `>=0.2.1-rc.2 <0.4.0-0`
  （0.3.0-rc.* 之前会被 `incompatible-version` 直接拒装）；peer 依赖同步——`cordis`
  `>=4.0.5 <5.0.0`、`dsh-home-paths` / `dsh-tools` `>=0.2.1-rc.2 <0.4.0-0`。
  CI / release workflow 固定的 DSH 版本改为 `0.3.0-rc.5`（schemastery `3.20.1`）；README 徽章、
  `docs/compat.md`、`docs/verify-e2e.md`、`docs/usage.md` 同步。
- 已在真实 DSH `0.3.0-rc.5`（Linux，Node 24.24.0）安装里装载验证：`apply → spawnTerminal/shells/retain
  wrapped → tools registered → routing section registered`，面板状态路由 200、客户端 bundle 正常下发；
  0.3.0-rc.5 与 0.2.2-rc.1 两套 peer 包下 `npm test` 均 310 项通过。真实浏览器/PTY 点击流程尚未验证。

### Tests

- `tests/console.test.mjs` 新增 4 项：D 标记跨 chunk 切分（每个字节位置）、多行命令包装、回显整块跳过、
  inline 框架尾标记独立成行。
- 新增 `tests/console-bash.test.mjs`（7 项，真实 bash 单流管道）：OSC 正常路径、多行命令、`#` 注释、
  无钩子注入、钩子丢失自愈、`__dsh` 函数框架与 inline 回退。

## [0.14.0] - 2026-11-20

### Added

- **结构化远程文件阅读与编辑**：Markdown 默认显示安全排版后的阅读视图，支持常用标题、列表、表格、引用、代码块和 HTTP(S) 链接；JSON/YAML 的阅读与编辑视图带行号和语法高亮。JSON 严格解析并可格式化，YAML 检查常见缩进、引号与 flow 括号错误；错误定位到行列并同时阻止按钮和 Ctrl/Cmd+S 保存。阅读预览与编辑共用当前草稿，不会自动写回远端。

### Changed

- **远程面板按当前工作流组织**：置顶、已连接、最近连接优先展开，普通分组默认折叠；主机行明确保留
  「连接 / 文件」，置顶、分组和跳板诊断收进更多菜单，异常不再以整行长红文抢占列表。
- **会话与文件上下文更清楚**：新终端与文件 Tab 带主机名，文件页固定显示连接状态；路径改为面包屑，
  支持主目录、上级目录和路径编辑，点选目录即可改变上传位置。

### Fixed

- **面板路由跨热更新幂等**：插件管理器热更新不一定调用旧实例的 dispose，旧路由会占用路径，
  新版只剩部分路由可用。现在以 webServer 实例为键在 globalThis 上保存 disposer，重新 apply 时
  先替换旧路由；旧实例晚到的 dispose 不会误删新路由。升级自没有该注册表的旧版本仍需完整重启一次。

### Tests

- 客户端与组件测试 48 项通过；GitHub Actions 通过。Tester rc1022 面板工作流 7 项通过，
  rc1023 结构化文件功能 5 项通过，rc1024 最终视觉复核通过；证据含真实登录会话截图、
  连续录屏、界面外磁盘复核与打码素材。验收远端为本机 demo sshd，深色主题未覆盖。

## [0.13.0] - 2026-11-19

### Changed

- **文件浏览改为独立「远程文件」Tab**：不再挤在主机面板底部。新页面采用 DSH 原生风格的
  逐层展开文件树、文件类型图标与文档式编辑器；默认从远端 home 开始，可切换活着的终端，
  点文件进入独立编辑页，保存 / 下载 / 二次确认删除都在同一页。主机面板的「终端与隧道」
  行新增「文件」入口。数据源与安全边界不变，仍复用已认证 ControlMaster，不建立第二条连接。
- 新增只读 `files/home` 路由解析远端 home，不再猜测 `/home/<user>`（macOS、NAS 路径不同）。
- README 用已验收的新文件树截图与 50 秒打码录屏替换旧内嵌文件区短片。

### Fixed

- **重新前往当前根目录不再空白**：相同 root 显式重读，非法路径纠正后不再需要手点刷新。
- **编辑页即时显示保存成功**：保存完成后 footer 直接显示「已保存」。
- **二进制读取失败不再出现可编辑框**：读取错误单独处理；失败时不渲染 textarea，保存与还原禁用，
  `saveFile` 也有硬 guard，不能写回二进制路径。
- **面板上传超限有明确反馈**：浏览器先检查 32 MiB；服务端超限返回可读 413，不再直接砍 socket。
- **超限提示显示精确字节数**：32 MiB + 1 显示 `33,554,433 字节`，不再被四舍五入藏掉。

### Tests

- 非集成测试 243 项通过，含独立 Tab、路径、上传边界、home 路由与请求体测试。
- Tester 真机验收：rc1017 主流程 9 项通过；rc1019 二进制、32 MiB / +1 字节、保存挂起通过。
  证据含截图、一镜到底录屏与打码版，环境为隔离 DSH_HOME + 本机 demo sshd；未覆盖 Windows。

## [0.12.0] - 2026-11-18

### Added

- **三向端口转发**：`remote_forward` 除 `-L`（本地端口转远端）外，新增 `kind=D`（本地 SOCKS5 代理）
  与 `kind=R`（远端端口转回本机）。都复用已认证的 ControlMaster、只绑回环；`-R` 就绪判定回远端探测
  （bash `/dev/tcp`），远端没有 bash 时明确返回「未能验证」；`-D`/`-R` 的取消标记与建立标记一致。
- **`remote_metrics`（只读健康快照）**：一次 ssh 采集 uptime、1/5/15 分钟负载与核数、内存、根盘占用，
  百分比由采集数字算出，读不到就明说读不到；不装包、不留常驻进程，PTY 回退通道同样可用。
- **`remote_audit_timeline`（审计回放）**：把审计按会话聚合成时间线——起止时间、命令数与失败数、
  传输、转发、审批与最近一条命令；不含屏幕内容，也不含用户手敲的文本。

- **面板从「主机列表」变成「能干活的工作台」**：
  - 状态行：终端 / 隧道 / 24h 命令（失败数），15 秒自动刷新，页面隐藏时跳过。
  - 会话视图：本会话活着的终端与隧道。
  - 最近活动：按会话的时间窗、命令数、传输数。
  - 文件区：浏览、编辑（≤256 KB 文本）、上传、下载、删除，走同一条已认证连接。
  - 主机分组 / 置顶：偏好只存浏览器 localStorage，不写宿主配置；置顶组恒在最前、命名组按字序、
    未分组垫底。
  - 跳板链路：副标题显示「经 bastion → gw」，成环 / 跳板未定义显示红色「跳板异常」+原因；
    配置层静态校验，不发起 ssh、不碰凭据。
  - 设置页「从 SSH 配置导入」预览：可导入 / 已存在 / 跳过（通配、`!`），可导入项带 User/Port/跳板，
    勾选后只追加草稿，保存仍由用户确认。
  - 窄屏布局：<420px 收紧，390px 无横向溢出。
- 宿主新增只读路由（同源、no-store）：`state.json`、`files.json`、`files/read`、`ssh-config.json`、
  `hosts-meta.json`；写路由（上传/删除）要求 POST + 同源 + 随机令牌（只经同源 state.json 下发）
  + `application/octet-stream`，敏感路径（/etc、~/.ssh、shell 配置）一律拒绝，改配置仍走带审批的
  `remote_upload`。
- **README 精简到「为什么不同 + 亮点 + 30 秒上手」**：中文版 624→88 行，英文同步；技术细节迁到
  `docs/usage.md` / `docs/security-model.md` / `docs/troubleshooting.md`；新增 24 秒面板亮点短片
  `docs/images/panel-highlights.mp4`（Tester 打码验收录屏剪辑），核心人机同屏 GIF 保持不变。

### Fixed

- **路由注册顺序**：`apply()` 早于 `webServer` 服务就绪，`ctx.get('webServer')` 恒为 undefined，
  导致面板路由在真实安装里全部失效；改为 `ctx.inject(['webServer'])` 等依赖到位再注册。
- **导入预览的接线**：`discoverHosts()` 自己解析 ssh config，被当成 known 列表，导致「可导入」
  永远为空；现在 known 只算用户配置过的（`config.hosts` 行 + hosts.tsv 纯别名）。
- **状态路由性能**：不再每次全量解析最多 5×8 MB 审计；按每个文件 size+mtimeMs 指纹缓存解析结果。
- **列目录路径穿越**：`files.json` 原先只查绝对路径，未拒 `..` 段，统一走 `validateRemoteFilePath()`。
- **危险命令分级**：命中项标 `destructive` / `irreversible` / `session` 三级 + 中文原因，审计带 `risk`；
  只改解释，不新增规则、不改变拦截时机。

### Changed

- **Windows 限制写清楚**：面板文件区在 Windows 上不可用（需要 ControlMaster socket），
  README 与 compat.md 明确标注；agent 的文件工具仍走 PTY 回退（≤1 MiB）。
  Windows 支持状态为「用户实测通过」（issue #26）。

### Tests

- 新增 HTTP 层路由测试（`tests/routes.test.mjs`）：同源、令牌、方法、Content-Type、路径校验、
  no-store、`ctx.inject` 延迟注册；以及审计指纹缓存与跳板链路纯函数测试。
  真机 UI 验收由 Tester 完成（rc1014 / rc1015，截图 + 一镜到底录屏 + 打码版）。

## [0.11.0] - 2026-11-17

### Added

- **主机面板重做**：主机多于 4 台时出现搜索框；按最近连接排序；没有配置主机时给空状态引导；
  搜索无结果时给出「没有匹配「xxx」的主机」和「清空搜索」。
- **最近连接记忆**：连接时间只写在浏览器本地（localStorage，最多 20 条，30 天过期），面板副标题显示
  「上次连接 · 12 分钟前」，并据此排序。不写宿主配置、不进审计、不发网络请求。
- **连接错误翻译**：`Permission denied (publickey)`、`Connection refused`、`Could not resolve hostname`、
  `Host key verification failed` 等常见 ssh 报错翻成下一步该检查什么；识别不了的原样保留。

### Changed

- **主机行改为安静的列表**：默认透明、hover 提亮、键盘焦点有可见描边；面板底部三句提示合并成一行，
  版本号贴右。窗口宽度不变，信息密度提高但不增加视觉噪音。

## [0.10.12] - 2026-10-31

### Added

- **设置页底部的 Star 引导**：侧栏「插件」→ dsh-remote-console 的主机列表表单底部多一行
  「用着顺手？给个 ⭐ Star」，新窗口打开 GitHub 仓库。纯展示链接，不发网络请求、不改任何设置逻辑。
- README（中/英）在演示 GIF 下方加了一行 Star 引导；npm 页面上的 README 随本版发布一起刷新。

### Changed

- 文档校正：README 的测试数从 196 改为 197（设置页 Star 链接新增 1 个渲染测试）。

## [0.10.11] - 2026-10-31

### Changed

- **去掉侧栏面板里的「有新版本」提示**：只保留设置页那套（按安装来源查 + 一键更新，对齐 ds-bot）。
  面板底部仍显示当前版本，但不再做更新检查——面板首开不会被 GitHub 请求拖慢，也少一处重复的版本来源。
  旧的 `panel-update` 缓存不再使用（残留键会被忽略）。

## [0.10.10] - 2026-10-31

### Fixed

- **「点更新 → 刷新后版本没变」的静默失败**：plugin-manager 的 `installBundle` / `removeBundle` 也返回 `{ ok, value }` 包膜，
  而 `runHotUpdate()` 只读顶层字段，于是 `value.error.code === "already-installed"` 被当成成功：写 pending 标记、刷新页面，
  实际什么都没装；「卸载 → 安装」的兜底分支也永远不会触发。现在统一解包包膜，并在安装后用 `listBundles` 复核目标版本，
  没装上就报 `INSTALL_UNCONFIRMED`（如实失败），不再假成功。
- **本地/镜像 registry 的更新检查也修了**：`manager.registries()` 同样是 `{ ok, value }` 包膜，`registryPlan()` 没解包时
  会永远回退官方 npmjs，本地私有 registry（Verdaccio）或镜像用户的更新检查查错了地方。现在统一解包；读取失败时
  官方与镜像都问一遍，不再只锁一条路。
- **更新失败不再「闪一下就没了」**：更新期间插件会被卸载/重装，设置页组件随之销毁，失败状态只存在内存里，
  用户只看到「正在安装新版本…」然后回到更新按钮——等于静默失败。现在把更新尝试（installing / failed）落盘，
  刷新后仍能把失败原文显示出来；长时间停在 installing 且版本没变时提示「上次更新似乎中断了」。另外安装失败后
- **失败原因不再显示成 `[object Object]`**：DSH 的 error 可能是 `{ message }`、`{ code, diagnostic }` 或嵌套对象，
  现在统一用 `errorText()` 转人话（message → diagnostic → code → JSON），安装/卸载/更新提示都走它。
- **失败提示只显示关键行**：pnpm / registry 的报错常常是多行长文，整段塞进设置页会把界面撑爆；现在红字取
  `ERR_*` 或 `HTTP 4xx/5xx` 附近的关键片段（超过 180 字符截断），完整原文放在 `title` 里 hover 可看。
  会尝试把插件重新启用（卸载成功、安装失败会把插件留在停用状态），不让用户手里没插件。

## [0.10.9] - 2026-10-30

### Fixed

- **面板里多出一个只写 IP 的重复入口**：登录成功后 `hosts.tsv` 会记下这台机器，但读回时把第一列当别名，
  于是「设置页里的 `demo@127.0.0.1:2222`」旁边又多出一个 `127.0.0.1`。现在带 `user`/`port` 的行按
  `user@host:port` 还原成直连目标（`--target`），并按 `user`/`host`/`port`（缺省端口按 22）与设置页去重；
  `user`/`port` 都为空的行才当别名。

## [0.10.8] - 2026-10-30

### Fixed

- **更新检查在 0.10.6/0.10.7 上整体失效（真根因）**：DSH 的 Remote 调用返回的是 `{ ok, value }` 包膜（官方插件管理器自己也是
  `bundles.value.map(...)`），而 `installSpecOf` 按**裸数组**解析，`Array.isArray` 恒 false → 有插件管理器也永远读不到安装来源，
  「有新版本 / 更新到 / 慢网超时」整条链路都走不到。现在正确解包，`source` 缺失时按 `包名@版本` 兜底成 registry。
- **区分「没有插件管理器」和「暂时读不到」**：`manager` 不存在时显示「当前 DSH 未提供插件管理服务，请手动安装新版本」（确定结论、不给重试）；
  管理器在但 `listBundles` 返回 `ok:false` 或读不到时才提示「点重新检查重试」。两种情况都不写缓存。

## [0.10.7] - 2026-10-30

### Fixed

- **Windows Desktop 两处修复（issue #26）**：
  1. 启动器现在解析真正的 Node 可执行文件。DSH Desktop 的 Host 跑在 Electron 里，
     `process.execPath` 是 App 而不是 node，用它启动等于再拉起一个 App 实例，终端一开就退出；
     现在按「`DSH_RC_NODE` → execPath 本身是 node → Desktop 自带的 Node → 兜底 execPath」顺序解析。
  2. Windows PTY 写入按 8 字符、每片 12ms 分片，修复长命令中间丢 16 字节（ConPTY 丢帧）。
     分片参数可用 `DSH_RC_WRITE_SLICE` / `DSH_RC_WRITE_GAP_MS` 覆盖。

- **「SSH 远程」面板首开崩溃（0.10.6 回归）**：0.10.6 重构更新检查时删掉了 `fetchLatestRelease`，但侧栏面板还在调用它，
  全新浏览器（没有更新缓存）首开「SSH 远程」会 `ReferenceError`、整块面板空白。现在补回该函数并用独立缓存（30 分钟），
  不再混进设置页的安装来源判断；新增回归测试（让 `useEffect` 真执行，直接抓这类首开崩溃）。
- **检查更新的失败结果不再写缓存**：超时/不可达也会写进 10 分钟缓存，网络恢复后仍然显示「检查更新失败」。现在只有拿到结论
  才写缓存——path / tarball / 不带 tag 的 git 属于「确实不提供一键更新」，而 unknown 和查询失败只是这一次没问到，不写、下次重查；
  缓存键升到 v2，旧版本写进去的失败条目直接作废。
- **CLI 安装的用户拿不到「更新到」入口**：插件管理器比设置页晚挂上时读到 `unknown` 并被缓存，页面显示「当前安装来源（unknown）
  没有可查询的更新源」。现在读安装来源会短暂重试一次；仍读不到时提示「暂时读不到插件管理器，点重新检查重试」，不写缓存也不冒充结论。

## [0.10.6] - 2026-10-30

### Changed

- **更新机制对齐 ds-bot**：查更新前先判断这个 profile 当初是怎么装的——npm registry 安装按 DSH/pnpm
  配置的 registry 顺序查（镜像优先，查不到再退公共源），带版本 tag 的 git 安装查 GitHub release，
  本地目录 / `link:` 安装不再提示一键更新（避免覆盖开发目录）。检查结果缓存从 6 小时缩到 10 分钟；
  安装时先直接 `installBundle`（非 HMR 部署可原地升级），被 `already-installed` 拒绝才退成
  「卸载 → 安装」，失败仍自动装回当前版本。

## [0.10.5] - 2026-10-29

### Fixed

- **更新后如实提示是否需要重启**：宿主 HMR 能就地重载插件，但客户端 bundle 图按启动时解析到的路径缓存
  （`dsh-client-modules` 的 `sourceKey = baseUrl + 包名`，路径变了也不重建）。升级如果换了安装来源
  （本地目录 / `link:` → npm），浏览器会继续跑旧 bundle。现在点更新时记下目标版本，刷新后自检：真的
  换掉了才算成功；还是旧版本就提示「重启 DSH 一次生效」，并且不再重复显示「更新到」按钮。

## [0.10.4] - 2026-10-29

### Added

- **设置页一键热更新**：配置页打开时自动检查 GitHub 最新 Release（缓存 6 小时，可「重新检查」），
  发现新版本且 npm 已同步后显示「更新到 vX.Y.Z」。更新走 DSH 插件管理器的「卸载 → 安装」，
  HMR 把改动热应用到运行中的进程（不需要重启），完成后自动刷新页面加载新的客户端 bundle；
  安装失败自动装回当前版本并显示错误原文；DSH 判定必须重启时如实提示。没有
  `remote.pluginManager` 的部署禁用按钮并提示手动更新。

### Fixed

- **设置页保存被 DSH 整体拒绝（0.10.3 回归）**：`maxTransferMB` 声明成了普通字段，而 DSH 的
  `SettingsForms.write()` 只允许写 volatile 字段，设置页每次保存都被
  `Config field "maxTransferMB" is not volatile` 拒绝——主机列表也一起写不进去。现在该字段
  标成 volatile，读取时先拆开 schemastery 的 `{ get() }` 包装再按 1–2048 夹取。
- **保存失败不再只显示一个 false**：有 `remote.settings` 服务时直连写入，每轮现读 revision、
  冲突才自动重试，其它错误把原始 `error.message` 显示在页面上；没有该服务时退回 configForms
  并显式传现读 revision。整体写入失败但主机列表写入成功时，界面标成「主机已保存、上限没写进去」
  的 warning，而不是把两者都说成失败。
- **设置页的直连写入 / 一键更新改为等待具体命名空间服务**：`remote.settings` 与
  `remote.pluginManager` 在 cordis 里是各自独立的服务；之前只等 `remote`，命名空间还没挂上时
  回调就跑了，错误可见性和更新按钮会静默退化。现在分别
  `inject(['remote', 'remote.settings'])` 与 `inject(['remote', 'remote.pluginManager'])`。

## [0.10.3] - 2026-10-28

### Added

- **单文件传输上限可配**：`remote_upload` / `remote_download` 的上限从写死的 256 MB 变成配置项。
  设置页「主机列表」同一个卡片里新增「单文件传输上限（MB）」输入框，范围 1–2048，保存后立即
  生效（不用重载插件）；无界面部署可用 `DSH_RC_MAX_TRANSFER_MB` 环境变量，设置页里的值优先。
  配置写错时退回默认 256 MB，不会把上限变成「无限制」或 0。超限报错会直接说明去哪改。
  没有 ControlMaster 的 PTY 通道仍是 1 MiB 硬上限（终端分块传输的物理限制，与本设置取较小值）。

### Changed

- **引导模型选对通道**：新增系统提示选路规则（只在存在已连接终端时注入，没有终端时不占 prompt）、
  两个工具描述改成「意图优先」（`remote_run` 是用户正在看的可见通道、属预期用法；
  `remote_exec` 用于纯数据采集、需要 tty 时必须换 `remote_run`），并在结果里纠正误用：
  `remote_run` 输出过大时提示下次用 `remote_exec`；`remote_exec` 命中「需要 tty / 密码」类报错时
  提示改用 `remote_run`；`remote_status` 顶部新增通道摘要与选路提示。

### Fixed

- **插件重载后设置页保存必失败**：设置页不再 `dispose()` 宿主 `configForms` 里缓存的共享 form。
  插件行禁用再启用会触发客户端插件卸载，旧代码在 effect 清理里把宿主这个 form 一起 dispose，
  重新挂载时 `configForms.get()` 仍返回同一个已 dispose 的实例，`mutate` 一律返回 false
  （revision 冻结不动），所有保存都失败。现在 form 的生命周期完全交给 `configForms`，卸载只
  清理本插件自己的 slot 注册。
- 失败诊断不再缺失原因：`mutate` / `set` 返回 false 时也把原因写进诊断串；「重新加载」按钮的
  提示改为如实说明它会刷新页面、当前草稿会丢（之前写「草稿保留」）。

### Security

- **工具按会话隔离终端（修越权）**：之前同一宿主进程里的任何会话都能通过 `console_pid` 操作
  别人的终端——不传 pid 时 `newestConsole()` 也不带会话过滤，等于可以读别人屏幕、在别人已登录的
  终端里执行命令、上传下载文件。现在解析终端时比对 `cover.sessionId`（spawn 时取自
  `DSH_SESSION_ID`）与调用方会话（`exec.agent.id`），不匹配直接 `CONSOLE_FORBIDDEN`；
  `remote_status` 只列本会话的终端；审计记录新增 `session` 字段，可从 `pid` 追到会话。
  两边信息缺失时（老版本 DSH、插件自测、手动登记的终端）退回旧行为，不误伤。

## [0.10.2] - 2026-10-28

设置页「主机列表」重做，并修掉首次保存就报冲突的问题。

### Changed

- **主机列表改成逐条列表**：每台主机一行、带「删除」；下方输入框 +「添加」（回车也能加）；
  保存 / 取消 / 重新加载；空态提示。注释行（`#`）同样保留，不再是一个大文本框。

### Fixed

- **首次保存报「设置可能已被别处修改」**：保存时不再携带可能过期的快照修订号，由服务端用最新
  修订号判定；第一次被拒会在 400ms 后自动重试一次，仍失败则改用单字段写入兜底。
- 仍失败时提示里带诊断串（status/revision/writable/mode/attempts）并在 Console 打一条 warn，
  草稿保留、旁边有「重新加载」按钮，方便把失败原因原样回传。

## [0.10.1] - 2026-10-28

主机列表「找不到入口」修正：设置页在两个位置出现，并且不依赖设置页也能管理主机。

### Added

- `remote_host_add` / `remote_host_list` / `remote_host_remove`：直接读写 `hosts.tsv`
  （插件数据目录，0600），没有设置页、没有终端也能加/删/查看主机；`remote_host_list` 会标出
  每个主机来自 ssh 配置、设置页还是 hosts.tsv。
- 设置页同时注册到 `plugins.bundle.config`（插件包详情页顶部的配置区）和
  `plugins.row.config`（「部件」里那一行的配置按钮），不用再猜入口在哪。
- 侧栏 SSH 面板底部加「主机：插件页配置」提示。

### Changed

- README 主机管理章节重写：写清两条精确路径（插件 → 包卡片 → 主机列表；或行「部件」→ 配置），
  以及「让 agent 添加」的替代方式与两者存储位置的区别（`config.hosts` vs `hosts.tsv`）。

### Fixed

- **设置页完全不出现的根因**：客户端插件可能先于 DSH 设置服务加载，之前用一次性
  `ctx.get('configForms')` 判断，拿到 `undefined` 就永久跳过了注册。改为 `ctx.inject(['configForms'], …)`
  等服务出现后再注册，加载顺序不再影响设置页。
- 主机写法的端口范围校验：`host:99999` 这类非法端口会被拒绝，不再写进 hosts.tsv。

## [0.10.0] - 2026-10-28

Windows 支持（实验性）：终端与 agent 工具都能用，走的是 PTY 回退通道。

### Added

- `bin/dsh-ssh.mjs`：没有 bash 的平台用的 Node 包装器，菜单、`--host` / `--target` /
  `--ask-target`、rendezvous 与 bash 版一致；不传 `-M` / `-S`（Windows OpenSSH 没有
  ControlMaster），rendezvous 里 socket 留空。
- Windows 启动器改成 `node dsh-ssh.mjs --host|--target <spec>`（用 DSH 自带的
  `process.execPath`，不需要系统另装 Node）；`wrapSpawnTerminal` 能识别这种启动器。
- PTY 回退通道：终端没有 socket 时，`remote_exec`、`remote_upload` / `remote_download`、
  `remote_read_file` / `remote_write_file` 自动改走同一个 PTY——命令与数据出现在用户窗口，
  base64 分块传输（单文件 ≤1 MiB），仍然做 sha256 校验。
- `remote_forward` 在 PTY 通道下明确返回 `FORWARD_UNAVAILABLE`（没有可复用的已认证连接）。
- `remote_status` 增加 `transport: socket|pty`；工具输出里标注当前通道。

### Changed

- README / `docs/compat.md` / `SECURITY.md` 更新 Windows 状态：从「不支持」改为「实验性支持」，
  写清哪些能力打折、哪些不可用，以及验证边界（CI 没有 Windows，逻辑用 Linux 等价路径验证）。

### Tests

- `tests/windows.test.mjs`：Node 包装器（dry-run 参数、菜单、新建主机、rendezvous 无 socket）、
  Windows 启动器形态、spawnTerminal 识别、以及**无 socket 时工具真的走 PTY 并落盘/校验**。
- `tests/pty-transport.test.mjs`：真实 shell 上的分块 base64 写入、读回、截断、sha256、上限拒绝。

## [0.9.0] - 2026-10-28

主机管理设置页：不用再手改 `~/.ssh/config` 或 `hosts.tsv`，在 DSH 插件页里就能维护面板的主机列表。

### Added

- 插件行设置页「主机列表」：侧栏「插件」→ `dsh-remote-console` 行 → 配置。每行一个远端
  （ssh 配置别名，或 `user@host[:port]`），`#` 开头为注释；保存写进该行 profile patch 的
  `config.hosts`，宿主随即生成/清理侧栏「SSH 远程」里的启动器。
- 宿主新增 `Config`（`@deepseek-ai/schemastery`，`hosts` 为 `volatile()` 字段），并把它
  作为新的 peer 依赖；CI/发版工作流安装对应版本。
- `bin/dsh-ssh` 新增 `--target <spec>`：面板里配置的 `user@host:port` 直接进 ssh、跳过菜单；
  与「新建会话」的 `--ask-target` 共用同一套解析（含 IPv6 不误拆端口）。
- 设置页只在部署提供 DSH 设置服务（`ctx.configForms`）时注册；没有该服务时页面不出现，
  终端功能不受影响。

### Changed

- 启动器生成区分两条路：ssh 别名用 `--host`，直连目标用 `--target`；设置里删掉的主机会在
  下一次生成时清理，不会留在下拉里。

### Tests

- `tests/settings-host.test.mjs`（Config 解析、行过滤、启动器生成与清理）与
  `tests/settings-client.test.mjs`（有/无 configForms 的注册行为、版本一致）。

## [0.8.0] - 2026-10-28

跨会话审计日志：agent 在这台机器上做过什么，不再随着关终端一起消失。

### Added

- `audit/audit.jsonl`：**跨会话保留**的审计日志。只记 agent 的动作——命令文本（沿用脱敏规则）、
  退出码、审批结果（批准/拒绝/无审批服务）、传输路径与字节数/sha256、端口转发、连接起止；
  不含屏幕输出，也不含用户手敲的内容。8 MB 滚动、保留 5 份、文件 0600、目录 0700。
- `remote_audit_read(cursor, max_bytes?, tool?)`：增量读取审计日志，可按工具过滤；没有活终端也能用。
- `remote_audit_export(local_path, format?)`：导出为 `jsonl` 或 `csv`（固定列，0600），
  便于归档、交给别人核对或在卸载前留档。
- `DSH_RC_AUDIT=off` 可停止写入审计（读取/导出已有记录不受影响）；`remote_status` 显示审计文件
  路径与大小；侧栏面板底部显示「审计：audit/」提示。

### Changed

- 明确区分两条日志：`logs/` 是现场回放（含屏幕输出，PTY 结束即删），`audit/` 是审计
  （跨会话保留，不含屏幕内容）。README 安全模型、数据目录、环境变量表与 SECURITY.md 同步说明。

## [0.7.1] - 2026-10-28

### Fixed

- npm 包页面上的相对链接与截图：README 里的 `docs/compat.md`、`SECURITY.md`、`CONTRIBUTING.md`、
  `docs/images/*.png` 等引用改为 GitHub 绝对地址，npm 页面不再出现 404 链接和裂图
  （仓库内浏览不受影响）。

## [0.7.0] - 2026-10-28

文件传输与端口转发：agent 现在能在**用户已经登录的那个连接**上搬文件、开隧道，
不需要第二次认证，也不接触任何凭据。

### Added

- `remote_upload` / `remote_download`：经已认证的 ControlMaster socket 流式传输，
  两侧比对 sha256，默认不覆盖（`overwrite: true` 才覆盖），单文件上限 256 MB。
  下载先写临时文件、校验通过才原子改名，失败不会破坏本地已有文件。
- `remote_read_file` / `remote_write_file`：读写远端小文本（默认 128 KB、写入上限 256 KB），
  内容走 stdin/exec 通道，不会出现在用户终端窗口里；二进制文件拒绝当文本显示。
- `remote_forward`：`start` / `stop` / `list`，等价于
  `ssh -N -L 127.0.0.1:<local>:<remote_host>:<remote_port>`，只绑回环地址；
  终端结束、`remote_close`、插件卸载时统一取消。
- 敏感路径写入审批：写 `~/.ssh`、`/etc`、`/root`、`/boot`、sudoers、systemd unit、
  shell profile 会走 `ctx.approval` 一次性审批，没有审批服务时 fail closed。
- 真实 sshd 集成测试（`tests/sshd-harness.mjs` + `tests/integration-sshd.test.mjs`）：
  自己起临时 sshd，覆盖包装器登录、master 复用、1 MB 上下行 sha256、端口转发、退出码透传；
  机器上没有 `ssh`/`sshd` 时整组跳过。CI 增加对应步骤。
- `docs/compat.md`：DSH 版本 × 平台 × 能力兼容矩阵；README 增加中英「故障排查」7 条。
- `scripts/bench.mjs`：SSH 通道基线（master 建立、exec 往返 p50/p95、1 MiB 上传/下载），
  README 给出 loopback 实测数字与复现方法。

### Changed

- `engines.dsh` 收紧为 `>=0.2.1-rc.2 <0.3.0-0`：`0.3.0-rc.*` 不再被静默放行。
- `DSH_SSH_CONFIG` 现在同时作用于终端包装器与 exec/传输/转发通道（此前只有包装器读它），
  避免「终端连 A、工具连 B」。
- README 工具表补到 11 个，并说明文件/转发复用同一个已认证连接、必须有活着的终端。

### Fixed

- 端口转发在多路复用下的停止语义：`-S` 指向已有 master 时 `ssh -N -L` 客户端会在请求成功后
  立即退出，监听由 master 持有；停止改用 `ssh -O cancel`，关终端时也能正确回收。

## [0.6.7] - 2026-10-25

### Added

- README screenshots: the right-sidebar panel and the agent running commands in the user's
  terminal. Real host names are redacted in both.
- `SECURITY.md` (English and Chinese): supported versions, private reporting through GitHub
  Security Advisories, what the plugin promises, and known limitations.
- A weekly `DSH next compatibility` workflow: installs the DSH `next` peer packages and runs
  the tests, so a DSH change that breaks the wrapped services shows up before users upgrade.

### Changed

- Positioning: the README intro (both languages), `package.json` description and the GitHub
  About text now lead with "you and your agent share the same terminal"; the SSH login detail
  moved to the second sentence.
- README links to `SECURITY.md` and the development/release documents.

## [0.6.6] - 2026-10-25

### Added

- Release process: CI workflow (tests + release metadata) and a release workflow that
  validates the tag against `package.json`, publishes to npm with provenance through
  Trusted Publishing, and attaches the packed `.tgz` to the GitHub release.
- `CONTRIBUTING.md` / `CONTRIBUTING.zh.md`, `AGENTS.md`, a pull request template, and a
  real-device release checklist.
- `scripts/check-release.mjs`: one check for version / client `VERSION` / CHANGELOG section /
  market index consistency.
- GitHub Pages serves the market index from the repository (`market/index.json`), so the
  index no longer depends on a CDN's branch cache. `.nojekyll` added.

### Changed

- `CHANGELOG.md` follows Keep a Changelog with an `Unreleased` section and compare links.

## [0.6.5] - 2026-10-24

插件的市场索引换成可更新的托管方式，并修正索引里「指向未发布版本」的问题。

### Changed

- **索引 URL 改用 jsDelivr 镜像**（随后在未发布提交中改为 GitHub Pages）：
  `https://cdn.jsdelivr.net/gh/cccodder/dsh-remote-console@main/market/index.json`。
  受限网络里 `raw.githubusercontent.com` 不通而 jsDelivr 可用；README 同时写了 raw 原链和
  「自托管一份 `market/index.json`」的兜底，索引内容完全相同。
- **`scripts/market-index.mjs` 只保留 npm 上真实存在的版本**：上一版把从未发布过的
  0.6.3 也写进了索引，用户点到会装不上。现在会读 npm registry 的版本表过滤历史条目，
  并用 registry 的发布时间；离线时才保留本地历史。

### Tests

69 个（索引测试的基准 URL 同步更新）。

## [0.6.4] - 2026-10-24

发布到 npm，并附带 DSH 插件市场索引（format 1），第三方插件因此有了真正的「更新」入口。

### Added

- **npm 发布**：`npm install dsh-remote-console`（包名 `dsh-remote-console`）。
- **插件市场索引**：仓库内 `market/index.json`，用户在侧栏「发现 → 添加索引源」里加入后，
  索引版本比已安装新时显示「有新版本」，点击即走 DSH 插件管理器的安装/更新流程
  （npm 源，`dsh-remote-console@<version>`）。
- `scripts/market-index.mjs`（`npm run market:index`）：从 `package.json` 与 npm registry
  的发布时间生成/追加索引版本，保留历史版本、按 SemVer 降序。
- `tests/market.test.mjs`：用 DSH 的 `parseMarketIndex` 校验 `market/index.json`，
  并断言当前 `package.json` 版本、`engines.dsh`、npm 源与索引一致。

### Changed

- README（中/英）安装与更新章节重写：npm、插件市场索引、手动重装三条路径，
  以及「为什么第三方插件原本没有一键更新」。

### Tests

69 个测试（新增：市场索引 format 1 校验、版本对齐、索引与 package.json 同步）。

## [0.6.3] - 2026-10-24

面板里能看到「有没有新版本」，并补上更新路径说明。

### Added

- **版本号 + 更新提示**：SSH 面板底部显示当前版本。客户端向 `api.github.com` 查最新
  Release（结果缓存 6 小时，失败静默），有更高版本时在同一行显示「有新版本 vX.Y.Z」，
  点击打开 GitHub Release 页。
- **版本号同步保护**：客户端是手写 bundle，版本号写在 `lib/client.js` 的 `VERSION` 里；
  `tests/client.test.mjs` 断言它与 `package.json` 一致，发版漏改会直接红。
- README 增加「更新」一节：为什么第三方插件没有一键更新、卸载重装的完整步骤、
  数据目录不受影响、以及走 npm / 插件市场索引的选项。

### Tests

66 个测试（新增：客户端版本号与 package.json 同步、SemVer 比较）。

## [0.6.2] - 2026-10-24

修插件热更新（HMR）后「SSH 远程」面板变空的问题。

### Fixed

- **热更新后 SSH 面板空列表（无主机、无新建会话）**。客户端原本每次 `apply()` 都
  直接读取 `ctx.webTerminals.launchShells` 并包一层过滤；而 `apply()` 在插件热更新时
  会再跑一次，服务对象是共享的，于是第二次把「已经过滤过的」函数当成原始函数再过滤
  一次——SSH 面板拿到的列表被自己的过滤逻辑清空（原生「新建终端」下拉仍然正常，因为
  它看到的就是过滤后的结果）。
  现在过滤包装是幂等的：用 `__dshRcInner` 保存原始方法、只在未包装时包一层，
  并在 `ctx.effect` 的 dispose 里还原。新增 `tests/client.test.mjs` 用替身环境
  连续调用两次 `apply()` 来锁定这个回归。

> 从 0.6.0/0.6.1 升级时，旧版本留下的包装无法自愈：**重启一次 DSH 桌面 App
> （或整页刷新）** 即可恢复，之后的热更新不会再触发这个问题。

## [0.6.1] - 2026-10-23

实机测试报告（macOS + DSH 0.2.1-rc.2 + Linux 远端）里的三个 bug 修复，另有两处可用性改进。

### Fixed

- **macOS：`date -Is` 不支持**。`bin/dsh-ssh` 的日志时间戳改用可移植的
  `date -u +%Y-%m-%dT%H:%M:%SZ`，并把失败时的 stderr 吞掉。此前每次打开 console
  终端首行都会出现 `date: invalid argument`，`wrapper.log` 时间戳为空。
- **`exit` 后提示语误导**。面板指定主机 / 新建会话是一次性模式：ssh 退出后整个
  终端结束。此前的提示照搬菜单模式写着「回到远端选择」，让人以为还能继续用。
  现在一次性模式明确显示「这个终端已经结束」，并提示重新打开终端、重新登录；
  菜单模式仍显示「回到远端选择」。
- **脱敏误伤 `PWD=`**。敏感键名列表去掉了 `pwd`（`passwd` 仍然脱敏），
  `PWD=$(pwd)` 这类正常日志不再被写成 `[REDACTED]`。

### Changed

- **`exit` / `logout` / `pkill ssh` 现在需要审批**：`remote_run` 里这些命令会结束
  整个 console，之后所有 `remote_*` 工具失效且需要人工重新登录，因此和危险命令
  一样走 `ctx.approval` 的一次性授权（`remote_exec` 不受影响，它是 `sh -c` 子进程）。
- **`remote_run` 的结果字段改名**：PTY 里 stderr 与 stdout 合并输出，原来的
  `stdout:` 标签有误导，改为 `output (PTY, stdout+stderr merged):`；
  `remote_exec` 仍分别返回 `stdout:` / `stderr:`。
- 终端结束时的 `note` 统一为：「终端已结束（ssh 退出或窗口关闭），所有 remote_*
  工具都会失败；请人工在右侧栏重新打开 SSH 终端并重新登录」。
- README 补充：Electron 桌面版的 profile 由 App 管理，要用 App 内置插件管理器安装，
  `dsh plugin --profile desktop` / `dsh --profile desktop --dump-config` 会被拒绝。

### Tests

61 个测试（新增：`PWD=` 不误脱敏、`exit/logout/pkill ssh` 判定、macOS BSD `date`
下的时间戳与无报错输出、ssh 退出后两种模式的提示语）。

## [0.6.0] - 2026-10-23

首个版本：右侧栏 SSH 远程终端、agent 写进同一个 PTY、OSC 退出码、统一日志、
认证期拒写、危险命令审批、崩溃残留日志清扫、44 个测试、双语文档。

[Unreleased]: https://github.com/cccodder/dsh-remote-console/compare/v0.15.1...HEAD
[0.15.1]: https://github.com/cccodder/dsh-remote-console/compare/v0.15.0...v0.15.1
[0.15.0]: https://github.com/cccodder/dsh-remote-console/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/cccodder/dsh-remote-console/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/cccodder/dsh-remote-console/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/cccodder/dsh-remote-console/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.12...v0.11.0
[0.10.12]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.11...v0.10.12
[0.10.11]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.10...v0.10.11
[0.10.10]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.9...v0.10.10
[0.10.9]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.8...v0.10.9
[0.10.8]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.7...v0.10.8
[0.10.7]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.6...v0.10.7
[0.10.6]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.5...v0.10.6
[0.10.5]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.4...v0.10.5
[0.10.4]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.3...v0.10.4
[0.10.3]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.2...v0.10.3
[0.10.2]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/cccodder/dsh-remote-console/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/cccodder/dsh-remote-console/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/cccodder/dsh-remote-console/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/cccodder/dsh-remote-console/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/cccodder/dsh-remote-console/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/cccodder/dsh-remote-console/compare/v0.6.7...v0.7.0
[0.6.7]: https://github.com/cccodder/dsh-remote-console/compare/v0.6.6...v0.6.7
[0.6.6]: https://github.com/cccodder/dsh-remote-console/compare/v0.6.5...v0.6.6
[0.6.5]: https://github.com/cccodder/dsh-remote-console/compare/v0.6.4...v0.6.5
[0.6.4]: https://github.com/cccodder/dsh-remote-console/compare/v0.6.3...v0.6.4
[0.6.3]: https://github.com/cccodder/dsh-remote-console/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/cccodder/dsh-remote-console/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/cccodder/dsh-remote-console/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/cccodder/dsh-remote-console/releases/tag/v0.6.0
