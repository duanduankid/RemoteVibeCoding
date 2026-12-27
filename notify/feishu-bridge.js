'use strict';

// 飞书 WebSocket 长连接双向对话桥接服务（方式 B 桌面直连 + 图片暂存等文字触发 + 极简 OK 表情回执 + 双向即时撤销）：
// 1. 收到纯图片（或无文字富文本图片）：下载暂存到本地队列并贴 OK 表情，绝不提前触发桌面端思考
// 2. 收到文字（或图文混排）：把当前群所有暂存图片 + 文字一次性投递至桌面 Antigravity 输入框并提交思考
// 3. 监听 im.message.recalled_v1（发文字前撤回图片则移出暂存队列；执行中或已回复则中止并撤回对应回复）
// 4. 轻量监测本地会话 .db/.db-wal 变化 + 只读核对桌面窗口总轮次数，客户端点击撤销后 1~2 秒内自动撤回飞书气泡
// 5. 支持内置指令：/stop（中止生成）、/undo（撤回上一轮）、/clear（清空暂存图片）

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const Lark = require('@larksuiteoapi/node-sdk');
const core = require('./feishu-core');

const BRIDGE_LOG_PATH = path.join(__dirname, 'feishu-bridge.log');
const BRIDGE_PID_PATH = path.join(__dirname, '.feishu-bridge.pid');
const STAGED_IMAGES_DIR = path.join(__dirname, 'staged-images');
const STAGED_STORE_PATH = path.join(__dirname, '.feishu-staged-images.json');
const STAGED_TTL_MS = 30 * 60 * 1000;

const PROCESSED_IDS = new Set();
const TRANSCRIPT_MTIME_CACHE = new Map();
const CHAT_EVENT_QUEUES = new Map();
let POLL_BUSY = false;

// 按群维度串行化事件处理，确保连发图片后紧跟文字时，图片先下载入队完毕再由文字合并发出
function enqueueChatTask(chatKey, taskFn) {
  const key = chatKey || '__global__';
  const prev = CHAT_EVENT_QUEUES.get(key) || Promise.resolve();
  const next = prev.then(taskFn, taskFn).finally(() => {
    if (CHAT_EVENT_QUEUES.get(key) === next) {
      CHAT_EVENT_QUEUES.delete(key);
    }
  });
  CHAT_EVENT_QUEUES.set(key, next);
  return next;
}

// 写入桥接服务运行日志
function logBridge(message) {
  try {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const line = `[${ts}] ${message}`;
    fs.appendFileSync(BRIDGE_LOG_PATH, line + '\n', 'utf8');
    console.log(line);
  } catch (_) {}
}

// 解析飞书文本消息并去除 @机器人 占位符
function parseIncomingText(rawContent) {
  try {
    const parsed = JSON.parse(rawContent || '{}');
    return String(parsed.text || '').replace(/@_user_\d+/g, '').trim();
  } catch (_) {
    return '';
  }
}

// 解析飞书图片消息中的 image_key
function parseIncomingImageKey(rawContent) {
  try {
    const parsed = JSON.parse(rawContent || '{}');
    return String(parsed.image_key || '').trim();
  } catch (_) {
    return '';
  }
}

// 解析飞书富文本（post）消息，同时提取其中的文字与全部图片 image_key
function parseIncomingPost(rawContent) {
  const imageKeys = [];
  const lines = [];
  try {
    const parsed = JSON.parse(rawContent || '{}');
    const body = parsed.zh_cn || parsed.en_us || parsed;
    if (body && typeof body.title === 'string' && body.title.trim()) {
      lines.push(body.title.trim());
    }
    const paragraphs = Array.isArray(body && body.content) ? body.content : [];
    for (const para of paragraphs) {
      if (!Array.isArray(para)) continue;
      let lineBuf = '';
      for (const node of para) {
        if (!node || typeof node !== 'object') continue;
        if (node.tag === 'img' && node.image_key) {
          imageKeys.push(String(node.image_key).trim());
        } else if (node.tag === 'text' && typeof node.text === 'string') {
          lineBuf += node.text;
        } else if (node.tag === 'a' && typeof node.text === 'string') {
          lineBuf += node.text;
        }
      }
      const cleaned = lineBuf.replace(/@_user_\d+/g, '').trim();
      if (cleaned) lines.push(cleaned);
    }
  } catch (_) {}

  return {
    text: lines.join('\n').trim(),
    imageKeys,
  };
}

