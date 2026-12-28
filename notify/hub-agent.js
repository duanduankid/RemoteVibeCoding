'use strict';

// RemoteVibeHub 办公电脑端常驻代理（notify/hub-agent.js）：
// 1. 主动出站建立加密 WSS 长连接至家庭小主机 Hub（/ws/agent），上报本机「电脑 -> 项目 -> 项目子页」三层树
// 2. 以本地 Antigravity transcript_full.jsonl（线性存活分支重构）为唯一真源，同步完整聊天记录与撤销状态
// 3. 在 127.0.0.1:18791 接收本机 PreInvocation / Stop Hook 实时事件，零延迟更新网页端并触发飞书单聊强提醒
// 4. 接收手机网页端下发的文字、多张图片、新建子页与停止指令，调用 AntigravityFocusNav.exe 精准切窗投递

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { WebSocket } = require('ws');
const core = require('./feishu-core');

const AGENT_LOG_PATH = path.join(__dirname, 'hub-agent.log');
const AGENT_PID_PATH = path.join(__dirname, '.hub-agent.pid');
const HUB_INDEX_PATH = path.join(__dirname, '.hub-conv-index.json');
const TEMP_IMG_DIR = path.join(__dirname, 'staged-images');
const LOCAL_HOOK_PORT = 18791;
const BRAIN_ROOT = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

// 写入脱敏代理日志（严禁记录任何令牌或密钥）
function logAgent(message) {
  try {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const line = `[${ts}] ${message}`;
    fs.appendFileSync(AGENT_LOG_PATH, line + '\n', 'utf8');
    console.log(line);
  } catch (_) {}
}

// 剥离 Antigravity 对话日志中的内部 XML 标签外壳
function stripUserRequestTags(rawText) {
  let text = String(rawText || '');
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) text = reqMatch[1];
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  return text.trim();
}

// 清洗 AI 回复中的本地 file:/// 协议链接为更易读的行内代码形式
function cleanAssistantMarkdown(rawText) {
  return String(rawText || '')
    .replace(/\[([^\]]+)\]\(file:\/\/\/[^)]+\)/g, '`$1`')
    .trim();
}

// 从 append-only 的 transcript_full.jsonl 线性重构存活分支，自动剔除客户端撤销后被覆写淘汰的旧步骤
function parseLiveMessagesFromTranscript(transcriptPath, maxMessages = 120) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch (_) {
    return [];
  }
  const lines = raw.trim().split(/\r?\n/);
  const aliveSteps = [];

  for (const line of lines) {
    if (!line) continue;
    if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) continue;
    let entry = null;
    try { entry = JSON.parse(line); } catch (_) { continue; }
    if (!entry || (entry.type !== 'USER_INPUT' && entry.type !== 'PLANNER_RESPONSE')) continue;

    const stepIdx = typeof entry.step_index === 'number' ? entry.step_index : null;
    if (stepIdx !== null) {
      // 当检测到 step_index 回退或复用时，裁掉被客户端撤销淘汰的旧分支
      while (aliveSteps.length > 0 && aliveSteps[aliveSteps.length - 1].stepIndex !== null && aliveSteps[aliveSteps.length - 1].stepIndex >= stepIdx) {
        aliveSteps.pop();
      }
    }

    const ts = entry.created_at ? Date.parse(entry.created_at) : 0;
    if (entry.type === 'USER_INPUT') {
      const text = stripUserRequestTags(entry.content || '');
      if (!text) continue;
      aliveSteps.push({
        role: 'user',
        text,
        timestamp: Number.isFinite(ts) ? ts : 0,
        stepIndex: stepIdx,
      });
    } else if (entry.type === 'PLANNER_RESPONSE') {
      const text = cleanAssistantMarkdown(entry.content || '');
      if (!text) continue;
      aliveSteps.push({
        role: 'assistant',
        text,
        timestamp: Number.isFinite(ts) ? ts : 0,
        stepIndex: stepIdx,
      });
    }
  }

  // 合并同一轮多步工具思考中的连续 PLANNER_RESPONSE，只保留每轮最终面向用户的回复气泡
  const collapsed = [];
  for (const item of aliveSteps) {
    if (item.role === 'assistant' && collapsed.length > 0 && collapsed[collapsed.length - 1].role === 'assistant') {
      collapsed[collapsed.length - 1] = item;
    } else {
      collapsed.push(item);
    }
  }

  return collapsed.slice(-maxMessages);
}

