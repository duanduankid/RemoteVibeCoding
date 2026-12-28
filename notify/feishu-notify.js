'use strict';

// Antigravity 全局 PreInvocation + Stop Hook 统一同步脚本（极简表情回执 + 双端一致对话流）：
// 1. PreInvocation（你按下回车、AI 开始思考时）：
//    - 电脑端提问：立刻用“我（电脑端）”发完整提问气泡，并由“Antigravity助手”给该气泡贴一个 OK 表情（不发多余占位卡片）
//    - 手机飞书发来的消息：只记录状态不发任何中间提示，保持界面与电脑端对话 100% 一致
// 2. Stop（AI 思考输出完毕时）：
//    - 由“Antigravity助手”直接发出完整的 AI 回答气泡（超长自动分段，不截断）
//    - 刷新桌面总轮次与本地状态文件基线，供桥接服务在客户端点撤销后 1~2 秒内自动同步撤回

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const core = require('./feishu-core');

const STATE_PATH = path.join(__dirname, '.last-notify.json');
const LOCAL_HUB_AGENT_PORT = 18791;

// 向本机 hub-agent 发送非阻塞 Hook 实时通知（500ms 超时，绝不阻塞 Antigravity 主流程）
function notifyLocalHubAgent(eventPayload, cfg) {
  const hubCfg = cfg && cfg.hub;
  if (!hubCfg || hubCfg.enabled !== true) return Promise.resolve();
  return new Promise((resolve) => {
    const body = JSON.stringify(eventPayload);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: LOCAL_HUB_AGENT_PORT,
        path: '/hook-event',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 500,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve());
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.on('error', () => resolve());
    req.write(body);
    req.end();
  });
}

// 剥离 Antigravity 对话日志中的内部 XML 标签外壳，还原纯净用户提问原文
function stripUserRequestTags(rawText) {
  let text = String(rawText || '');
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) {
    text = reqMatch[1];
  }
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  return text.trim();
}

// 读取对话首条用户提问摘要，作为无官方标题时的兜底对话标题与话题预览
function extractFirstUserPromptPreview(transcriptPath, fallbackText) {
  let firstText = stripUserRequestTags(fallbackText);
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      const raw = fs.readFileSync(transcriptPath, 'utf8');
      const lines = raw.trim().split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i] || !lines[i].includes('"USER_INPUT"')) continue;
        try {
          const parsed = JSON.parse(lines[i]);
          if (parsed && parsed.type === 'USER_INPUT' && typeof parsed.content === 'string' && parsed.content.trim()) {
            firstText = stripUserRequestTags(parsed.content);
            break;
          }
        } catch (_) {}
      }
    } catch (_) {}
  }
  const singleLine = String(firstText || '').replace(/\s+/g, ' ').trim();
  const title = singleLine.length > 28 ? `${singleLine.slice(0, 28)}...` : (singleLine || '新对话');
  const preview = singleLine.length > 90 ? `${singleLine.slice(0, 90)}...` : singleLine;
  return { title, preview };
}

// 规范化对话标题用于判断桌面窗口标题是否已被其他会话占用
function normalizeTitleSimple(s) {
  return String(s || '')
    .replace(/\s*[-–—]\s*Antigravity\s*$/i, '')
    .replace(/(\.\.\.|…)+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// 综合解析当前会话的展示标题：官方本地服务 > 已有映射缓存 > 桌面当前窗口标题（仅电脑端按下回车瞬间）> 首问摘要
async function resolveConversationTitle(
  conversationId,
  transcriptPath,
  fallbackText,
  { allowDesktopTitle = false, threadsPath = core.CONV_THREADS_PATH } = {}
) {
  const lsTitle = await core.fetchConversationTitleFromLS(conversationId);
  if (lsTitle) return lsTitle;

  const store = core.loadConversationThreads(threadsPath);
  const existing = conversationId ? store.conversations[conversationId] : null;
  if (existing && existing.title) return existing.title;

  if (allowDesktopTitle) {
    try {
      const snap = await core.queryDesktopTurnCount();
      if (snap && snap.ok && snap.windowTitle) {
        const cleanWin = String(snap.windowTitle).replace(/\s*[-–—]\s*Antigravity\s*$/i, '').trim();
        const winKey = normalizeTitleSimple(cleanWin);
        if (winKey) {
          const claimedByOther = Object.entries(store.conversations).some(([cid, rec]) => {
            if (!rec || cid === conversationId || !rec.title) return false;
            const recKey = normalizeTitleSimple(rec.title);
            return recKey && (recKey === winKey || recKey.startsWith(winKey) || winKey.startsWith(recKey));
          });
          if (!claimedByOther) return cleanWin;
        }
      }
    } catch (_) {}
  }

  return extractFirstUserPromptPreview(transcriptPath, fallbackText).title;
}

// 从 transcript.jsonl 无截断提取本轮完整提问、步骤索引、时间戳与 AI 完整回答正文
function extractFullTurnContent(transcriptPath, fallbackPrompt) {
  let userText = stripUserRequestTags(fallbackPrompt);
  let userStepIndex = null;
  let userCreatedAt = '';
  let assistantText = '';

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { userText, userStepIndex, userCreatedAt, assistantText };
  }

  try {
    const raw = fs.readFileSync(transcriptPath, 'utf8');
    const lines = raw.trim().split(/\r?\n/);

    // 从日志末尾向前全量查找最近一条 USER_INPUT，避免超长多步对话超出固定行数窗口
    let turnStartLineIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i] || !lines[i].includes('"USER_INPUT"')) continue;
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && parsed.type === 'USER_INPUT') {
          turnStartLineIdx = i;
          if (typeof parsed.step_index === 'number') {
            userStepIndex = parsed.step_index;
          }
          if (parsed.created_at) {
            userCreatedAt = String(parsed.created_at);
          }
          if (typeof parsed.content === 'string' && parsed.content.trim()) {
            userText = stripUserRequestTags(parsed.content);
          }
          break;
        }
      } catch (_) {}
    }

    const replyParts = [];
    const scanFrom = turnStartLineIdx >= 0 ? turnStartLineIdx + 1 : Math.max(0, lines.length - 260);
    for (let i = scanFrom; i < lines.length; i++) {
      if (!lines[i] || !lines[i].includes('"PLANNER_RESPONSE"')) continue;
      let entry = null;
      try {
        entry = JSON.parse(lines[i]);
      } catch (_) {}
      if (!entry || entry.type !== 'PLANNER_RESPONSE') continue;
      if (typeof entry.content === 'string' && entry.content.trim()) {
        const cleaned = entry.content
          .replace(/\[([^\]]+)\]\(file:\/\/\/[^)]+\)/g, '`$1`')
          .trim();
        if (cleaned) replyParts.push(cleaned);
      }
    }

    if (replyParts.length > 0) {
      assistantText = replyParts[replyParts.length - 1];
    }
  } catch (_) {}

  return { userText, userStepIndex, userCreatedAt, assistantText };
}

