'use strict';

// RemoteVibeHub 前端逻辑：三层导航（电脑 -> 项目 -> 项目子页）、实时 WebSocket 同步、轻量安全 Markdown 渲染、多图暂存与精准发送

(function () {
  const state = {
    authenticated: false,
    machines: [],
    selectedMachineFilter: 'ALL',
    activeMachineId: '',
    activeProjectName: '',
    activeConvId: '',
    activeTitle: '',
    createNewChatMode: false,
    collapsedProjects: new Set(),
    searchQuery: '',
    messages: [],
    running: false,
    stagedImages: [],
    ws: null,
    pendingDeepLink: null,
  };

  const els = {
    loginView: document.getElementById('login-view'),
    loginForm: document.getElementById('login-form'),
    loginPasscode: document.getElementById('login-passcode'),
    loginError: document.getElementById('login-error'),
    appView: document.getElementById('app-view'),
    sidebar: document.getElementById('sidebar'),
    backdrop: document.getElementById('drawer-backdrop'),
    machineTabs: document.getElementById('machine-tabs'),
    projectTree: document.getElementById('project-tree'),
    searchInput: document.getElementById('search-input'),
    btnMenu: document.getElementById('btn-menu'),
    btnTheme: document.getElementById('btn-theme'),
    btnLogout: document.getElementById('btn-logout'),
    btnRefresh: document.getElementById('btn-refresh'),
    headerBreadcrumb: document.getElementById('header-breadcrumb'),
    headerTitle: document.getElementById('header-title'),
    headerStatus: document.getElementById('header-status'),
    messagesArea: document.getElementById('messages-area'),
    composerBanner: document.getElementById('composer-banner'),
    stagedStrip: document.getElementById('staged-strip'),
    fileInput: document.getElementById('file-input'),
    msgInput: document.getElementById('msg-input'),
    btnSend: document.getElementById('btn-send'),
    btnStop: document.getElementById('btn-stop'),
    lightbox: document.getElementById('lightbox'),
    lightboxImg: document.getElementById('lightbox-img'),
    toast: document.getElementById('toast'),
  };

  let toastTimer = null;
  function showToast(msg, ms = 2800) {
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add('hidden'), ms);
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatRelTime(ts) {
    if (!ts) return '';
    const diff = Math.max(0, Date.now() - Number(ts));
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}分钟前`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}小时前`;
    const d = new Date(Number(ts));
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  function formatClock(ts) {
    if (!ts) return '';
    const d = new Date(Number(ts));
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  // 轻量防 XSS 的 Markdown 渲染器（支持标题、粗斜体、列表、引用、表格、行内代码与可复制代码块）
  function renderMarkdown(raw) {
    const src = String(raw || '').replace(/\r\n/g, '\n');
    const codeBlocks = [];
    const withPlaceholders = src.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      const safeLang = escapeHtml(lang || 'text');
      const safeCode = escapeHtml(code.replace(/\n$/, ''));
      codeBlocks.push(
        `<div class="code-block"><div class="code-head"><span>${safeLang}</span><button type="button" class="copy-code-btn" data-code-idx="${idx}">复制</button></div><pre><code>${safeCode}</code></pre></div>`
      );
      return `\n@@CODE_BLOCK_${idx}@@\n`;
    });

    const lines = withPlaceholders.split('\n');
    const out = [];
    let inUl = false;
    let inOl = false;
    let tableRows = [];

    const closeLists = () => {
      if (inUl) { out.push('</ul>'); inUl = false; }
      if (inOl) { out.push('</ol>'); inOl = false; }
    };

    const flushTable = () => {
      if (tableRows.length === 0) return;
      const parseCells = (r) => r.replace(/^\||\|$/g, '').split('|').map((c) => renderInline(c.trim()));
      let html = '<table><thead><tr>' + parseCells(tableRows[0]).map((c) => `<th>${c}</th>`).join('') + '</tr></thead><tbody>';
      for (let i = 1; i < tableRows.length; i++) {
        if (/^\|?[\s:-]+\|[\s|:-]*$/.test(tableRows[i].trim())) continue;
        html += '<tr>' + parseCells(tableRows[i]).map((c) => `<td>${c}</td>`).join('') + '</tr>';
      }
      html += '</tbody></table>';
      out.push(html);
      tableRows = [];
    };

    function renderInline(text) {
      let s = escapeHtml(text);
      s = s.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      return s;
    }

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^@@CODE_BLOCK_(\d+)@@$/.test(trimmed)) {
        closeLists();
        flushTable();
        const idx = Number(trimmed.match(/\d+/)[0]);
        out.push(codeBlocks[idx]);
        continue;
      }
      if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.includes('|')) {
        closeLists();
        tableRows.push(trimmed);
        continue;
      }
      flushTable();

      if (!trimmed) {
        closeLists();
        continue;
      }
      const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        closeLists();
        const lvl = hMatch[1].length;
        out.push(`<h${lvl}>${renderInline(hMatch[2])}</h${lvl}>`);
        continue;
      }
      if (trimmed.startsWith('> ')) {
        closeLists();
        out.push(`<blockquote>${renderInline(trimmed.slice(2))}</blockquote>`);
        continue;
      }
      const ulMatch = trimmed.match(/^[-*]\s+(.+)$/);
      if (ulMatch) {
        if (inOl) { out.push('</ol>'); inOl = false; }
        if (!inUl) { out.push('<ul>'); inUl = true; }
        out.push(`<li>${renderInline(ulMatch[1])}</li>`);
        continue;
      }
      const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
      if (olMatch) {
        if (inUl) { out.push('</ul>'); inUl = false; }
        if (!inOl) { out.push('<ol>'); inOl = true; }
        out.push(`<li>${renderInline(olMatch[1])}</li>`);
        continue;
      }
      closeLists();
      out.push(`<p>${renderInline(line)}</p>`);
    }
    closeLists();
    flushTable();
    return out.join('');
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('rvh_theme', theme);
  }

  function initTheme() {
    const saved = localStorage.getItem('rvh_theme');
    if (saved) {
      applyTheme(saved);
    } else {
      const preferLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
      applyTheme(preferLight ? 'light' : 'dark');
    }
  }

  function openDrawer(open) {
    if (open) {
      els.sidebar.classList.add('open');
      els.backdrop.classList.remove('hidden');
    } else {
      els.sidebar.classList.remove('open');
      els.backdrop.classList.add('hidden');
    }
  }

  // 解析飞书卡片 AppLink 传入的深链参数 ?m=<machineId>&c=<convId>
  function readDeepLink() {
    const sp = new URLSearchParams(window.location.search);
    const m = sp.get('m') || '';
    const c = sp.get('c') || '';
    if (m && c) state.pendingDeepLink = { machineId: m, convId: c };
  }

  async function apiJson(url, opts = {}) {
    const res = await fetch(url, Object.assign({ credentials: 'same-origin' }, opts));
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      showLogin();
      throw new Error('未登录');
    }
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function showLogin() {
    state.authenticated = false;
    els.appView.classList.add('hidden');
    els.loginView.classList.remove('hidden');
    if (state.ws) { try { state.ws.close(); } catch (_) {} state.ws = null; }
    setTimeout(() => els.loginPasscode.focus(), 50);
  }

  async function enterApp() {
    state.authenticated = true;
    els.loginView.classList.add('hidden');
    els.appView.classList.remove('hidden');
    await loadTree();
    connectClientWs();
  }

  function connectClientWs() {
    if (state.ws) { try { state.ws.close(); } catch (_) {} }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws/client`);
    state.ws = ws;

    ws.onmessage = (ev) => {
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (!msg) return;
      if (msg.type === 'tree_updated' && msg.data) {
        applyTreeData(msg.data);
      } else if (msg.type === 'conversation_updated') {
        if (msg.machineId === state.activeMachineId && msg.convId === state.activeConvId && msg.conversation) {
          state.messages = msg.conversation.messages || [];
          state.running = Boolean(msg.conversation.running);
          if (msg.conversation.title) state.activeTitle = msg.conversation.title;
          renderHeader();
          renderMessages(true);
        }
      } else if (msg.type === 'turn_finished') {
        if (msg.machineId === state.activeMachineId && msg.convId === state.activeConvId) {
          state.running = false;
          loadConversation(state.activeMachineId, state.activeConvId, false);
        } else {
          showToast(`收到新回复：${msg.projectName} · ${msg.title}`);
        }
      }
    };

    ws.onclose = () => {
      if (state.authenticated) {
        setTimeout(connectClientWs, 3000);
      }
    };
  }

  async function loadTree() {
    const data = await apiJson('/api/tree');
    applyTreeData(data);
  }

  function applyTreeData(data) {
    state.machines = Array.isArray(data.machines) ? data.machines : [];
    renderMachineTabs();
    renderProjectTree();
    renderHeader();

    // 若从飞书卡片深链进入，优先直接打开对应电脑与子页
    if (state.pendingDeepLink) {
      const target = state.pendingDeepLink;
      state.pendingDeepLink = null;
      const m = state.machines.find((x) => x.machineId === target.machineId);
      if (m) {
        state.selectedMachineFilter = m.machineId;
        renderMachineTabs();
        renderProjectTree();
        let foundProj = '';
        let foundTitle = '';
        for (const p of (m.projects || [])) {
          const hit = (p.conversations || []).find((c) => c.id === target.convId);
          if (hit) { foundProj = p.name; foundTitle = hit.title; break; }
        }
        selectConversation(target.machineId, foundProj || '自由对话', target.convId, foundTitle || '加载中...', true);
        return;
      }
    }

    // 首次进入自动选中最近活跃的子页
    if (!state.activeConvId && !state.createNewChatMode) {
      for (const m of state.machines) {
        for (const p of (m.projects || [])) {
          if (p.conversations && p.conversations.length > 0) {
            const first = p.conversations[0];
            selectConversation(m.machineId, p.name, first.id, first.title, false);
            return;
          }
        }
      }
    }
  }

  function renderMachineTabs() {
    const frag = document.createDocumentFragment();
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `machine-tab ${state.selectedMachineFilter === 'ALL' ? 'active' : ''}`;
    allBtn.innerHTML = `<span>全部 (${state.machines.length})</span>`;
    allBtn.onclick = () => {
      state.selectedMachineFilter = 'ALL';
      renderMachineTabs();
      renderProjectTree();
    };
    frag.appendChild(allBtn);

    for (const m of state.machines) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const dotClass = m.busy ? 'busy' : (m.online ? 'online' : '');
      btn.className = `machine-tab ${state.selectedMachineFilter === m.machineId ? 'active' : ''}`;
      btn.innerHTML = `<span class="dot ${dotClass}"></span><span>${escapeHtml(m.machineName)}</span>`;
      btn.onclick = () => {
        state.selectedMachineFilter = m.machineId;
        renderMachineTabs();
        renderProjectTree();
      };
      frag.appendChild(btn);
    }

    els.machineTabs.innerHTML = '';
    els.machineTabs.appendChild(frag);
  }

  function renderProjectTree() {
    const q = state.searchQuery.trim().toLowerCase();
    const visibleMachines = state.selectedMachineFilter === 'ALL'
      ? state.machines
      : state.machines.filter((m) => m.machineId === state.selectedMachineFilter);

    const frag = document.createDocumentFragment();
    let renderedCount = 0;

    for (const m of visibleMachines) {
      for (const p of (m.projects || [])) {
        const convs = (p.conversations || []).filter((c) => {
          if (!q) return true;
          return (
            String(p.name || '').toLowerCase().includes(q) ||
            String(c.title || '').toLowerCase().includes(q) ||
            String(c.lastPreview || '').toLowerCase().includes(q) ||
            String(m.machineName || '').toLowerCase().includes(q)
          );
        });
        if (convs.length === 0 && q) continue;

        renderedCount++;
        const groupKey = `${m.machineId}::${p.name}`;
        const isCollapsed = state.collapsedProjects.has(groupKey) && !q;

        const groupEl = document.createElement('div');
        groupEl.className = 'project-group';

        const header = document.createElement('div');
        header.className = 'project-header';
        const arrow = isCollapsed ? '▸' : '▾';
        const mBadge = state.selectedMachineFilter === 'ALL'
          ? `<span class="machine-badge">${escapeHtml(m.machineName)}</span>`
          : '';
        header.innerHTML = `<div class="project-header-left"><span>${arrow}</span><span class="project-name">${escapeHtml(p.name)} (${convs.length})</span>${mBadge}</div><button type="button" class="new-chat-btn">+ 新子页</button>`;

        header.onclick = (e) => {
          if (e.target.classList.contains('new-chat-btn')) {
            e.stopPropagation();
            startNewChatDraft(m.machineId, p.name);
            return;
          }
          if (state.collapsedProjects.has(groupKey)) state.collapsedProjects.delete(groupKey);
          else state.collapsedProjects.add(groupKey);
          renderProjectTree();
        };
        groupEl.appendChild(header);

        if (!isCollapsed) {
          const listEl = document.createElement('div');
          listEl.className = 'conv-list';
          for (const c of convs) {
            const item = document.createElement('div');
            const isActive = !state.createNewChatMode && state.activeMachineId === m.machineId && state.activeConvId === c.id;
            item.className = `conv-item ${isActive ? 'active' : ''}`;
            const statusPart = c.running
              ? '<span class="conv-running">思考中...</span>'
              : `<span class="conv-time">${formatRelTime(c.updatedAt)}</span>`;
            item.innerHTML = `<div class="conv-top"><span class="conv-title">${escapeHtml(c.title || '新对话')}</span>${statusPart}</div><div class="conv-preview">${escapeHtml(c.lastPreview || '点击查看详细聊天记录')}</div>`;
            item.onclick = () => selectConversation(m.machineId, p.name, c.id, c.title, true);
            listEl.appendChild(item);
          }
          groupEl.appendChild(listEl);
        }
        frag.appendChild(groupEl);
      }
    }

    els.projectTree.innerHTML = '';
    if (renderedCount === 0) {
      els.projectTree.innerHTML = '<div style="padding:24px 12px;text-align:center;color:var(--muted);font-size:13px;">暂无已同步的电脑或项目</div>';
    } else {
      els.projectTree.appendChild(frag);
    }
  }

  function startNewChatDraft(machineId, projectName) {
    state.activeMachineId = machineId;
    state.activeProjectName = projectName;
    state.activeConvId = '';
    state.activeTitle = '新建项目子页';
    state.createNewChatMode = true;
    state.messages = [];
    state.running = false;
    openDrawer(false);
    renderProjectTree();
    renderHeader();
    renderMessages(false);
    updateComposerBanner();
    els.msgInput.focus();
  }

  async function selectConversation(machineId, projectName, convId, title, closeMobileDrawer) {
    state.activeMachineId = machineId;
    state.activeProjectName = projectName;
    state.activeConvId = convId;
    state.activeTitle = title || '对话';
    state.createNewChatMode = false;
    updateComposerBanner();
    if (closeMobileDrawer) openDrawer(false);
    renderProjectTree();
    renderHeader();

    const nextUrl = `/?m=${encodeURIComponent(machineId)}&c=${encodeURIComponent(convId)}`;
    window.history.replaceState(null, '', nextUrl);
    await loadConversation(machineId, convId, true);
  }

  async function loadConversation(machineId, convId, requestRefresh) {
    try {
      const data = await apiJson(`/api/conversation?machineId=${encodeURIComponent(machineId)}&convId=${encodeURIComponent(convId)}&refresh=${requestRefresh ? '1' : '0'}`);
      if (state.activeMachineId !== machineId || state.activeConvId !== convId) return;
      const conv = data.conversation || {};
      state.messages = Array.isArray(conv.messages) ? conv.messages : [];
      state.running = Boolean(conv.running);
      if (conv.title) state.activeTitle = conv.title;
      if (conv.projectName) state.activeProjectName = conv.projectName;
      renderHeader();
      renderMessages(true);
    } catch (err) {
      showToast(err.message);
    }
  }

  function getActiveMachine() {
    return state.machines.find((m) => m.machineId === state.activeMachineId) || null;
  }

  function renderHeader() {
    const m = getActiveMachine();
    if (!m) {
      els.headerBreadcrumb.textContent = '未选择电脑';
      els.headerTitle.textContent = '请从左侧选择电脑、项目与子页';
      els.headerStatus.className = 'status-pill offline';
      els.headerStatus.textContent = '未连接';
      els.btnStop.classList.add('hidden');
      return;
    }
    els.headerBreadcrumb.textContent = `${m.machineName} / ${state.activeProjectName || '自由对话'}`;
    els.headerTitle.textContent = state.activeTitle || '新对话';
    if (!m.online) {
      els.headerStatus.className = 'status-pill offline';
      els.headerStatus.textContent = '电脑离线';
    } else if (state.running) {
      els.headerStatus.className = 'status-pill busy';
      els.headerStatus.textContent = '思考中';
    } else {
      els.headerStatus.className = 'status-pill online';
      els.headerStatus.textContent = '在线';
    }
    if (m.online && state.running) {
      els.btnStop.classList.remove('hidden');
    } else {
      els.btnStop.classList.add('hidden');
    }
  }

  function updateComposerBanner() {
    if (state.createNewChatMode) {
      const m = getActiveMachine();
      els.composerBanner.innerHTML = `<span>正在为「${escapeHtml((m && m.machineName) || '')} / ${escapeHtml(state.activeProjectName)}」新建独立子页，发送首条消息即自动开启</span><button type="button" class="icon-btn" id="btn-cancel-new">取消</button>`;
      els.composerBanner.classList.remove('hidden');
      const btn = document.getElementById('btn-cancel-new');
      if (btn) btn.onclick = () => { state.createNewChatMode = false; updateComposerBanner(); renderHeader(); };
    } else {
      els.composerBanner.classList.add('hidden');
    }
  }

  function renderMessages(scrollBottom) {
    if (state.createNewChatMode) {
      els.messagesArea.innerHTML = '<div class="empty-state"><div class="empty-title">新建项目子页</div><div class="empty-desc">在下方输入你的首个问题（可先选多张图片再发文字），发送后将在电脑端点击「新建对话」并自动同步到这里。</div></div>';
      return;
    }
    if (!state.activeConvId) {
      els.messagesArea.innerHTML = '<div class="empty-state"><div class="empty-title">电脑 → 项目 → 项目子页</div><div class="empty-desc">点击左上角「列表」选择任意电脑和项目下的子页。</div></div>';
      return;
    }
    if (!state.messages || state.messages.length === 0) {
      els.messagesArea.innerHTML = '<div class="empty-state"><div class="empty-title">暂无聊天记录</div><div class="empty-desc">点右上角「刷新」同步该子页历史，或直接发送第一条消息。</div></div>';
      return;
    }

    const frag = document.createDocumentFragment();
    for (const msg of state.messages) {
      const role = msg.role === 'user' ? 'user' : 'assistant';
      const row = document.createElement('div');
      row.className = `msg-row ${role}`;

      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.textContent = `${role === 'user' ? '我' : 'Antigravity'} ${formatClock(msg.timestamp)}`.trim();
      row.appendChild(meta);

      const bubble = document.createElement('div');
      bubble.className = `msg-bubble ${role === 'assistant' ? 'md-body' : ''}`;

      if (Array.isArray(msg.images) && msg.images.length > 0) {
        const imgBox = document.createElement('div');
        imgBox.className = 'msg-images';
        for (const im of msg.images) {
          if (!im.url && !im.dataUrl) continue;
          const imgEl = document.createElement('img');
          imgEl.src = im.url || im.dataUrl;
          imgEl.onclick = () => {
            els.lightboxImg.src = imgEl.src;
            els.lightbox.classList.remove('hidden');
          };
          imgBox.appendChild(imgEl);
        }
        bubble.appendChild(imgBox);
      }

      if (role === 'assistant') {
        const bodyDiv = document.createElement('div');
        bodyDiv.innerHTML = renderMarkdown(msg.text || '');
        bubble.appendChild(bodyDiv);
      } else {
        const textNode = document.createElement('div');
        textNode.textContent = msg.text || '';
        bubble.appendChild(textNode);
      }

      row.appendChild(bubble);
      frag.appendChild(row);
    }

    if (state.running) {
      const tip = document.createElement('div');
      tip.className = 'msg-row assistant';
      tip.innerHTML = '<div class="msg-bubble" style="color:var(--accent);font-size:13px;">电脑端 Antigravity 正在思考执行中...</div>';
      frag.appendChild(tip);
    }

    els.messagesArea.innerHTML = '';
    els.messagesArea.appendChild(frag);

    // 绑定所有代码块复制按钮
    els.messagesArea.querySelectorAll('.copy-code-btn').forEach((btn) => {
      btn.onclick = async () => {
        const codeEl = btn.closest('.code-block').querySelector('pre code');
        try {
          await navigator.clipboard.writeText(codeEl.textContent || '');
          btn.textContent = '已复制';
          setTimeout(() => { btn.textContent = '复制'; }, 1500);
        } catch (_) {
          showToast('当前浏览器环境不支持自动复制，请长按代码选择');
        }
      };
    });

    if (scrollBottom) {
      els.messagesArea.scrollTop = els.messagesArea.scrollHeight;
    }
  }

  function renderStagedImages() {
    if (state.stagedImages.length === 0) {
      els.stagedStrip.classList.add('hidden');
      els.stagedStrip.innerHTML = '';
      return;
    }
    els.stagedStrip.classList.remove('hidden');
    els.stagedStrip.innerHTML = '';
    state.stagedImages.forEach((item, idx) => {
      const chip = document.createElement('div');
      chip.className = 'staged-chip';
      chip.innerHTML = `<img src="${item.url}" alt="已暂存图片" /><button type="button" class="staged-remove">×</button>`;
      chip.querySelector('.staged-remove').onclick = () => {
        state.stagedImages.splice(idx, 1);
        renderStagedImages();
      };
      els.stagedStrip.appendChild(chip);
    });
  }

  async function handleFileSelect(files) {
    for (const file of Array.from(files || [])) {
      if (!file.type.startsWith('image/')) continue;
      try {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        const uploaded = await apiJson('/api/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataUrl }),
        });
        state.stagedImages.push({ imageId: uploaded.imageId, url: uploaded.url });
        renderStagedImages();
      } catch (err) {
        showToast(`图片上传失败：${err.message}`);
      }
    }
    els.fileInput.value = '';
  }

  async function handleSend() {
    const text = els.msgInput.value.trim();
    if (!text) {
      showToast('请输入文字后再发送（图片仅暂存，不会单独触发思考）');
      return;
    }
    if (!state.activeMachineId) {
      showToast('请先选择一台电脑和对应项目子页');
      return;
    }

    els.btnSend.disabled = true;
    const imageIds = state.stagedImages.map((x) => x.imageId);
    const localImages = state.stagedImages.map((x) => ({ url: x.url }));

    try {
      await apiJson('/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          machineId: state.activeMachineId,
          convId: state.activeConvId,
          targetTitle: state.createNewChatMode ? '' : state.activeTitle,
          text,
          imageIds,
          createNewChat: state.createNewChatMode,
        }),
      });

      // 投递成功后立即在本地展示气泡并进入思考态，等待电脑端实时同步回填
      els.msgInput.value = '';
      els.msgInput.style.height = 'auto';
      state.stagedImages = [];
      renderStagedImages();

      if (state.createNewChatMode) {
        state.createNewChatMode = false;
        updateComposerBanner();
        showToast('已在电脑端新建子页并发送，稍候列表自动刷新');
      } else {
        state.messages.push({ role: 'user', text, images: localImages, timestamp: Date.now() });
        state.running = true;
        renderHeader();
        renderMessages(true);
      }
    } catch (err) {
      showToast(err.message, 4200);
    } finally {
      els.btnSend.disabled = false;
    }
  }

  async function handleCancel() {
    if (!state.activeMachineId) return;
    try {
      await apiJson('/api/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ machineId: state.activeMachineId }),
      });
      showToast('已向电脑端发送停止指令 (Ctrl+D)');
    } catch (err) {
      showToast(err.message);
    }
  }

  // 事件绑定
  els.loginForm.onsubmit = async (e) => {
    e.preventDefault();
    els.loginError.classList.add('hidden');
    try {
      await apiJson('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: els.loginPasscode.value }),
      });
      els.loginPasscode.value = '';
      await enterApp();
    } catch (err) {
      els.loginError.textContent = err.message;
      els.loginError.classList.remove('hidden');
    }
  };

  els.btnMenu.onclick = () => openDrawer(true);
  els.backdrop.onclick = () => openDrawer(false);
  els.btnTheme.onclick = () => {
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  };
  els.btnLogout.onclick = async () => {
    try { await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }); } catch (_) {}
    showLogin();
  };
  els.btnRefresh.onclick = () => {
    loadTree();
    if (state.activeMachineId && state.activeConvId) {
      loadConversation(state.activeMachineId, state.activeConvId, true);
    }
  };
  els.searchInput.oninput = () => {
    state.searchQuery = els.searchInput.value;
    renderProjectTree();
  };
  els.fileInput.onchange = () => handleFileSelect(els.fileInput.files);
  els.btnSend.onclick = handleSend;
  els.btnStop.onclick = handleCancel;
  els.lightbox.onclick = () => els.lightbox.classList.add('hidden');
  els.msgInput.oninput = () => {
    els.msgInput.style.height = 'auto';
    els.msgInput.style.height = `${Math.min(els.msgInput.scrollHeight, 140)}px`;
  };
  els.msgInput.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 860) {
      e.preventDefault();
      handleSend();
    }
  };

  // 启动检查登录态
  initTheme();
  readDeepLink();
  fetch('/api/me', { credentials: 'same-origin' })
    .then((r) => r.json())
    .then((d) => {
      if (d && d.authenticated) enterApp();
      else showLogin();
    })
    .catch(() => showLogin());
})();
