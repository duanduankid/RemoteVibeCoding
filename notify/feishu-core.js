'use strict';

// 飞书共享核心模块：
// 1. 支持双机器人独立身份：主机器人（Antigravity助手）与提问镜像机器人（我（电脑端））
// 2. 自动为每个项目建独立飞书群并同时拉入两个机器人，自动识别 scratch 为“自由对话”
// 3. 封装极简全文卡片分段发送、原地更新卡片（PATCH）、撤回消息（DELETE）与跨端同步台账

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { execFile } = require('child_process');

const BASE_DIR = __dirname;
const CONFIG_PATH = path.join(BASE_DIR, 'feishu-config.json');
const PROJECT_CHATS_PATH = path.join(BASE_DIR, '.feishu-project-chats.json');
const CONV_THREADS_PATH = path.join(BASE_DIR, '.feishu-conv-threads.json');
const TOKEN_CACHE_PATH = path.join(BASE_DIR, '.feishu-token.json');
const PENDING_DESKTOP_PATH = path.join(BASE_DIR, '.feishu-pending-desktop.json');
const INFLIGHT_TURN_PATH = path.join(BASE_DIR, '.feishu-inflight-turn.json');
const INFLIGHT_DIR = path.join(BASE_DIR, 'inflight');
const TURN_WATCH_PATH = path.join(BASE_DIR, '.feishu-turn-watch.json');
const LEDGER_PATH = path.join(BASE_DIR, '.feishu-sync-ledger.json');
const LOG_PATH = path.join(BASE_DIR, 'feishu-notify.log');
const FOCUS_NAV_EXE = path.join(BASE_DIR, '..', 'AntigravityFocusNav.exe');

// 写入脱敏本地运行日志，严禁记录任何 appSecret
function appendLog(message) {
  try {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    fs.appendFileSync(LOG_PATH, `[${ts}] ${message}\n`, 'utf8');
  } catch (_) {}
}

// 安全读取本地 JSON 文件，兼容 UTF-8 BOM
function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      return JSON.parse(raw);
    }
  } catch (_) {}
  return fallback;
}

// 写入本地 JSON 文件（自动确保父目录存在）
function writeJsonSafe(filePath, data) {
  const dir = path.dirname(filePath);
  if (dir && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

// 检测指定会话是否属于 Antigravity 子代理（例如浏览器子代理），避免子代理刷屏通知或污染项目树
function isSubagentConversation(transcriptPath, payload = null) {
  if (payload && (payload.parentConversationId || payload.isSubagent === true)) {
    return true;
  }
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return false;
  }
  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return false;
    const head = buf.toString('utf8', 0, bytesRead);
    const firstLine = head.split(/\r?\n/)[0] || '';
    if (firstLine.includes('"type":"SYSTEM_MESSAGE"') && (firstLine.includes('sender=') || firstLine.includes('not actually sent by the user'))) {
      return true;
    }
    try {
      const parsed = JSON.parse(firstLine);
      if (parsed && parsed.type === 'SYSTEM_MESSAGE' && String(parsed.content || '').includes('sender=')) {
        return true;
      }
    } catch (_) {}
  } catch (_) {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
  return false;
}

// 生成按会话 ID 独立隔离的进行中状态文件路径，避免多对话并行时互相覆盖去重状态
function getInflightPath(conversationId, inflightDir = INFLIGHT_DIR) {
  const safeId = String(conversationId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(inflightDir, `${safeId}.json`);
}

// 列出当前全部未过期的会话进行中状态文件，并自动清理超过 30 分钟的残留文件
function listActiveInflightRecords(inflightDir = INFLIGHT_DIR, maxAgeMs = 30 * 60 * 1000) {
  const results = [];
  if (!fs.existsSync(inflightDir)) return results;
  const now = Date.now();
  let names = [];
  try {
    names = fs.readdirSync(inflightDir);
  } catch (_) {
    return results;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const fp = path.join(inflightDir, name);
    const data = readJsonSafe(fp, null);
    if (!data || now - Number(data.createdAt || 0) > maxAgeMs) {
      try { fs.unlinkSync(fp); } catch (_) {}
      continue;
    }
    results.push({ filePath: fp, data });
  }
  return results;
}

// 检查指定会话当前是否正处于思考执行中
function hasActiveInflightForConversation(conversationId, inflightDir = INFLIGHT_DIR, maxAgeMs = 30 * 60 * 1000) {
  if (!conversationId) return false;
  const fp = getInflightPath(conversationId, inflightDir);
  if (!fs.existsSync(fp)) return false;
  const data = readJsonSafe(fp, null);
  if (!data || Date.now() - Number(data.createdAt || 0) > maxAgeMs) {
    try { fs.unlinkSync(fp); } catch (_) {}
    return false;
  }
  return true;
}

// 加载飞书本地配置
function loadConfig() {
  return readJsonSafe(CONFIG_PATH, null);
}

// 判断主机器人凭证是否配置完成
function isAppConfigured(cfg) {
  if (!cfg || cfg.enabled === false) return false;
  const appId = String(cfg.appId || '').trim();
  const appSecret = String(cfg.appSecret || '').trim();
  return Boolean(appId && appSecret && !appId.includes('填入') && !appSecret.includes('填入'));
}

// 判断第二机器人（我（电脑端））凭证是否配置完成
function isMirrorBotConfigured(cfg) {
  if (!cfg || !cfg.mirrorBot) return false;
  const appId = String(cfg.mirrorBot.appId || '').trim();
  const appSecret = String(cfg.mirrorBot.appSecret || '').trim();
  return Boolean(appId && appSecret && !appId.includes('填入') && !appSecret.includes('填入'));
}

// 发起 HTTP/HTTPS JSON 请求
function requestJson(urlString, { method = 'GET', headers = {}, body = null, timeoutMs = 12000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const transport = parsed.protocol === 'http:' ? http : https;
    const payload = body !== null ? JSON.stringify(body) : null;

    const reqHeaders = Object.assign({}, headers);
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json; charset=utf-8';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }

    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let json = {};
          try {
            json = rawText ? JSON.parse(rawText) : {};
          } catch (_) {
            json = { raw: rawText };
          }
          resolve({ statusCode: res.statusCode, body: json });
        });
      }
    );

    req.on('timeout', () => req.destroy(new Error(`请求超时: ${parsed.pathname}`)));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// 按 appId 分别获取并缓存飞书应用 tenant_access_token（支持主机器人与镜像机器人共存）
