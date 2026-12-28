# RemoteVibeCoding

Windows 桌面端 Antigravity 遥控器辅助导航 + **RemoteVibeHub 三层多机移动工作台（`电脑 -> 项目 -> 项目子页 -> 完整聊天记录`）** + 飞书单聊强提醒与多群双向同步套件（支持多台 Windows 电脑同时在线运行，手机直连免梯子）。

## 核心能力
- **RemoteVibeHub 三层多机移动工作台（推荐，模式三 + 模式四）**：
  - 家庭 24 小时 Windows 小主机运行 `hub/hub-server.js` 并通过免费 Cloudflare Tunnel 暴露专属 HTTPS 域名，国内手机 4G/5G 零梯子直连，支持添加到手机桌面作为 PWA 应用；
  - 严格对齐桌面 Antigravity 视图：**顶部切换电脑 -> 左侧折叠项目 -> 项目子页（独立会话）-> 完整聊天记录**，支持 Markdown 渲染、代码块一键复制、先选多图再发文字联合投递、新建子页、停止生成与电脑端撤销自动同步；
  - 飞书收敛为**单一单聊强提醒通道**：任意电脑任务完成时，由中枢统一向你发飞书单聊卡片，点卡片按钮通过飞书官方 `AppLink` 直接在飞书内置浏览器打开该电脑的对应子页；
  - 新加办公电脑（公司/笔记本）只需填入一条中枢 WSS 地址与令牌即可接入，**无需再为新电脑建飞书机器人或飞书群**。
- **电视式左侧栏框选导航**：`Alt + Q` / `Ctrl + Alt + G` 在桌面 Antigravity 左侧栏高亮框选项目与对话，支持边栏折叠自展开、`PageUp/PageDown` 跨项目快跳与焦点自动归还（严格进程白名单，仅对 `Antigravity` 生效）。
- **飞书项目话题群双向同步（可选保留并行）**：1 项目 = 1 话题模式群（多电脑自动带 `[机器名]` 前缀），1 对话 = 群内 1 栋独立话题楼，双机器人分泡（`我（电脑端）` + 本机专属主机器人），极简 `OK` 表情回执，AI 回答末尾 `@所有者` 提醒，自动置顶群操作手册，并支持首次发消息自动绑定个人账号（免查 `open_id`）。
- **内置 10RemoteHub 安装包防下架备份与默认遥控器模板**：`vendor/10RemoteHub/` 目录内置 MIT 开源协议的 `10RemoteHub v1.1.5` 安装包以及预配置好的中国移动 `0416:0602` 29 键 VibeCoding 完整模板（`remote-template-0416-0602.json`，含语音、鼠标模式、九宫格与 `Ctrl+Alt+G` 左侧框选快捷键）；安装时自动检测上游新版（无新版或上游下架时用仓库备份），装完自动通过 `10remotehub-cli` 导入为第 1 套默认方案。

---

## 新 Windows 电脑接入方式

### 方式 A（推荐）：接入已有 RemoteVibeHub 中枢（零新建飞书机器人）

直接把下面这句话发给新电脑的 Antigravity（把电脑名、域名与令牌替换成你自己的）：

> 帮我把 `https://github.com/duanduankid/RemoteVibeCoding.git` 克隆到 `D:\RemoteVibeCoding`，按 `AI-DEPLOY.md` 的「RemoteVibeHub 模式」完成接入（包含开机自启和安装 10RemoteHub），这台电脑叫 `公司`，中枢地址 `wss://hub.<你的域名>/ws/agent`，令牌 `<你的agentToken>`。

### 方式 B（传统模式）：纯飞书多群模式（无需小主机与域名）

直接把下面这一句话发给新电脑的 Antigravity（把 `公司` 换成你想给这台电脑起的名字即可）：

> 帮我把 `https://github.com/duanduankid/RemoteVibeCoding.git` 克隆到 `D:\RemoteVibeCoding`，然后严格按照里面的 `AI-DEPLOY.md` 场景一帮我全自动部署（包含开机自启和安装 10RemoteHub），这台电脑叫 `公司`。需要我扫码登录飞书或复制密钥时再叫我。

过程中你只需要配合 3 次极简动作（其余全程由 AI 自动完成）：
1. AI 打开浏览器后，用手机飞书**扫一次码**登录个人开发者后台；
2. AI 自动建好 `Antigravity·公司` 并停在凭证页，你点一下复制密钥给它；
3. 部署完后在手机飞书给新机器人发一个 `1`，自动认主绑定完成。

---

## 日常一句话更新（任意已部署电脑通用，免登录 GitHub）

> 帮我按 `D:\RemoteVibeCoding\AI-DEPLOY.md` 的场景二，拉取最新代码并完成 `RemoteVibeCoding` 的更新重启（保留本机配置）。

也可以直接双击目录里的 **`一键更新.bat`**。

---

## 详细技术与部署文档

- **多电脑与小主机部署指南**：`多电脑部署与同步指南.md`
- **完整架构、功能清单与移植说明**：`docs/ARCHITECTURE_AND_MIGRATION.md`
- **新电脑 AI 全自动执行手册**：`AI-DEPLOY.md`
- **中枢服务端配置模板**：`hub/hub-config.example.json`