// 读写本地会话项目归属索引（由 Hook 与已有映射共同维护）
function loadHubIndex(indexPath = HUB_INDEX_PATH) {
  const data = core.readJsonSafe(indexPath, { conversations: {} });
  if (!data.conversations || typeof data.conversations !== 'object') data.conversations = {};
  return data;
}

function updateHubIndex(convId, patch, indexPath = HUB_INDEX_PATH) {
  if (!convId) return;
  const idx = loadHubIndex(indexPath);
  idx.conversations[convId] = Object.assign({}, idx.conversations[convId] || {}, patch, {
    conversationId: convId,
    updatedAt: Date.now(),
  });
  core.writeJsonSafe(indexPath, idx);
}

// 扫描本机 Antigravity 活跃会话，按「项目 -> 项目子页」组织成三层目录树
function buildLocalProjectTree(cfg, { brainRoot = BRAIN_ROOT, indexPath = HUB_INDEX_PATH, threadsPath = core.CONV_THREADS_PATH, maxConvs = 35 } = {}) {
  const hubIdx = loadHubIndex(indexPath).conversations;
  const threadStore = core.loadConversationThreads(threadsPath).conversations;
  const candidates = [];

  if (fs.existsSync(brainRoot)) {
    let dirs = [];
    try { dirs = fs.readdirSync(brainRoot); } catch (_) {}
    for (const convId of dirs) {
      const trPath = path.join(brainRoot, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (!fs.existsSync(trPath)) continue;
      if (core.isSubagentConversation(trPath)) continue;
      let st = null;
      try { st = fs.statSync(trPath); } catch (_) { continue; }
      if (!st || st.size <= 0) continue;
      candidates.push({ convId, trPath, mtimeMs: st.mtimeMs });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const topList = candidates.slice(0, maxConvs);

  const projectMap = new Map();
  for (const item of topList) {
    const hRec = hubIdx[item.convId] || {};
    const tRec = threadStore[item.convId] || {};
    const wsPath = hRec.workspacePath || tRec.workspacePath || '';
    const projectName = hRec.projectName || (wsPath ? core.normalizeProjectName(wsPath, cfg).projectName : '自由对话');
    let title = hRec.title || tRec.title || '';
    let lastPreview = hRec.lastPreview || '';

    if (!title || !lastPreview) {
      const msgs = parseLiveMessagesFromTranscript(item.trPath, 20);
      if (!title && msgs.length > 0) {
        const firstUser = msgs.find((m) => m.role === 'user');
        if (firstUser) {
          const s = firstUser.text.replace(/\s+/g, ' ').trim();
          title = s.length > 28 ? `${s.slice(0, 28)}...` : s;
        }
      }
      if (!lastPreview && msgs.length > 0) {
        const lastMsg = msgs[msgs.length - 1];
        const s = String(lastMsg.text || '').replace(/\s+/g, ' ').trim();
        lastPreview = s.length > 70 ? `${s.slice(0, 70)}...` : s;
      }
    }

    const running = Boolean(hRec.running) || core.hasActiveInflightForConversation(item.convId);
    if (!projectMap.has(projectName)) {
      projectMap.set(projectName, []);
    }
    projectMap.get(projectName).push({
      id: item.convId,
      title: title || '新对话',
      running,
      updatedAt: Math.max(Number(hRec.updatedAt || 0), Math.floor(item.mtimeMs)),
      lastPreview: lastPreview || '',
    });
  }

  const projects = [];
  for (const [name, convs] of projectMap.entries()) {
    convs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    projects.push({ name, conversations: convs });
  }
  projects.sort((a, b) => {
    const aMax = a.conversations[0] ? a.conversations[0].updatedAt : 0;
    const bMax = b.conversations[0] ? b.conversations[0].updatedAt : 0;
    return bMax - aMax;
  });

  return projects;
}

// 调用 AntigravityFocusNav.exe 将网页端传来的多图与文字精准投递到指定桌面子页
function executeDesktopDispatch({ text, targetTitle = '', createNewChat = false, images = [] }) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(core.FOCUS_NAV_EXE)) {
      reject(new Error('目标电脑缺少 AntigravityFocusNav.exe'));
      return;
    }

    fs.mkdirSync(TEMP_IMG_DIR, { recursive: true });
    const savedImgs = [];
    for (const img of (images || [])) {
      if (!img || !img.base64) continue;
      const ext = path.extname(String(img.name || '.png')) || '.png';
      const fp = path.join(TEMP_IMG_DIR, `hub_${Date.now()}_${Math.random().toString(16).slice(2, 8)}${ext}`);
      fs.writeFileSync(fp, Buffer.from(img.base64, 'base64'));
      savedImgs.push(fp);
    }

    const tmpTxt = path.join(os.tmpdir(), `agy-hub-msg-${Date.now()}.txt`);
    fs.writeFileSync(tmpTxt, text, 'utf8');

    const args = ['--send-desktop-file', tmpTxt];
    if (createNewChat) {
      args.push('--new-chat');
    } else if (targetTitle) {
      args.push('--target-title', targetTitle);
    }
    if (savedImgs.length > 0) args.push(...savedImgs);

    const timeoutMs = 15000 + savedImgs.length * 2000;
    execFile(core.FOCUS_NAV_EXE, args, { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
      try { fs.unlinkSync(tmpTxt); } catch (_) {}
      setTimeout(() => {
        for (const fp of savedImgs) {
          try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (_) {}
        }
      }, 2000);

      if (err) {
        reject(new Error((stderr || stdout || err.message || '投递桌面端失败').trim()));
        return;
      }
      resolve((stdout || '').trim());
    });
  });
}