async function getAppAccessToken(appId, appSecret, { apiBase = 'https://open.feishu.cn', tokenCachePath = TOKEN_CACHE_PATH } = {}) {
  const id = String(appId || '').trim();
  const sec = String(appSecret || '').trim();
  const nowSec = Math.floor(Date.now() / 1000);
  const store = readJsonSafe(tokenCachePath, {});
  const cacheKey = `${apiBase}::${id}`;
  const cached = store[cacheKey];

  if (cached && cached.token && cached.expiresAt > nowSec + 300) {
    return cached.token;
  }

  const res = await requestJson(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    body: { app_id: id, app_secret: sec },
  });
  if (!res.body || res.body.code !== 0 || !res.body.tenant_access_token) {
    throw new Error(`获取飞书令牌失败(${id}): code=${res.body && res.body.code}, msg=${res.body && res.body.msg}`);
  }

  const expireSec = Number(res.body.expire || 7200);
  store[cacheKey] = {
    token: res.body.tenant_access_token,
    expiresAt: nowSec + expireSec,
  };
  writeJsonSafe(tokenCachePath, store);
  return res.body.tenant_access_token;
}

// 获取主机器人（Antigravity助手）令牌
async function getTenantAccessToken(cfg, opts = {}) {
  return getAppAccessToken(cfg.appId, cfg.appSecret, opts);
}

// 获取第二机器人（我（电脑端））令牌，未配置时返回空字符串
async function getMirrorBotToken(cfg, opts = {}) {
  if (!isMirrorBotConfigured(cfg)) return '';
  return getAppAccessToken(cfg.mirrorBot.appId, cfg.mirrorBot.appSecret, opts);
}

// 查询主机器人已加入的全部飞书群
async function listBotChats(token, apiBase = 'https://open.feishu.cn') {
  const res = await requestJson(`${apiBase}/open-apis/im/v1/chats?page_size=100`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.body || res.body.code !== 0) {
    throw new Error(`查询机器人群列表失败: code=${res.body && res.body.code}, msg=${res.body && res.body.msg}`);
  }
  return (res.body.data && Array.isArray(res.body.data.items)) ? res.body.data.items : [];
}

// 将第二机器人自动拉入指定飞书群（支持对已有项目群一键补拉）
async function inviteMirrorBotToChat(mainToken, chatId, mirrorAppId, apiBase = 'https://open.feishu.cn') {
  if (!mirrorAppId || String(mirrorAppId).includes('填入')) return false;
  try {
    const res = await requestJson(
      `${apiBase}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?member_id_type=app_id`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${mainToken}` },
        body: { id_list: [String(mirrorAppId).trim()] },
      }
    );
    if (res.body && res.body.code === 0) {
      appendLog(`MIRROR_BOT_INVITED chatId=${chatId}`);
      return true;
    }
    appendLog(`MIRROR_BOT_INVITE_WARN chatId=${chatId} code=${res.body && res.body.code} msg=${res.body && res.body.msg}`);
  } catch (err) {
    appendLog(`MIRROR_BOT_INVITE_ERR chatId=${chatId} ${err.message}`);
  }
  return false;
}

// 规范化项目名称与群显示名，支持按 machineName 自动加上多机前缀（如 [公司] 项目 · xxx）
function normalizeProjectName(workspacePath, cfg) {
  const normalizedPath = String(workspacePath || '').trim();
  const isInternalScratch = /[/\\]\.gemini[/\\]antigravity[/\\]brain[/\\].*[/\\]scratch$/i.test(normalizedPath);
  let rawName = '自由对话';
  if (normalizedPath && !isInternalScratch) {
    rawName = path.basename(normalizedPath) || '自由对话';
  }
  const aliases = cfg && cfg.projectAliases && typeof cfg.projectAliases === 'object' ? cfg.projectAliases : {};
  const projectName = String(aliases[rawName] || rawName).trim() || '自由对话';
  const prefix = cfg && typeof cfg.groupNamePrefix === 'string' ? cfg.groupNamePrefix : '项目 · ';
  const baseGroupName = projectName === '自由对话' ? '自由对话' : `${prefix}${projectName}`;
  const machineName = String((cfg && cfg.machineName) || '').trim();
  const groupName = machineName ? `[${machineName}] ${baseGroupName}` : baseGroupName;
  return { projectName, groupName, machineName };
}

// 加载项目与独立飞书群映射表
function loadProjectChats(storePath = PROJECT_CHATS_PATH) {
  const data = readJsonSafe(storePath, { projects: {} });
  if (!data.projects || typeof data.projects !== 'object') data.projects = {};
  return data;
}

// 保存项目与独立飞书群映射表
function saveProjectChats(store, storePath = PROJECT_CHATS_PATH) {
  writeJsonSafe(storePath, store);
}

// 构造群置顶操作手册卡片，说明清空消息后找回话题的步骤及常用快捷指令（多机模式自动标注所属电脑名）
function buildGroupManualCard(machineName = '') {
  const cleanMachine = String(machineName || '').trim();
  const cardTitle = cleanMachine ? `Antigravity 飞书群操作手册（${cleanMachine}）` : 'Antigravity 飞书群操作手册';
  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: cardTitle },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: [
            '**一、清空全部聊天记录或误删话题后，如何找回话题**',
            '由于飞书「清空聊天记录」和「删除」仅在本地隐藏消息，机器人无法自动感知，请按以下两步找回：',
            '1. 在群底部的输入框发送 **`重建话题`**（或 **`/reset-topic`**），看到机器人回复重置成功；',
            '2. 之后在电脑端或手机端继续发言时，系统就会自动在群里重新发出全新可见的话题卡片。',
            '',
            '**二、日常使用与快捷指令**',
            '- **续聊指定对话**：直接点进对应「对话 · 标题」话题楼里发消息，电脑端会自动切到该对话（找不到则拒绝发送防串窗）。',
            '- **发图片提问**：先发 1 张或多张图（贴 `OK` 仅暂存，不触发思考），发文字时自动把图片与文字一并提交；发错图可撤回或发 **`清空图片`**（`/clear`）。',
            '- **手机开新对话**：在群底部发 **`/new 你的问题`**（或 **`新建对话 你的问题`**），自动在电脑端新建对话并绑定新话题。',
            '- **中止生成 / 撤回**：发 **`停止`**（`/stop`）中止思考；发 **`撤回上一轮`**（`/undo`）撤回当前对话最新一轮同步消息。',
          ].join('\n'),
        },
      },
    ],
  };
}

// 将指定消息同时设为群顶置顶（top_notice）与 Pin 消息，确保清空聊天记录后仍可在群顶部快速查看
async function pinAndTopNoticeMessage(token, chatId, messageId, apiBase = 'https://open.feishu.cn') {
  let topNoticeOk = false;
  let pinOk = false;
  let topNoticeErr = '';
  let pinErr = '';

  try {
    const topRes = await requestJson(`${apiBase}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/top_notice/put_top_notice`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: {
        chat_top_notice: [
          {
            action_type: '1',
            message_id: messageId,
          },
        ],
      },
    });
    if (topRes.body && topRes.body.code === 0) {
      topNoticeOk = true;
    } else {
      topNoticeErr = `code=${topRes.body && topRes.body.code} msg=${topRes.body && topRes.body.msg}`;
    }
  } catch (err) {
    topNoticeErr = err.message;
  }

  try {
    const pinRes = await requestJson(`${apiBase}/open-apis/im/v1/pins`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { message_id: messageId },
    });
    if (pinRes.body && pinRes.body.code === 0) {
      pinOk = true;
    } else {
      pinErr = `code=${pinRes.body && pinRes.body.code} msg=${pinRes.body && pinRes.body.msg}`;
    }
  } catch (err) {
    pinErr = err.message;
  }

  appendLog(`GROUP_MANUAL_PINNED chatId=${chatId} msgId=${messageId} topNotice=${topNoticeOk} pin=${pinOk}`);
  return { topNoticeOk, pinOk, topNoticeErr, pinErr };
}

// 为指定项目群发送并置顶操作手册卡片，并记录消息 ID 避免重复发送
async function ensureGroupManualPinned(token, chatId, { apiBase = 'https://open.feishu.cn', machineName = '' } = {}) {
  const card = buildGroupManualCard(machineName);
  const messageId = await postInteractiveCard(token, chatId, card, apiBase);
  const pinResult = await pinAndTopNoticeMessage(token, chatId, messageId, apiBase);
  return Object.assign({ messageId }, pinResult);
}

// 当本机配置了新的 machineName 时，原地同步更新已有项目群名称而不重建群
async function renameChatInPlace(token, chatId, newName, apiBase = 'https://open.feishu.cn') {
  if (!token || !chatId || !newName) return false;
  try {
    const res = await requestJson(`${apiBase}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: { name: newName },
    });
    if (res.body && res.body.code === 0) {
      appendLog(`CHAT_RENAMED chatId=${chatId} name=${newName}`);
      return true;
    }
  } catch (err) {
    appendLog(`CHAT_RENAME_ERR chatId=${chatId} ${err.message}`);
  }
  return false;
}