// 加载并清理过期的群暂存图片表
function loadStagedStore(storePath = STAGED_STORE_PATH) {
  const data = core.readJsonSafe(storePath, { chats: {} });
  if (!data.chats || typeof data.chats !== 'object') data.chats = {};
  const now = Date.now();
  let changed = false;

  for (const chatId of Object.keys(data.chats)) {
    const list = Array.isArray(data.chats[chatId]) ? data.chats[chatId] : [];
    const alive = [];
    for (const item of list) {
      const expired = now - Number(item.createdAt || 0) > STAGED_TTL_MS;
      const missing = !item.filePath || !fs.existsSync(item.filePath);
      if (expired || missing) {
        if (item.filePath && fs.existsSync(item.filePath)) {
          try { fs.unlinkSync(item.filePath); } catch (_) {}
        }
        changed = true;
      } else {
        alive.push(item);
      }
    }
    if (alive.length > 0) data.chats[chatId] = alive;
    else {
      delete data.chats[chatId];
      changed = true;
    }
  }

  if (changed) core.writeJsonSafe(storePath, data);
  return data;
}

// 将下载好的图片追加进指定群的暂存队列（等待后续文字消息一并提交）
function addStagedImages(chatId, messageId, filePaths, storePath = STAGED_STORE_PATH) {
  const store = loadStagedStore(storePath);
  if (!Array.isArray(store.chats[chatId])) store.chats[chatId] = [];
  for (const fp of filePaths) {
    store.chats[chatId].push({
      messageId,
      filePath: fp,
      createdAt: Date.now(),
    });
  }
  core.writeJsonSafe(storePath, store);
  return store.chats[chatId].length;
}

// 取出并清空指定群的全部暂存图片路径（发文字触发时调用）
function takeStagedImages(chatId, storePath = STAGED_STORE_PATH) {
  const store = loadStagedStore(storePath);
  const list = Array.isArray(store.chats[chatId]) ? store.chats[chatId] : [];
  delete store.chats[chatId];
  core.writeJsonSafe(storePath, store);
  return list.map((x) => x.filePath).filter((p) => p && fs.existsSync(p));
}

// 按 messageId 从暂存队列中移除被撤回的图片并清理临时文件
function removeStagedImagesByMessageId(messageId, storePath = STAGED_STORE_PATH) {
  const store = loadStagedStore(storePath);
  let removed = 0;
  for (const chatId of Object.keys(store.chats)) {
    const list = store.chats[chatId] || [];
    const kept = [];
    for (const item of list) {
      if (item.messageId === messageId) {
        removed += 1;
        if (item.filePath && fs.existsSync(item.filePath)) {
          try { fs.unlinkSync(item.filePath); } catch (_) {}
        }
      } else {
        kept.push(item);
      }
    }
    if (kept.length > 0) store.chats[chatId] = kept;
    else delete store.chats[chatId];
  }
  if (removed > 0) core.writeJsonSafe(storePath, store);
  return removed;
}

// 清空指定群的所有暂存图片并删除临时文件
function clearStagedImagesForChat(chatId, storePath = STAGED_STORE_PATH) {
  const paths = takeStagedImages(chatId, storePath);
  for (const fp of paths) {
    try { fs.unlinkSync(fp); } catch (_) {}
  }
  return paths.length;
}

// 构造按“群 + 话题楼”隔离的暂存与串行键，避免同一项目群内不同话题的图片互相串用
function makeTopicScopeKey(chatId, rootId) {
  return `${chatId || 'unknown'}::${rootId || 'main'}`;
}