// 调用 AntigravityFocusNav.exe 发送停止生成快捷键 Ctrl+D
function executeDesktopCancel() {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(core.FOCUS_NAV_EXE)) {
      reject(new Error('目标电脑缺少 AntigravityFocusNav.exe'));
      return;
    }
    execFile(core.FOCUS_NAV_EXE, ['--cancel-desktop'], { windowsHide: true, timeout: 8000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || stdout || err.message || '停止失败').trim()));
      else resolve((stdout || '').trim());
    });
  });
}

// 启动办公电脑端常驻 Hub Agent（含断线自动重连 + 127.0.0.1:18791 Hook 接收器）
function startHubAgent() {
  const cfg = core.loadConfig();
  const hubCfg = cfg && cfg.hub;
  if (!hubCfg || hubCfg.enabled !== true || !hubCfg.wsUrl || !hubCfg.agentToken) {
    console.log('HUB_AGENT_DISABLED: feishu-config.json 未启用 hub 配置。');
    process.exit(0);
  }

  const machineName = String(hubCfg.machineName || cfg.machineName || os.hostname()).trim();
  const machineId = String(hubCfg.machineId || machineName).replace(/[^a-zA-Z0-9._-]/g, '_') || 'pc';

  fs.writeFileSync(AGENT_PID_PATH, String(process.pid), 'utf8');
  const cleanupPid = () => {
    try {
      if (fs.existsSync(AGENT_PID_PATH) && fs.readFileSync(AGENT_PID_PATH, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(AGENT_PID_PATH);
      }
    } catch (_) {}
  };
  process.on('exit', cleanupPid);
  process.on('SIGINT', () => { cleanupPid(); process.exit(0); });
  process.on('SIGTERM', () => { cleanupPid(); process.exit(0); });

  let ws = null;
  let retryDelay = 2000;
  let lastSyncedMtimes = new Map();

  function sendWs(obj) {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify(obj)); return true; } catch (_) {}
    }
    return false;
  }

  function pushFullTree() {
    const curCfg = core.loadConfig() || cfg;
    const projects = buildLocalProjectTree(curCfg);
    sendWs({ type: 'sync_tree', projects });
  }

  function pushConversationDetail(convId, overrideMeta = {}) {
    if (!convId) return;
    const trPath = path.join(BRAIN_ROOT, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
    const messages = parseLiveMessagesFromTranscript(trPath);
    const idx = loadHubIndex().conversations[convId] || {};
    const th = core.loadConversationThreads().conversations[convId] || {};
    const projectName = overrideMeta.projectName || idx.projectName || (th.workspacePath ? core.normalizeProjectName(th.workspacePath, cfg).projectName : '自由对话');
    const title = overrideMeta.title || idx.title || th.title || (messages[0] ? messages[0].text.slice(0, 28) : '新对话');
    const running = typeof overrideMeta.running === 'boolean' ? overrideMeta.running : (Boolean(idx.running) || core.hasActiveInflightForConversation(convId));

    sendWs({
      type: 'sync_conversation',
      conversationId: convId,
      projectName,
      title,
      running,
      updatedAt: Date.now(),
      messages,
    });
  }

  // 启动仅监听本机 127.0.0.1:18791 的 Hook 接收接口，实现 PreInvocation/Stop 零延迟上云
  const hookServer = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/hook-event') {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const convId = String(body.conversationId || '').trim();
        const trPath = convId ? path.join(BRAIN_ROOT, convId, '.system_generated', 'logs', 'transcript_full.jsonl') : '';
        if (convId && !core.isSubagentConversation(trPath)) {
          const isRunning = body.event === 'pre';
          updateHubIndex(convId, {
            projectName: body.projectName || '自由对话',
            workspacePath: body.workspacePath || '',
            title: body.title || '',
            running: isRunning,
            lastPreview: body.preview || '',
          });
          pushConversationDetail(convId, {
            projectName: body.projectName,
            title: body.title,
            running: isRunning,
          });
          pushFullTree();
          if (body.event === 'stop') {
            sendWs({
              type: 'turn_finished',
              conversationId: convId,
              projectName: body.projectName || '自由对话',
              title: body.title || '新对话',
              answerPreview: body.answerPreview || '',
              isError: Boolean(body.isError),
            });
          }
        }
      } catch (err) {
        logAgent(`LOCAL_HOOK_ERR ${err.message}`);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  hookServer.on('error', (err) => logAgent(`LOCAL_HOOK_PORT_WARN ${err.message}`));
  hookServer.listen(LOCAL_HOOK_PORT, '127.0.0.1', () => {
    logAgent(`HUB_AGENT_LOCAL_HOOK_READY port=${LOCAL_HOOK_PORT}`);
  });

  // 轻量 4 秒巡检最近修改的对话日志，自动把电脑端撤销或新产生的子页同步到小主机
  setInterval(() => {
    if (!ws || ws.readyState !== 1) return;
    if (!fs.existsSync(BRAIN_ROOT)) return;
    let changed = false;
    try {
      const dirs = fs.readdirSync(BRAIN_ROOT);
      for (const convId of dirs) {
        const trPath = path.join(BRAIN_ROOT, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
        if (!fs.existsSync(trPath)) continue;
        if (core.isSubagentConversation(trPath)) continue;
        const st = fs.statSync(trPath);
        const prev = lastSyncedMtimes.get(convId) || 0;
        if (st.mtimeMs !== prev) {
          lastSyncedMtimes.set(convId, st.mtimeMs);
          if (prev > 0) {
            pushConversationDetail(convId);
            changed = true;
          }
        }
      }
    } catch (_) {}
    if (changed) pushFullTree();
  }, 4000);

  setInterval(() => sendWs({ type: 'ping' }), 25000);

  function connect() {
    const curCfg = core.loadConfig() || cfg;
    const hCfg = (curCfg && curCfg.hub) || hubCfg;
    logAgent(`HUB_AGENT_CONNECTING machineId=${machineId} name=${machineName} url=${hCfg.wsUrl}`);

    ws = new WebSocket(hCfg.wsUrl, {
      headers: { Authorization: `Bearer ${hCfg.agentToken}` },
      handshakeTimeout: 15000,
    });

    ws.on('open', () => {
      retryDelay = 2000;
      logAgent(`HUB_AGENT_CONNECTED machineId=${machineId} name=${machineName}`);
      sendWs({
        type: 'register',
        machineId,
        machineName,
        hostName: os.hostname(),
        version: '1.0.0',
      });
      pushFullTree();
      // 首次建连顺手把最近活跃的前 5 个子页完整记录同步到小主机，方便手机即点即看
      const projects = buildLocalProjectTree(curCfg);
      const topConvs = [];
      for (const p of projects) {
        for (const c of p.conversations) topConvs.push({ convId: c.id, projectName: p.name, title: c.title });
      }
      topConvs.slice(0, 8).forEach((item) => pushConversationDetail(item.convId, item));
    });

    ws.on('message', async (buf) => {
      let msg = null;
      try { msg = JSON.parse(buf.toString('utf8')); } catch (_) { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'pull_conversation' && msg.convId) {
        pushConversationDetail(msg.convId);
        if (msg.requestId) sendWs({ type: 'dispatch_result', requestId: msg.requestId, ok: true });
        return;
      }

      if (msg.type === 'dispatch_message' && msg.requestId) {
        try {
          const out = await executeDesktopDispatch({
            text: msg.text,
            targetTitle: msg.targetTitle || '',
            createNewChat: Boolean(msg.createNewChat),
            images: msg.images || [],
          });
          logAgent(`HUB_DISPATCH_OK target=${msg.targetTitle || (msg.createNewChat ? 'NEW_CHAT' : 'ACTIVE')} imgs=${(msg.images || []).length}`);
          sendWs({ type: 'dispatch_result', requestId: msg.requestId, ok: true, detail: out });
        } catch (err) {
          logAgent(`HUB_DISPATCH_ERR ${err.message}`);
          sendWs({ type: 'dispatch_result', requestId: msg.requestId, ok: false, error: err.message });
        }
        return;
      }

      if (msg.type === 'cancel_generation' && msg.requestId) {
        try {
          const out = await executeDesktopCancel();
          sendWs({ type: 'dispatch_result', requestId: msg.requestId, ok: true, detail: out });
        } catch (err) {
          sendWs({ type: 'dispatch_result', requestId: msg.requestId, ok: false, error: err.message });
        }
      }
    });

    const scheduleReconnect = (reason) => {
      logAgent(`HUB_AGENT_DISCONNECTED reason=${reason} retryMs=${retryDelay}`);
      ws = null;
      setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 1.6, 30000);
    };

    ws.on('close', (code) => scheduleReconnect(`close_${code}`));
    ws.on('error', (err) => logAgent(`HUB_AGENT_WS_ERR ${err.message}`));
  }

  connect();
}