// 将指定项目群原地切换为飞书话题消息模式（group_message_type: thread），使每个对话拥有独立话题楼
async function enableThreadModeForChat(token, chatId, apiBase = 'https://open.feishu.cn') {
  if (!token || !chatId) return false;
  try {
    const res = await requestJson(`${apiBase}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: { group_message_type: 'thread' },
    });
    if (res.body && res.body.code === 0) {
      appendLog(`CHAT_THREAD_MODE_ENABLED chatId=${chatId}`);
      return true;
    }
    appendLog(`CHAT_THREAD_MODE_WARN chatId=${chatId} code=${res.body && res.body.code} msg=${res.body && res.body.msg}`);
  } catch (err) {
    appendLog(`CHAT_THREAD_MODE_ERR chatId=${chatId} ${err.message}`);
  }
  return false;
}

// 查找或自动创建项目独立飞书群（启用话题消息模式），并确保两个机器人都在群内
async function ensureProjectChat(
  cfg,
  projectName,
  groupName,
  workspacePath,
  { apiBase = 'https://open.feishu.cn', storePath = PROJECT_CHATS_PATH, tokenCachePath = TOKEN_CACHE_PATH } = {}
) {
  const token = await getTenantAccessToken(cfg, { apiBase, tokenCachePath });
  const store = loadProjectChats(storePath);
  const mirrorAppId = cfg && cfg.mirrorBot && cfg.mirrorBot.appId ? String(cfg.mirrorBot.appId).trim() : '';
  const existing = store.projects[projectName];

  if (existing && existing.chatId) {
    let dirty = false;
    if (workspacePath && existing.workspacePath !== workspacePath) {
      existing.workspacePath = workspacePath;
      dirty = true;
    }
    if (mirrorAppId && !mirrorAppId.includes('填入') && !existing.mirrorBotAdded) {
      const ok = await inviteMirrorBotToChat(token, existing.chatId, mirrorAppId, apiBase);
      if (ok) {
        existing.mirrorBotAdded = true;
        dirty = true;
      }
    }
    if (!existing.threadModeEnabled) {
      const threadOk = await enableThreadModeForChat(token, existing.chatId, apiBase);
      if (threadOk) {
        existing.threadModeEnabled = true;
        dirty = true;
      }
    }
    if (groupName && existing.groupName && existing.groupName !== groupName) {
      const renamed = await renameChatInPlace(token, existing.chatId, groupName, apiBase);
      if (renamed) {
        existing.groupName = groupName;
        dirty = true;
      }
    }
    if (dirty) saveProjectChats(store, storePath);
    return { chatId: existing.chatId, token, created: false, projectRecord: existing };
  }

  // 建群前检查是否已存在同名群，避免重复创建
  try {
    const chats = await listBotChats(token, apiBase);
    const matched = chats.find((c) => c && (c.name === groupName || c.name === projectName));
    if (matched && matched.chat_id) {
      let mirrorAdded = false;
      if (mirrorAppId && !mirrorAppId.includes('填入')) {
        mirrorAdded = await inviteMirrorBotToChat(token, matched.chat_id, mirrorAppId, apiBase);
      }
      const threadOk = await enableThreadModeForChat(token, matched.chat_id, apiBase);
      store.projects[projectName] = {
        chatId: matched.chat_id,
        groupName: matched.name,
        workspacePath: workspacePath || '',
        mirrorBotAdded: mirrorAdded,
        threadModeEnabled: threadOk,
      };
      saveProjectChats(store, storePath);
      return { chatId: matched.chat_id, token, created: false, projectRecord: store.projects[projectName] };
    }
  } catch (err) {
    appendLog(`LIST_CHATS_WARN ${err.message}`);
  }

  const ownerOpenId = String(cfg.ownerOpenId || '').trim();
  if (!ownerOpenId) {
    throw new Error('缺少 ownerOpenId，无法自动拉你进入新建的项目群。');
  }

  const createBody = {
    name: groupName,
    description: workspacePath ? `本地目录: ${workspacePath}` : `Antigravity 对话群: ${projectName}`,
    owner_id: ownerOpenId,
    user_id_list: [ownerOpenId],
    chat_mode: 'group',
    group_message_type: 'thread',
    chat_type: 'private',
  };
  if (mirrorAppId && !mirrorAppId.includes('填入')) {
    createBody.bot_id_list = [mirrorAppId];
  }

  const createRes = await requestJson(`${apiBase}/open-apis/im/v1/chats?user_id_type=open_id&set_bot_manager=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: createBody,
  });

  if (createRes.body && createRes.body.code === 0 && createRes.body.data && createRes.body.data.chat_id) {
    const newChatId = createRes.body.data.chat_id;
    let manualMessageId = '';
    try {
      const manualRes = await ensureGroupManualPinned(token, newChatId, {
        apiBase,
        machineName: String((cfg && cfg.machineName) || '').trim(),
      });
      manualMessageId = manualRes.messageId || '';
    } catch (err) {
      appendLog(`GROUP_MANUAL_NEW_CHAT_WARN chatId=${newChatId} ${err.message}`);
    }
    store.projects[projectName] = {
      chatId: newChatId,
      groupName,
      workspacePath: workspacePath || '',
      mirrorBotAdded: Boolean(mirrorAppId && !mirrorAppId.includes('填入')),
      threadModeEnabled: true,
      manualMessageId,
    };
    saveProjectChats(store, storePath);
    appendLog(`PROJECT_CHAT_CREATED project=${projectName} chatId=${newChatId} mode=thread`);
    return { chatId: newChatId, token, created: true, projectRecord: store.projects[projectName] };
  }

  const errCode = createRes.body && createRes.body.code;
  const errMsg = createRes.body && createRes.body.msg;
  if (cfg.chatId && String(cfg.chatId).trim()) {
    appendLog(`PROJECT_CHAT_CREATE_FALLBACK project=${projectName} code=${errCode} msg=${errMsg}`);
    return { chatId: String(cfg.chatId).trim(), token, created: false, fallbackUsed: true, projectRecord: null };
  }
  throw new Error(`创建项目群失败: code=${errCode}, msg=${errMsg}`);
}