// 调用本地原生伴侣将文字、目标对话标题（或新建对话标志）与可选多张暂存图片一并投递至桌面 Antigravity 输入框
function dispatchToDesktopAntigravity(text, imagePaths = [], { targetTitle = '', createNewChat = false } = {}) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(core.FOCUS_NAV_EXE)) {
      reject(new Error('未找到 AntigravityFocusNav.exe，无法直发至桌面端。'));
      return;
    }
    const tmpFile = path.join(os.tmpdir(), `agy-feishu-msg-${Date.now()}.txt`);
    fs.writeFileSync(tmpFile, text, 'utf8');

    const args = ['--send-desktop-file', tmpFile];
    if (createNewChat) {
      args.push('--new-chat');
    } else if (targetTitle) {
      args.push('--target-title', targetTitle);
    }
    if (imagePaths && imagePaths.length > 0) {
      args.push(...imagePaths);
    }
    const timeoutMs = 15000 + (imagePaths ? imagePaths.length * 2000 : 0);

    execFile(core.FOCUS_NAV_EXE, args, { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
      try { fs.unlinkSync(tmpFile); } catch (_) {}

      if (err) {
        const reason = (stderr || stdout || err.message || '').trim();
        reject(new Error(reason || '发送至桌面端 Antigravity 失败'));
        return;
      }

      // 投递成功后再延迟 2 秒清理临时图片文件，确保 Electron 已完成读取
      if (imagePaths && imagePaths.length > 0) {
        setTimeout(() => {
          for (const fp of imagePaths) {
            try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (_) {}
          }
        }, 2000);
      }

      resolve((stdout || '').trim());
    });
  });
}

// 向桌面 Antigravity 发送官方取消快捷键 Ctrl+D
function cancelDesktopAntigravity() {
  return new Promise((resolve) => {
    if (!fs.existsSync(core.FOCUS_NAV_EXE)) {
      resolve(false);
      return;
    }
    execFile(core.FOCUS_NAV_EXE, ['--cancel-desktop'], { windowsHide: true, timeout: 8000 }, (err) => {
      resolve(!err);
    });
  });
}

// 新电脑首次使用时若未配置 ownerOpenId，自动将首位向本机器人发消息的用户绑定为所有者并写入本地配置
function autoBindOwnerIfNeeded(cfg, senderOpenId, configPath = core.CONFIG_PATH) {
  const existing = String((cfg && cfg.ownerOpenId) || '').trim();
  const candidate = String(senderOpenId || '').trim();
  if (existing || !candidate || !candidate.startsWith('ou_')) {
    return false;
  }
  const latest = core.readJsonSafe(configPath, cfg || {});
  if (String(latest.ownerOpenId || '').trim()) {
    return false;
  }
  latest.ownerOpenId = candidate;
  core.writeJsonSafe(configPath, latest);
  if (cfg) cfg.ownerOpenId = candidate;
  return true;
}

