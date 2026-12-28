# AI 全自动部署与更新执行手册（供新电脑的 Antigravity / AI 助手直接读取并执行）

本文件用于让用户只需发**一句话（只需告诉本电脑名称，如 `公司` / `笔记本`）**，由新电脑的 AI 助手结合终端与浏览器全自动完成部署；除非遇到扫码登录或复制密钥等必须人工介入的动作，其余步骤全部自动完成，绝不让用户提前翻找各种 ID。

---

## 安全与边界红线（执行前必读）

1. **严禁泄露凭证**：绝不在终端日志、聊天回复或任何提交文件中打印用户的 `appSecret`、`mirrorBot.appSecret` 或 `hub.agentToken`。
2. **个人租户隔离**：若涉及飞书开放平台操作，**必须确认右上角处于个人租户（如「飞书个人用户」）**，绝不在公司企业租户下创建应用或拉群。
3. **进程白名单**：`AntigravityFocusNav.exe` 严格仅允许操作进程名为 `Antigravity` 的窗口，严禁修改白名单去扫描或自动化操作微信。
4. **独立工作区**：仅在 `RemoteVibeCoding` 目录与 `~/.gemini/config/hooks.json` 内操作，不触碰用户的其他业务项目。
5. **脱离终端拉起**：启动 `AntigravityFocusNav.exe` 时必须使用 `Start-Process -FilePath 'explorer.exe' -ArgumentList '<exe完整路径>'` 脱离当前终端会话，并在另一条独立命令中核验常驻进程与连接日志（`HUB_AGENT_CONNECTED` 或 `BRIDGE_READY`）。

---

## 推荐场景：RemoteVibeHub 模式新电脑零机器人快速接入（推荐）

当你已经在家里的 24 小时小主机部署好 `RemoteVibeHub` 中枢（`hub/hub-server.js` + Cloudflare Tunnel）后，新办公电脑（如 `公司` / `笔记本`）**不需要再登录飞书后台、不需要建新机器人、不需要建任何飞书群**。

只需提供三个信息：本电脑名称（如 `公司`）、中枢 WebSocket 地址（`wss://hub.<你的域名>/ws/agent`）、以及小主机 `hub-config.json` 中的 `agentToken`：

1. 克隆仓库并执行一键初始化（若需要遥控器，末尾追加 `-InstallRemoteHub`）：
   ```powershell
   git clone https://github.com/duanduankid/RemoteVibeCoding.git D:\RemoteVibeCoding
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "D:\RemoteVibeCoding\setup-new-pc.ps1" `
     -NonInteractive `
     -MachineName "<电脑名称>" `
     -HubMachineId "<英文标识如office>" `
     -HubWsUrl "wss://hub.<你的域名>/ws/agent" `
     -HubAgentToken "<中枢agentToken>" `
     -DisableLegacyFeishuGroups `
     -EnableAutoStart
   ```
2. 在一条独立命令中验证进程与中枢连接日志：
   ```powershell
   $nav = Get-Process -Name 'AntigravityFocusNav' -ErrorAction SilentlyContinue
   Write-Output ("NAV_PIDS=" + (($nav | ForEach-Object { $_.Id }) -join ','))
   $hp = (Get-Content 'D:\RemoteVibeCoding\notify\.hub-agent.pid' -Raw -ErrorAction SilentlyContinue).Trim()
   Write-Output ("HUB_AGENT_PID=" + $hp + " ALIVE=" + [bool](Get-Process -Id ([int]$hp) -ErrorAction SilentlyContinue))
   Get-Content 'D:\RemoteVibeCoding\notify\hub-agent.log' -Tail 5 -Encoding UTF8
   ```
   确认日志出现 `HUB_AGENT_CONNECTED` 后，手机打开 `https://hub.<你的域名>` 即可在顶栏直接看到新增的这台电脑及其全部项目与子页，任务完成自动复用小主机统一的飞书单聊强提醒。

---

## 场景一（传统模式）：纯飞书多群模式新电脑全自动部署（仅需用户提供电脑名称）

假设用户说：“帮我部署 RemoteVibeCoding，这台电脑叫 `公司`”（若用户未说电脑名称，先只问这 1 个问题确认 `MachineName`）。

### 阶段 1：准备本地基础环境（全程自动，无需打扰用户）
1. 克隆公开仓库（免登录 GitHub）到本地目录（默认 `D:\RemoteVibeCoding`，若 D 盘不存在则用 `C:\RemoteVibeCoding`）：
   ```powershell
   git clone https://github.com/duanduankid/RemoteVibeCoding.git D:\RemoteVibeCoding
   ```
2. 检查 Node.js（`node -v`）；若未安装，执行 `winget install -e --id OpenJS.NodeJS.LTS` 自动安装并刷新环境。
3. 安装飞书 SDK 依赖并先预编译一次桌面伴侣：
   ```powershell
   Push-Location D:\RemoteVibeCoding\notify; npm.cmd install; Pop-Location
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "D:\RemoteVibeCoding\build.ps1"
   ```
4. 若用户提到也需要遥控器，在阶段 3 追加 `-InstallRemoteHub` 参数即可：
   - 脚本会自动探测上游 `yizhixiaoheigou/10RemoteHub` 是否有比仓库内置版更新的正式版（有更新版优先下载最新版；若无更新、网络异常或上游下架则自动无缝使用本仓库 `vendor\10RemoteHub\` 内置备份安装包），并等待安装完成；
   - 装完后脚本会自动查找 `10remotehub-cli.exe`，调用官方 `config import-backup` 将仓库内置的 `vendor\10RemoteHub\remote-template-0416-0602.json`（中国移动 `0416:0602` 29 键 VibeCoding 模板，含遥控器图与原始报文）导入为第 1 套默认首选方案（若用户自定义了非默认安装目录，AI 可直接执行 `<安装目录>\10remotehub-cli.exe config import-backup --file "D:\RemoteVibeCoding\vendor\10RemoteHub\remote-template-0416-0602.json"` 完成导入）。

### 阶段 2：通过浏览器自动配置飞书机器人（仅扫码与复制密钥时请用户协助）
使用浏览器工具打开 `https://open.feishu.cn/app`：