// 智能分段并闭合跨段 Markdown 代码块，避免超长文本在飞书卡片中截断或错位
function splitMarkdownChunks(markdownText, maxChars = 3200) {
  const text = String(markdownText || '').trim();
  if (!text) return [];
  if (text.length <= maxChars) return [text];

  const lines = text.split('\n');
  const chunks = [];
  let current = [];
  let currentLen = 0;
  let inCodeFence = false;
  let codeFenceLang = '';

  const flushChunk = () => {
    if (current.length === 0) return;
    let body = current.join('\n');
    if (inCodeFence) body += '\n```';
    chunks.push(body);
    current = [];
    currentLen = 0;
    if (inCodeFence) {
      const reopen = '```' + codeFenceLang;
      current.push(reopen);
      currentLen = reopen.length + 1;
    }
  };

  for (const line of lines) {
    if (line.length > maxChars - 100) {
      if (currentLen > 0) flushChunk();
      for (let pos = 0; pos < line.length; pos += maxChars - 100) {
        chunks.push(line.slice(pos, pos + maxChars - 100));
      }
      continue;
    }

    if (currentLen + line.length + 1 > maxChars && current.length > 0) {
      flushChunk();
    }

    current.push(line);
    currentLen += line.length + 1;

    const fenceMatch = line.trim().match(/^```(\w*)/);
    if (fenceMatch) {
      if (!inCodeFence) {
        inCodeFence = true;
        codeFenceLang = fenceMatch[1] || '';
      } else {
        inCodeFence = false;
        codeFenceLang = '';
      }
    }
  }

  if (current.length > 0) chunks.push(current.join('\n'));
  return chunks;
}

// 构造极简纯内容卡片（自动转义正文中的字面 <at 标签防止飞书报错 230099，可选在首段末尾附加真实 @指定用户 提醒）
function buildPureTextCard(markdownContent, { isError = false, partIndex = 0, partTotal = 1, mentionOpenId = '' } = {}) {
  const safeBody = String(markdownContent || '（无文本内容）').replace(/<at(\s+)/gi, '&lt;at$1');
  const suffix = partTotal > 1 ? `\n\n*(第 ${partIndex + 1}/${partTotal} 段)*` : '';
  const mentionTag = partIndex === 0 && mentionOpenId ? `\n\n<at id="${mentionOpenId}"></at>` : '';
  const card = {
    config: { wide_screen_mode: true },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: `${safeBody}${suffix}${mentionTag}`,
        },
      },
    ],
  };
  if (isError) {
    card.header = {
      template: 'red',
      title: { tag: 'plain_text', content: '执行出错' },
    };
  }
  return card;
}

// 构造单个对话的极简话题封面主卡片（作为该对话在项目群内的专属话题入口）
function buildConversationTopicCard(title, preview = '') {
  const cleanTitle = String(title || '新对话').replace(/\s+/g, ' ').trim().slice(0, 60) || '新对话';
  const cleanPreview = String(preview || '').replace(/\s+/g, ' ').trim().slice(0, 90);
  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'wathet',
      title: { tag: 'plain_text', content: `对话 · ${cleanTitle}` },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: cleanPreview || '点进本话题查看并继续当前对话。',
        },
      },
    ],
  };
}

// 发送单张交互式卡片并返回完整消息标识（含 messageId 与 threadId）
async function postInteractiveCardWithMeta(token, chatId, card, apiBase = 'https://open.feishu.cn') {
  const res = await requestJson(`${apiBase}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: {
      receive_id: chatId,
      msg_type: 'interactive',
      content: JSON.stringify(card),
    },
  });
  if (!res.body || res.body.code !== 0 || !res.body.data || !res.body.data.message_id) {
    const err = new Error(`发送飞书消息失败: code=${res.body && res.body.code}, msg=${res.body && res.body.msg}`);
    err.feishuCode = res.body && res.body.code;
    throw err;
  }
  return {
    messageId: res.body.data.message_id,
    threadId: res.body.data.thread_id || '',
  };
}