// 处理你在手机飞书发出的消息事件（支持首次自动认主绑定、image 纯图暂存、text 触发联合发送、post 图文混排）
async function processIncomingMessage(data) {
  const cfg = core.loadConfig();
  if (!core.isAppConfigured(cfg)) return;

  const senderType = data && data.sender && data.sender.sender_type;
  const senderOpenId = data && data.sender && data.sender.sender_id && data.sender.sender_id.open_id;
  const message = data && data.message;
  if (!message || senderType === 'app') return;

  const messageId = message.message_id;
  if (!messageId || PROCESSED_IDS.has(messageId)) return;
  PROCESSED_IDS.add(messageId);
  if (PROCESSED_IDS.size > 500) {
    PROCESSED_IDS.delete(PROCESSED_IDS.values().next().value);
  }

  const chatId = message.chat_id;
  const rootId = String(message.root_id || '').trim();
  const threadId = String(message.thread_id || '').trim();
  const stageKey = makeTopicScopeKey(chatId, rootId);
  const replyAnchorId = rootId || messageId;
  const msgType = message.message_type;
  const apiBase = String(cfg.apiBase || 'https://open.feishu.cn').replace(/\/+$/, '');

  // 新电脑首次初始化后尚未绑定 ownerOpenId 时，自动绑定首位向本机器人发消息的个人飞书账号
  const ownerOpenId = String(cfg.ownerOpenId || '').trim();
  if (!ownerOpenId) {
    const bound = autoBindOwnerIfNeeded(cfg, senderOpenId);
    if (bound) {
      const token = await core.getTenantAccessToken(cfg, { apiBase });
      await core.addMessageReaction(token, messageId, 'OK', apiBase);
      const label = String(cfg.machineName || '当前电脑').trim();
      await core.sendMarkdownAsBot(
        token,
        chatId,
        `已自动绑定你的个人飞书账号（本机标识：**${label}**）。\n\n现在在电脑端 Antigravity 发起任意对话，系统就会自动在飞书创建对应的项目话题群并开始双向同步。`,
        { replyToMessageId: rootId ? replyAnchorId : '', apiBase }
      );
      logBridge(`OWNER_AUTO_BOUND machine=${label}`);
    }
    return;
  }

  if (senderOpenId !== ownerOpenId) {
    logBridge(`IGNORED_SENDER openId=${senderOpenId}`);
    return;
  }

  const token = await core.getTenantAccessToken(cfg, { apiBase });

  // 场景 1：纯图片消息 -> 按当前话题楼隔离暂存本地并贴 OK 表情，绝不触发电脑端思考，等待后续文字消息
  if (msgType === 'image') {
    const imageKey = parseIncomingImageKey(message.content);
    if (!imageKey) return;
    try {
      const savedPath = await core.downloadMessageImage(token, messageId, imageKey, STAGED_IMAGES_DIR, apiBase);
      const stagedCount = addStagedImages(stageKey, messageId, [savedPath]);
      await core.addMessageReaction(token, messageId, 'OK', apiBase);
      logBridge(`IMAGE_STAGED scope=${stageKey} stagedCount=${stagedCount} file=${path.basename(savedPath)}`);
    } catch (err) {
      logBridge(`IMAGE_DOWNLOAD_ERR scope=${stageKey} ${err.message}`);
      await core.sendMarkdownAsBot(token, chatId, `下载图片失败：${err.message}`, {
        isError: true,
        replyToMessageId: replyAnchorId,
        apiBase,
      });
    }
    return;
  }

  // 场景 2：提取文字与可能附带的富文本图片（post）
  let text = '';
  const inlineImagePaths = [];

  if (msgType === 'text') {
    text = parseIncomingText(message.content);
  } else if (msgType === 'post') {
    const parsedPost = parseIncomingPost(message.content);
    text = parsedPost.text;
    for (const imgKey of parsedPost.imageKeys) {
      try {
        const savedPath = await core.downloadMessageImage(token, messageId, imgKey, STAGED_IMAGES_DIR, apiBase);
        inlineImagePaths.push(savedPath);
      } catch (err) {
        logBridge(`POST_IMAGE_ERR ${err.message}`);
      }
    }
    // 若富文本里只有图片没有文字，同样只暂存图片并贴 OK 表情，等待文字触发
    if (!text && inlineImagePaths.length > 0) {
      const stagedCount = addStagedImages(stageKey, messageId, inlineImagePaths);
      await core.addMessageReaction(token, messageId, 'OK', apiBase);
      logBridge(`POST_IMAGES_STAGED scope=${stageKey} stagedCount=${stagedCount}`);
      return;
    }
  } else {
    return;
  }

  if (!text) return;

  await core.addMessageReaction(token, messageId, 'OK', apiBase);
  logBridge(`MSG_RECEIVED scope=${stageKey} len=${text.length} inlineImgs=${inlineImagePaths.length}`);

  const boundConv = (rootId || threadId) ? core.findConversationByTopic(chatId, rootId, threadId) : null;

  // 内置控制指令（回复结果精准落在当前话题楼内）
  if (text === '/stop' || text === '停止') {
    const ok = await cancelDesktopAntigravity();
    await core.sendMarkdownAsBot(
      token,
      chatId,
      ok ? '已向电脑端 Antigravity 发送停止指令。' : '未找到运行中的桌面 Antigravity 窗口或电脑已锁屏。',
      { replyToMessageId: replyAnchorId, apiBase }
    );
    return;
  }

  if (text === '/undo' || text === '撤回上一轮') {
    const recallTarget = boundConv && boundConv.conversationId
      ? { conversationId: boundConv.conversationId, count: 1 }
      : { chatId, count: 1 };
    const count = await core.recallLatestTurnsForConversation(cfg, recallTarget, { apiBase });
    await core.sendMarkdownAsBot(
      token,
      chatId,
      count > 0 ? '已撤回当前对话最新一轮同步消息。' : '当前对话没有可撤回的最近一轮同步消息。',
      { replyToMessageId: replyAnchorId, apiBase }
    );
    return;
  }

  if (text === '/clear' || text === '清空图片') {
    const cleared = clearStagedImagesForChat(stageKey);
    await core.sendMarkdownAsBot(
      token,
      chatId,
      cleared > 0 ? `已清空当前话题的 ${cleared} 张暂存图片。` : '当前话题没有暂存的图片。',
      { replyToMessageId: replyAnchorId, apiBase }
    );
    return;
  }

  if (text === '/reset-topic' || text === '重建话题') {
    const store = core.loadConversationThreads();
    let clearedCount = 0;
    for (const [cid, rec] of Object.entries(store.conversations)) {
      if (!rec || rec.chatId !== chatId) continue;
      if (boundConv && boundConv.conversationId && cid !== boundConv.conversationId) continue;
      if (rec.rootMessageId || rec.threadId) {
        delete rec.rootMessageId;
        delete rec.threadId;
        rec.updatedAt = Date.now();
        clearedCount += 1;
      }
    }
    if (clearedCount > 0) core.saveConversationThreads(store);
    await core.sendMarkdownAsBot(
      token,
      chatId,
      clearedCount > 0
        ? `已重置本群 ${clearedCount} 个对话的话题绑定，下次发言时将自动在群里重新创建新的可见话题楼。`
        : '当前没有需要重置的旧话题绑定。',
      { replyToMessageId: replyAnchorId, apiBase }
    );
    return;
  }

  // 解析是否通过 /new 在项目群直接开启一个全新对话
  let createNewChat = false;
  let actualText = text;
  const newChatMatch = text.match(/^(\/new|新建对话)(?:\s+([\s\S]*))?$/i);
  if (newChatMatch) {
    createNewChat = true;
    actualText = String(newChatMatch[2] || '').trim();
    if (!actualText) {
      await core.sendMarkdownAsBot(
        token,
        chatId,
        '请在 `/new` 后附带你的首个提问内容，例如：`/new 帮我排查这个报错`。',
        { replyToMessageId: replyAnchorId, apiBase }
      );
      return;
    }
  }

  // 合并当前话题楼暂存的所有图片 + 本条富文本附带的图片，与文字一起精准路由至目标对话
  const stagedImagePaths = takeStagedImages(stageKey);
  const allImagePaths = stagedImagePaths.concat(inlineImagePaths);
  const targetTitle = (!createNewChat && boundConv && boundConv.title) ? boundConv.title : '';
  const effectiveRootId = createNewChat
    ? (rootId || messageId)
    : ((boundConv && boundConv.rootMessageId) || rootId || messageId);

  core.writeJsonSafe(core.PENDING_DESKTOP_PATH, {
    chatId,
    rootMessageId: effectiveRootId,
    threadId,
    targetConversationId: (!createNewChat && boundConv && boundConv.conversationId) || '',
    fromFeishuMsgId: messageId,
    pendingMsgId: '',
    promptText: actualText,
    createNewChat,
    createdAt: Date.now(),
  });

  try {
    const dispatchRes = await dispatchToDesktopAntigravity(actualText, allImagePaths, {
      targetTitle,
      createNewChat,
    });
    logBridge(`DESKTOP_DISPATCH_OK scope=${stageKey} target=${targetTitle || (createNewChat ? 'NEW_CHAT' : 'ACTIVE')} images=${allImagePaths.length} res=${dispatchRes}`);
  } catch (err) {
    logBridge(`DESKTOP_DISPATCH_ERR ${err.message}`);
    try { fs.unlinkSync(core.PENDING_DESKTOP_PATH); } catch (_) {}
    // 若因锁屏或未找到目标对话导致投递失败，把图片放回当前话题暂存队列避免重新上传
    if (allImagePaths.length > 0) {
      addStagedImages(stageKey, messageId, allImagePaths);
    }
    await core.sendMarkdownAsBot(token, chatId, err.message, {
      isError: true,
      replyToMessageId: replyAnchorId,
      apiBase,
    });
  }
}