1. **扫码登录**：
   - 若页面未登录，**暂停并提示用户用手机飞书扫码登录**；
   - 登录完成后，先检查页面右上角租户，确保处于个人租户（**「飞书个人用户」**），若在公司租户请提醒用户切到个人租户再继续。
2. **自动获取共用镜像机器人 `我（电脑端）` 的 App ID**：
   - 在应用列表中找到名为 **`我（电脑端）`** 的已有应用（若不存在则按步骤 3 同样方式新建一个并开通 `im:message` 与 `im:message:send_as_bot` 后发布 `1.0.0`），点进其 **凭证与基础信息** 读取 `App ID`（记为 `MirrorAppId`）。
   - 如果需要双机器人独立气泡（推荐），停留在 `我（电脑端）` 的「凭证与基础信息」页，请用户点击复制其 `App Secret` 发回（或直接帮用户写入本机配置）；若用户想省事跳过，也可留空 `MirrorAppSecret`。
3. **按电脑名称自动创建（或复用）本机专属主机器人 `Antigravity·<MachineName>`**：
   - 例如电脑名为 `公司`，则应用名称设为 **`Antigravity·公司`**（若列表中已存在同名应用则直接复用）；
   - 自动完成以下全部网页配置（无需用户手动点）：
     1. **添加应用能力**：开启 **机器人**；
     2. **权限管理**：搜索并批量开通以下 7 项权限：
        - `im:message`
        - `im:message:send_as_bot`
        - `im:chat`
        - `im:chat:readonly`
        - `im:message.group_msg`
        - `im:message.p2p_msg:readonly`
        - `im:message.reactions:write_only`
     3. **版本管理与发布**：创建版本 `1.0.0` 并发布生效；
     4. **凭证与基础信息**：读取 `App ID`（记为 `AppId`），停在当前页面请用户点击复制 **App Secret** 提供给你（切勿将密钥输出到公开日志）。

### 阶段 3：一键写入配置、自测并启动长连接（全程自动）
拿到 `AppId`、`AppSecret`（以及可选的 `MirrorAppId`、`MirrorAppSecret`）后，执行以下单条命令（注意 `-OwnerOpenId` 留空即可，系统会在阶段 5 自动认主绑定，无需用户查 `open_id`）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "D:\RemoteVibeCoding\setup-new-pc.ps1" `
  -NonInteractive `
  -MachineName "<电脑名称>" `
  -AppId "<本机主机器人AppId>" `
  -AppSecret "<本机主机器人AppSecret>" `
  -MirrorAppId "<我(电脑端)的AppId>" `
  -MirrorAppSecret "<我(电脑端)的AppSecret>" `
  -EnableAutoStart
```
（若用户需要安装遥控器软件，在末尾追加 `-InstallRemoteHub`。）

在另一条独立命令中核验长连接已经连上飞书服务器：
```powershell
$nav = Get-Process -Name 'AntigravityFocusNav' -ErrorAction SilentlyContinue
Write-Output ("NAV_PIDS=" + (($nav | ForEach-Object { $_.Id }) -join ','))
$bp = (Get-Content 'D:\RemoteVibeCoding\notify\.feishu-bridge.pid' -Raw -ErrorAction SilentlyContinue).Trim()
Write-Output ("BRIDGE_PID=" + $bp + " ALIVE=" + [bool](Get-Process -Id ([int]$bp) -ErrorAction SilentlyContinue))
Get-Content 'D:\RemoteVibeCoding\notify\feishu-bridge.log' -Tail 5 -Encoding UTF8
```
确认日志末尾出现 `BRIDGE_READY WebSocket long connection established.`。

### 阶段 4：自动在飞书后台开启长连接事件订阅并发布 `1.1.0`
因为阶段 3 已经把长连接启动在线，此时切回浏览器中 **`Antigravity·<MachineName>`** 的后台：
1. 进入 **事件与回调 -> 事件配置**：订阅方式选择 **「使用长连接接收事件」** 并点击 **保存**；
2. 点击 **添加事件**，勾选并添加以下 2 个事件：
   - `im.message.receive_v1`（接收消息 v2.0）
   - `im.message.recalled_v1`（撤回消息）
3. 进入 **版本管理与发布**：创建版本 `1.1.0` 并发布生效。

### 阶段 5：发一个字自动绑定个人账号（零查 ID）
告知用户最后一步：
- 打开手机飞书，搜索刚建好的机器人 **`Antigravity·<MachineName>`**，随便给它发一条消息（例如 `1`）；
- 桥接服务会自动识别并永久绑定用户的个人 `ownerOpenId` 到本机 `notify\feishu-config.json`，并回复确认；
- 绑定完成后，在电脑端 Antigravity 发任意对话即可自动建出 `[<MachineName>] 项目 · xxx` 话题群并实现全套双向同步。

---

## 场景二：已有电脑一句话增量更新

当用户说“帮我更新 RemoteVibeCoding”或“拉取最新代码更新一下”时，直接执行以下单条命令（自动 `git pull --ff-only`、重编译、跑离线自测、保留本机全部配置与密钥并重启常驻服务）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "D:\RemoteVibeCoding\update.ps1"
```

随后在一条独立命令中核验 `AntigravityFocusNav` 进程、`.feishu-bridge.pid` 与 `feishu-bridge.log` 末尾的 `BRIDGE_READY` 即可汇报完成。