// 发送单张交互式卡片并返回 message_id
async function postInteractiveCard(token, chatId, card, apiBase = 'https://open.feishu.cn') {
  const meta = await postInteractiveCardWithMeta(token, chatId, card, apiBase);
  return meta.messageId;
}

// 在指定话题根消息下以话题形式回复交互式卡片（reply_in_thread: true），使同对话消息全部聚合在同一栋话题楼内
async function replyInteractiveCard(token, rootMessageId, card, apiBase = 'https://open.feishu.cn') {
  const res = await requestJson(`${apiBase}/open-apis/im/v1/messages/${encodeURIComponent(rootMessageId)}/reply`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: {
      msg_type: 'interactive',
      content: JSON.stringify(card),
      reply_in_thread: true,
    },
  });
  if (!res.body || res.body.code !== 0 || !res.body.data || !res.body.data.message_id) {
    const err = new Error(`回复飞书话题失败: code=${res.body && res.body.code}, msg=${res.body && res.body.msg}`);
    err.feishuCode = res.body && res.body.code;
    throw err;
  }
  return {
    messageId: res.body.data.message_id,
    threadId: res.body.data.thread_id || '',
  };
}

// 原地更新已发出的交互式卡片（用于更新话题标题或替换临时卡片）
async function patchInteractiveCard(token, messageId, card, apiBase = 'https://open.feishu.cn') {
  const res = await requestJson(`${apiBase}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}` },
    body: {
      content: JSON.stringify(card),
    },
  });
  return Boolean(res.body && res.body.code === 0);
}

