# AI 自动部署与更新执行手册（供新电脑的 Antigravity / AI 助手直接读取并执行）

本文件用于指导 Windows 新电脑上的 AI 助手通过用户的一句话指令，全自动完成 `RemoteVibeCoding` 的初始化部署或增量代码更新。

---

## 安全与边界红线（执行前必读）

1. **严禁泄露凭证**：绝不在终端输出、聊天回复或日志文件中打印用户的 `appSecret` 或 `mirrorBot.appSecret`。
2. **严禁推送本机密钥**：`notify/feishu-config.json` 与所有 `notify/.feishu-*.json` 已被 `.gitignore` 隔离，绝不强制 `git add -f`。
3. **进程白名单**：`AntigravityFocusNav.exe` 严格仅允许操作进程名为 `Antigravity` 的窗口，严禁修改安全白名单去扫描或自动化操作微信。
4. **独立工作区**：仅在 `RemoteVibeCoding` 目录与 `~/.gemini/config/hooks.json` 内操作，不触碰用户的其他业务项目。
5. **脱离终端拉起**：启动 `AntigravityFocusNav.exe` 时必须通过 `Start-Process -FilePath 'explorer.exe' -ArgumentList '<exe完整路径>'` 脱离当前终端会话，避免命令退出时被 Windows Job Object 连带杀掉，并在一条独立的终端命令中复检 `AntigravityFocusNav` 与 `notify\.feishu-bridge.pid` 存活。

---

## 场景一：新 Windows 电脑首次全自动部署

### 前置检查
1. 确认代码已克隆到本地目录（默认 `D:\RemoteVibeCoding`，若 D 盘不存在可用 `C:\RemoteVibeCoding`）：
   ```powershell
   git clone https://github.com/duanduankid/RemoteVibeCoding.git D:\RemoteVibeCoding
   ```
2. 检查 Node.js 是否安装（`node -v`）；如未安装，先通过 `winget install -e --id OpenJS.NodeJS.LTS` 安装并刷新 PATH，或提示用户安装 Node.js LTS。
3. 确认用户已提供以下信息（如缺少则直接向用户询问，不要猜测）：
   - 本电脑名称 `MachineName`（例如 `公司`、`笔记本`、`家里`）
   - 用户的飞书个人 `OwnerOpenId`（`ou_xxx`）
   - 本电脑专属飞书主机器人的 `AppId` 与 `AppSecret`（如尚未在飞书个人版后台创建，按 `多电脑部署与同步指南.md` 第二节清单引导用户或通过浏览器协助完成）
   - 共用镜像机器人 `我（电脑端）` 的 `MirrorAppId` 与 `MirrorAppSecret`（如用户暂未提供可先留空）

### 一键执行命令
将下面参数替换为用户提供的真实值后执行（不需要交互确认，全程自动完成依赖安装、编译、写配置、合并全局 Hook、开启开机自启、离线自测与后台拉起）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "D:\RemoteVibeCoding\setup-new-pc.ps1" `
  -NonInteractive `
  -MachineName "<本机名>" `
  -OwnerOpenId "<用户个人OpenId>" `
  -AppId "<本机主机器人AppId>" `
  -AppSecret "<本机主机器人AppSecret>" `
  -MirrorAppId "<共用镜像机器人AppId>" `
  -MirrorAppSecret "<共用镜像机器人AppSecret>" `
  -EnableAutoStart
```

- 如果用户同时需要安装遥控器软件 `10RemoteHub v1.1.5`，在命令末尾追加 `-InstallRemoteHub` 参数即可自动下载并拉起安装程序。

### 部署后必须完成的跨会话验证
在**另一条独立命令**中执行以下核验，确认全部为 True / READY 后再向用户汇报完成：

```powershell
$nav = Get-Process -Name 'AntigravityFocusNav' -ErrorAction SilentlyContinue
Write-Output ("NAV_PIDS=" + (($nav | ForEach-Object { $_.Id }) -join ','))
$bp = (Get-Content 'D:\RemoteVibeCoding\notify\.feishu-bridge.pid' -Raw -ErrorAction SilentlyContinue).Trim()
Write-Output ("BRIDGE_PID=" + $bp + " ALIVE=" + [bool](Get-Process -Id ([int]$bp) -ErrorAction SilentlyContinue))
Get-Content 'D:\RemoteVibeCoding\notify\feishu-bridge.log' -Tail 5 -Encoding UTF8
```

- 检查日志末尾出现 `BRIDGE_READY WebSocket long connection established.`。
- 若为新建的飞书主机器人且飞书后台尚未保存「使用长连接接收事件」，此时长连接已在线，提醒用户在飞书后台「事件与回调」点一次保存并发布版本即可收发消息。

---

## 场景二：已有电脑一句话增量更新

当用户说“帮我更新 RemoteVibeCoding”或“拉取最新飞书同步代码”时，直接执行以下单条命令（自动 `git pull --ff-only`、重编译、跑全量离线自测、保留本机密钥与状态并重启常驻服务）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "D:\RemoteVibeCoding\update.ps1"
```

随后同样在一条独立命令中核验 `AntigravityFocusNav` 进程、`.feishu-bridge.pid` 与 `feishu-bridge.log` 末尾的 `BRIDGE_READY` 即可汇报完成。