// 检查并消费来自手机飞书的待完成桌面任务记录（15 分钟内有效）
function consumePendingFromFeishu(userText) {
  const pending = core.readJsonSafe(core.PENDING_DESKTOP_PATH, null);
  if (!pending || !pending.chatId) return null;
  const ageMs = Date.now() - Number(pending.createdAt || 0);
  if (ageMs > 15 * 60 * 1000) {
    try { fs.unlinkSync(core.PENDING_DESKTOP_PATH); } catch (_) {}
    return null;
  }

  const pText = String(pending.promptText || '').trim();
  const uText = String(userText || '').trim();
  if (!uText || !pText || uText === pText || uText.includes(pText) || pText.includes(uText)) {
    try { fs.unlinkSync(core.PENDING_DESKTOP_PATH); } catch (_) {}
    return pending;
  }
  return null;
}

// 规范化提问文本空白字符，提升同轮去重比对稳定性
function normalizePromptKey(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

// 读取当前会话仍处于进行中的状态，按 conversationId 独立隔离，彻底杜绝多对话并行互相覆盖导致重复发送
function readMatchingInflight(conversationId, userStepIndex, userCreatedAt, userText, inflightFile) {
  let inflight = core.readJsonSafe(inflightFile, null);
  let activeFile = inflightFile;

  // 平滑兼容迁移前的旧版单文件状态，仅在 conversationId 一致时承接
  if (!inflight && inflightFile !== core.INFLIGHT_TURN_PATH) {
    const legacy = core.readJsonSafe(core.INFLIGHT_TURN_PATH, null);
    if (legacy && conversationId && legacy.conversationId === conversationId) {
      inflight = legacy;
      activeFile = core.INFLIGHT_TURN_PATH;
    }
  }

  if (!inflight) return null;
  if (Date.now() - Number(inflight.createdAt || 0) > 30 * 60 * 1000) {
    try { fs.unlinkSync(activeFile); } catch (_) {}
    return null;
  }
  if (conversationId && inflight.conversationId && inflight.conversationId !== conversationId) {
    return null;
  }
  const sameStep =
    typeof userStepIndex === 'number' &&
    typeof inflight.userStepIndex === 'number' &&
    inflight.userStepIndex === userStepIndex &&
    (!userCreatedAt || !inflight.userCreatedAt || inflight.userCreatedAt === userCreatedAt);
  const normCur = normalizePromptKey(userText);
  const normPrev = normalizePromptKey(inflight.promptText);
  const samePrompt = Boolean(normCur && normPrev && normCur === normPrev);
  return (sameStep || samePrompt) ? inflight : null;
}

// 安全清理当前会话的进行中状态文件（不触碰任何其他并行会话的状态）
function clearInflightForConversation(conversationId, inflightFile) {
  if (inflightFile && fs.existsSync(inflightFile)) {
    try { fs.unlinkSync(inflightFile); } catch (_) {}
  }
  if (inflightFile !== core.INFLIGHT_TURN_PATH && fs.existsSync(core.INFLIGHT_TURN_PATH)) {
    const legacy = core.readJsonSafe(core.INFLIGHT_TURN_PATH, null);
    if (!legacy || !conversationId || legacy.conversationId === conversationId) {
      try { fs.unlinkSync(core.INFLIGHT_TURN_PATH); } catch (_) {}
    }
  }
}

// 获取会话对应的本地数据库与 WAL 文件路径及修改时间，供桥接服务检测客户端点击撤销
function collectDbFileSnapshot(conversationId, transcriptPath) {
  const convDir = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
  const dbPath = path.join(convDir, `${conversationId}.db`);
  const walPath = path.join(convDir, `${conversationId}.db-wal`);
  const statSafe = (p) => {
    try {
      if (p && fs.existsSync(p)) {
        const s = fs.statSync(p);
        return { mtimeMs: s.mtimeMs, size: s.size };
      }
    } catch (_) {}
    return { mtimeMs: 0, size: 0 };
  };
  return {
    dbPath,
    walPath,
    dbMtimeMs: statSafe(dbPath).mtimeMs,
    walMtimeMs: statSafe(walPath).mtimeMs,
    transcriptPath: transcriptPath || '',
    transcriptSize: statSafe(transcriptPath).size,
  };
}

// 读取 Hook stdin JSON
function readStdinText() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

// 处理 PreInvocation 事件：按 conversationId 独立去重；1 个对话自动归入群内 1 栋独立话题楼
async function handlePreInvocation(payload, cfg, {
  apiBase = 'https://open.feishu.cn',
  inflightDir = core.INFLIGHT_DIR,
  inflightPath = '',
  storePath = core.PROJECT_CHATS_PATH,
  threadsPath = core.CONV_THREADS_PATH,
  tokenCachePath = core.TOKEN_CACHE_PATH,
  ledgerPath = core.LEDGER_PATH,
  skipTurnWatch = false,
} = {}) {
  const convId = payload.conversationId || 'default';
  if (core.isSubagentConversation(payload.transcriptPath, payload)) {
    core.appendLog(`HOOK_SKIPPED_SUBAGENT event=PreInvocation conv=${String(convId).slice(0, 8)}`);
    return { skipped: true, reason: 'subagent_conversation' };
  }
  const inflightFile = inflightPath || core.getInflightPath(convId, inflightDir);
  const workspaceList = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const workspacePath = workspaceList[0] || payload.cwd || '';
  const { userText, userStepIndex, userCreatedAt } = extractFullTurnContent(payload.transcriptPath, payload.lastUserInput);

  // 若启用了 RemoteVibeHub，第一时间向本机 hub-agent 推送「思考中」状态与会话归属（与旧飞书群互不冲突）
  if (cfg && cfg.hub && cfg.hub.enabled === true && convId) {
    const hubMeta = core.normalizeProjectName(workspacePath, cfg);
    const hubTitle = await resolveConversationTitle(convId, payload.transcriptPath, userText, { allowDesktopTitle: false, threadsPath });
    await notifyLocalHubAgent({
      event: 'pre',
      conversationId: convId,
      projectName: hubMeta.projectName,
      workspacePath,
      title: hubTitle,
      preview: String(userText || '').slice(0, 70),
    }, cfg);
  }

  // 若用户已关闭旧版飞书多群同步，或未配置本机飞书群机器人凭证，仅走 Hub 链路并直接返回
  if (!cfg || cfg.legacyFeishuGroupSync === false || !core.isAppConfigured(cfg)) {
    return { skipped: true, reason: 'legacy_feishu_group_disabled' };
  }

  // 每次新思考开始时顺便清理已被覆写淘汰的旧分支记录
  if (payload.conversationId && payload.transcriptPath) {
    await core.reconcileRecalledClientTurns(cfg, payload.conversationId, payload.transcriptPath, { apiBase, ledgerPath, tokenCachePath });
  }

  // 若本会话的本轮已经记录过，多步工具推理期间直接跳过不重复发送
  const existingInflight = readMatchingInflight(convId, userStepIndex, userCreatedAt, userText, inflightFile);
  if (existingInflight) {
    return { skipped: true, reason: 'already_sent_in_turn' };
  }

  const pendingFromFeishu = consumePendingFromFeishu(userText);
  let targetChatId = '';
  let mainToken = '';
  let userMsgIds = [];
  let userMsgBot = 'none';
  let thinkingMsgId = '';
  let fromFeishuMsgId = '';
  let rootMessageId = '';
  let convTitle = '';

  if (pendingFromFeishu && pendingFromFeishu.chatId) {
    // 手机飞书发来的消息：已贴 OK 表情确认收到，这里不再发任何中间占位气泡
    targetChatId = pendingFromFeishu.chatId;
    fromFeishuMsgId = pendingFromFeishu.fromFeishuMsgId || '';
    thinkingMsgId = pendingFromFeishu.pendingMsgId || '';
    rootMessageId = pendingFromFeishu.rootMessageId || fromFeishuMsgId;
    convTitle = await resolveConversationTitle(convId, payload.transcriptPath, userText, { allowDesktopTitle: false, threadsPath });

    // 若本会话尚无绑定话题，自动将其绑定到你刚发言的那一栋话题楼
    const threadStore = core.loadConversationThreads(threadsPath);
    if (convId && rootMessageId && (!threadStore.conversations[convId] || !threadStore.conversations[convId].rootMessageId)) {
      core.bindConversationTopic(convId, {
        chatId: targetChatId,
        rootMessageId,
        threadId: pendingFromFeishu.threadId || '',
        title: convTitle,
        preview: extractFirstUserPromptPreview(payload.transcriptPath, userText).preview,
        workspacePath,
        createdByBot: false,
      }, threadsPath);
    }
  } else {
    // 电脑端亲自发出的提问：先定位/创建本对话专属话题楼，再用“我（电脑端）”在话题楼内发提问并贴 OK 表情
    const meta = core.normalizeProjectName(workspacePath, cfg);
    const ensured = await core.ensureProjectChat(cfg, meta.projectName, meta.groupName, workspacePath, { apiBase, storePath, tokenCachePath });
    targetChatId = ensured.chatId;
    mainToken = ensured.token;

    const previewInfo = extractFirstUserPromptPreview(payload.transcriptPath, userText);
    convTitle = await resolveConversationTitle(convId, payload.transcriptPath, userText, {
      allowDesktopTitle: !skipTurnWatch,
      threadsPath,
    });
    const topic = await core.ensureConversationTopic(cfg, {
      conversationId: convId,
      chatId: targetChatId,
      title: convTitle,
      preview: previewInfo.preview,
      workspacePath,
      token: mainToken,
      apiBase,
      threadsPath,
      tokenCachePath,
    });
    rootMessageId = topic.rootMessageId;
    convTitle = topic.title || convTitle;

    if (userText) {
      if (core.isMirrorBotConfigured(cfg)) {
        const mirrorTok = await core.getMirrorBotToken(cfg, { apiBase, tokenCachePath });
        const sent = await core.sendMarkdownInTopicWithRetry(cfg, {
          botToken: mirrorTok,
          mainToken,
          chatId: targetChatId,
          conversationId: convId,
          title: convTitle,
          preview: previewInfo.preview,
          workspacePath,
          rootMessageId,
          markdownText: userText,
          apiBase,
          threadsPath,
          tokenCachePath,
        });
        userMsgIds = sent.messageIds;
        rootMessageId = sent.rootMessageId;
        userMsgBot = 'mirror';
      } else {
        const sent = await core.sendMarkdownInTopicWithRetry(cfg, {
          botToken: mainToken,
          mainToken,
          chatId: targetChatId,
          conversationId: convId,
          title: convTitle,
          preview: previewInfo.preview,
          workspacePath,
          rootMessageId,
          markdownText: `**我：**\n${userText}`,
          apiBase,
          threadsPath,
          tokenCachePath,
        });
        userMsgIds = sent.messageIds;
        rootMessageId = sent.rootMessageId;
        userMsgBot = 'main';
      }
      if (userMsgIds.length > 0) {
        await core.addMessageReaction(mainToken, userMsgIds[0], 'OK', apiBase);
      }
    }
  }

  core.writeJsonSafe(inflightFile, {
    conversationId: convId,
    userStepIndex,
    userCreatedAt,
    promptText: userText,
    chatId: targetChatId,
    rootMessageId,
    convTitle,
    userMsgIds,
    userMsgBot,
    thinkingMsgId,
    fromFeishuMsgId,
    createdAt: Date.now(),
  });

  core.appendLog(`PRE_SENT conv=${convId.slice(0, 8)} chatId=${targetChatId} rootId=${rootMessageId || 'none'} dualBot=${userMsgBot === 'mirror'} fromFeishu=${Boolean(fromFeishuMsgId)}`);
  return { skipped: false, chatId: targetChatId, rootMessageId, userMsgIds, thinkingMsgId };
}

// 处理 Stop 事件：由“Antigravity助手”在当前对话专属话题楼内发出完整回答，并仅清理本会话进行中状态
async function handleStop(payload, cfg, {
  apiBase = 'https://open.feishu.cn',
  inflightDir = core.INFLIGHT_DIR,
  inflightPath = '',
  storePath = core.PROJECT_CHATS_PATH,
  threadsPath = core.CONV_THREADS_PATH,
  tokenCachePath = core.TOKEN_CACHE_PATH,
  ledgerPath = core.LEDGER_PATH,
  skipTurnWatch = false,
} = {}) {
  const convId = payload.conversationId || 'default';
  if (core.isSubagentConversation(payload.transcriptPath, payload)) {
    core.appendLog(`HOOK_SKIPPED_SUBAGENT event=Stop conv=${String(convId).slice(0, 8)}`);
    return;
  }
  const inflightFile = inflightPath || core.getInflightPath(convId, inflightDir);
  const { userText, userStepIndex, userCreatedAt, assistantText } = extractFullTurnContent(payload.transcriptPath, payload.lastUserInput);

  if (payload.conversationId && payload.transcriptPath) {
    await core.reconcileRecalledClientTurns(cfg, payload.conversationId, payload.transcriptPath, { apiBase, ledgerPath, tokenCachePath });
  }

  const inflight = readMatchingInflight(convId, userStepIndex, userCreatedAt, userText, inflightFile);
  const pendingFromFeishu = inflight ? null : consumePendingFromFeishu(userText);
  const reason = String(payload.terminationReason || '');

  if (reason === 'USER_CANCELED') {
    const cancelMsgId = (inflight && inflight.thinkingMsgId) || (pendingFromFeishu && pendingFromFeishu.pendingMsgId) || '';
    if (cancelMsgId) {
      const mainTok = await core.getTenantAccessToken(cfg, { apiBase, tokenCachePath });
      await core.recallMessage(mainTok, cancelMsgId, apiBase);
    }
    if (inflight && inflight.userMsgIds && inflight.userMsgIds.length > 0) {
      core.appendSyncLedgerRecord({
        conversationId: payload.conversationId || '',
        transcriptPath: payload.transcriptPath || '',
        userStepIndex: inflight.userStepIndex !== null ? inflight.userStepIndex : userStepIndex,
        userCreatedAt: inflight.userCreatedAt || userCreatedAt,
        chatId: inflight.chatId,
        fromFeishuMsgId: inflight.fromFeishuMsgId || '',
        userMsgIds: inflight.userMsgIds || [],
        userMsgBot: inflight.userMsgBot || 'none',
        assistantMsgIds: [],
        createdAt: Date.now(),
      }, ledgerPath);
    }
    clearInflightForConversation(convId, inflightFile);
    core.appendLog(`STOP_CANCELED conv=${convId.slice(0, 8)} clean=true`);
    return;
  }

  const isError = reason === 'ERROR' || Boolean(payload.error);
  if (cfg.onlyWhenFullyIdle !== false && payload.fullyIdle === false && !isError) {
    core.appendLog(`HOOK_SKIPPED conv=${convId.slice(0, 8)} reason=not_fully_idle`);
    return;
  }

  const workspaceList = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const workspacePath = workspaceList[0] || payload.cwd || '';
  const meta = core.normalizeProjectName(workspacePath, cfg);
  const previewInfo = extractFirstUserPromptPreview(payload.transcriptPath, userText);

  // 若启用了 RemoteVibeHub，立即通知本机 hub-agent 推送完整回答并由 Hub 发飞书单聊强提醒
  if (cfg && cfg.hub && cfg.hub.enabled === true && convId) {
    const hubTitle = await resolveConversationTitle(convId, payload.transcriptPath, userText, { allowDesktopTitle: false, threadsPath });
    const hubAnswer = payload.error ? String(payload.error) : (assistantText || '（本轮已完成）');
    await notifyLocalHubAgent({
      event: 'stop',
      conversationId: convId,
      projectName: meta.projectName,
      workspacePath,
      title: hubTitle || previewInfo.title,
      preview: hubAnswer.slice(0, 70),
      answerPreview: hubAnswer.slice(0, 180),
      isError,
    }, cfg);
  }

  if (!cfg || cfg.legacyFeishuGroupSync === false || !core.isAppConfigured(cfg)) {
    clearInflightForConversation(convId, inflightFile);
    return;
  }

  let targetChatId = '';
  let mainToken = '';
  let userMsgIds = [];
  let userMsgBot = 'none';
  let replaceMsgId = '';
  let fromFeishuMsgId = '';
  let rootMessageId = '';
  let convTitle = '';

  if (inflight && inflight.chatId) {
    targetChatId = inflight.chatId;
    mainToken = await core.getTenantAccessToken(cfg, { apiBase, tokenCachePath });
    userMsgIds = inflight.userMsgIds || [];
    userMsgBot = inflight.userMsgBot || 'none';
    replaceMsgId = inflight.thinkingMsgId || '';
    fromFeishuMsgId = inflight.fromFeishuMsgId || '';
    rootMessageId = inflight.rootMessageId || '';
    convTitle = inflight.convTitle || '';
  } else if (pendingFromFeishu && pendingFromFeishu.chatId) {
    targetChatId = pendingFromFeishu.chatId;
    mainToken = await core.getTenantAccessToken(cfg, { apiBase, tokenCachePath });
    replaceMsgId = pendingFromFeishu.pendingMsgId || '';
    fromFeishuMsgId = pendingFromFeishu.fromFeishuMsgId || '';
    rootMessageId = pendingFromFeishu.rootMessageId || fromFeishuMsgId;
  } else {
    // 兜底：若 PreInvocation 未曾触发，则在此建立/定位本对话话题楼并一次性发出提问与回答
    const ensured = await core.ensureProjectChat(cfg, meta.projectName, meta.groupName, workspacePath, { apiBase, storePath, tokenCachePath });
    targetChatId = ensured.chatId;
    mainToken = ensured.token;
    convTitle = await resolveConversationTitle(convId, payload.transcriptPath, userText, { allowDesktopTitle: false, threadsPath });
    const topic = await core.ensureConversationTopic(cfg, {
      conversationId: convId,
      chatId: targetChatId,
      title: convTitle,
      preview: previewInfo.preview,
      workspacePath,
      token: mainToken,
      apiBase,
      threadsPath,
      tokenCachePath,
    });
    rootMessageId = topic.rootMessageId;
    convTitle = topic.title || convTitle;

    if (userText) {
      if (core.isMirrorBotConfigured(cfg)) {
        const mirrorTok = await core.getMirrorBotToken(cfg, { apiBase, tokenCachePath });
        const sent = await core.sendMarkdownInTopicWithRetry(cfg, {
          botToken: mirrorTok,
          mainToken,
          chatId: targetChatId,
          conversationId: convId,
          title: convTitle,
          preview: previewInfo.preview,
          workspacePath,
          rootMessageId,
          markdownText: userText,
          apiBase,
          threadsPath,
          tokenCachePath,
        });
        userMsgIds = sent.messageIds;
        rootMessageId = sent.rootMessageId;
        userMsgBot = 'mirror';
      } else {
        const sent = await core.sendMarkdownInTopicWithRetry(cfg, {
          botToken: mainToken,
          mainToken,
          chatId: targetChatId,
          conversationId: convId,
          title: convTitle,
          preview: previewInfo.preview,
          workspacePath,
          rootMessageId,
          markdownText: `**我：**\n${userText}`,
          apiBase,
          threadsPath,
          tokenCachePath,
        });
        userMsgIds = sent.messageIds;
        rootMessageId = sent.rootMessageId;
        userMsgBot = 'main';
      }
    }
  }

  // 若对话刚生成了官方标题，顺手刷新话题主帖封面标题
  const freshOfficialTitle = await core.fetchConversationTitleFromLS(convId);
  if (freshOfficialTitle) {
    convTitle = freshOfficialTitle;
    if (rootMessageId) {
      await core.ensureConversationTopic(cfg, {
        conversationId: convId,
        chatId: targetChatId,
        title: freshOfficialTitle,
        preview: previewInfo.preview,
        workspacePath,
        token: mainToken,
        apiBase,
        threadsPath,
        tokenCachePath,
      });
    }
  }

  if (!rootMessageId && convId) {
    convTitle = convTitle || (await resolveConversationTitle(convId, payload.transcriptPath, userText, { allowDesktopTitle: false, threadsPath }));
    const topic = await core.ensureConversationTopic(cfg, {
      conversationId: convId,
      chatId: targetChatId,
      title: convTitle,
      preview: previewInfo.preview,
      workspacePath,
      token: mainToken,
      apiBase,
      threadsPath,
      tokenCachePath,
    });
    rootMessageId = topic.rootMessageId;
  }

  const answerContent = payload.error ? String(payload.error) : (assistantText || '（本轮已完成）');
  const mentionOwner = String(cfg.ownerOpenId || '').trim();
  const sentAnswer = await core.sendMarkdownInTopicWithRetry(cfg, {
    botToken: mainToken,
    mainToken,
    chatId: targetChatId,
    conversationId: convId,
    title: convTitle || previewInfo.title,
    preview: previewInfo.preview,
    workspacePath,
    rootMessageId,
    markdownText: answerContent,
    isError,
    replaceMessageId: replaceMsgId,
    mentionOpenId: mentionOwner,
    apiBase,
    threadsPath,
    tokenCachePath,
  });
  const assistantMsgIds = sentAnswer.messageIds;
  rootMessageId = sentAnswer.rootMessageId;

  clearInflightForConversation(convId, inflightFile);

  core.appendSyncLedgerRecord({
    conversationId: payload.conversationId || '',
    transcriptPath: payload.transcriptPath || '',
    userStepIndex: (inflight && inflight.userStepIndex !== null) ? inflight.userStepIndex : userStepIndex,
    userCreatedAt: (inflight && inflight.userCreatedAt) || userCreatedAt,
    chatId: targetChatId,
    rootMessageId,
    fromFeishuMsgId,
    userMsgIds,
    userMsgBot,
    assistantMsgIds,
    createdAt: Date.now(),
  }, ledgerPath);

  // 刷新当前活跃会话的桌面总轮次与文件快照基线，供桥接服务在点撤销后 1~2 秒内即时同步撤回
  if (!skipTurnWatch && payload.conversationId) {
    const turnInfo = await core.queryDesktopTurnCount();
    const dbSnap = collectDbFileSnapshot(payload.conversationId, payload.transcriptPath);
    core.updateTurnWatchBaseline(payload.conversationId, Object.assign(dbSnap, {
      chatId: targetChatId,
      lastTurnCount: turnInfo.ok ? turnInfo.turnCount : -1,
      windowTitleKey: turnInfo.ok ? core.normalizeWindowTitleKey(turnInfo.windowTitle) : '',
    }));
  }

  core.writeJsonSafe(STATE_PATH, { lastSentAt: Date.now() });
  core.appendLog(`STOP_SENT conv=${convId.slice(0, 8)} project=${meta.projectName} chatId=${targetChatId} rootId=${rootMessageId || 'none'} replaced=${Boolean(replaceMsgId)} dualBot=${userMsgBot === 'mirror'}`);
}

// 实机测试：验证双机器人独立气泡 + 样式 A（先出提问与思考中，再原地替换为完整回答）
async function runLiveTest() {
  const cfg = core.loadConfig();
  if (!core.isAppConfigured(cfg)) {
    console.error('主机器人配置未完成或已暂停。');
    process.exit(1);
  }
  const apiBase = String(cfg.apiBase || 'https://open.feishu.cn').replace(/\/+$/, '');
  const mirrorReady = core.isMirrorBotConfigured(cfg);

  // 确保已有项目群全部自动补拉第二机器人
  const store = core.loadProjectChats();
  for (const [name, info] of Object.entries(store.projects)) {
    const meta = core.normalizeProjectName(info.workspacePath || '', cfg);
    await core.ensureProjectChat(cfg, name, info.groupName || meta.groupName, info.workspacePath || '', { apiBase });
  }

  const pMeta = core.normalizeProjectName('D:\\photobooth', cfg);
  const ensured = await core.ensureProjectChat(cfg, pMeta.projectName, pMeta.groupName, 'D:\\photobooth', { apiBase });

  if (mirrorReady) {
    const mirrorTok = await core.getMirrorBotToken(cfg, { apiBase });
    await core.sendMarkdownAsBot(mirrorTok, ensured.chatId, '测试样式 A：双机器人实时提问 + 思考中原地更新效果', { apiBase });
  }
  const thinkingId = await core.postInteractiveCard(ensured.token, ensured.chatId, core.buildPureTextCard('思考中...'), apiBase);
  await new Promise((r) => setTimeout(r, 800));
  await core.sendMarkdownAsBot(
    ensured.token,
    ensured.chatId,
    '样式 A 实时同步与即时撤销升级已就绪：\n\n- 以后电脑端一按回车，**我（电脑端）**立刻发出你的提问，**Antigravity助手**立刻显示「思考中...」并在回答完毕后原地替换成完整正文；\n- 在客户端点击撤销后，桥接服务会在 1～2 秒内通过总轮次数核对自动撤回飞书对应气泡（也支持在飞书发送 `/undo` 手动撤回上一轮）。',
    { replaceMessageId: thinkingId, apiBase }
  );

  console.log(`样式 A 双机器人实测完成：chatId=${ensured.chatId}, mirrorReady=${mirrorReady}`);
}

// 离线全路径自测：验证样式 A（PreInvocation 去重 + Stop 原地替换）与按轮次即时撤回逻辑
async function runSelfTest() {
  const events = [];
  let seq = 1;

  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      res.setHeader('Content-Type', 'application/json');

      if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        const tok = body.app_id === 'cli_mirror' ? 't-mirror' : 't-main';
        res.end(JSON.stringify({ code: 0, tenant_access_token: tok, expire: 7200 }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/open-apis/im/v1/chats?')) {
        res.end(JSON.stringify({ code: 0, data: { items: [] } }));
        return;
      }
      if (req.method === 'POST' && req.url.startsWith('/open-apis/im/v1/chats?')) {
        events.push({ type: 'CREATE_CHAT', body });
        res.end(JSON.stringify({ code: 0, data: { chat_id: `oc_mock_${seq++}` } }));
        return;
      }
      if (req.method === 'PUT' && req.url.startsWith('/open-apis/im/v1/chats/')) {
        events.push({ type: 'UPDATE_CHAT', url: req.url, body });
        res.end(JSON.stringify({ code: 0 }));
        return;
      }
      if (req.method === 'POST' && req.url.startsWith('/open-apis/im/v1/messages?')) {
        const mid = `om_${seq++}`;
        const tid = `omt_${seq}`;
        events.push({ type: 'SEND', auth: req.headers.authorization, mid, tid, card: JSON.parse(body.content) });
        res.end(JSON.stringify({ code: 0, data: { message_id: mid, thread_id: tid } }));
        return;
      }
      if (req.method === 'POST' && req.url.includes('/reply')) {
        const mid = `om_rep_${seq++}`;
        const match = req.url.match(/\/messages\/([^/]+)\/reply/);
        const replyTo = match ? decodeURIComponent(match[1]) : '';
        events.push({ type: 'REPLY', auth: req.headers.authorization, mid, replyTo, reply_in_thread: body.reply_in_thread, card: JSON.parse(body.content) });
        res.end(JSON.stringify({ code: 0, data: { message_id: mid, thread_id: `omt_${replyTo}` } }));
        return;
      }
      if (req.method === 'PATCH' && req.url.startsWith('/open-apis/im/v1/messages/')) {
        events.push({ type: 'PATCH', auth: req.headers.authorization, url: req.url, card: JSON.parse(body.content) });
        res.end(JSON.stringify({ code: 0 }));
        return;
      }
      if (req.method === 'DELETE' && req.url.startsWith('/open-apis/im/v1/messages/')) {
        events.push({ type: 'RECALL', auth: req.headers.authorization, url: req.url });
        res.end(JSON.stringify({ code: 0 }));
        return;
      }
      if (req.method === 'POST' && req.url.includes('/reactions')) {
        events.push({ type: 'REACT', auth: req.headers.authorization, url: req.url });
        res.end(JSON.stringify({ code: 0 }));
        return;
      }
      if (req.method === 'POST' && (req.url.includes('/put_top_notice') || req.url.startsWith('/open-apis/im/v1/pins'))) {
        events.push({ type: 'PIN_OR_TOP', auth: req.headers.authorization, url: req.url });
        res.end(JSON.stringify({ code: 0 }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ code: 404 }));
    });
  });

  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const { port } = mockServer.address();
  const base = `http://127.0.0.1:${port}`;
  const tmpStore = path.join(__dirname, '.st-chats2.tmp.json');
  const tmpThreads = path.join(__dirname, '.st-threads2.tmp.json');
  const tmpToken = path.join(__dirname, '.st-token2.tmp.json');
  const tmpInflight = path.join(__dirname, '.st-inflight2.tmp.json');
  const tmpInflightDir = path.join(__dirname, '.st-inflight-dir-tmp');
  const tmpLedger = path.join(__dirname, '.st-ledger2.tmp.json');
  const tmpTr = path.join(__dirname, '.st-tr2.tmp.jsonl');
  const tmpTrA = path.join(__dirname, '.st-trA.tmp.jsonl');
  const tmpTrB = path.join(__dirname, '.st-trB.tmp.jsonl');

  try {
    [tmpStore, tmpThreads, tmpToken, tmpInflight, tmpLedger, tmpTr, tmpTrA, tmpTrB].forEach((f) => fs.existsSync(f) && fs.unlinkSync(f));
    if (fs.existsSync(tmpInflightDir)) fs.rmSync(tmpInflightDir, { recursive: true, force: true });

    const cfg = {
      enabled: true,
      appId: 'cli_main',
      appSecret: 'sec_main',
      ownerOpenId: 'ou_owner',
      groupNamePrefix: '项目 · ',
      mirrorBot: { appId: 'cli_mirror', appSecret: 'sec_mirror' },
    };

    // 1. 模拟 PreInvocation 第 1 次触发（应发双机器人：我(电脑端)提问 + Antigravity助手思考中）
    fs.writeFileSync(
      tmpTr,
      JSON.stringify({ type: 'USER_INPUT', step_index: 20, created_at: '2026-12-27T09:20:00Z', content: '<USER_REQUEST>\n立即同步我的问题\n</USER_REQUEST>' }) + '\n',
      'utf8'
    );
    const ensureRes = await core.ensureProjectChat(cfg, 'photobooth', '项目 · photobooth', 'D:\\photobooth', { apiBase: base, storePath: tmpStore, tokenCachePath: tmpToken });
    const mirrorTok = await core.getMirrorBotToken(cfg, { apiBase: base, tokenCachePath: tmpToken });
    const qIds = await core.sendMarkdownAsBot(mirrorTok, ensureRes.chatId, '立即同步我的问题', { apiBase: base });
    const thinkId = await core.postInteractiveCard(ensureRes.token, ensureRes.chatId, core.buildPureTextCard('思考中...'), base);
    core.writeJsonSafe(tmpInflight, {
      conversationId: 'conv-style-a',
      userStepIndex: 20,
      userCreatedAt: '2026-12-27T09:20:00Z',
      promptText: '立即同步我的问题',
      chatId: ensureRes.chatId,
      userMsgIds: qIds,
      userMsgBot: 'mirror',
      thinkingMsgId: thinkId,
      createdAt: Date.now(),
    });

    // 2. 模拟同轮第 2 次 PreInvocation 触发（工具调用后），必须命中去重跳过
    const inflightHit = readMatchingInflight('conv-style-a', 20, '2026-12-27T09:20:00Z', '立即同步我的问题', tmpInflight);
    if (!inflightHit || inflightHit.thinkingMsgId !== thinkId) {
      throw new Error('同轮 PreInvocation 去重失败');
    }

    // 3. 模拟 Stop 原地 PATCH 替换“思考中...”为完整回复，不重复发提问
    const aIds = await core.sendMarkdownAsBot(ensureRes.token, ensureRes.chatId, '这是完整回复正文', { replaceMessageId: thinkId, apiBase: base });
    if (!events.some((e) => e.type === 'PATCH' && e.url.includes(thinkId))) {
      throw new Error('Stop 未原地替换思考中卡片');
    }

    // 4. 模拟客户端即时点撤销（轮次减少 1），按台账即时双机器人撤回最新 1 轮
    core.appendSyncLedgerRecord(
      {
        conversationId: 'conv-style-a',
        userStepIndex: 20,
        userCreatedAt: '2026-12-27T09:20:00Z',
        chatId: ensureRes.chatId,
        userMsgIds: qIds,
        userMsgBot: 'mirror',
        assistantMsgIds: aIds,
      },
      tmpLedger
    );
    const instantRecalled = await core.recallLatestTurnsForConversation(
      cfg,
      { conversationId: 'conv-style-a', count: 1 },
      { apiBase: base, ledgerPath: tmpLedger, tokenCachePath: tmpToken }
    );
    const recallEvs = events.filter((e) => e.type === 'RECALL');
    if (instantRecalled !== 1 || recallEvs.length !== 2) {
      throw new Error(`即时按轮次撤回失败: count=${instantRecalled}, events=${recallEvs.length}`);
    }

    // 5. 模拟同一项目下两个会话同时并行交叉触发 PreInvocation 与 Stop，验证按会话分楼回复且互不干扰
    const evStartIdx = events.length;
    fs.writeFileSync(
      tmpTrA,
      JSON.stringify({ type: 'USER_INPUT', step_index: 100, created_at: '2026-12-27T10:00:00Z', content: '<USER_REQUEST>\n会话A的问题\n</USER_REQUEST>' }) + '\n' +
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 105, content: '会话A最终回答' }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      tmpTrB,
      JSON.stringify({ type: 'USER_INPUT', step_index: 200, created_at: '2026-12-27T10:00:01Z', content: '<USER_REQUEST>\n会话B的问题\n</USER_REQUEST>' }) + '\n' +
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 202, content: '会话B最终回答' }) + '\n',
      'utf8'
    );
    const testOpts = { apiBase: base, inflightDir: tmpInflightDir, storePath: tmpStore, threadsPath: tmpThreads, tokenCachePath: tmpToken, ledgerPath: tmpLedger, skipTurnWatch: true };
    const payA = { conversationId: 'conv-parallel-a', workspacePaths: ['D:\\photobooth'], transcriptPath: tmpTrA, lastUserInput: '会话A的问题', fullyIdle: true };
    const payB = { conversationId: 'conv-parallel-b', workspacePaths: ['D:\\photobooth'], transcriptPath: tmpTrB, lastUserInput: '会话B的问题', fullyIdle: true };

    const aPre1 = await handlePreInvocation(payA, cfg, testOpts);
    const bPre1 = await handlePreInvocation(payB, cfg, testOpts);
    const aPre2 = await handlePreInvocation(payA, cfg, testOpts);
    await handleStop(payB, cfg, testOpts);
    const aPre3 = await handlePreInvocation(payA, cfg, testOpts);
    await handleStop(payA, cfg, testOpts);

    const sliceEvs = events.slice(evStartIdx);
    const newRoots = sliceEvs.filter((e) => e.type === 'SEND');
    const newReplies = sliceEvs.filter((e) => e.type === 'REPLY');
    const repliesA = newReplies.filter((e) => e.replyTo === aPre1.rootMessageId && e.reply_in_thread === true);
    const repliesB = newReplies.filter((e) => e.replyTo === bPre1.rootMessageId && e.reply_in_thread === true);

    if (
      aPre1.skipped ||
      bPre1.skipped ||
      !aPre2.skipped ||
      !aPre3.skipped ||
      !aPre1.rootMessageId ||
      !bPre1.rootMessageId ||
      aPre1.rootMessageId === bPre1.rootMessageId ||
      newRoots.length !== 2 ||
      repliesA.length !== 2 ||
      repliesB.length !== 2
    ) {
      throw new Error(`同项目多会话话题分楼隔离失败: roots=${newRoots.length}, repA=${repliesA.length}, repB=${repliesB.length}`);
    }

    const foundByTopic = core.findConversationByTopic(aPre1.chatId, aPre1.rootMessageId, '', tmpThreads);
    if (!foundByTopic || foundByTopic.conversationId !== 'conv-parallel-a') {
      throw new Error('按话题 rootMessageId 反查会话失败');
    }

    // 校验仅 AI 最终回答卡片末尾携带 @所有者 标签，提问气泡不自触发 @提醒
    const promptCardTextA = repliesA[0].card.elements[0].text.content;
    const answerCardTextA = repliesA[1].card.elements[0].text.content;
    if (promptCardTextA.includes('<at id=') || !answerCardTextA.includes('<at id="ou_owner"></at>')) {
      throw new Error('话题内回答 @所有者 提醒标签校验失败');
    }

    // 校验多电脑 machineName 群命名隔离规则（空值保持原群名，填写后自动加 [机器名] 前缀）
    const mDefault = core.normalizeProjectName('D:\\photobooth', { groupNamePrefix: '项目 · ', machineName: '' });
    const mOffice = core.normalizeProjectName('D:\\photobooth', { groupNamePrefix: '项目 · ', machineName: '公司' });
    const mFree = core.normalizeProjectName('', { groupNamePrefix: '项目 · ', machineName: '笔记本' });
    if (
      mDefault.groupName !== '项目 · photobooth' ||
      mOffice.groupName !== '[公司] 项目 · photobooth' ||
      mFree.groupName !== '[笔记本] 自由对话'
    ) {
      throw new Error(`多机群命名校验失败: ${mDefault.groupName} | ${mOffice.groupName} | ${mFree.groupName}`);
    }

    // 校验子代理会话（首行为带 sender= 的 SYSTEM_MESSAGE）自动跳过，不刷屏通知
    const tmpTrSub = path.join(__dirname, '.st-trSub.tmp.jsonl');
    fs.writeFileSync(
      tmpTrSub,
      JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=parent-uuid content=subagent task\n</SYSTEM_MESSAGE>' }) + '\n',
      'utf8'
    );
    const evBeforeSub = events.length;
    const subPay = { conversationId: 'conv-subagent-test', workspacePaths: ['D:\\photobooth'], transcriptPath: tmpTrSub, fullyIdle: true };
    const subPre = await handlePreInvocation(subPay, cfg, testOpts);
    await handleStop(subPay, cfg, testOpts);
    try { fs.unlinkSync(tmpTrSub); } catch (_) {}
    if (!subPre.skipped || subPre.reason !== 'subagent_conversation' || events.length !== evBeforeSub) {
      throw new Error('子代理会话过滤校验失败');
    }

    console.log('SELF_TEST_PRE_INVOCATION_DEDUP=OK');
    console.log('SELF_TEST_STYLE_A_PATCH=OK');
    console.log('SELF_TEST_INSTANT_UNDO_RECALL=OK');
    console.log('SELF_TEST_MULTI_CONV_ISOLATION=OK');
    console.log('SELF_TEST_SAME_PROJECT_TOPIC_ISOLATION=OK');
    console.log('SELF_TEST_TOPIC_AT_MENTION=OK');
    console.log('SELF_TEST_MULTI_MACHINE_NAMING=OK');
    console.log('SELF_TEST_SUBAGENT_FILTER=OK');
    console.log('SELF_TEST_PASSED');
  } finally {
    mockServer.close();
    [tmpStore, tmpThreads, tmpToken, tmpInflight, tmpLedger, tmpTr, tmpTrA, tmpTrB].forEach((f) => fs.existsSync(f) && fs.unlinkSync(f));
    if (fs.existsSync(tmpInflightDir)) fs.rmSync(tmpInflightDir, { recursive: true, force: true });
  }
}