// 撤回机器人自身发出的飞书消息
async function recallMessage(token, messageId, apiBase = 'https://open.feishu.cn') {
  if (!token || !messageId) return false;
  try {
    const res = await requestJson(`${apiBase}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    return Boolean(res.body && res.body.code === 0);
  } catch (_) {
    return false;
  }
}

// 用指定机器人身份发送完整 Markdown 内容，支持自动分段、原地替换、按话题楼回复与首段 @提醒
async function sendMarkdownAsBot(
  token,
  chatId,
  markdownText,
  { isError = false, replaceMessageId = '', replyToMessageId = '', mentionOpenId = '', apiBase = 'https://open.feishu.cn' } = {}
) {
  const chunks = splitMarkdownChunks(markdownText || '（已完成）', 3200);
  const messageIds = [];

  for (let i = 0; i < chunks.length; i++) {
    const card = buildPureTextCard(chunks[i], {
      isError,
      partIndex: i,
      partTotal: chunks.length,
      mentionOpenId: i === 0 ? mentionOpenId : '',
    });
    if (i === 0 && replaceMessageId) {
      const patched = await patchInteractiveCard(token, replaceMessageId, card, apiBase);
      if (patched) {
        messageIds.push(replaceMessageId);
        continue;
      }
    }
    if (replyToMessageId) {
      const rep = await replyInteractiveCard(token, replyToMessageId, card, apiBase);
      messageIds.push(rep.messageId);
    } else {
      const id = await postInteractiveCard(token, chatId, card, apiBase);
      messageIds.push(id);
    }
  }

  return messageIds;
}

// 加载对话与飞书话题楼映射表
function loadConversationThreads(threadsPath = CONV_THREADS_PATH) {
  const data = readJsonSafe(threadsPath, { conversations: {} });
  if (!data.conversations || typeof data.conversations !== 'object') data.conversations = {};
  return data;
}

// 保存对话与飞书话题楼映射表
function saveConversationThreads(store, threadsPath = CONV_THREADS_PATH) {
  writeJsonSafe(threadsPath, store);
}

// 绑定或更新指定 Antigravity 对话与飞书群内话题楼的映射关系
function bindConversationTopic(conversationId, patch, threadsPath = CONV_THREADS_PATH) {
  if (!conversationId) return null;
  const store = loadConversationThreads(threadsPath);
  const prev = store.conversations[conversationId] || {};
  const merged = Object.assign({}, prev, patch, {
    conversationId,
    updatedAt: Date.now(),
  });
  if (!merged.createdAt) merged.createdAt = Date.now();
  store.conversations[conversationId] = merged;
  saveConversationThreads(store, threadsPath);
  return merged;
}

// 根据飞书群 ID 与话题 root_id / thread_id 反查对应的 Antigravity 对话记录
function findConversationByTopic(chatId, rootId, threadId = '', threadsPath = CONV_THREADS_PATH) {
  if (!chatId || (!rootId && !threadId)) return null;
  const store = loadConversationThreads(threadsPath);
  let matched = null;
  for (const [convId, rec] of Object.entries(store.conversations)) {
    if (!rec || rec.chatId !== chatId) continue;
    const hitRoot = Boolean(rootId && rec.rootMessageId && rec.rootMessageId === rootId);
    const hitThread = Boolean(threadId && rec.threadId && rec.threadId === threadId);
    if (hitRoot || hitThread) {
      if (!matched || (rec.updatedAt || 0) > (matched.updatedAt || 0)) {
        matched = Object.assign({ conversationId: convId }, rec);
      }
    }
  }
  return matched;
}

// 确保指定对话在目标项目群内拥有独立话题主帖，必要时自动创建或更新官方标题
async function ensureConversationTopic(
  cfg,
  {
    conversationId,
    chatId,
    title = '',
    preview = '',
    workspacePath = '',
    token = '',
    apiBase = 'https://open.feishu.cn',
    threadsPath = CONV_THREADS_PATH,
    tokenCachePath = TOKEN_CACHE_PATH,
    forceRecreate = false,
  }
) {
  if (!conversationId || !chatId) {
    return { rootMessageId: '', threadId: '', title: title || '', created: false };
  }

  const store = loadConversationThreads(threadsPath);
  const existing = store.conversations[conversationId];
  const mainToken = token || (await getTenantAccessToken(cfg, { apiBase, tokenCachePath }));

  if (!forceRecreate && existing && existing.chatId === chatId && existing.rootMessageId) {
    const cleanNewTitle = String(title || '').trim();
    const shouldUpgradeTitle =
      cleanNewTitle &&
      cleanNewTitle !== existing.title &&
      existing.createdByBot === true &&
      cleanNewTitle.length >= 2;
    if (shouldUpgradeTitle) {
      const ok = await patchInteractiveCard(
        mainToken,
        existing.rootMessageId,
        buildConversationTopicCard(cleanNewTitle, existing.preview || preview),
        apiBase
      );
      if (ok) {
        existing.title = cleanNewTitle;
        existing.updatedAt = Date.now();
        saveConversationThreads(store, threadsPath);
      }
    }
    return {
      rootMessageId: existing.rootMessageId,
      threadId: existing.threadId || '',
      title: existing.title || cleanNewTitle,
      created: false,
      record: existing,
    };
  }

  const finalTitle = String(title || preview || '新对话').replace(/\s+/g, ' ').trim().slice(0, 60) || '新对话';
  const card = buildConversationTopicCard(finalTitle, preview);
  const posted = await postInteractiveCardWithMeta(mainToken, chatId, card, apiBase);
  const record = {
    conversationId,
    chatId,
    rootMessageId: posted.messageId,
    threadId: posted.threadId || '',
    title: finalTitle,
    preview: String(preview || '').replace(/\s+/g, ' ').trim().slice(0, 90),
    workspacePath: workspacePath || '',
    createdByBot: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  store.conversations[conversationId] = record;
  saveConversationThreads(store, threadsPath);
  appendLog(`CONV_TOPIC_CREATED conv=${conversationId.slice(0, 8)} chatId=${chatId} rootId=${posted.messageId}`);
  return {
    rootMessageId: posted.messageId,
    threadId: posted.threadId || '',
    title: finalTitle,
    created: true,
    record,
  };
}

// 在指定对话的话题楼内发送 Markdown；若检测到原话题主帖被删除（230019/230011），自动重建主帖后重发
async function sendMarkdownInTopicWithRetry(
  cfg,
  {
    botToken,
    mainToken,
    chatId,
    conversationId,
    title = '',
    preview = '',
    workspacePath = '',
    rootMessageId = '',
    markdownText,
    isError = false,
    replaceMessageId = '',
    mentionOpenId = '',
    apiBase = 'https://open.feishu.cn',
    threadsPath = CONV_THREADS_PATH,
    tokenCachePath = TOKEN_CACHE_PATH,
  }
) {
  let targetRootId = rootMessageId;
  try {
    const msgIds = await sendMarkdownAsBot(botToken, chatId, markdownText, {
      isError,
      replaceMessageId,
      replyToMessageId: targetRootId,
      mentionOpenId,
      apiBase,
    });
    return { messageIds: msgIds, rootMessageId: targetRootId };
  } catch (err) {
    const code = Number(err && err.feishuCode);
    const topicGone = code === 230019 || code === 230011 || code === 230001;
    if (!topicGone || !conversationId) {
      throw err;
    }
    const recreated = await ensureConversationTopic(cfg, {
      conversationId,
      chatId,
      title,
      preview,
      workspacePath,
      token: mainToken,
      apiBase,
      threadsPath,
      tokenCachePath,
      forceRecreate: true,
    });
    targetRootId = recreated.rootMessageId;
    const msgIds = await sendMarkdownAsBot(botToken, chatId, markdownText, {
      isError,
      replaceMessageId: '',
      replyToMessageId: targetRootId,
      mentionOpenId,
      apiBase,
    });
    return { messageIds: msgIds, rootMessageId: targetRootId };
  }
}

// 通过 Antigravity 官方本地 ConversationService 查询指定会话的官方标题（仅当运行环境暴露地址与令牌时调用）
async function fetchConversationTitleFromLS(conversationId) {
  const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !csrf || !conversationId) return '';
  try {
    const res = await requestJson(`http://${addr}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: { conversationId },
      timeoutMs: 2000,
    });
    const conv = res.body && res.body.conversation;
    if (!conv) return '';
    const title = (conv.annotations && conv.annotations.title) || (conv.state && conv.state.summary) || '';
    return String(title).replace(/\s+/g, ' ').trim();
  } catch (_) {
    return '';
  }
}

