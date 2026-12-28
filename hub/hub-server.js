'use strict';

// RemoteVibeHub 中枢服务端（部署在家庭 24 小时小主机）：
// 1. 维护多台 Windows 办公电脑的加密 WebSocket 长连接（/ws/agent），汇总「电脑 -> 项目 -> 项目子页 -> 完整聊天记录」
// 2. 提供移动端优先的三层 Web/PWA 静态页面与受保护 REST/WS 接口（scrypt 口令校验 + HttpOnly 签名 Cookie + 限流防爆破）
// 3. 接收手机网页端发出的文字、多张图片、新建子页与停止指令，精准路由到指定在线电脑执行
// 4. 当任意电脑的子页完成回复时，仅通过单一飞书机器人发送个人单聊强弹窗卡片，附带 AppLink 按钮在飞书内置浏览器直达该子页

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { WebSocketServer } = require('ws');

const HUB_DIR = __dirname;
const PUBLIC_DIR = path.join(HUB_DIR, 'public');
const DEFAULT_CONFIG_PATH = path.join(HUB_DIR, 'hub-config.json');
const DEFAULT_DATA_DIR = path.join(HUB_DIR, 'data');
const SESSION_COOKIE_NAME = 'rvh_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_JSON_BODY = 20 * 1024 * 1024;
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 10 * 60 * 1000;

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
};

// 安全读取 JSON 文件，兼容 UTF-8 BOM
function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    }
  } catch (_) {}
  return fallback;
}

