# RemoteVibeCoding

Windows 桌面端 Antigravity 遥控器辅助导航 + 飞书个人版双向实时同步套件（支持多台 Windows 电脑同时在线运行，手机仅使用一个飞书）。

## 核心能力
- **电视式左侧栏框选导航**：`Alt + Q` / `Ctrl + Alt + G` 在桌面 Antigravity 左侧栏高亮框选项目与对话，支持边栏折叠自展开、`PageUp/PageDown` 跨项目快跳与焦点自动归还（严格进程白名单，仅对 `Antigravity` 生效）。
- **飞书项目话题群双向同步**：1 项目 = 1 话题模式群（多电脑自动带 `[机器名]` 前缀），1 对话 = 群内 1 栋独立话题楼，双机器人分泡（`我（电脑端）` + 本机专属主机器人），极简 `OK` 表情回执，AI 回答末尾 `@所有者` 提醒，并自动置顶群操作手册。
- **图片暂存 + 文字联合提交**：手机飞书先发 1 张或多张图片按话题楼暂存（不提前触发思考），发文字时一次性粘贴图片与文字提交至电脑端对应对话（自动切窗防串窗）。
- **双向实时撤回**：支持手机端撤回中止/撤回回复、电脑端撤销 1～2 秒自动同步撤回以及 `/undo`、`/stop`、`/clear`、`/new`、`/reset-topic` 指令。

---

## 新 Windows 电脑一句话部署（发给新电脑的 Antigravity，公开仓库免登录直接拉取）

> 帮我把 `https://github.com/duanduankid/RemoteVibeCoding.git` 克隆到 `D:\RemoteVibeCoding`，然后严格按照里面的 `AI-DEPLOY.md` 帮我完成整套部署（包含开机自启和下载安装 10RemoteHub）。本电脑名称填 `公司`，我的飞书 OwnerOpenId 是 `ou_xxx`，本机主机器人 AppID 是 `cli_xxx`、AppSecret 是 `xxx`，共用镜像机器人 AppID 是 `cli_xxx`、AppSecret 是 `xxx`。

也可以人工双击目录里的 **`一键初始化新电脑.bat`** 按提示填写完成部署（飞书后台建单机机器人步骤见 [多电脑部署与同步指南.md](多电脑部署与同步指南.md)）。

---

## 日常一句话更新（发给任意已部署电脑的 Antigravity）

> 帮我按 `D:\RemoteVibeCoding\AI-DEPLOY.md` 的场景二，拉取最新代码并完成 `RemoteVibeCoding` 的更新重启（保留本机配置）。

或者直接双击目录里的 **`一键更新.bat`**。
