# RemoteVibeCoding 架构设计、功能清单与移植指南

本文档为公开仓库的脱敏技术总览，说明 `RemoteVibeCoding` 与 `RemoteVibeHub` 的整体架构、核心功能、源码开发逻辑、通信协议以及从零部署移植方法。

---

## 1. 系统总体架构

系统由三个协作端组成，全部源码采用原生零重框架设计（Windows 桌面端单文件 C# + Node.js 轻量服务 + 零打包原生 PWA 前端）：

```mermaid
flowchart LR
    subgraph PC["Windows 办公电脑 (支持多台并行)"]
        AGY["Antigravity 桌面客户端"]
        HOOK["全局 Hook: notify/feishu-notify.js"]
        NAV["桌面伴侣: AntigravityFocusNav.exe"]
        AGENT["中枢代理: notify/hub-agent.js"]
        BRIDGE["可选旧桥接: notify/feishu-bridge.js"]
        RH["10RemoteHub + 0416:0602 29键模板"]
        AGY -->|"PreInvocation / Stop"| HOOK
        HOOK -->|"127.0.0.1:18791 非阻塞推送"| AGENT
        NAV -->|"后台进程守护与桌面切窗投递"| AGENT
        NAV -->|"UIA 左侧框选 / 多图粘贴投递"| AGY
        RH -->|"语音输入 + Ctrl+Alt+G"| NAV
    end

    subgraph HUB["24小时中枢主机 (hub/hub-server.js)"]
        SRV["HTTP/REST + WebSocket 服务端 (:18790)"]
        STORE["本地 JSON 快照持久化 (data/machines)"]
        TUNNEL["Cloudflare Tunnel (HTTP/2 出站)"]
        SRV --- STORE
        TUNNEL -->|"http://127.0.0.1:18790"| SRV
    end

    subgraph MOBILE["手机端 (零梯子直连)"]
        PWA["三层移动工作台 Web/PWA"]
        FEISHU["飞书个人单聊强提醒卡片 (AppLink)"]
    end

    AGENT -->|"加密长连接 WSS /ws/agent"| TUNNEL
    SRV -->|"任务完成单聊卡片"| FEISHU
    FEISHU -->|"点击按钮端内直达 ?m=&c="| PWA
    PWA -->|"HTTPS API + WSS /ws/client"| TUNNEL
```

---

## 2. 核心功能清单

1. **硬件遥控器与防下架备份**：
   - 仓库 `vendor/10RemoteHub/` 内置 MIT 开源协议 `10RemoteHub v1.1.5` 安装包及跨机脱敏的中国移动 `0416:0602` 29 键完整模板；
   - 新电脑安装时自动检查上游新版（有新版优先下载，无新版或上游不可达则自动回退使用仓库备份），装完通过 `10remotehub-cli.exe config import-backup` 自动导入默认方案。
2. **电视式左侧栏高亮框选与安全白名单（`src/AntigravityFocusNav.cs`）**：
   - `Alt + Q` / `Ctrl + Alt + G` 唤起 32 位半透明圆角细框，支持边栏折叠自展开（`Ctrl + B`）、`PageUp/PageDown` 跨项目快跳、鼠标原位还原与 `Ctrl + L` 自动释放导航焦点；
   - 严格进程白名单 `IsAllowedTargetProcess` 仅对 `Antigravity` 生效，绝不扫描或自动化操作微信及其他无关软件；
   - 提供 CLI 接口：`--self-test`、`--send-desktop-file`（带 `--target-title` 防串窗切换 / `--new-chat` 新建对话 / 多图剪贴板粘贴）、`--cancel-desktop`（`Ctrl + D`）、`--get-turn-count`。