// 处理手机飞书撤回消息事件（im.message.recalled_v1）：同步清理被撤回的暂存图片或中止生成/撤回回复
async function processRecalledMessage(data) {
  const cfg = core.loadConfig();
  if (!core.isAppConfigured(cfg)) return;

  const recalledId = data && data.message_id;
  if (!recalledId) return;

  // 若撤回的是发文字前暂存的图片，直接将其从暂存队列剔除
  const removedStaged = removeStagedImagesByMessageId(recalledId);
  if (removedStaged > 0) {
    logBridge(`STAGED_IMAGE_RECALLED messageId=${recalledId} removed=${removedStaged}`);
    return;
  }

  const apiBase = String(cfg.apiBase || 'https://open.feishu.cn').replace(/\/+$/, '');
  const mainToken = await core.getTenantAccessToken(cfg, { apiBase });

  const pending = core.readJsonSafe(core.PENDING_DESKTOP_PATH, null);
  if (pending && pending.fromFeishuMsgId === recalledId) {
    try { fs.unlinkSync(core.PENDING_DESKTOP_PATH); } catch (_) {}
    await cancelDesktopAntigravity();
    if (pending.pendingMsgId) await core.recallMessage(mainToken, pending.pendingMsgId, apiBase);
    logBridge(`FEISHU_RECALL_ABORTED`);
    return;
  }

  // 扫描按会话 ID 隔离的进行中状态文件（兼容旧单文件），命中手机撤回的消息则立即中止生成
  const activeInflights = core.listActiveInflightRecords();
  const legacyInflight = core.readJsonSafe(core.INFLIGHT_TURN_PATH, null);
  if (legacyInflight) activeInflights.push({ filePath: core.INFLIGHT_TURN_PATH, data: legacyInflight });

  for (const item of activeInflights) {
    if (item.data && item.data.fromFeishuMsgId === recalledId) {
      try { fs.unlinkSync(item.filePath); } catch (_) {}
      await cancelDesktopAntigravity();
      if (item.data.thinkingMsgId) await core.recallMessage(mainToken, item.data.thinkingMsgId, apiBase);
      logBridge(`FEISHU_RECALL_ABORTED_INFLIGHT conv=${String(item.data.conversationId || '').slice(0, 8)}`);
      return;
    }
  }

  const ledger = core.loadSyncLedger();
  const matched = ledger.records.find((r) => r && r.fromFeishuMsgId === recalledId && !r.recalled);
  if (matched) {
    await core.recallLedgerRecord(cfg, matched, { apiBase });
    core.writeJsonSafe(core.LEDGER_PATH, ledger);
    logBridge(`FEISHU_RECALL_REPLIED_REMOVED fromFeishuMsgId=${recalledId}`);
  }
}