// 给收到的用户消息添加 OK 表情反馈
async function addMessageReaction(token, messageId, emojiType = 'OK', apiBase = 'https://open.feishu.cn') {
  try {
    await requestJson(`${apiBase}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { reaction_type: { emoji_type: emojiType } },
    });
  } catch (_) {}
}

// 从飞书消息资源接口下载图片到本地目录，根据响应 Content-Type 自动补充图片扩展名
function downloadMessageImage(token, messageId, imageKey, saveDir, apiBase = 'https://open.feishu.cn', redirectDepth = 0) {
  return new Promise((resolve, reject) => {
    if (redirectDepth > 3) {
      reject(new Error('下载飞书图片重定向次数过多'));
      return;
    }

    const urlStr = redirectDepth === 0
      ? `${apiBase}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(imageKey)}?type=image`
      : imageKey;
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === 'http:' ? http : https;
    const headers = redirectDepth === 0 ? { Authorization: `Bearer ${token}` } : {};

    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers,
        timeout: 20000,
      },
      (res) => {
        if ((res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) && res.headers.location) {
          res.resume();
          downloadMessageImage(token, messageId, res.headers.location, saveDir, apiBase, redirectDepth + 1)
            .then(resolve)
            .catch(reject);
          return;
        }

        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const contentType = String(res.headers['content-type'] || '').toLowerCase();
          if (res.statusCode !== 200 || contentType.includes('application/json')) {
            reject(new Error(`下载飞书图片失败 (HTTP ${res.statusCode}): ${buf.toString('utf8').slice(0, 200)}`));
            return;
          }

          let ext = '.png';
          if (contentType.includes('jpeg') || contentType.includes('jpg')) ext = '.jpg';
          else if (contentType.includes('webp')) ext = '.webp';
          else if (contentType.includes('gif')) ext = '.gif';
          else if (contentType.includes('bmp')) ext = '.bmp';

          if (!fs.existsSync(saveDir)) {
            fs.mkdirSync(saveDir, { recursive: true });
          }
          const safeId = String(messageId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '');
          const filePath = path.join(saveDir, `${Date.now()}_${safeId}${ext}`);
          fs.writeFileSync(filePath, buf);
          resolve(filePath);
        });
      }
    );

    req.on('timeout', () => req.destroy(new Error('下载飞书图片超时')));
    req.on('error', reject);
    req.end();
  });
}

// 只读查询桌面端 Antigravity 当前对话的总轮次数与窗口标题（用于即时撤销核对）
function queryDesktopTurnCount() {
  return new Promise((resolve) => {
    if (!fs.existsSync(FOCUS_NAV_EXE)) {
      resolve({ ok: false, turnCount: -1, windowTitle: '' });
      return;
    }
    execFile(FOCUS_NAV_EXE, ['--get-turn-count'], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
      if (err || !stdout) {
        resolve({ ok: false, turnCount: -1, windowTitle: '' });
        return;
      }
      try {
        const parsed = JSON.parse(String(stdout).trim().split(/\r?\n/).pop());
        resolve({
          ok: Boolean(parsed && parsed.ok),
          turnCount: typeof parsed.turnCount === 'number' ? parsed.turnCount : -1,
          windowTitle: String(parsed.windowTitle || ''),
        });
      } catch (_) {
        resolve({ ok: false, turnCount: -1, windowTitle: '' });
      }
    });
  });
}

// 规范化窗口标题用于同一对话防误撤校验（取首个核心标题段并去除末尾省略号）
function normalizeWindowTitleKey(title) {
  const raw = String(title || '').trim();
  if (!raw) return '';
  const firstPart = raw.split(' - ')[0].replace(/\.{2,}$/, '').trim();
  return firstPart.slice(0, 18).toLowerCase();
}

// 撤回台账中的单条记录（同时撤回双机器人对应的提问与回答气泡）
async function recallLedgerRecord(cfg, rec, { apiBase = 'https://open.feishu.cn', tokenCachePath = TOKEN_CACHE_PATH } = {}) {
  if (!rec || rec.recalled) return false;
  const mainToken = await getTenantAccessToken(cfg, { apiBase, tokenCachePath });
  const mirrorToken = isMirrorBotConfigured(cfg) ? await getMirrorBotToken(cfg, { apiBase, tokenCachePath }) : '';

  for (const mid of rec.assistantMsgIds || []) {
    await recallMessage(mainToken, mid, apiBase);
  }
  for (const mid of rec.userMsgIds || []) {
    const tok = rec.userMsgBot === 'mirror' && mirrorToken ? mirrorToken : mainToken;
    await recallMessage(tok, mid, apiBase);
  }
  rec.recalled = true;
  return true;
}

// 按指定数量撤回某会话台账中最新未撤回的 N 轮记录（用于客户端即时点击撤销或 /undo）
async function recallLatestTurnsForConversation(
  cfg,
  { conversationId = '', chatId = '', count = 1 },
  { apiBase = 'https://open.feishu.cn', ledgerPath = LEDGER_PATH, tokenCachePath = TOKEN_CACHE_PATH } = {}
) {
  const ledger = loadSyncLedger(ledgerPath);
  const matched = [];
  for (let i = ledger.records.length - 1; i >= 0 && matched.length < count; i--) {
    const r = ledger.records[i];
    if (!r || r.recalled) continue;
    if (conversationId && r.conversationId !== conversationId) continue;
    if (chatId && r.chatId !== chatId) continue;
    matched.push(r);
  }

  let recalledCount = 0;
  for (const rec of matched) {
    const ok = await recallLedgerRecord(cfg, rec, { apiBase, tokenCachePath });
    if (ok) recalledCount += 1;
  }
  if (recalledCount > 0) {
    writeJsonSafe(ledgerPath, ledger);
  }
  return recalledCount;
}

// 写入当前活跃会话的轮次监测基线，供桥接服务检测客户端即时撤销
function updateTurnWatchBaseline(conversationId, patch, watchPath = TURN_WATCH_PATH) {
  if (!conversationId) return;
  const store = readJsonSafe(watchPath, { conversations: {} });
  if (!store.conversations || typeof store.conversations !== 'object') store.conversations = {};
  const prev = store.conversations[conversationId] || {};
  store.conversations[conversationId] = Object.assign({}, prev, patch, { updatedAt: Date.now() });
  // 仅保留最近 10 个活跃对话基线
  const entries = Object.entries(store.conversations).sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  store.conversations = Object.fromEntries(entries.slice(0, 10));
  writeJsonSafe(watchPath, store);
}

// 读取与保存跨端消息同步台账，支持客户端撤销与手机飞书撤回双向联动
function loadSyncLedger(ledgerPath = LEDGER_PATH) {
  const data = readJsonSafe(ledgerPath, { records: [] });
  if (!Array.isArray(data.records)) data.records = [];
  return data;
}

function appendSyncLedgerRecord(record, ledgerPath = LEDGER_PATH) {
  const ledger = loadSyncLedger(ledgerPath);
  ledger.records.push(record);
  if (ledger.records.length > 200) {
    ledger.records = ledger.records.slice(-200);
  }
  writeJsonSafe(ledgerPath, ledger);
}

// 按 append-only 对话日志重构当前仍存活的线性用户步骤映射（遇到 step_index 回退时自动淘汰被撤销分支）
function buildAliveUserStepsFromTranscript(transcriptPath) {
  const aliveStack = [];
  const lines = fs.readFileSync(transcriptPath, 'utf8').trim().split(/\r?\n/);
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (!entry || entry.type !== 'USER_INPUT' || typeof entry.step_index !== 'number') continue;
      // 当新的 USER_INPUT 复用或小于之前的 step_index 时，说明旧分支已被客户端撤销回退
      while (aliveStack.length > 0 && aliveStack[aliveStack.length - 1].stepIndex >= entry.step_index) {
        aliveStack.pop();
      }
      aliveStack.push({
        stepIndex: entry.step_index,
        createdAt: String(entry.created_at || ''),
        createdAtMs: entry.created_at ? Date.parse(entry.created_at) : 0,
      });
    } catch (_) {}
  }

  const aliveMap = new Map();
  for (const item of aliveStack) {
    aliveMap.set(item.stepIndex, item);
  }
  return aliveMap;
}

// 比对指定 transcript.jsonl，自动撤回客户端已被撤销或回退的历史对话气泡
async function reconcileRecalledClientTurns(cfg, conversationId, transcriptPath, { apiBase = 'https://open.feishu.cn', ledgerPath = LEDGER_PATH, tokenCachePath = TOKEN_CACHE_PATH } = {}) {
  if (!conversationId || !transcriptPath || !fs.existsSync(transcriptPath)) return 0;

  const ledger = loadSyncLedger(ledgerPath);
  const targets = ledger.records.filter(
    (r) => r && r.conversationId === conversationId && typeof r.userStepIndex === 'number' && !r.recalled
  );
  if (targets.length === 0) return 0;

  let aliveMap;
  try {
    aliveMap = buildAliveUserStepsFromTranscript(transcriptPath);
  } catch (_) {
    return 0;
  }

  let recalledCount = 0;
  let mainToken = '';
  let mirrorToken = '';

  for (const rec of targets) {
    const alive = aliveMap.get(rec.userStepIndex);
    let isUndone = false;

    if (!alive) {
      // 该 step_index 已从当前有效分支中消失
      isUndone = true;
    } else if (rec.userCreatedAt && alive.createdAt && rec.userCreatedAt !== alive.createdAt) {
      // 同一个 step_index 已被更新时间戳的新提问覆写
      isUndone = true;
    } else if (!rec.userCreatedAt && alive.createdAtMs && rec.createdAt && alive.createdAtMs > rec.createdAt + 2000) {
      // 兼容旧台账记录：新覆盖写入的同 step_index 晚于该记录发送时间
      isUndone = true;
    }

    if (!isUndone) continue;

    if (!mainToken) mainToken = await getTenantAccessToken(cfg, { apiBase, tokenCachePath });
    if (!mirrorToken && isMirrorBotConfigured(cfg)) {
      mirrorToken = await getMirrorBotToken(cfg, { apiBase, tokenCachePath });
    }

    for (const mid of rec.assistantMsgIds || []) {
      await recallMessage(mainToken, mid, apiBase);
    }
    for (const mid of rec.userMsgIds || []) {
      const tok = rec.userMsgBot === 'mirror' && mirrorToken ? mirrorToken : mainToken;
      await recallMessage(tok, mid, apiBase);
    }

    rec.recalled = true;
    recalledCount += 1;
    appendLog(`CLIENT_RECALL_SYNCED conv=${conversationId.slice(0, 8)} step=${rec.userStepIndex}`);
  }

  if (recalledCount > 0) {
    writeJsonSafe(ledgerPath, ledger);
  }
  return recalledCount;
}

module.exports = {
  BASE_DIR,
  CONFIG_PATH,
  PROJECT_CHATS_PATH,
  CONV_THREADS_PATH,
  TOKEN_CACHE_PATH,
  PENDING_DESKTOP_PATH,
  INFLIGHT_TURN_PATH,
  INFLIGHT_DIR,
  TURN_WATCH_PATH,
  LEDGER_PATH,
  LOG_PATH,
  FOCUS_NAV_EXE,
  appendLog,
  readJsonSafe,
  writeJsonSafe,
  isSubagentConversation,
  getInflightPath,
  listActiveInflightRecords,
  hasActiveInflightForConversation,
  loadConfig,
  isAppConfigured,
  isMirrorBotConfigured,
  requestJson,
  getAppAccessToken,
  getTenantAccessToken,
  getMirrorBotToken,
  listBotChats,
  inviteMirrorBotToChat,
  normalizeProjectName,
  loadProjectChats,
  saveProjectChats,
  ensureProjectChat,
  enableThreadModeForChat,
  buildGroupManualCard,
  pinAndTopNoticeMessage,
  ensureGroupManualPinned,
  splitMarkdownChunks,
  buildPureTextCard,
  buildConversationTopicCard,
  postInteractiveCardWithMeta,
  postInteractiveCard,
  replyInteractiveCard,
  patchInteractiveCard,
  recallMessage,
  sendMarkdownAsBot,
  loadConversationThreads,
  saveConversationThreads,
  bindConversationTopic,
  findConversationByTopic,
  ensureConversationTopic,
  sendMarkdownInTopicWithRetry,
  fetchConversationTitleFromLS,
  addMessageReaction,
  downloadMessageImage,
  queryDesktopTurnCount,
  normalizeWindowTitleKey,
  recallLedgerRecord,
  recallLatestTurnsForConversation,
  updateTurnWatchBaseline,
  loadSyncLedger,
  appendSyncLedgerRecord,
  reconcileRecalledClientTurns,
};