3. **RemoteVibeHub 三层多机移动工作台（`hub/` + `notify/hub-agent.js`）**：
   - 严格还原 **`电脑 -> 项目 -> 项目子页（独立会话） -> 完整聊天记录`** 三层结构，支持多台电脑在线状态切换、离线历史回看、实时搜索与深链 `/?m=<machineId>&c=<convId>`；
   - 内置零依赖防 XSS Markdown 渲染与代码块一键复制；
   - 支持先选多张图片暂存预览、发文字时一次性联合投递，支持新建子页与中止生成；
   - 口令采用 `scrypt` 随机加盐哈希 + 单 IP 失败限流锁定 + 30 天 `HttpOnly` 签名 Cookie。
4. **飞书单聊强提醒 + 旧版项目话题群双通道兼容**：
   - **新通道**：中枢在任意电脑子页 `Stop` 完成时，向所有者发送飞书单聊卡片，主按钮通过官方 `https://applink.feishu.cn/client/web_url/open?url=...` 在飞书内置浏览器直接打开对应子页；
   - **旧通道（可选并行）**：由 `legacyFeishuGroupSync` 开关控制，支持 1 项目 1 话题群、1 对话 1 话题楼、双机器人分泡、按楼多图暂存、双向即时撤销与自动置顶操作手册。
5. **子代理会话过滤与撤销重构**：
   - `notify/feishu-core.js` 的 `isSubagentConversation()` 仅读取日志前 4KB 即可识别并拦截后台子代理会话，杜绝误发提醒或污染项目树；
   - 基于 Antigravity append-only 日志的 `step_index` 回退裁枝算法，在客户端点击撤销后自动重构存活分支并同步清理旧记录。

---

## 3. 核心源码与通信协议说明

### 3.1 关键源码文件职责
- `src/AntigravityFocusNav.cs`：桌面伴侣（UIA 左侧栏扫描、分层透明选框、低级键盘钩子、防串窗桌面投递、托盘托管 `hub-agent.js` 与 `feishu-bridge.js`）。
- `notify/feishu-core.js`：配置加载、子代理识别、线性撤销重构、按会话隔离的 `inflight` 管理与飞书 REST 封装。
- `notify/feishu-notify.js`：Antigravity 全局 `PreInvocation` 与 `Stop` Hook 入口（同时兼容纯 Hub 模式与双通道模式）。
- `notify/hub-agent.js`：办公电脑端出站 WSS 代理，监听 `127.0.0.1:18791/hook-event` 实现零延迟推送，辅以 4 秒轻量日志巡检同步桌面端撤销。
- `hub/hub-server.js`：中枢服务端，提供 REST API、`/ws/agent`（Bearer 鉴权）、`/ws/client`（Cookie 鉴权）、本地 JSON 快照持久化与飞书单聊提醒推送。
- `hub/public/`：`index.html`、`app.js`、`style.css`、`manifest.json`、`icon.svg`，原生移动端优先 PWA。

### 3.2 中枢接口与 WebSocket 协议摘要
- **REST API**：`GET /health`、`GET /api/me`、`POST /api/login`、`POST /api/logout`、`GET /api/tree`、`GET /api/conversation`、`POST /api/upload`、`GET /api/uploads/<id>`、`POST /api/send`、`POST /api/cancel`。
- **Agent 上行消息（`/ws/agent`）**：`register`、`sync_tree`、`sync_conversation`、`turn_finished`、`dispatch_result`、`ping`。
- **Hub 下行指令（`/ws/agent`）**：`pull_conversation`、`dispatch_message`、`cancel_generation`、`pong`。
- **前端推送（`/ws/client`）**：`tree_updated`、`conversation_updated`、`turn_finished`。

---

## 4. 自动化测试与安全发布规范

执行全套 4 阶段测试（编译、桌面伴侣安全白名单自检、4 个核心 Node 脚本全路径离线自测、Hook 与遥控器备份校验）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "D:\RemoteVibeCoding\run-tests.ps1"
```

在向任何仓库提交代码前，确认 `.gitignore` 生效且不包含任何私有配置文件（`notify/feishu-config.json`、`hub/hub-config.json`）、运行态快照目录（`hub/data/`、`notify/inflight/`）与个人凭证信息。