// 轻量巡检客户端即时撤销（1.5 秒仅做 stat 检查，点撤销后 1~2 秒内自动撤回对应双机器人气泡）
async function pollInstantClientUndos() {
  if (POLL_BUSY) return;
  POLL_BUSY = true;
  try {
    const cfg = core.loadConfig();
    if (!core.isAppConfigured(cfg)) return;

    if (fs.existsSync(core.PENDING_DESKTOP_PATH)) return;

    const apiBase = String(cfg.apiBase || 'https://open.feishu.cn').replace(/\/+$/, '');
    const watchStore = core.readJsonSafe(core.TURN_WATCH_PATH, { conversations: {} });
    const convEntries = Object.entries(watchStore.conversations || {});

    let watchDirty = false;
    for (const [convId, info] of convEntries) {
      if (!info) continue;
      if (core.hasActiveInflightForConversation(convId)) continue;

      if (info.transcriptPath && fs.existsSync(info.transcriptPath)) {
        const trStat = fs.statSync(info.transcriptPath);
        const prevTrMtime = TRANSCRIPT_MTIME_CACHE.get(info.transcriptPath) || 0;
        if (trStat.mtimeMs !== prevTrMtime) {
          TRANSCRIPT_MTIME_CACHE.set(info.transcriptPath, trStat.mtimeMs);
          await core.reconcileRecalledClientTurns(cfg, convId, info.transcriptPath, { apiBase });
        }
      }

      const statMtime = (p) => {
        try { return p && fs.existsSync(p) ? fs.statSync(p).mtimeMs : 0; } catch (_) { return 0; }
      };
      const statSize = (p) => {
        try { return p && fs.existsSync(p) ? fs.statSync(p).size : 0; } catch (_) { return 0; }
      };

      const curDbMtime = statMtime(info.dbPath);
      const curWalMtime = statMtime(info.walPath);
      const curTrSize = statSize(info.transcriptPath);

      const dbChanged = (curDbMtime > 0 && curDbMtime !== info.dbMtimeMs) || (curWalMtime > 0 && curWalMtime !== info.walMtimeMs);
      if (!dbChanged) continue;

      info.dbMtimeMs = curDbMtime;
      info.walMtimeMs = curWalMtime;
      watchDirty = true;

      if (curTrSize > (info.transcriptSize || 0)) {
        info.transcriptSize = curTrSize;
        continue;
      }

      if (typeof info.lastTurnCount !== 'number' || info.lastTurnCount <= 0 || !info.windowTitleKey) {
        continue;
      }

      await new Promise((r) => setTimeout(r, 250));
      const snap = await core.queryDesktopTurnCount();
      if (!snap.ok || snap.turnCount < 0) continue;

      const curTitleKey = core.normalizeWindowTitleKey(snap.windowTitle);
      if (!curTitleKey || curTitleKey !== info.windowTitleKey) {
        continue;
      }

      if (snap.turnCount < info.lastTurnCount) {
        const dropped = Math.min(10, info.lastTurnCount - snap.turnCount);
        const recalled = await core.recallLatestTurnsForConversation(cfg, { conversationId: convId, count: dropped }, { apiBase });
        info.lastTurnCount = snap.turnCount;
        logBridge(`INSTANT_UNDO_DETECTED conv=${convId.slice(0, 8)} turns=${info.lastTurnCount + dropped}->${snap.turnCount} recalled=${recalled}`);
      } else if (snap.turnCount > info.lastTurnCount) {
        info.lastTurnCount = snap.turnCount;
      }
    }

    if (watchDirty) {
      core.writeJsonSafe(core.TURN_WATCH_PATH, watchStore);
    }
  } catch (err) {
    logBridge(`UNDO_POLL_ERR ${err.message}`);
  } finally {
    POLL_BUSY = false;
  }
}