// 写入 JSON 文件并确保父目录存在
function writeJsonSafe(filePath, data) {
  const dir = path.dirname(filePath);
  if (dir && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

// 规范化路径片段避免目录穿越
function sanitizeKey(raw) {
  const cleaned = String(raw || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  return cleaned || 'default';
}

// 计算口令的 scrypt 加盐哈希（避免明文存储登录密码）
function hashPasscode(passcode, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(passcode || ''), salt, 32).toString('hex');
  return { salt, hash: derived };
}

// 使用恒定时间比较验证登录口令
function verifyPasscode(passcode, saltHex, expectedHashHex) {
  if (!saltHex || !expectedHashHex) return false;
  try {
    const actual = Buffer.from(crypto.scryptSync(String(passcode || ''), saltHex, 32).toString('hex'), 'hex');
    const expected = Buffer.from(expectedHashHex, 'hex');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch (_) {
    return false;
  }
}

// 生成与校验 HMAC 签名会话 Cookie
function createSessionToken(sessionSecret, ttlMs = SESSION_TTL_MS) {
  const exp = Date.now() + ttlMs;
  const nonce = crypto.randomBytes(12).toString('hex');
  const payload = `${exp}.${nonce}`;
  const sig = crypto.createHmac('sha256', sessionSecret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifySessionToken(token, sessionSecret) {
  if (!token || !sessionSecret) return false;
  const parts = String(token).split('.');
  if (parts.length !== 3) return false;
  const exp = Number(parts[0]);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  const payload = `${parts[0]}.${parts[1]}`;
  const expectedSig = crypto.createHmac('sha256', sessionSecret).update(payload).digest('hex');
  try {
    const a = Buffer.from(parts[2], 'hex');
    const b = Buffer.from(expectedSig, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (_) {
    return false;
  }
}

// 解析请求头中的 Cookie 字典
function parseCookies(req) {
  const out = {};
  const raw = String((req && req.headers && req.headers.cookie) || '');
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

// 发起轻量 HTTP/HTTPS JSON 请求（用于调用飞书单聊强提醒接口）
function requestJson(urlString, { method = 'GET', headers = {}, body = null, timeoutMs = 12000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const transport = parsed.protocol === 'http:' ? http : https;
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = Object.assign({}, headers);
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json; charset=utf-8';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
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
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch (_) {}
          resolve({ statusCode: res.statusCode, body: json, raw: text });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT')));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// 构造飞书单聊强提醒卡片，主按钮通过官方 AppLink 在飞书内置浏览器直达目标电脑与子页
function buildFeishuDirectAlertCard({ machineName, projectName, title, preview, deepLinkUrl, isError = false }) {
  const safePreview = String(preview || '（已完成本轮回复）')
    .replace(/<at(\s+)/gi, '&lt;at$1')
    .replace(/\r?\n+/g, ' ')
    .trim()
    .slice(0, 180);
  const encodedTarget = encodeURIComponent(deepLinkUrl);
  const mobileAppLink = `https://applink.feishu.cn/client/web_url/open?url=${encodedTarget}`;
  const pcAppLink = `https://applink.feishu.cn/client/web_url/open?mode=sidebar-semi&url=${encodedTarget}`;
  const headerText = `[${machineName || '电脑'}] ${projectName || '自由对话'} · ${String(title || '新对话').slice(0, 36)}`;

  return {
    config: { wide_screen_mode: true },
    header: {
      template: isError ? 'red' : 'blue',
      title: { tag: 'plain_text', content: headerText },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: safePreview,
        },
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '打开该子页查看完整回复' },
            type: 'primary',
            multi_url: {
              url: mobileAppLink,
              android_url: mobileAppLink,
              ios_url: mobileAppLink,
              pc_url: pcAppLink,
            },
          },
        ],
      },
    ],
  };
}

// 创建 RemoteVibeHub 实例（便于生产运行与全链路离线自测复用）
function createHubServer({
  configPath = DEFAULT_CONFIG_PATH,
  dataDir = DEFAULT_DATA_DIR,
  publicDir = PUBLIC_DIR,
  logFn = null,
} = {}) {
  const machinesDir = path.join(dataDir, 'machines');
  const uploadsDir = path.join(dataDir, 'uploads');
  const logPath = path.join(HUB_DIR, 'hub-server.log');
  fs.mkdirSync(machinesDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });

  const log = (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    if (logFn) {
      logFn(line);
      return;
    }
    try { fs.appendFileSync(logPath, line + '\n', 'utf8'); } catch (_) {}
    console.log(line);
  };

  let cfg = readJsonSafe(configPath, {});
  const startedAt = Date.now();
  const loginAttempts = new Map();
  const feishuTokenCache = { token: '', expiresAt: 0 };

  // 内存态：在线 Agent 连接、待回执请求、在线手机浏览器客户端、已持久化机器快照
  const activeAgents = new Map();
  const pendingDispatches = new Map();
  const webClients = new Set();
  const machineSnapshots = new Map();

  // 启动时从磁盘恢复上次缓存的各台电脑项目树，即使某台电脑已关机手机仍可离线查阅历史记录
  function loadPersistedMachines() {
    let entries = [];
    try { entries = fs.readdirSync(machinesDir); } catch (_) {}
    for (const file of entries) {
      if (!file.endsWith('.json')) continue;
      const snap = readJsonSafe(path.join(machinesDir, file), null);
      if (snap && snap.machineId) {
        machineSnapshots.set(snap.machineId, snap);
      }
    }
  }
  loadPersistedMachines();

  // 持久化单台电脑的项目与子页索引树
  function saveMachineSnapshot(machineId, snap) {
    const safeId = sanitizeKey(machineId);
    machineSnapshots.set(safeId, snap);
    writeJsonSafe(path.join(machinesDir, `${safeId}.json`), snap);
  }

  // 读写单个项目子页的完整聊天记录镜像
  function getConvFilePath(machineId, convId) {
    return path.join(machinesDir, sanitizeKey(machineId), `${sanitizeKey(convId)}.json`);
  }

  function saveConversationDetail(machineId, convId, detail) {
    writeJsonSafe(getConvFilePath(machineId, convId), detail);
  }

  function loadConversationDetail(machineId, convId) {
    return readJsonSafe(getConvFilePath(machineId, convId), null);
  }

  // 向所有已鉴权的在线手机前端广播实时事件
  function broadcastToClients(payload) {
    const raw = JSON.stringify(payload);
    for (const ws of webClients) {
      if (ws.readyState === 1) {
        try { ws.send(raw); } catch (_) {}
      }
    }
  }

  // 汇总全部电脑 -> 项目 -> 子页三层导航树
  function buildFullTreeResponse() {
    const list = [];
    for (const [machineId, snap] of machineSnapshots.entries()) {
      const agent = activeAgents.get(machineId);
      const online = Boolean(agent && agent.ws && agent.ws.readyState === 1);
      const projects = Array.isArray(snap.projects) ? snap.projects : [];
      const busy = online && projects.some((p) => (p.conversations || []).some((c) => Boolean(c.running)));
      list.push({
        machineId,
        machineName: snap.machineName || machineId,
        hostName: snap.hostName || '',
        online,
        busy,
        lastSeenAt: snap.lastSeenAt || 0,
        projects,
      });
    }
    list.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
    });
    return {
      machines: list,
      publicUrl: cfg.publicUrl || '',
      serverTime: Date.now(),
    };
  }

  // 获取并缓存飞书主机器人 tenant_access_token
  async function getFeishuToken() {
    const fCfg = cfg.feishu || {};
    if (!fCfg.appId || !fCfg.appSecret || !fCfg.ownerOpenId) return '';
    if (feishuTokenCache.token && Date.now() < feishuTokenCache.expiresAt - 300000) {
      return feishuTokenCache.token;
    }
    const apiBase = String(fCfg.apiBase || 'https://open.feishu.cn').replace(/\/+$/, '');
    const res = await requestJson(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      body: { app_id: String(fCfg.appId).trim(), app_secret: String(fCfg.appSecret).trim() },
    });
    if (!res.body || res.body.code !== 0 || !res.body.tenant_access_token) {
      throw new Error(`获取飞书令牌失败: code=${res.body && res.body.code}`);
    }
    feishuTokenCache.token = res.body.tenant_access_token;
    feishuTokenCache.expiresAt = Date.now() + Number(res.body.expire || 7200) * 1000;
    return feishuTokenCache.token;
  }

  // 向所有者发送飞书单聊强弹窗卡片，点击按钮在飞书端内直接打开对应子页
  async function sendFeishuDirectReminder({ machineId, machineName, projectName, convId, title, preview, isError = false }) {
    const fCfg = cfg.feishu || {};
    if (fCfg.enabled === false || !fCfg.appId || !fCfg.appSecret || !fCfg.ownerOpenId) {
      return { sent: false, reason: 'feishu_not_configured' };
    }
    const apiBase = String(fCfg.apiBase || 'https://open.feishu.cn').replace(/\/+$/, '');
    const publicBase = String(cfg.publicUrl || 'http://127.0.0.1:18790').replace(/\/+$/, '');
    const deepLinkUrl = `${publicBase}/?m=${encodeURIComponent(machineId)}&c=${encodeURIComponent(convId)}`;
    const card = buildFeishuDirectAlertCard({
      machineName,
      projectName,
      title,
      preview,
      deepLinkUrl,
      isError,
    });
    const token = await getFeishuToken();
    const res = await requestJson(`${apiBase}/open-apis/im/v1/messages?receive_id_type=open_id`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: {
        receive_id: String(fCfg.ownerOpenId).trim(),
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    });
    if (!res.body || res.body.code !== 0) {
      throw new Error(`飞书单聊提醒发送失败: code=${res.body && res.body.code}, msg=${res.body && res.body.msg}`);
    }
    log(`FEISHU_DM_SENT machine=${machineId} conv=${String(convId).slice(0, 8)} msgId=${res.body.data && res.body.data.message_id}`);
    return { sent: true, messageId: res.body.data && res.body.data.message_id };
  }

  // 校验 HTTP 请求是否已登录
  function isRequestAuthed(req) {
    const cookies = parseCookies(req);
    return verifySessionToken(cookies[SESSION_COOKIE_NAME], cfg.sessionSecret);
  }

  // 读取 JSON 请求体
  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total > MAX_JSON_BODY) {
          reject(new Error('BODY_TOO_LARGE'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch (_) {
          reject(new Error('INVALID_JSON'));
        }
      });
      req.on('error', reject);
    });
  }

  function sendJson(res, statusCode, data, extraHeaders = {}) {
    const body = JSON.stringify(data);
    res.writeHead(statusCode, Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    }, extraHeaders));
    res.end(body);
  }

  // 清理超过 24 小时的临时上传图片
  function cleanupExpiredUploads() {
    try {
      const now = Date.now();
      for (const name of fs.readdirSync(uploadsDir)) {
        const fp = path.join(uploadsDir, name);
        const st = fs.statSync(fp);
        if (now - st.mtimeMs > 24 * 60 * 60 * 1000) {
          fs.unlinkSync(fp);
        }
      }
    } catch (_) {}
  }
  const cleanupTimer = setInterval(cleanupExpiredUploads, 60 * 60 * 1000);
  cleanupTimer.unref();

  // 向目标在线电脑 Agent 下发操作指令并等待执行回执
  function dispatchCommandToAgent(machineId, commandPayload, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      const safeId = sanitizeKey(machineId);
      const agent = activeAgents.get(safeId);
      if (!agent || !agent.ws || agent.ws.readyState !== 1) {
        reject(new Error(`目标电脑「${(machineSnapshots.get(safeId) && machineSnapshots.get(safeId).machineName) || safeId}」当前不在线，无法投递消息。`));
        return;
      }
      const requestId = `req_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const timer = setTimeout(() => {
        pendingDispatches.delete(requestId);
        reject(new Error('等待目标电脑响应超时，请确认电脑未休眠或检查网络。'));
      }, timeoutMs);

      pendingDispatches.set(requestId, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });

      try {
        agent.ws.send(JSON.stringify(Object.assign({}, commandPayload, { requestId })));
      } catch (err) {
        clearTimeout(timer);
        pendingDispatches.delete(requestId);
        reject(err);
      }
    });
  }

  // 主 HTTP 路由处理
  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = urlObj.pathname;

      // 公开健康检查接口（仅返回服务在线与连接机器数，不暴露任何项目或内容信息）
      if (req.method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          machinesOnline: activeAgents.size,
          machinesKnown: machineSnapshots.size,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        });
        return;
      }

      // 登录态查询
      if (req.method === 'GET' && pathname === '/api/me') {
        sendJson(res, 200, { authenticated: isRequestAuthed(req) });
        return;
      }

      // 口令登录（带 IP 级暴力破解锁定）
      if (req.method === 'POST' && pathname === '/api/login') {
        const clientIp = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
        const rec = loginAttempts.get(clientIp) || { count: 0, lockedUntil: 0 };
        if (rec.lockedUntil && Date.now() < rec.lockedUntil) {
          const remainMin = Math.ceil((rec.lockedUntil - Date.now()) / 60000);
          sendJson(res, 429, { ok: false, error: `登录失败次数过多，请 ${remainMin} 分钟后再试。` });
          return;
        }

        const body = await readJsonBody(req);
        const ok = verifyPasscode(body.passcode, cfg.passcodeSalt, cfg.passcodeHash);
        if (!ok) {
          rec.count += 1;
          if (rec.count >= LOGIN_MAX_FAILS) {
            rec.lockedUntil = Date.now() + LOGIN_LOCK_MS;
            rec.count = 0;
          }
          loginAttempts.set(clientIp, rec);
          sendJson(res, 401, { ok: false, error: '访问口令不正确。' });
          return;
        }

        loginAttempts.delete(clientIp);
        const tok = createSessionToken(cfg.sessionSecret);
        const isHttps = String(req.headers['x-forwarded-proto'] || '').includes('https');
        const cookieFlags = [
          `${SESSION_COOKIE_NAME}=${encodeURIComponent(tok)}`,
          'Path=/',
          'HttpOnly',
          'SameSite=Lax',
          `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
        ];
        if (isHttps) cookieFlags.push('Secure');
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookieFlags.join('; ') });
        return;
      }

      // 退出登录
      if (req.method === 'POST' && pathname === '/api/logout') {
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0` });
        return;
      }

      // 以下所有 /api/* 接口严格要求已登录 Cookie
      if (pathname.startsWith('/api/')) {
        if (!isRequestAuthed(req)) {
          sendJson(res, 401, { ok: false, error: '未登录或会话已过期。' });
          return;
        }

        // 获取全部电脑 -> 项目 -> 子页三层目录树
        if (req.method === 'GET' && pathname === '/api/tree') {
          sendJson(res, 200, buildFullTreeResponse());
          return;
        }

        // 获取指定电脑、指定子页的完整聊天记录（在线时顺手触发一次增量拉取）
        if (req.method === 'GET' && pathname === '/api/conversation') {
          const machineId = sanitizeKey(urlObj.searchParams.get('machineId') || '');
          const convId = sanitizeKey(urlObj.searchParams.get('convId') || '');
          const refresh = urlObj.searchParams.get('refresh') === '1';

          if (refresh && activeAgents.has(machineId)) {
            try {
              await dispatchCommandToAgent(machineId, { type: 'pull_conversation', convId }, 8000);
            } catch (_) {}
          }

          const detail = loadConversationDetail(machineId, convId);
          sendJson(res, 200, {
            ok: true,
            machineId,
            convId,
            conversation: detail || { conversationId: convId, title: '', messages: [], running: false },
          });
          return;
        }

        // 上传图片（Base64 JSON，供多图暂存预览，发送文字时再随文字一并提交）
        if (req.method === 'POST' && pathname === '/api/upload') {
          const body = await readJsonBody(req);
          const dataUrl = String(body.dataUrl || '');
          const m = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i);
          if (!m) {
            sendJson(res, 400, { ok: false, error: '不支持的图片格式，仅支持 PNG/JPG/WebP/GIF。' });
            return;
          }
          const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
          const buf = Buffer.from(m[2], 'base64');
          if (buf.length > 12 * 1024 * 1024) {
            sendJson(res, 413, { ok: false, error: '单张图片不能超过 12 MB。' });
            return;
          }
          const fileName = `img_${Date.now()}_${crypto.randomBytes(5).toString('hex')}.${ext}`;
          fs.writeFileSync(path.join(uploadsDir, fileName), buf);
          sendJson(res, 200, {
            ok: true,
            imageId: fileName,
            url: `/api/uploads/${fileName}`,
            size: buf.length,
          });
          return;
        }

        // 读取已上传的图片预览（严格校验文件名防止路径穿越）
        if (req.method === 'GET' && pathname.startsWith('/api/uploads/')) {
          const fileName = pathname.slice('/api/uploads/'.length);
          if (!/^img_[0-9]+_[a-f0-9]+\.(png|jpg|webp|gif)$/i.test(fileName)) {
            sendJson(res, 400, { ok: false, error: '非法文件名' });
            return;
          }
          const fp = path.join(uploadsDir, fileName);
          if (!fs.existsSync(fp)) {
            sendJson(res, 404, { ok: false, error: '图片不存在或已清理' });
            return;
          }
          const ext = path.extname(fileName).toLowerCase();
          res.writeHead(200, { 'Content-Type': MIME_MAP[ext] || 'application/octet-stream', 'Cache-Control': 'private, max-age=3600' });
          fs.createReadStream(fp).pipe(res);
          return;
        }

        // 向指定电脑的指定项目子页发送文字与可选多张图片（或新建子页）
        if (req.method === 'POST' && pathname === '/api/send') {
          const body = await readJsonBody(req);
          const machineId = sanitizeKey(body.machineId || '');
          const convId = String(body.convId || '').trim();
          const targetTitle = String(body.targetTitle || '').trim();
          const text = String(body.text || '').trim();
          const createNewChat = Boolean(body.createNewChat);
          const imageIds = Array.isArray(body.imageIds) ? body.imageIds : [];

          if (!text) {
            sendJson(res, 400, { ok: false, error: '必须输入文字内容才能发送（图片不会单独触发思考）。' });
            return;
          }

          // 读取图片内容随 WSS 一并下发给目标电脑
          const imagesPayload = [];
          const filesToClean = [];
          for (const id of imageIds) {
            const safeName = String(id || '').trim();
            if (!/^img_[0-9]+_[a-f0-9]+\.(png|jpg|webp|gif)$/i.test(safeName)) continue;
            const fp = path.join(uploadsDir, safeName);
            if (!fs.existsSync(fp)) continue;
            imagesPayload.push({
              name: safeName,
              base64: fs.readFileSync(fp).toString('base64'),
            });
            filesToClean.push(fp);
          }

          try {
            const ack = await dispatchCommandToAgent(machineId, {
              type: 'dispatch_message',
              convId,
              targetTitle,
              text,
              createNewChat,
              images: imagesPayload,
            }, 25000 + imagesPayload.length * 2000);

            for (const fp of filesToClean) {
              try { fs.unlinkSync(fp); } catch (_) {}
            }
            sendJson(res, 200, { ok: true, result: ack });
          } catch (err) {
            sendJson(res, 502, { ok: false, error: err.message || '投递至目标电脑失败' });
          }
          return;
        }

        // 中止目标电脑当前正在生成的回答（Ctrl+D）
        if (req.method === 'POST' && pathname === '/api/cancel') {
          const body = await readJsonBody(req);
          const machineId = sanitizeKey(body.machineId || '');
          try {
            const ack = await dispatchCommandToAgent(machineId, { type: 'cancel_generation' }, 10000);
            sendJson(res, 200, { ok: true, result: ack });
          } catch (err) {
            sendJson(res, 502, { ok: false, error: err.message });
          }
          return;
        }

        sendJson(res, 404, { ok: false, error: 'API 不存在' });
        return;
      }

      // 托管静态前端资源（index.html / app.js / style.css / manifest.json / icon.svg）
      let relFile = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      if (relFile.includes('..')) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      let fullPath = path.join(publicDir, relFile);
      if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        fullPath = path.join(publicDir, 'index.html');
      }
      const ext = path.extname(fullPath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      });
      fs.createReadStream(fullPath).pipe(res);
    } catch (err) {
      log(`HTTP_ERR ${err && err.message ? err.message : String(err)}`);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: '服务器内部错误' });
      }
    }
  });

  // WebSocket 路由分发：/ws/agent（电脑端代理）与 /ws/client（手机浏览器实时订阅）
  const wss = new WebSocketServer({ noServer: true, maxPayload: 25 * 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    if (urlObj.pathname === '/ws/agent') {
      const auth = String(req.headers.authorization || '');
      const expected = cfg.agentToken ? `Bearer ${cfg.agentToken}` : '';
      if (!expected || auth !== expected) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => handleAgentConnection(ws));
      return;
    }

    if (urlObj.pathname === '/ws/client') {
      if (!isRequestAuthed(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => handleClientConnection(ws));
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  });

  // 处理手机端浏览器 WebSocket 实时订阅
  function handleClientConnection(ws) {
    webClients.add(ws);
    try {
      ws.send(JSON.stringify({ type: 'tree_updated', data: buildFullTreeResponse() }));
    } catch (_) {}
    ws.on('close', () => webClients.delete(ws));
    ws.on('error', () => webClients.delete(ws));
  }

  // 处理各台 Windows 办公电脑 Agent 的长连接
  function handleAgentConnection(ws) {
    let boundMachineId = '';

    ws.on('message', async (rawBuf) => {
      let msg = null;
      try {
        msg = JSON.parse(rawBuf.toString('utf8'));
      } catch (_) {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ping') {
        try { ws.send(JSON.stringify({ type: 'pong', ts: Date.now() })); } catch (_) {}
        return;
      }

      if (msg.type === 'register') {
        boundMachineId = sanitizeKey(msg.machineId || msg.machineName || 'pc');
        const old = activeAgents.get(boundMachineId);
        if (old && old.ws && old.ws !== ws) {
          try { old.ws.close(1000, 'replaced'); } catch (_) {}
        }
        activeAgents.set(boundMachineId, {
          ws,
          machineName: String(msg.machineName || boundMachineId),
          hostName: String(msg.hostName || ''),
          connectedAt: Date.now(),
        });
        const prevSnap = machineSnapshots.get(boundMachineId) || { projects: [] };
        saveMachineSnapshot(boundMachineId, {
          machineId: boundMachineId,
          machineName: String(msg.machineName || boundMachineId),
          hostName: String(msg.hostName || ''),
          lastSeenAt: Date.now(),
          projects: prevSnap.projects || [],
        });
        log(`AGENT_ONLINE machineId=${boundMachineId} name=${msg.machineName || boundMachineId}`);
        broadcastToClients({ type: 'tree_updated', data: buildFullTreeResponse() });
        return;
      }

      if (!boundMachineId) return;

      if (msg.type === 'sync_tree') {
        const agentInfo = activeAgents.get(boundMachineId);
        saveMachineSnapshot(boundMachineId, {
          machineId: boundMachineId,
          machineName: (agentInfo && agentInfo.machineName) || boundMachineId,
          hostName: (agentInfo && agentInfo.hostName) || '',
          lastSeenAt: Date.now(),
          projects: Array.isArray(msg.projects) ? msg.projects : [],
        });
        broadcastToClients({ type: 'tree_updated', data: buildFullTreeResponse() });
        return;
      }

      if (msg.type === 'sync_conversation' && msg.conversationId) {
        const convId = sanitizeKey(msg.conversationId);
        const detail = {
          conversationId: convId,
          machineId: boundMachineId,
          projectName: String(msg.projectName || '自由对话'),
          title: String(msg.title || '新对话'),
          running: Boolean(msg.running),
          updatedAt: msg.updatedAt || Date.now(),
          messages: Array.isArray(msg.messages) ? msg.messages : [],
        };
        saveConversationDetail(boundMachineId, convId, detail);
        broadcastToClients({
          type: 'conversation_updated',
          machineId: boundMachineId,
          convId,
          conversation: detail,
        });
        return;
      }

      if (msg.type === 'turn_finished' && msg.conversationId) {
        const agentInfo = activeAgents.get(boundMachineId);
        const machineName = (agentInfo && agentInfo.machineName) || boundMachineId;
        const convId = sanitizeKey(msg.conversationId);
        broadcastToClients({
          type: 'turn_finished',
          machineId: boundMachineId,
          convId,
          projectName: msg.projectName || '自由对话',
          title: msg.title || '新对话',
          isError: Boolean(msg.isError),
        });
        try {
          await sendFeishuDirectReminder({
            machineId: boundMachineId,
            machineName,
            projectName: msg.projectName || '自由对话',
            convId,
            title: msg.title || '新对话',
            preview: msg.answerPreview || '',
            isError: Boolean(msg.isError),
          });
        } catch (err) {
          log(`FEISHU_DM_ERR ${err.message}`);
        }
        return;
      }

      if (msg.type === 'dispatch_result' && msg.requestId) {
        const pending = pendingDispatches.get(msg.requestId);
        if (pending) {
          pendingDispatches.delete(msg.requestId);
          if (msg.ok) pending.resolve(msg);
          else pending.reject(new Error(msg.error || '目标电脑执行失败'));
        }
      }
    });

    const handleClose = () => {
      if (boundMachineId) {
        const cur = activeAgents.get(boundMachineId);
        if (cur && cur.ws === ws) {
          activeAgents.delete(boundMachineId);
          log(`AGENT_OFFLINE machineId=${boundMachineId}`);
          broadcastToClients({ type: 'tree_updated', data: buildFullTreeResponse() });
        }
      }
    };
    ws.on('close', handleClose);
    ws.on('error', handleClose);
  }

  return {
    server,
    close: () => new Promise((resolve) => {
      clearInterval(cleanupTimer);
      for (const ws of webClients) { try { ws.close(); } catch (_) {} }
      for (const a of activeAgents.values()) { try { a.ws.close(); } catch (_) {} }
      server.close(() => resolve());
    }),
  };
}

// 离线全链路自测：验证口令鉴权、多机三层树聚合、手机发文传图路由、以及飞书单聊 AppLink 卡片发送
async function runSelfTest() {
  const { WebSocket } = require('ws');
  const tmpDir = path.join(HUB_DIR, '.st-hub-tmp');
  const tmpCfgPath = path.join(tmpDir, 'hub-config.json');
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const feishuCalls = [];
  const mockFeishu = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 't-hub-mock', expire: 7200 }));
        return;
      }
      if (req.url.startsWith('/open-apis/im/v1/messages?receive_id_type=open_id')) {
        feishuCalls.push({ url: req.url, receive_id: body.receive_id, card: JSON.parse(body.content) });
        res.end(JSON.stringify({ code: 0, data: { message_id: 'om_dm_1' } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ code: 404 }));
    });
  });
  await new Promise((r) => mockFeishu.listen(0, '127.0.0.1', r));
  const feishuPort = mockFeishu.address().port;

  const { salt, hash } = hashPasscode('test-pass-123');
  writeJsonSafe(tmpCfgPath, {
    port: 0,
    publicUrl: 'https://hub.example.com',
    passcodeSalt: salt,
    passcodeHash: hash,
    sessionSecret: 'test-session-secret-0123456789',
    agentToken: 'test-agent-token-0123456789',
    feishu: {
      enabled: true,
      apiBase: `http://127.0.0.1:${feishuPort}`,
      appId: 'cli_mock_hub',
      appSecret: 'sec_mock_hub',
      ownerOpenId: 'ou_mock_owner',
    },
  });

  const hub = createHubServer({ configPath: tmpCfgPath, dataDir: path.join(tmpDir, 'data'), logFn: () => {} });
  await new Promise((r) => hub.server.listen(0, '127.0.0.1', r));
  const hubPort = hub.server.address().port;
  const hubBase = `http://127.0.0.1:${hubPort}`;

  let agentWs = null;
  try {
    // 1. 未登录访问 /api/tree 必须被 401 拦截
    const unauth = await requestJson(`${hubBase}/api/tree`);
    if (unauth.statusCode !== 401) throw new Error('未登录未返回 401');

    // 2. 错误口令返回 401，正确口令返回 200 并下发 HttpOnly Cookie
    const badLogin = await requestJson(`${hubBase}/api/login`, { method: 'POST', body: { passcode: 'wrong' } });
    if (badLogin.statusCode !== 401) throw new Error('错误口令未拒绝');

    const loginRes = await new Promise((resolve, reject) => {
      const payload = JSON.stringify({ passcode: 'test-pass-123' });
      const req = http.request(`${hubBase}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve({ statusCode: res.statusCode, setCookie: res.headers['set-cookie'] }));
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
    if (loginRes.statusCode !== 200 || !loginRes.setCookie || !loginRes.setCookie[0]) {
      throw new Error('口令登录 Cookie 签发失败');
    }
    const cookieHeader = loginRes.setCookie[0].split(';')[0];

    // 3. 模拟电脑 Agent 建连并上报「家里 -> photobooth -> 2 个子页」三层树与聊天记录
    const receivedDispatches = [];
    agentWs = new WebSocket(`ws://127.0.0.1:${hubPort}/ws/agent`, {
      headers: { Authorization: 'Bearer test-agent-token-0123456789' },
    });
    await new Promise((r, rej) => { agentWs.once('open', r); agentWs.once('error', rej); });

    agentWs.on('message', (buf) => {
      const m = JSON.parse(buf.toString('utf8'));
      if (m.type === 'dispatch_message') {
        receivedDispatches.push(m);
        agentWs.send(JSON.stringify({ type: 'dispatch_result', requestId: m.requestId, ok: true, detail: 'DESKTOP_SENT_OK' }));
      }
    });

    agentWs.send(JSON.stringify({ type: 'register', machineId: 'home', machineName: '家里', hostName: 'HOME-PC' }));
    agentWs.send(JSON.stringify({
      type: 'sync_tree',
      projects: [{
        name: 'photobooth',
        conversations: [
          { id: 'conv-1', title: '遥控器改造', running: false, updatedAt: Date.now(), lastPreview: '已完成测试' },
          { id: 'conv-2', title: '拍照机驱动', running: true, updatedAt: Date.now() - 1000, lastPreview: '排查中' },
        ],
      }],
    }));
    agentWs.send(JSON.stringify({
      type: 'sync_conversation',
      conversationId: 'conv-1',
      projectName: 'photobooth',
      title: '遥控器改造',
      running: false,
      messages: [
        { role: 'user', text: '测试三层结构', timestamp: Date.now() - 5000 },
        { role: 'assistant', text: '三层结构同步成功', timestamp: Date.now() },
      ],
    }));

    await new Promise((r) => setTimeout(r, 150));

    // 4. 校验三层树查询、单子页记录查询、以及上传图片+发文字投递路由
    const treeRes = await requestJson(`${hubBase}/api/tree`, { headers: { Cookie: cookieHeader } });
    if (treeRes.statusCode !== 200 || treeRes.body.machines[0].projects[0].conversations.length !== 2) {
      throw new Error('三层树聚合返回异常');
    }

    const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const upRes = await requestJson(`${hubBase}/api/upload`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
      body: { dataUrl: `data:image/png;base64,${tinyPngB64}` },
    });
    if (upRes.statusCode !== 200 || !upRes.body.imageId) throw new Error('图片上传失败');

    const sendRes = await requestJson(`${hubBase}/api/send`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
      body: { machineId: 'home', convId: 'conv-1', targetTitle: '遥控器改造', text: '请帮我看这张图', imageIds: [upRes.body.imageId] },
    });
    if (sendRes.statusCode !== 200 || receivedDispatches.length !== 1 || receivedDispatches[0].images.length !== 1) {
      throw new Error('图文消息下发至指定电脑子页失败');
    }

    // 5. 模拟电脑子页完成回复，验证向飞书单聊发送带 AppLink 直达按钮的强提醒卡片
    agentWs.send(JSON.stringify({
      type: 'turn_finished',
      conversationId: 'conv-1',
      projectName: 'photobooth',
      title: '遥控器改造',
      answerPreview: '已看完截图并完成修复。',
      isError: false,
    }));
    await new Promise((r) => setTimeout(r, 200));

    if (feishuCalls.length !== 1 || feishuCalls[0].receive_id !== 'ou_mock_owner') {
      throw new Error('飞书单聊提醒未正确触发');
    }
    const btnUrl = feishuCalls[0].card.elements[1].actions[0].multi_url.android_url;
    if (!btnUrl.startsWith('https://applink.feishu.cn/client/web_url/open?url=') || !btnUrl.includes('hub.example.com')) {
      throw new Error('飞书卡片 AppLink 跳转地址不正确: ' + btnUrl);
    }

    console.log('HUB_SELF_TEST_AUTH=OK');
    console.log('HUB_SELF_TEST_THREE_LEVEL_TREE=OK');
    console.log('HUB_SELF_TEST_IMAGE_AND_DISPATCH=OK');
    console.log('HUB_SELF_TEST_FEISHU_DM_APPLINK=OK');
    console.log('HUB_SELF_TEST_PASSED');
  } finally {
    if (agentWs) { try { agentWs.close(); } catch (_) {} }
    await hub.close();
    mockFeishu.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  if (process.argv[2] === '--self-test') {
    runSelfTest().catch((err) => {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    });
  } else {
    const cfg = readJsonSafe(DEFAULT_CONFIG_PATH, {});
    const port = Number(cfg.port || 18790);
    const host = String(cfg.host || '127.0.0.1');
    const hub = createHubServer();
    hub.server.listen(port, host, () => {
      console.log(`REMOTE_VIBE_HUB_READY listening on http://${host}:${port}`);
    });
  }
}

module.exports = {
  hashPasscode,
  verifyPasscode,
  buildFeishuDirectAlertCard,
  createHubServer,
};