// 统一 Hook 主入口：按 hookEventName 分发 PreInvocation 与 Stop，并严格遵守各自输出契约
async function runHookMode() {
  let hookEvent = 'Stop';
  try {
    const rawInput = await readStdinText();
    const payload = rawInput.trim() ? JSON.parse(rawInput) : {};
    hookEvent = String(payload.hookEventName || 'Stop');

    const cfg = core.loadConfig();
    const legacyEnabled = Boolean(cfg && cfg.legacyFeishuGroupSync !== false && core.isAppConfigured(cfg));
    const hubEnabled = Boolean(cfg && cfg.enabled !== false && cfg.hub && cfg.hub.enabled === true);
    if (!legacyEnabled && !hubEnabled) {
      core.appendLog(`HOOK_SKIPPED event=${hookEvent} reason=disabled_or_not_configured`);
      return;
    }

    const apiBase = String(cfg.apiBase || 'https://open.feishu.cn').replace(/\/+$/, '');
    if (hookEvent === 'PreInvocation') {
      await handlePreInvocation(payload, cfg, { apiBase });
    } else {
      await handleStop(payload, cfg, { apiBase });
    }
  } catch (err) {
    core.appendLog(`HOOK_ERROR event=${hookEvent} ${err && err.message ? err.message : String(err)}`);
  } finally {
    if (hookEvent === 'PreInvocation') {
      process.stdout.write(JSON.stringify({ injectSteps: [], terminationBehavior: '' }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
    }
  }
}

async function main() {
  const arg = process.argv[2] || '';
  if (arg === '--self-test') {
    await runSelfTest();
    return;
  }
  if (arg === '--test') {
    await runLiveTest();
    return;
  }
  await runHookMode();
}

main().catch((err) => {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
});