// 离线自测：验证图片下载接口、多图暂存队列、撤回单张暂存图、图文 post 解析与发文字合并取出
async function runBridgeSelfTest() {
  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
    'hex'
  );
  const mockServer = http.createServer((req, res) => {
    if (req.url.includes('/resources/')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(tinyPng);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const { port } = mockServer.address();
  const base = `http://127.0.0.1:${port}`;
  const tmpDir = path.join(__dirname, '.st-imgs-tmp');
  const tmpStore = path.join(__dirname, '.st-staged.tmp.json');

  try {
    const f1 = await core.downloadMessageImage('t-mock', 'om_img_1', 'img_key_1', tmpDir, base);
    const f2 = await core.downloadMessageImage('t-mock', 'om_img_2', 'img_key_2', tmpDir, base);
    const f3 = await core.downloadMessageImage('t-mock', 'om_img_3', 'img_key_3', tmpDir, base);

    // 校验同群不同话题楼的图片暂存彻底隔离
    const scopeA = makeTopicScopeKey('oc_chat_1', 'om_root_A');
    const scopeB = makeTopicScopeKey('oc_chat_1', 'om_root_B');
    addStagedImages(scopeA, 'om_img_1', [f1], tmpStore);
    addStagedImages(scopeA, 'om_img_2', [f2], tmpStore);
    const count3 = addStagedImages(scopeA, 'om_img_3', [f3], tmpStore);
    if (count3 !== 3) throw new Error('暂存计数异常');
    if (takeStagedImages(scopeB, tmpStore).length !== 0) throw new Error('不同话题的图片暂存发生串用');

    // 撤回第 2 张图后应只剩 2 张，且 f2 已被删除
    const removed = removeStagedImagesByMessageId('om_img_2', tmpStore);
    if (removed !== 1 || fs.existsSync(f2)) throw new Error('撤回暂存图片清理异常');

    // 发文字时合并取出剩下 2 张图并清空队列
    const taken = takeStagedImages(scopeA, tmpStore);
    if (taken.length !== 2 || takeStagedImages(scopeA, tmpStore).length !== 0) {
      throw new Error('合并取出与清空队列异常');
    }

    // 校验 post 图文混排解析
    const postParsed = parseIncomingPost(JSON.stringify({
      title: '报错截图',
      content: [
        [{ tag: 'img', image_key: 'img_a' }],
        [{ tag: 'text', text: '请帮我分析一下' }],
      ],
    }));
    if (postParsed.imageKeys[0] !== 'img_a' || !postParsed.text.includes('请帮我分析一下')) {
      throw new Error('post 图文解析异常');
    }

    // 校验首次消息自动认主绑定逻辑（空 ownerOpenId 自动写入，已有则绝不覆写）
    const tmpCfgPath = path.join(__dirname, '.st-bind-cfg.tmp.json');
    try {
      core.writeJsonSafe(tmpCfgPath, { enabled: true, ownerOpenId: '' });
      const mockCfg = core.readJsonSafe(tmpCfgPath, {});
      const firstBind = autoBindOwnerIfNeeded(mockCfg, 'ou_mock_owner_1', tmpCfgPath);
      const secondBind = autoBindOwnerIfNeeded(mockCfg, 'ou_mock_other_2', tmpCfgPath);
      const persisted = core.readJsonSafe(tmpCfgPath, {});
      if (!firstBind || secondBind || persisted.ownerOpenId !== 'ou_mock_owner_1') {
        throw new Error('首次消息自动绑定 ownerOpenId 校验失败');
      }
    } finally {
      try { if (fs.existsSync(tmpCfgPath)) fs.unlinkSync(tmpCfgPath); } catch (_) {}
    }

    console.log('SELF_TEST_IMAGE_DOWNLOAD=OK');
    console.log('SELF_TEST_IMAGE_STAGING_AND_RECALL=OK');
    console.log('SELF_TEST_POST_PARSE=OK');
    console.log('SELF_TEST_OWNER_AUTO_BIND=OK');
    console.log('BRIDGE_SELF_TEST_PASSED');
  } finally {
    mockServer.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    try { if (fs.existsSync(tmpStore)) fs.unlinkSync(tmpStore); } catch (_) {}
  }
}

// 启动飞书官方 WebSocket 长连接客户端
async function startBridge() {
  const cfg = core.loadConfig();
  if (!core.isAppConfigured(cfg)) {
    console.error('尚未完成 feishu-config.json 配置，无法启动长连接桥接服务。');
    process.exit(1);
  }

  fs.writeFileSync(BRIDGE_PID_PATH, String(process.pid), 'utf8');
  const cleanupPid = () => {
    try {
      if (fs.existsSync(BRIDGE_PID_PATH) && fs.readFileSync(BRIDGE_PID_PATH, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(BRIDGE_PID_PATH);
      }
    } catch (_) {}
  };
  process.on('exit', cleanupPid);
  process.on('SIGINT', () => { cleanupPid(); process.exit(0); });
  process.on('SIGTERM', () => { cleanupPid(); process.exit(0); });

  const wsClient = new Lark.WSClient({
    appId: String(cfg.appId).trim(),
    appSecret: String(cfg.appSecret).trim(),
    loggerLevel: Lark.LoggerLevel.info,
  });

  const eventDispatcher = new Lark.EventDispatcher({}).register({
    'im.message.receive_v1': async (data) => {
      const msg = data && data.message;
      const chatKey = makeTopicScopeKey(msg && msg.chat_id, msg && msg.root_id);
      setImmediate(() => {
        enqueueChatTask(chatKey, () => processIncomingMessage(data))
          .catch((err) => logBridge(`EVENT_ERR ${err.message}`));
      });
    },
    'im.message.recalled_v1': async (data) => {
      const chatKey = makeTopicScopeKey(data && data.chat_id, '');
      setImmediate(() => {
        enqueueChatTask(chatKey, () => processRecalledMessage(data))
          .catch((err) => logBridge(`RECALL_ERR ${err.message}`));
      });
    },
  });

  setInterval(pollInstantClientUndos, 1500);

  const machineLabel = String(cfg.machineName || 'default').trim();
  logBridge(`BRIDGE_STARTING machine=${machineLabel} connecting to Feishu WebSocket (Thread Topics + Image Staging)...`);
  await wsClient.start({ eventDispatcher });
  logBridge('BRIDGE_READY WebSocket long connection established.');
}

if (process.argv[2] === '--self-test') {
  runBridgeSelfTest().catch((err) => {
    console.error(err && err.message ? err.message : String(err));
    process.exit(1);
  });
} else {
  startBridge().catch((err) => {
    logBridge(`BRIDGE_FATAL ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  });
}