// 离线自测：验证 append-only 撤销重构、子代理过滤与三层项目树构建
function runSelfTest() {
  const tmpTr = path.join(__dirname, '.st-agent-tr.tmp.jsonl');
  const tmpBrain = path.join(__dirname, '.st-agent-brain-tmp');
  const tmpIdx = path.join(__dirname, '.st-agent-idx.tmp.json');
  const tmpThreads = path.join(__dirname, '.st-agent-threads.tmp.json');
  try {
    const sampleLines = [
      JSON.stringify({ type: 'USER_INPUT', step_index: 10, created_at: '2026-12-28T00:00:00Z', content: '<USER_REQUEST>\n旧提问（稍后被撤销）\n</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 11, content: '旧回答（稍后被撤销）' }),
      JSON.stringify({ type: 'USER_INPUT', step_index: 10, created_at: '2026-12-28T00:01:00Z', content: '<USER_REQUEST>\n重写后的新提问\n</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 12, content: '中间思考输出' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 13, content: '最终完整回复' }),
    ];
    fs.writeFileSync(tmpTr, sampleLines.join('\n') + '\n', 'utf8');
    const msgs = parseLiveMessagesFromTranscript(tmpTr);
    if (msgs.length !== 2 || msgs[0].text !== '重写后的新提问' || msgs[1].text !== '最终完整回复') {
      throw new Error(`撤销重构与连续回复合并断言失败: ${JSON.stringify(msgs)}`);
    }

    // 构造主会话与子代理目录，断言项目树仅保留用户主会话并剔除子代理
    const userLogs = path.join(tmpBrain, 'conv-user-1', '.system_generated', 'logs');
    const subLogs = path.join(tmpBrain, 'conv-sub-1', '.system_generated', 'logs');
    fs.mkdirSync(userLogs, { recursive: true });
    fs.mkdirSync(subLogs, { recursive: true });
    fs.writeFileSync(path.join(userLogs, 'transcript_full.jsonl'), sampleLines.join('\n') + '\n', 'utf8');
    fs.writeFileSync(
      path.join(subLogs, 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=conv-user-1 content=browser task\n</SYSTEM_MESSAGE>' }) + '\n',
      'utf8'
    );
    const tree = buildLocalProjectTree({}, { brainRoot: tmpBrain, indexPath: tmpIdx, threadsPath: tmpThreads });
    const allIds = tree.flatMap((p) => p.conversations.map((c) => c.id));
    if (allIds.length !== 1 || allIds[0] !== 'conv-user-1') {
      throw new Error(`子代理过滤项目树断言失败: ${JSON.stringify(allIds)}`);
    }

    console.log('HUB_AGENT_UNDO_RECONSTRUCT=OK');
    console.log('HUB_AGENT_SUBAGENT_FILTER=OK');
    console.log('HUB_AGENT_SELF_TEST_PASSED');
  } finally {
    try { if (fs.existsSync(tmpTr)) fs.unlinkSync(tmpTr); } catch (_) {}
    try { if (fs.existsSync(tmpIdx)) fs.unlinkSync(tmpIdx); } catch (_) {}
    try { if (fs.existsSync(tmpThreads)) fs.unlinkSync(tmpThreads); } catch (_) {}
    try { if (fs.existsSync(tmpBrain)) fs.rmSync(tmpBrain, { recursive: true, force: true }); } catch (_) {}
  }
}

if (require.main === module) {
  if (process.argv[2] === '--self-test') {
    runSelfTest();
  } else {
    startHubAgent();
  }
}

module.exports = {
  parseLiveMessagesFromTranscript,
  buildLocalProjectTree,
  LOCAL_HOOK_PORT,
};
