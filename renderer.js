const DEFAULT_SHORTCUTS = {
  toggleSidebar: 'Ctrl+B',
  newWorkspace: 'Ctrl+N',
  searchScreen: 'Ctrl+L',
  openSettings: 'Ctrl+S',
  toggleStickyNote: 'Ctrl+M',
  toggleAllNotes: 'Ctrl+Shift+M',
  toggleFullscreen: 'Ctrl+Shift+F',
  nextTab: 'Shift+ArrowDown',
  prevTab: 'Shift+ArrowUp',
  nextSubTab: 'Shift+ArrowRight',
  prevSubTab: 'Shift+ArrowLeft',
  nextGroup: 'Alt+ArrowDown',
  prevGroup: 'Alt+ArrowUp',
  lockApp: 'Ctrl+Shift+L'
};

const GROUP_COLORS = ['#8b5cf6', '#06b6d4', '#10b981', '#f59e0b', '#ec4899', '#3b82f6'];
let pendingModalGroupId = null;
let isAppLocked = false;
let unlockInFlight = false;
let pendingStartupUnlockResolve = null;

const state = {
  chromeProfiles: [],
  workspaces: [], // { id, name, email, groupId, tabs: [{ id, name, url }] }
  groups: [], // { id, name, color, collapsed, lastActiveWsId }
  activeWorkspaceId: null,
  activeTabId: null,
  sidebarWidth: null,
  fingerprintLock: false,
  shortcuts: { ...DEFAULT_SHORTCUTS }
};

const els = {
  sidebar: document.getElementById('sidebar'),
  collapseBtn: document.getElementById('collapse-btn'),
  expandBtn: document.getElementById('expand-btn'),
  workspaceList: document.getElementById('workspace-list'),
  subtabBar: document.getElementById('subtab-bar'),
  webviewContainer: document.getElementById('webview-container'),
  emptyState: document.getElementById('empty-state'),
  emptyAddBtn: document.getElementById('empty-add-btn'),
  settingsBtn: document.getElementById('settings-btn'),
  settingsView: document.getElementById('settings-view'),
  shortcutsResetBtn: document.getElementById('shortcuts-reset-btn'),
  shortcutsList: document.getElementById('shortcuts-list'),
  extensionsList: document.getElementById('extensions-list'),
  extWsLabel: document.getElementById('ext-ws-label'),
  sidebarShortcutPill: document.getElementById('sidebar-shortcut-pill'),
  sidebarLoader: document.getElementById('sidebar-loader'),
  sidebarLoaderText: document.getElementById('sidebar-loader-text'),
  backBtn: document.getElementById('back-btn'),
  forwardBtn: document.getElementById('forward-btn'),
  reloadBtn: document.getElementById('reload-btn'),
  torCircuitBtn: document.getElementById('tor-circuit-btn'),
  stickyBtn: document.getElementById('sticky-btn'),
  lockBtn: document.getElementById('lock-btn'),
  lensBtn: document.getElementById('lens-btn'),
  fingerprintLockToggle: document.getElementById('fingerprint-lock-toggle'),
  lockNowBtn: document.getElementById('lock-now-btn'),
  securityStatusMsg: document.getElementById('security-status-msg'),
  lockOverlay: document.getElementById('lock-overlay'),
  lockStatusText: document.getElementById('lock-status-text'),
  unlockFingerprintBtn: document.getElementById('unlock-fingerprint-btn'),
  modalOverlay: document.getElementById('modal-overlay'),
  modalCloseBtn: document.getElementById('modal-close-btn'),
  profileCardsGrid: document.getElementById('profile-cards-grid'),
  confirmOverlay: document.getElementById('confirm-overlay'),
  confirmMessage: document.getElementById('confirm-message'),
  confirmCloseBtn: document.getElementById('confirm-close-btn'),
  confirmCancelBtn: document.getElementById('confirm-cancel-btn'),
  confirmDeleteBtn: document.getElementById('confirm-delete-btn')
};

function activateWorkspace(ws) {
  if (!ws) {
    state.activeWorkspaceId = null;
    state.activeTabId = null;
    return;
  }
  state.activeWorkspaceId = ws.id;
  if (ws.groupId) {
    const grp = state.groups.find(g => g.id === ws.groupId);
    if (grp) grp.lastActiveWsId = ws.id;
  }
  const resolvedTabId = (ws.activeTabId && ws.tabs.some(t => t.id === ws.activeTabId))
    ? ws.activeTabId
    : (ws.tabs[0]?.id ?? null);
  ws.activeTabId = resolvedTabId;
  state.activeTabId = resolvedTabId;
}

function activateTab(ws, tabId) {
  if (!ws) return;
  ws.activeTabId = tabId;
  state.activeTabId = tabId;
}

async function init() {
  state.chromeProfiles = await window.arcAPI.getChromeProfiles();
  const saved = await window.arcAPI.loadConfig();

  if (saved && Array.isArray(saved.workspaces)) {
    state.fingerprintLock = Boolean(saved.fingerprintLock);
    state.groups = Array.isArray(saved.groups) ? saved.groups : [];
    const validGroupIds = new Set(state.groups.map(g => g.id));
    state.workspaces = saved.workspaces.map(w => ({
      ...w,
      groupId: w.groupId && validGroupIds.has(w.groupId) ? w.groupId : null
    }));
    const activeWs = state.workspaces.find(w => w.id === saved.activeWorkspaceId) || state.workspaces[0];
    if (activeWs && saved.activeTabId && activeWs.tabs.some(t => t.id === saved.activeTabId) && !activeWs.activeTabId) {
      activeWs.activeTabId = saved.activeTabId;
    }
    activateWorkspace(activeWs);
    if (saved.shortcuts) {
      state.shortcuts = { ...DEFAULT_SHORTCUTS, ...saved.shortcuts };
    }
    if (saved.sidebarWidth) {
      state.sidebarWidth = saved.sidebarWidth;
      els.sidebar.style.width = `${saved.sidebarWidth}px`;
      els.sidebar.style.minWidth = `${saved.sidebarWidth}px`;
    }
  } else {
    state.fingerprintLock = Boolean(saved?.fingerprintLock);
    state.groups = [];
    state.workspaces = [];
    state.activeWorkspaceId = null;
    state.activeTabId = null;
  }

  syncSecurityUI();
  populateProfileSelect();
  syncShortcutUI();

  if (state.fingerprintLock) {
    await requireFingerprintUnlockOnStartup();
  }
  // Wait for saved extensions to load into each partition BEFORE rendering webviews
  const extLoads = [];
  for (const ws of state.workspaces) {
    if (ws.ephemeral && ws.torProxyEnabled) {
      const partitionKey = ws.partitionId || ws.id;
      extLoads.push(
        window.arcAPI.setAnonymousProxy({
          partition: `arc-ephemeral-${partitionKey}`,
          enabled: true,
          proxyRule: ws.torProxyRule || ''
        }).catch(() => {})
      );
    }
    if (ws.builtInAdBlock && !ws.ephemeral) {
      const partitionKey = ws.partitionId || ws.id;
      extLoads.push(
        window.arcAPI.setWorkspaceAdBlock({
          partition: `persist:arc-${partitionKey}`,
          enabled: true
        }).catch(() => {})
      );
    }
    if (Array.isArray(ws.enabledExtensions) && ws.enabledExtensions.length > 0 && !ws.ephemeral) {
      const partitionKey = ws.partitionId || ws.id;
      extLoads.push(
        window.arcAPI.loadWorkspaceExtensions({
          partition: `persist:arc-${partitionKey}`,
          paths: ws.enabledExtensions
        }).catch(() => {})
      );
    }
  }
  await Promise.all(extLoads);
  render();
}

let persistTimer = null;

function getPersistPayload() {
  return {
    workspaces: state.workspaces,
    groups: state.groups,
    activeWorkspaceId: state.activeWorkspaceId,
    activeTabId: state.activeTabId,
    sidebarWidth: state.sidebarWidth,
    fingerprintLock: Boolean(state.fingerprintLock),
    shortcuts: state.shortcuts
  };
}

function persistNow() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  return window.arcAPI.saveConfig(getPersistPayload());
}

function persist() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    window.arcAPI.saveConfig(getPersistPayload());
  }, 250);
}

function populateProfileSelect() {
  els.profileCardsGrid.innerHTML = '';

  // Discovered Chrome profiles as cards
  for (const p of state.chromeProfiles) {
    const card = document.createElement('div');
    card.className = 'profile-card';
    const initial = (p.name || 'P').charAt(0).toUpperCase();
    card.innerHTML = `
      <div class="profile-avatar">${escapeHtml(initial)}</div>
      <div class="profile-card-name">${escapeHtml(p.name)}</div>
      ${p.email ? `<div class="profile-card-sub">${escapeHtml(p.email)}</div>` : ''}
    `;
    card.addEventListener('click', () => {
      const partitionId = `chrome-${p.id.replace(/\s+/g, '-').toLowerCase()}`;
      const targetGroup = pendingModalGroupId && state.groups.find(g => g.id === pendingModalGroupId);
      if (targetGroup) targetGroup.collapsed = false;
      const ws = {
        id: `ws-${Date.now()}`,
        partitionId,
        chromeProfileId: p.id,
        name: p.name,
        email: '',
        groupId: targetGroup ? targetGroup.id : null,
        tabs: [{ id: `tab-${Date.now()}`, name: 'New Tab', url: 'https://www.google.com' }]
      };
      state.workspaces.push(ws);
      activateWorkspace(ws);
      persist();
      closeModal();
      render();
    });
    els.profileCardsGrid.appendChild(card);
  }

  // Anonymous (Private) profile card
  const anonCard = document.createElement('div');
  anonCard.className = 'profile-card';
  anonCard.innerHTML = `
    <div class="profile-avatar anon">🕶</div>
    <div class="profile-card-name">Anonymous</div>
    <div class="profile-card-sub">Private</div>
  `;
  anonCard.addEventListener('click', () => {
    const wsId = `ws-anon-${Date.now()}`;
    const targetGroup = pendingModalGroupId && state.groups.find(g => g.id === pendingModalGroupId);
    if (targetGroup) targetGroup.collapsed = false;
    const ws = {
      id: wsId,
      name: 'Anonymous',
      email: '',
      icon: 'glasses',
      ephemeral: true,
      groupId: targetGroup ? targetGroup.id : null,
      tabs: [{ id: `tab-${Date.now()}`, name: 'DuckDuckGo', url: 'https://start.duckduckgo.com/' }]
    };
    state.workspaces.push(ws);
    activateWorkspace(ws);
    persist();
    closeModal();
    render();
  });
  els.profileCardsGrid.appendChild(anonCard);
}

function render() {
  renderWorkspaces();
  renderSubtabs();
  renderWebviews();
  syncShortcutsPausedState();
}

function closeTabContextMenu() {
  const existing = document.querySelector('.tab-context-menu');
  if (existing) existing.remove();
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.tab-context-menu')) {
    closeTabContextMenu();
  }
});

function inferTabIconFromName(name) {
  const n = (name || '').toLowerCase();
  if (/\b(github|git)\b/.test(n) || n.includes('github')) return 'github';
  if (n.includes('gpt') || n.includes('openai')) return 'gpt';
  if (n.includes('gemini')) return 'gemini';
  if (n.includes('perplexity')) return 'perplexity';
  if (/\b(doc|docs|docx|pdf|word|syllabus)\b/.test(n) || n.includes('doc')) return 'document';
  if (/\b(movie|movies|youtube|utube|fun|song|songs|music|spotify|audio|video|videos|film|cinema)\b/.test(n) || n.includes('youtube') || n.includes('utube') || n.includes('movie')) return 'movie';
  if (/\b(paper|book|unit|notes)\b/.test(n)) return 'paper';
  if (/\b(pen|write|writing|draft|essay)\b/.test(n)) return 'pen';
  if (/\b(research|lab|science|study)\b/.test(n)) return 'research';
  if (/\b(code|dev|coding|next|nextjs|react|python|js|ts|app)\b/.test(n)) return 'code';
  if (/\b(anon|anonymous|private|tor)\b/.test(n)) return 'glasses';
  if (/\b(work|office|project|workplace)\b/.test(n)) return 'work';
  return null;
}

function startInlineRename(ws, nameSpan) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'workspace-rename-input';
  input.value = ws.name;
  nameSpan.replaceWith(input);
  input.focus();
  input.select();

  const commit = () => {
    const next = input.value.trim();
    if (next) {
      ws.name = next;
      const autoIcon = inferTabIconFromName(next);
      if (autoIcon) {
        ws.icon = autoIcon;
      }
      persist();
    }
    renderWorkspaces();
  };
  input.addEventListener('blur', commit);
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') commit();
    if (ev.key === 'Escape') renderWorkspaces();
  });
}

const TAB_ICONS = {
  work: {
    label: 'Work',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="12" x="3" y="4" rx="2"/><line x1="2" x2="22" y1="20" y2="20"/></svg>'
  },
  movie: {
    label: 'Movie',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18"/><path d="M3 7.5h4"/><path d="M3 12h18"/><path d="M3 16.5h4"/><path d="M17 3v18"/><path d="M17 7.5h4"/><path d="M17 16.5h4"/></svg>'
  },
  document: {
    label: 'Document',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><line x1="16" x2="8" y1="13" y2="13"/><line x1="16" x2="8" y1="17" y2="17"/></svg>'
  },
  paper: {
    label: 'Paper',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg>'
  },
  pen: {
    label: 'Pen',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>'
  },
  research: {
    label: 'Research',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 18h8"/><path d="M3 22h18"/><path d="M14 22a7 7 0 1 0 0-14h-1"/><path d="M9 14h2"/><path d="M9 12a2 2 0 0 1-2-2V6h6v4a2 2 0 0 1-2 2Z"/><path d="M12 6V3a1 1 0 0 0-1-1H9a1 1 0 0 0-1 1v3"/></svg>'
  },
  github: {
    label: 'GitHub',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"/></svg>'
  },
  code: {
    label: 'Code',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>'
  },
  gpt: {
    label: 'GPT',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z"/></svg>'
  },
  gemini: {
    label: 'Gemini',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2c.6 5.2 4.8 9.4 10 10-5.2.6-9.4 4.8-10 10-.6-5.2-4.8-9.4-10-10 5.2-.6 9.4-4.8 10-10Z"/></svg>'
  },
  perplexity: {
    label: 'Perplexity',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20"/><path d="M5 7l7 5 7-5"/><path d="M5 17l7-5 7 5"/><rect x="5" y="4" width="14" height="16" rx="1"/></svg>'
  },
  glasses: {
    label: 'Private',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="15" r="4"/><circle cx="18" cy="15" r="4"/><path d="M14 15a2 2 0 0 0-2-2 2 2 0 0 0-2 2"/><path d="M2.5 13 5 7c.7-1.3 1.4-2 3-2"/><path d="M21.5 13 19 7c-.7-1.3-1.5-2-3-2"/></svg>'
  }
};

function getTabIconSvg(iconKey, isEphemeral = false) {
  if (!iconKey && isEphemeral) return TAB_ICONS.glasses.svg;
  const resolved = iconKey === 'music' ? 'movie' : iconKey;
  return (TAB_ICONS[resolved] || TAB_ICONS.work).svg;
}

function getDefaultGroupName() {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (const ch of letters) {
    const candidate = `Group ${ch}`;
    if (!state.groups.some(g => g.name.toLowerCase() === candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `Group ${state.groups.length + 1}`;
}

function createGroup(initialName = '', autoFocusRename = true) {
  const grp = {
    id: `grp-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    name: initialName || getDefaultGroupName(),
    color: GROUP_COLORS[state.groups.length % GROUP_COLORS.length],
    collapsed: false,
    lastActiveWsId: null
  };
  state.groups.push(grp);
  persist();
  renderWorkspaces();
  if (autoFocusRename) {
    const liveGroup = els.workspaceList.querySelector(`.group-section[data-group-id="${grp.id}"]`);
    const nameSpan = liveGroup?.querySelector('.group-name');
    if (nameSpan) startGroupRename(grp, nameSpan);
  }
  return grp;
}

if (els.workspaceList) {
  els.workspaceList.addEventListener('contextmenu', (e) => {
    if (e.target.closest('.workspace-item, .group-section')) return;
    e.preventDefault();
    closeTabContextMenu();

    const menu = document.createElement('div');
    menu.className = 'tab-context-menu';
    menu.style.left = `${Math.min(e.clientX + 8, window.innerWidth - 160)}px`;
    menu.style.top = `${Math.max(8, Math.min(e.clientY + 4, window.innerHeight - 90))}px`;

    const newGroupBtn = document.createElement('button');
    newGroupBtn.className = 'tab-context-item';
    newGroupBtn.textContent = '+ New Group';
    newGroupBtn.addEventListener('click', () => {
      closeTabContextMenu();
      createGroup('', true);
    });

    const newTabBtn = document.createElement('button');
    newTabBtn.className = 'tab-context-item';
    newTabBtn.textContent = '+ Add Tab';
    newTabBtn.addEventListener('click', () => {
      closeTabContextMenu();
      openModal();
    });

    menu.appendChild(newGroupBtn);
    menu.appendChild(newTabBtn);
    document.body.appendChild(menu);
  });
}

function removeGroup(groupId) {
  for (const ws of state.workspaces) {
    if (ws.groupId === groupId) ws.groupId = null;
  }
  state.groups = state.groups.filter(g => g.id !== groupId);
  persist();
  renderWorkspaces();
}

function moveWorkspaceToGroup(wsId, groupId, targetWsId = null) {
  const ws = state.workspaces.find(w => w.id === wsId);
  if (!ws) return;
  ws.groupId = groupId || null;
  if (groupId) {
    const grp = state.groups.find(g => g.id === groupId);
    if (grp) {
      grp.collapsed = false;
      if (state.activeWorkspaceId === ws.id) grp.lastActiveWsId = ws.id;
    }
  }
  if (targetWsId && targetWsId !== wsId) {
    const fromIdx = state.workspaces.findIndex(w => w.id === wsId);
    const toIdx = state.workspaces.findIndex(w => w.id === targetWsId);
    if (fromIdx !== -1 && toIdx !== -1) {
      const [moved] = state.workspaces.splice(fromIdx, 1);
      state.workspaces.splice(toIdx, 0, moved);
    }
  }
  persist();
  renderWorkspaces();
}

function startGroupRename(group, nameSpan) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'group-rename-input';
  input.value = group.name;
  nameSpan.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const commit = () => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    if (next) {
      group.name = next;
      persist();
    }
    renderWorkspaces();
  };
  input.addEventListener('blur', commit);
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') commit();
    if (ev.key === 'Escape') {
      done = true;
      renderWorkspaces();
    }
  });
}

function openGroupContextMenu(group, clientX, clientY) {
  closeTabContextMenu();

  const menu = document.createElement('div');
  menu.className = 'tab-context-menu';
  menu.style.left = `${Math.min(clientX + 8, window.innerWidth - 160)}px`;
  menu.style.top = `${Math.max(8, Math.min(clientY + 4, window.innerHeight - 95))}px`;

  const renameBtn = document.createElement('button');
  renameBtn.className = 'tab-context-item';
  renameBtn.textContent = 'Rename Group';
  renameBtn.addEventListener('click', () => {
    closeTabContextMenu();
    const liveGroup = els.workspaceList.querySelector(`.group-section[data-group-id="${group.id}"]`);
    const nameSpan = liveGroup?.querySelector('.group-name');
    if (nameSpan) startGroupRename(group, nameSpan);
  });

  const deleteBtn = document.createElement('button');
  deleteBtn.className = 'tab-context-item danger';
  deleteBtn.textContent = 'Delete';
  deleteBtn.addEventListener('click', () => {
    closeTabContextMenu();
    removeGroup(group.id);
  });

  menu.appendChild(renameBtn);
  menu.appendChild(deleteBtn);
  document.body.appendChild(menu);
}

function openWorkspaceContextMenu(ws, clientX, clientY) {
  closeTabContextMenu();

  const menu = document.createElement('div');
  menu.className = 'tab-context-menu';
  menu.style.left = `${Math.min(clientX + 8, window.innerWidth - 175)}px`;
  menu.style.top = `${Math.max(8, Math.min(clientY + 4, window.innerHeight - 220))}px`;

  const renameBtn = document.createElement('button');
  renameBtn.className = 'tab-context-item';
  renameBtn.textContent = 'Rename';
  renameBtn.addEventListener('click', () => {
    closeTabContextMenu();
    const liveItem = els.workspaceList.querySelector(`.workspace-item[data-ws-id="${ws.id}"]`);
    const nameSpan = liveItem?.querySelector('.workspace-name');
    if (nameSpan) startInlineRename(ws, nameSpan);
  });

  const iconBtn = document.createElement('button');
  iconBtn.className = 'tab-context-item';
  iconBtn.textContent = 'Icon';
  iconBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    menu.innerHTML = '';
    menu.style.minWidth = '230px';
    const grid = document.createElement('div');
    grid.className = 'icon-picker-grid';
    for (const [key, def] of Object.entries(TAB_ICONS)) {
      const btn = document.createElement('button');
      btn.className = 'icon-picker-btn';
      btn.innerHTML = `${def.svg}<span>${def.label}</span>`;
      btn.addEventListener('click', () => {
        ws.icon = key;
        persist();
        closeTabContextMenu();
        renderWorkspaces();
      });
      grid.appendChild(btn);
    }
    menu.appendChild(grid);
  });

  const deleteBtn = document.createElement('button');
  deleteBtn.className = 'tab-context-item danger';
  deleteBtn.textContent = 'Delete';
  deleteBtn.addEventListener('click', () => {
    closeTabContextMenu();
    removeWorkspace(ws.id);
  });

  menu.appendChild(renameBtn);
  menu.appendChild(iconBtn);

  const divider = document.createElement('div');
  divider.className = 'tab-context-divider';
  menu.appendChild(divider);

  const grpLabel = document.createElement('div');
  grpLabel.className = 'tab-context-label';
  grpLabel.textContent = 'Group';
  menu.appendChild(grpLabel);

  for (const grp of state.groups) {
    const gBtn = document.createElement('button');
    gBtn.className = 'tab-context-item tab-context-group-item';
    gBtn.innerHTML = `
      <span class="tab-context-dot" style="background:${grp.color}"></span>
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(grp.name)}</span>
      ${ws.groupId === grp.id ? '<span class="tab-context-check">✓</span>' : ''}
    `;
    gBtn.addEventListener('click', () => {
      closeTabContextMenu();
      moveWorkspaceToGroup(ws.id, ws.groupId === grp.id ? null : grp.id);
    });
    menu.appendChild(gBtn);
  }

  const newGrpBtn = document.createElement('button');
  newGrpBtn.className = 'tab-context-item';
  newGrpBtn.textContent = '+ New Group';
  newGrpBtn.addEventListener('click', () => {
    closeTabContextMenu();
    createGroup('', true);
  });
  menu.appendChild(newGrpBtn);

  if (ws.groupId) {
    const ungroupBtn = document.createElement('button');
    ungroupBtn.className = 'tab-context-item';
    ungroupBtn.textContent = 'Remove from Group';
    ungroupBtn.addEventListener('click', () => {
      closeTabContextMenu();
      moveWorkspaceToGroup(ws.id, null);
    });
    menu.appendChild(ungroupBtn);
  }

  const divider2 = document.createElement('div');
  divider2.className = 'tab-context-divider';
  menu.appendChild(divider2);
  menu.appendChild(deleteBtn);
  document.body.appendChild(menu);
}

function buildWorkspaceItem(ws) {
  const item = document.createElement('div');
  item.className = `workspace-item ${ws.id === state.activeWorkspaceId ? 'active' : ''}`;
  item.dataset.wsId = ws.id;
  item.draggable = true;
  item.innerHTML = `
    <div class="workspace-icon">${getTabIconSvg(ws.icon, ws.ephemeral)}</div>
    <div class="workspace-info">
      <span class="workspace-name" title="Right-click or double-click for options">${escapeHtml(ws.name)}</span>
    </div>
  `;

  item.addEventListener('dragstart', (e) => {
    e.stopPropagation();
    e.dataTransfer.setData('application/x-arc-workspace', ws.id);
    e.dataTransfer.effectAllowed = 'move';
  });

  item.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('application/x-arc-workspace')) {
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
    }
  });

  item.addEventListener('drop', (e) => {
    const draggedId = e.dataTransfer.getData('application/x-arc-workspace');
    if (!draggedId || draggedId === ws.id) return;
    e.preventDefault();
    e.stopPropagation();
    moveWorkspaceToGroup(draggedId, ws.groupId || null, ws.id);
  });

  item.addEventListener('dblclick', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openWorkspaceContextMenu(ws, e.clientX, e.clientY);
  });

  item.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openWorkspaceContextMenu(ws, e.clientX, e.clientY);
  });

  item.addEventListener('click', (e) => {
    if (e.target.classList.contains('workspace-rename-input')) return;
    activateWorkspace(ws);
    persist();
    render();
  });

  return item;
}

function renderWorkspaces() {
  els.workspaceList.innerHTML = '';

  const validGroupIds = new Set(state.groups.map(g => g.id));

  for (const group of state.groups) {
    const groupTabs = state.workspaces.filter(w => w.groupId === group.id);
    const hasActive = groupTabs.some(w => w.id === state.activeWorkspaceId);

    const section = document.createElement('div');
    section.className = `group-section ${hasActive ? 'has-active' : ''}`;
    section.dataset.groupId = group.id;
    section.style.setProperty('--group-color', group.color);

    const header = document.createElement('div');
    header.className = 'group-header';
    header.draggable = true;

    const chevron = document.createElement('button');
    chevron.className = 'group-chevron';
    chevron.textContent = group.collapsed ? '▸' : '▾';
    chevron.title = group.collapsed ? 'Expand group' : 'Collapse group';
    chevron.addEventListener('click', (e) => {
      e.stopPropagation();
      group.collapsed = !group.collapsed;
      persist();
      renderWorkspaces();
    });

    const dot = document.createElement('span');
    dot.className = 'group-dot';
    dot.title = 'Click to change group color';
    dot.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = GROUP_COLORS.indexOf(group.color);
      group.color = GROUP_COLORS[(idx + 1) % GROUP_COLORS.length];
      persist();
      renderWorkspaces();
    });

    const nameSpan = document.createElement('span');
    nameSpan.className = 'group-name';
    nameSpan.textContent = group.name;
    nameSpan.title = `${group.name} — double-click to rename`;
    nameSpan.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      startGroupRename(group, nameSpan);
    });

    const moreBtn = document.createElement('button');
    moreBtn.className = 'group-more-btn';
    moreBtn.textContent = '⋯';
    moreBtn.title = 'Group options';
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openGroupContextMenu(group, e.clientX, e.clientY);
    });

    header.appendChild(chevron);
    header.appendChild(dot);
    header.appendChild(nameSpan);
    header.appendChild(moreBtn);

    header.addEventListener('click', (e) => {
      if (e.target.closest('.group-rename-input')) return;
      group.collapsed = !group.collapsed;
      persist();
      renderWorkspaces();
    });

    header.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openGroupContextMenu(group, e.clientX, e.clientY);
    });

    header.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-arc-group', group.id);
      e.dataTransfer.effectAllowed = 'move';
    });

    section.addEventListener('dragover', (e) => {
      const types = e.dataTransfer?.types || [];
      if (types.includes('application/x-arc-workspace') || types.includes('application/x-arc-group')) {
        e.preventDefault();
        e.stopPropagation();
        section.classList.add('drop-target');
      }
    });

    section.addEventListener('dragleave', (e) => {
      if (!section.contains(e.relatedTarget)) {
        section.classList.remove('drop-target');
      }
    });

    section.addEventListener('drop', (e) => {
      section.classList.remove('drop-target');
      const draggedGroupId = e.dataTransfer.getData('application/x-arc-group');
      if (draggedGroupId && draggedGroupId !== group.id) {
        e.preventDefault();
        e.stopPropagation();
        const fromIdx = state.groups.findIndex(g => g.id === draggedGroupId);
        const toIdx = state.groups.findIndex(g => g.id === group.id);
        if (fromIdx !== -1 && toIdx !== -1) {
          const [moved] = state.groups.splice(fromIdx, 1);
          state.groups.splice(toIdx, 0, moved);
          persist();
          renderWorkspaces();
        }
        return;
      }
      const draggedWsId = e.dataTransfer.getData('application/x-arc-workspace');
      if (draggedWsId) {
        e.preventDefault();
        e.stopPropagation();
        moveWorkspaceToGroup(draggedWsId, group.id);
      }
    });

    const itemsWrap = document.createElement('div');
    itemsWrap.className = `group-items ${group.collapsed ? 'collapsed' : ''}`;
    if (groupTabs.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'group-empty-hint';
      hint.textContent = 'Drag tabs here';
      itemsWrap.appendChild(hint);
    } else {
      for (const ws of groupTabs) {
        itemsWrap.appendChild(buildWorkspaceItem(ws));
      }
    }

    section.appendChild(header);
    section.appendChild(itemsWrap);
    els.workspaceList.appendChild(section);
  }

  // Ungrouped tabs section
  const ungroupedTabs = state.workspaces.filter(w => !w.groupId || !validGroupIds.has(w.groupId));
  const ungroupedSection = document.createElement('div');
  ungroupedSection.className = 'ungrouped-section';

  if (state.groups.length > 0 && ungroupedTabs.length > 0) {
    const label = document.createElement('div');
    label.className = 'ungrouped-label';
    label.textContent = 'Ungrouped';
    ungroupedSection.appendChild(label);
  }

  for (const ws of ungroupedTabs) {
    ungroupedSection.appendChild(buildWorkspaceItem(ws));
  }

  ungroupedSection.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('application/x-arc-workspace')) {
      e.preventDefault();
      e.stopPropagation();
      ungroupedSection.classList.add('drop-target');
    }
  });
  ungroupedSection.addEventListener('dragleave', (e) => {
    if (!ungroupedSection.contains(e.relatedTarget)) {
      ungroupedSection.classList.remove('drop-target');
    }
  });
  ungroupedSection.addEventListener('drop', (e) => {
    ungroupedSection.classList.remove('drop-target');
    const draggedWsId = e.dataTransfer.getData('application/x-arc-workspace');
    if (draggedWsId) {
      e.preventDefault();
      e.stopPropagation();
      moveWorkspaceToGroup(draggedWsId, null);
    }
  });

  els.workspaceList.appendChild(ungroupedSection);

  // Hover on empty space in left panel shows "+ Add Tab"
  const emptyAdd = document.createElement('div');
  emptyAdd.className = 'workspace-empty-add';
  emptyAdd.textContent = '+ Add Tab';
  emptyAdd.addEventListener('click', () => openModal());
  els.workspaceList.appendChild(emptyAdd);
}

function hasPendingStickyNotes(tabs) {
  return (tabs || []).some(t => (t.stickyNote?.tasks || []).some(task => !task.done));
}

function askDeleteConfirmation(message) {
  return new Promise((resolve) => {
    if (!els.confirmOverlay) {
      resolve(true);
      return;
    }
    els.confirmMessage.textContent = message;
    els.confirmOverlay.classList.remove('hidden');

    const cleanup = (result) => {
      els.confirmOverlay.classList.add('hidden');
      els.confirmDeleteBtn.removeEventListener('click', onConfirm);
      els.confirmCancelBtn.removeEventListener('click', onCancel);
      els.confirmCloseBtn.removeEventListener('click', onCancel);
      els.confirmOverlay.removeEventListener('click', onOverlay);
      resolve(result);
    };
    const onConfirm = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onOverlay = (e) => { if (e.target === els.confirmOverlay) onCancel(); };

    els.confirmDeleteBtn.addEventListener('click', onConfirm);
    els.confirmCancelBtn.addEventListener('click', onCancel);
    els.confirmCloseBtn.addEventListener('click', onCancel);
    els.confirmOverlay.addEventListener('click', onOverlay);
  });
}

async function removeWorkspace(wsId) {
  const ws = state.workspaces.find(w => w.id === wsId);
  if (!ws) return;

  if (hasPendingStickyNotes(ws.tabs)) {
    const ok = await askDeleteConfirmation(
      `"${ws.name}" still has incomplete tasks in its sticky notes. Delete anyway?`
    );
    if (!ok) return;
  }

  // Remove any webviews belonging to this workspace's tabs
  for (const tab of ws.tabs) {
    const wv = els.webviewContainer.querySelector(`webview[data-tab-id="${tab.id}"]`);
    if (wv) wv.remove();
  }

  state.workspaces = state.workspaces.filter(w => w.id !== wsId);
  if (state.activeWorkspaceId === wsId) {
    activateWorkspace(state.workspaces[0]);
  }
  persist();
  render();
}

function renderSubtabs() {
  els.subtabBar.innerHTML = '';
  const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
  if (!activeWs) return;

  for (const tab of activeWs.tabs) {
    const el = document.createElement('div');
    el.className = `subtab ${tab.id === state.activeTabId ? 'active' : ''}`;
    el.draggable = true;
    el.dataset.tabId = tab.id;
    el.innerHTML = `
      <span>${escapeHtml(tab.name)}</span>
      <span class="subtab-close" title="Close tab">✕</span>
    `;
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-arc-tab', tab.id);
      e.dataTransfer.effectAllowed = 'move';
    });
    el.addEventListener('dragover', (e) => {
      if (e.dataTransfer.types.includes('application/x-arc-tab')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
      }
    });
    el.addEventListener('drop', (e) => {
      const draggedId = e.dataTransfer.getData('application/x-arc-tab');
      if (!draggedId || draggedId === tab.id) return;
      e.preventDefault();
      e.stopPropagation();
      const fromIdx = activeWs.tabs.findIndex(t => t.id === draggedId);
      const toIdx = activeWs.tabs.findIndex(t => t.id === tab.id);
      if (fromIdx !== -1 && toIdx !== -1) {
        const [moved] = activeWs.tabs.splice(fromIdx, 1);
        activeWs.tabs.splice(toIdx, 0, moved);
        persist();
        renderSubtabs();
      }
    });
    el.addEventListener('click', (e) => {
      if (e.target.classList.contains('subtab-close')) {
        removeTab(activeWs.id, tab.id);
        return;
      }
      activateTab(activeWs, tab.id);
      persist();
      renderSubtabs();
      renderWebviews();
    });
    els.subtabBar.appendChild(el);
  }
}

function renderWebviews() {
  const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
  if (els.torCircuitBtn) {
    els.torCircuitBtn.classList.toggle('hidden', !(activeWs?.ephemeral && activeWs?.torProxyEnabled));
  }
  const hasTabs = activeWs && activeWs.tabs.length > 0;
  els.emptyState.classList.toggle('hidden', Boolean(hasTabs));

  // Hide all existing webviews and settings view
  const existing = els.webviewContainer.querySelectorAll('webview');
  existing.forEach(wv => {
    if (wv.classList.contains('active') && wv.dataset.tabId !== state.activeTabId) {
      wv.executeJavaScript('if (document.fullscreenElement) document.exitFullscreen().catch(() => {});').catch(() => {});
    }
    wv.classList.remove('active');
  });
  els.settingsView.classList.add('hidden');

  if (!hasTabs || !state.activeTabId) {
    renderStickyNote(null);
    return;
  }

  const activeTab = activeWs.tabs.find(t => t.id === state.activeTabId) || activeWs.tabs[0];
  if (activeTab.url === 'arc://settings') {
    renderSecuritySettings();
    renderShortcutsModal();
    renderExtensionsSettings();
    els.settingsView.classList.remove('hidden');
    renderStickyNote(activeTab);
    return;
  }

  let wv = els.webviewContainer.querySelector(`webview[data-tab-id="${activeTab.id}"]`);

  if (!wv) {
    wv = document.createElement('webview');
    wv.dataset.tabId = activeTab.id;
    // Ephemeral workspaces use an in-memory partition (no cookies/history saved on disk)
    const partitionKey = activeWs.partitionId || activeWs.id;
    const partition = activeWs.ephemeral ? `arc-ephemeral-${partitionKey}` : `persist:arc-${partitionKey}`;
    wv.setAttribute('partition', partition);
    if (activeTab.url.startsWith('viewer.html')) {
      wv.setAttribute('preload', 'preload.js');
    }
    wv.setAttribute('src', activeTab.url);
    wv.setAttribute('allowpopups', '');
    attachSelectionMenu(wv);
    attachYouTubeAdSkipper(wv, activeWs);

    // Save navigated URL (including SPA route changes like ChatGPT chats & YouTube videos)
    // Skip ephemeral/Anonymous tabs so private browsing leaves no history on disk.
    if (!activeWs.ephemeral) {
      const saveTabUrl = (navUrl) => {
        if (!navUrl || navUrl.startsWith('about:') || navUrl === activeTab.url) return;
        activeTab.url = navUrl;
        persist();
      };
      wv.addEventListener('did-navigate', (e) => saveTabUrl(e.url));
      wv.addEventListener('did-navigate-in-page', (e) => {
        if (e.isMainFrame) saveTabUrl(e.url);
      });
    }

    els.webviewContainer.appendChild(wv);
  }

  wv.classList.add('active');
  renderStickyNote(activeTab);
}

async function removeTab(wsId, tabId) {
  const ws = state.workspaces.find(w => w.id === wsId);
  if (!ws) return;
  const targetTab = ws.tabs.find(t => t.id === tabId);
  if (!targetTab) return;

  if (hasPendingStickyNotes([targetTab])) {
    const ok = await askDeleteConfirmation(
      `"${targetTab.name}" still has incomplete tasks in its sticky note. Delete anyway?`
    );
    if (!ok) return;
  }

  ws.tabs = ws.tabs.filter(t => t.id !== tabId);

  const wv = els.webviewContainer.querySelector(`webview[data-tab-id="${tabId}"]`);
  if (wv) wv.remove();

  if (ws.activeTabId === tabId) {
    ws.activeTabId = ws.tabs[0]?.id ?? null;
  }
  if (state.activeTabId === tabId) {
    state.activeTabId = ws.activeTabId ?? ws.tabs[0]?.id ?? null;
  }
  persist();
  render();
}

function getActiveWebview() {
  return els.webviewContainer.querySelector('webview.active');
}

// Sidebar toggle
function toggleSidebar() {
  const collapsed = els.sidebar.classList.toggle('collapsed');
  els.expandBtn.classList.toggle('hidden', !collapsed);
}

els.collapseBtn.addEventListener('click', toggleSidebar);
els.expandBtn.addEventListener('click', toggleSidebar);
function formatShortcutEvent(e) {
  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.shiftKey) parts.push('Shift');
  if (e.altKey) parts.push('Alt');
  const key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  if (!['Control', 'Shift', 'Alt', 'Meta'].includes(key)) {
    parts.push(key);
  }
  return parts.join('+');
}

function toggleActiveStickyNote() {
  const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
  const activeTab = activeWs?.tabs.find(t => t.id === state.activeTabId);
  if (!activeTab) return;
  if (!activeTab.stickyNote) {
    activeTab.stickyNote = { visible: true, x: window.innerWidth - 310, y: 70, tasks: [] };
  } else {
    activeTab.stickyNote.visible = !activeTab.stickyNote.visible;
  }
  persist();
  renderStickyNote(activeTab);
}

let lastRunShortcutAt = 0;
let lastRunShortcutAction = '';

function runShortcutAction(action) {
  if (isAppLocked) return;
  const now = Date.now();
  if (action === lastRunShortcutAction && now - lastRunShortcutAt < 100) return;
  lastRunShortcutAction = action;
  lastRunShortcutAt = now;

  if (action === 'lockApp') {
    lockArc({ autoPrompt: true });
    return;
  }
  if (action === 'toggleSidebar') {
    toggleSidebar();
  } else if (action === 'searchScreen') {
    startCircleToSearch();
  } else if (action === 'newWorkspace') {
    openModal();
  } else if (action === 'openSettings') {
    openSignInTab('Settings', 'arc://settings', 'arc://settings');
  } else if (action === 'toggleStickyNote') {
    toggleActiveStickyNote();
  } else if (action === 'toggleAllNotes') {
    toggleAllPendingNotes();
  } else if (action === 'toggleFullscreen') {
    window.arcAPI.toggleAppFullscreen();
  } else if (action === 'nextSubTab' || action === 'prevSubTab') {
    const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
    if (!activeWs || activeWs.tabs.length === 0) return;
    const len = activeWs.tabs.length;
    const idx = activeWs.tabs.findIndex(t => t.id === state.activeTabId);
    const cur = idx === -1 ? 0 : idx;
    const nextIdx = action === 'nextSubTab' ? (cur + 1) % len : (cur - 1 + len) % len;
    activateTab(activeWs, activeWs.tabs[nextIdx].id);
    persist();
    renderSubtabs();
    renderWebviews();
  } else if (action === 'nextTab' || action === 'prevTab') {
    if (state.workspaces.length === 0) return;
    const validGroupIds = new Set(state.groups.map(g => g.id));
    const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
    const activeGroupId = activeWs?.groupId && validGroupIds.has(activeWs.groupId)
      ? activeWs.groupId
      : null;

    const pool = activeGroupId
      ? state.workspaces.filter(w => w.groupId === activeGroupId)
      : state.workspaces.filter(w => !w.groupId || !validGroupIds.has(w.groupId));
    if (pool.length === 0) return;

    const idx = pool.findIndex(w => w.id === state.activeWorkspaceId);
    const cur = idx === -1 ? 0 : idx;
    const nextIdx = action === 'nextTab'
      ? (cur + 1) % pool.length
      : (cur - 1 + pool.length) % pool.length;

    const nextWs = pool[nextIdx];
    if (nextWs.groupId) {
      const grp = state.groups.find(g => g.id === nextWs.groupId);
      if (grp) grp.collapsed = false;
    }
    activateWorkspace(nextWs);
    persist();
    render();
  } else if (action === 'nextGroup' || action === 'prevGroup') {
    if (state.workspaces.length === 0) return;
    const validGroupIds = new Set(state.groups.map(g => g.id));
    const buckets = [];
    for (const grp of state.groups) {
      const tabs = state.workspaces.filter(w => w.groupId === grp.id);
      if (tabs.length > 0) buckets.push({ id: grp.id, group: grp, tabs });
    }
    const ungrouped = state.workspaces.filter(w => !w.groupId || !validGroupIds.has(w.groupId));
    if (ungrouped.length > 0) {
      buckets.push({ id: '__ungrouped__', group: null, tabs: ungrouped });
    }
    if (buckets.length === 0) return;

    const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
    const curBucketKey = activeWs?.groupId && validGroupIds.has(activeWs.groupId)
      ? activeWs.groupId
      : '__ungrouped__';
    const curIdx = buckets.findIndex(b => b.id === curBucketKey);
    const cur = curIdx === -1 ? 0 : curIdx;
    const nextIdx = action === 'nextGroup'
      ? (cur + 1) % buckets.length
      : (cur - 1 + buckets.length) % buckets.length;

    const target = buckets[nextIdx];
    if (target.group) target.group.collapsed = false;
    const nextWs = (target.group?.lastActiveWsId && target.tabs.find(w => w.id === target.group.lastActiveWsId))
      || target.tabs[0];
    activateWorkspace(nextWs);
    persist();
    render();
  }
}

window.arcAPI.onShortcutTriggered((action) => {
  runShortcutAction(action);
});

window.arcAPI.onWebviewFullscreen((active) => {
  document.body.classList.toggle('app-fullscreen', Boolean(active));
  // Force Chromium <webview> to recalculate its hit-test & input bounds after layout change
  const wv = getActiveWebview();
  if (wv) {
    wv.style.height = 'calc(100% - 1px)';
    requestAnimationFrame(() => {
      wv.style.height = '';
      if (active) {
        try { wv.focus(); } catch {}
      }
    });
  }
  if (!active) {
    syncShortcutsPausedState();
  }
});

function syncShortcutsPausedState() {
  const tag = document.activeElement?.tagName;
  const isInput = tag === 'INPUT' || tag === 'TEXTAREA';
  window.arcAPI.setShortcutsPaused(isAppLocked || isInput);
}

document.addEventListener('focusin', syncShortcutsPausedState);

document.addEventListener('focusout', () => {
  setTimeout(syncShortcutsPausedState, 0);
});

document.addEventListener('keydown', (e) => {
  if (isAppLocked) return;
  const tag = document.activeElement?.tagName;
  const isTyping = tag === 'INPUT' || tag === 'TEXTAREA';
  if (isTyping) return;

  const combo = formatShortcutEvent(e);
  const matched = Object.entries(state.shortcuts).find(([, v]) => v === combo);
  if (matched) {
    e.preventDefault();
    runShortcutAction(matched[0]);
  }
});

// Resizable left panel
const sidebarResizer = document.getElementById('sidebar-resizer');
let isResizingSidebar = false;

sidebarResizer.addEventListener('mousedown', (e) => {
  isResizingSidebar = true;
  sidebarResizer.classList.add('resizing');
  document.body.style.cursor = 'col-resize';
  e.preventDefault();
});

window.addEventListener('mousemove', (e) => {
  if (!isResizingSidebar) return;
  const newWidth = Math.max(160, Math.min(440, e.clientX));
  els.sidebar.style.width = `${newWidth}px`;
  els.sidebar.style.minWidth = `${newWidth}px`;
});

window.addEventListener('mouseup', () => {
  if (!isResizingSidebar) return;
  isResizingSidebar = false;
  sidebarResizer.classList.remove('resizing');
  document.body.style.cursor = '';
  const width = Math.round(els.sidebar.getBoundingClientRect().width);
  if (width >= 160) {
    state.sidebarWidth = width;
    persist();
  }
});

// Flush all open non-private webview URLs, sticky notes, and active tab state synchronously right before Arc closes
window.addEventListener('beforeunload', () => {
  const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
  const activeTab = activeWs?.tabs.find(t => t.id === state.activeTabId);
  const draftInput = document.querySelector('.sticky-paper-content > .sticky-add-input');
  if (activeTab?.stickyNote && draftInput && draftInput.value.trim()) {
    activeTab.stickyNote.tasks = activeTab.stickyNote.tasks || [];
    activeTab.stickyNote.tasks.push({
      id: `st-${Date.now()}`,
      text: draftInput.value.trim(),
      done: false,
      important: false
    });
  }
  for (const ws of state.workspaces) {
    if (ws.ephemeral) continue;
    for (const tab of ws.tabs) {
      const wv = els.webviewContainer.querySelector(`webview[data-tab-id="${tab.id}"]`);
      if (wv && typeof wv.getURL === 'function') {
        try {
          const currentUrl = wv.getURL();
          if (currentUrl && !currentUrl.startsWith('about:')) {
            tab.url = currentUrl;
          }
        } catch {}
      }
    }
  }
  window.arcAPI.saveConfigSync({
    workspaces: state.workspaces,
    activeWorkspaceId: state.activeWorkspaceId,
    activeTabId: state.activeTabId,
    sidebarWidth: state.sidebarWidth,
    shortcuts: state.shortcuts
  });
});

// Navigation controls
els.backBtn.addEventListener('click', () => {
  const wv = getActiveWebview();
  if (wv && wv.canGoBack()) wv.goBack();
});
els.forwardBtn.addEventListener('click', () => {
  const wv = getActiveWebview();
  if (wv && wv.canGoForward()) wv.goForward();
});
els.reloadBtn.addEventListener('click', () => {
  const wv = getActiveWebview();
  if (wv) wv.reload();
});

function openSignInTab(name, urlMatch, url) {
  const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
  if (!activeWs) return;

  const existing = activeWs.tabs.find(t => t.url.includes(urlMatch));
  if (existing) {
    activateTab(activeWs, existing.id);
  } else {
    const newTab = {
      id: `tab-${Date.now()}`,
      name,
      url
    };
    activeWs.tabs.push(newTab);
    activateTab(activeWs, newTab.id);
  }
  persist();
  render();
}

els.torCircuitBtn.addEventListener('click', async () => {
  const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
  if (!activeWs || !activeWs.ephemeral) return;
  const partition = `arc-ephemeral-${activeWs.partitionId || activeWs.id}`;
  els.torCircuitBtn.textContent = '🔄 Shuffling...';
  const res = await window.arcAPI.newTorCircuit(partition);
  if (res?.ok && res.circuit?.length) {
    const hops = res.circuit.map(h => `${h.country || '??'} (${h.role})`).join(' → ');
    els.torCircuitBtn.title = `Active Tor Circuit: ${hops}`;
  }
  els.torCircuitBtn.textContent = '🔄 New Circuit';
  const wv = getActiveWebview();
  if (wv) wv.reload();
});

els.stickyBtn.addEventListener('click', toggleActiveStickyNote);

els.lensBtn.addEventListener('click', () => {
  startCircleToSearch();
});

// Modal handling
function openModal(groupId = null) {
  pendingModalGroupId = typeof groupId === 'string' ? groupId : null;
  populateProfileSelect();
  syncShortcutUI();
  els.modalOverlay.classList.remove('hidden');
}

function closeModal() {
  pendingModalGroupId = null;
  els.modalOverlay.classList.add('hidden');
}

els.emptyAddBtn.addEventListener('click', () => openModal());
els.modalCloseBtn.addEventListener('click', closeModal);
els.modalOverlay.addEventListener('click', (e) => {
  if (e.target === els.modalOverlay) closeModal();
});

// Settings modal (shortcut customizer)
const SHORTCUT_LABELS = {
  toggleSidebar: 'Toggle Sidebar',
  newWorkspace: 'New Tab / Profile',
  searchScreen: 'Search Screen (Lens)',
  openSettings: 'Open Settings',
  toggleStickyNote: 'Toggle Sticky Note',
  toggleAllNotes: 'All Pending Notes',
  toggleFullscreen: 'Toggle Full Screen',
  nextTab: 'Next Tab (In Group)',
  prevTab: 'Previous Tab (In Group)',
  nextSubTab: 'Next Sub-Tab',
  prevSubTab: 'Previous Sub-Tab',
  nextGroup: 'Next Group',
  prevGroup: 'Previous Group',
  lockApp: 'Lock Arc (Fingerprint)'
};

function syncSecurityUI() {
  const enabled = Boolean(state.fingerprintLock);
  if (els.lockBtn) {
    els.lockBtn.classList.toggle('hidden', !enabled);
    els.lockBtn.title = `Lock Arc (${state.shortcuts.lockApp})`;
  }
  if (els.lockNowBtn) {
    els.lockNowBtn.classList.toggle('hidden', !enabled);
  }
  if (els.fingerprintLockToggle) {
    els.fingerprintLockToggle.checked = enabled;
  }
}

function renderSecuritySettings() {
  syncSecurityUI();
}

function formatHelloFailure(res) {
  if (!res) return 'Verification failed.';
  if (res.availability && res.availability !== 'Available') {
    if (res.availability === 'DeviceNotPresent') return 'No fingerprint / Windows Hello device detected.';
    if (res.availability === 'NotConfiguredForUser') return 'Set up Windows Hello Fingerprint in Windows Settings first.';
    return `Windows Hello unavailable (${res.availability}).`;
  }
  if (res.result === 'Canceled') return 'Verification canceled. Click Unlock to try again.';
  if (res.result === 'RetriesExhausted') return 'Too many attempts. Try again.';
  return res.error || `Verification failed (${res.result || 'Unknown'}).`;
}

async function attemptFingerprintUnlock() {
  if (unlockInFlight) return false;
  unlockInFlight = true;
  if (els.unlockFingerprintBtn) els.unlockFingerprintBtn.disabled = true;
  if (els.lockStatusText) els.lockStatusText.textContent = 'Waiting for Windows Hello Fingerprint...';
  try {
    const res = await window.arcAPI.verifyFingerprint('Unlock Arc Workspace');
    if (res?.ok) {
      isAppLocked = false;
      if (els.lockOverlay) els.lockOverlay.classList.add('hidden');
      syncShortcutsPausedState();
      if (pendingStartupUnlockResolve) {
        const resolveFn = pendingStartupUnlockResolve;
        pendingStartupUnlockResolve = null;
        resolveFn();
      }
      return true;
    }
    if (els.lockStatusText) els.lockStatusText.textContent = formatHelloFailure(res);
    return false;
  } catch (err) {
    if (els.lockStatusText) els.lockStatusText.textContent = err?.message || 'Fingerprint check failed.';
    return false;
  } finally {
    unlockInFlight = false;
    if (els.unlockFingerprintBtn) els.unlockFingerprintBtn.disabled = false;
  }
}

function lockArc({ autoPrompt = true } = {}) {
  isAppLocked = true;
  if (els.lockStatusText) {
    els.lockStatusText.textContent = 'Verify with Windows Hello Fingerprint to continue.';
  }
  if (els.lockOverlay) els.lockOverlay.classList.remove('hidden');
  syncShortcutsPausedState();
  if (autoPrompt) {
    attemptFingerprintUnlock();
  }
}

function requireFingerprintUnlockOnStartup() {
  return new Promise((resolve) => {
    pendingStartupUnlockResolve = resolve;
    isAppLocked = true;
    if (els.lockStatusText) {
      els.lockStatusText.textContent = 'Verify with Windows Hello Fingerprint to unlock Arc.';
    }
    if (els.lockOverlay) els.lockOverlay.classList.remove('hidden');
    syncShortcutsPausedState();
    attemptFingerprintUnlock();
  });
}

if (els.unlockFingerprintBtn) {
  els.unlockFingerprintBtn.addEventListener('click', () => {
    if (isAppLocked) attemptFingerprintUnlock();
  });
}

if (els.lockBtn) {
  els.lockBtn.addEventListener('click', () => lockArc({ autoPrompt: true }));
}

if (els.lockNowBtn) {
  els.lockNowBtn.addEventListener('click', () => lockArc({ autoPrompt: true }));
}

if (els.fingerprintLockToggle) {
  els.fingerprintLockToggle.addEventListener('change', async () => {
    const wantEnable = els.fingerprintLockToggle.checked;
    els.fingerprintLockToggle.disabled = true;
    if (els.securityStatusMsg) {
      els.securityStatusMsg.textContent = 'Waiting for Windows Hello verification...';
    }
    const res = await window.arcAPI.verifyFingerprint(
      wantEnable ? 'Enable Fingerprint Lock for Arc' : 'Disable Fingerprint Lock for Arc'
    );
    els.fingerprintLockToggle.disabled = false;

    if (res?.ok) {
      state.fingerprintLock = wantEnable;
      syncSecurityUI();
      await persistNow();
      if (els.securityStatusMsg) {
        els.securityStatusMsg.textContent = wantEnable
          ? 'Fingerprint Lock is enabled. Arc will lock on launch.'
          : 'Fingerprint Lock disabled.';
      }
    } else {
      state.fingerprintLock = !wantEnable;
      els.fingerprintLockToggle.checked = state.fingerprintLock;
      syncSecurityUI();
      if (els.securityStatusMsg) {
        els.securityStatusMsg.textContent = formatHelloFailure(res);
      }
    }
  });
}

function syncShortcutUI() {
  if (els.sidebarShortcutPill) {
    els.sidebarShortcutPill.textContent = state.shortcuts.toggleSidebar;
  }
  if (els.collapseBtn) {
    els.collapseBtn.title = `Collapse Sidebar (${state.shortcuts.toggleSidebar})`;
  }
  if (els.expandBtn) {
    els.expandBtn.title = `Expand Sidebar (${state.shortcuts.toggleSidebar})`;
  }
  if (els.lensBtn) {
    els.lensBtn.title = `Circle to Search (${state.shortcuts.searchScreen})`;
  }
  if (els.settingsBtn) {
    els.settingsBtn.title = `Settings (${state.shortcuts.openSettings})`;
  }
  if (els.stickyBtn) {
    els.stickyBtn.title = `Toggle Sticky Note (${state.shortcuts.toggleStickyNote})`;
  }
  if (els.lockBtn) {
    els.lockBtn.title = `Lock Arc (${state.shortcuts.lockApp})`;
  }
}

function renderShortcutsModal() {
  els.shortcutsList.innerHTML = '';
  for (const [key, label] of Object.entries(SHORTCUT_LABELS)) {
    const row = document.createElement('div');
    row.className = 'shortcut-row';
    const span = document.createElement('span');
    span.textContent = label;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'shortcut-input';
    input.readOnly = true;
    input.value = state.shortcuts[key] || '';
    input.title = 'Click and press a key combination';
    input.addEventListener('keydown', (e) => {
      e.preventDefault();
      if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
      const combo = formatShortcutEvent(e);
      if (combo) {
        state.shortcuts[key] = combo;
        input.value = combo;
        syncShortcutUI();
        persist();
      }
    });
    row.appendChild(span);
    row.appendChild(input);
    els.shortcutsList.appendChild(row);
  }
}

els.settingsBtn.addEventListener('click', () => {
  openSignInTab('Settings', 'arc://settings', 'arc://settings');
});

async function renderExtensionsSettings() {
  if (!els.extensionsList) return;
  const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
  if (!activeWs) return;

  if (els.extWsLabel) els.extWsLabel.textContent = activeWs.name;
  if (activeWs.ephemeral) {
    const partitionKey = activeWs.partitionId || activeWs.id;
    const partition = `arc-ephemeral-${partitionKey}`;
    els.extensionsList.innerHTML = '';

    const proxyRow = document.createElement('div');
    proxyRow.className = 'shortcut-row';
    const proxyLabel = document.createElement('span');
    proxyLabel.textContent = 'Route via Tor / SOCKS5 Proxy';
    const proxyToggle = document.createElement('input');
    proxyToggle.type = 'checkbox';
    proxyToggle.className = 'ext-toggle';
    proxyToggle.checked = Boolean(activeWs.torProxyEnabled);
    proxyRow.appendChild(proxyLabel);
    proxyRow.appendChild(proxyToggle);

    const ruleRow = document.createElement('div');
    ruleRow.className = 'shortcut-row';
    const ruleLabel = document.createElement('span');
    ruleLabel.textContent = 'Proxy Address (auto 9050/9150 if empty)';
    const ruleInput = document.createElement('input');
    ruleInput.type = 'text';
    ruleInput.className = 'shortcut-input';
    ruleInput.style.width = '200px';
    ruleInput.placeholder = 'socks5://127.0.0.1:9050';
    ruleInput.value = activeWs.torProxyRule || '';
    ruleRow.appendChild(ruleLabel);
    ruleRow.appendChild(ruleInput);

    const statusRow = document.createElement('div');
    statusRow.className = 'settings-note';
    statusRow.style.marginTop = '4px';
    statusRow.textContent = activeWs.torProxyEnabled
      ? `Tor proxy enabled (${activeWs.torProxyRule || 'auto 127.0.0.1:9050/9150'}).`
      : 'Start Tor Expert Bundle / Tor Browser in background, then toggle on.';

    const circuitBox = document.createElement('div');
    circuitBox.className = 'shortcuts-list';
    circuitBox.style.marginTop = '10px';

    const renderCircuitList = async () => {
      if (!activeWs.torProxyEnabled) {
        circuitBox.innerHTML = '';
        return;
      }
      const res = await window.arcAPI.getTorCircuit();
      const hops = res?.circuit || [];
      if (hops.length === 0) {
        circuitBox.innerHTML = '<div class="settings-note">Circuit info will appear once Tor builds a circuit.</div>';
        return;
      }
      circuitBox.innerHTML = '';
      for (const hop of hops) {
        const row = document.createElement('div');
        row.className = 'shortcut-row';
        row.innerHTML = `<span><strong>${escapeHtml(hop.country || '??')}</strong> (${escapeHtml(hop.role)}) — ${escapeHtml(hop.name)}</span><span class="shortcut-pill">${escapeHtml(hop.ip || '')}</span>`;
        circuitBox.appendChild(row);
      }
    };

    const shuffleBtn = document.createElement('button');
    shuffleBtn.className = 'secondary-btn';
    shuffleBtn.textContent = '🔄 Shuffle Tor Circuit';
    shuffleBtn.style.marginTop = '8px';
    shuffleBtn.style.alignSelf = 'flex-start';
    shuffleBtn.addEventListener('click', async () => {
      shuffleBtn.textContent = 'Shuffling...';
      await window.arcAPI.newTorCircuit(partition);
      shuffleBtn.textContent = '🔄 Shuffle Tor Circuit';
      renderCircuitList();
    });

    const applyProxy = async () => {
      activeWs.torProxyRule = ruleInput.value.trim();
      if (proxyToggle.checked) {
        statusRow.style.color = '';
        statusRow.textContent = 'Starting Tor in background (bootstrapping)...';
      }
      const res = await window.arcAPI.setAnonymousProxy({
        partition,
        enabled: proxyToggle.checked,
        proxyRule: activeWs.torProxyRule
      });
      if (proxyToggle.checked && !res?.ok) {
        proxyToggle.checked = false;
        activeWs.torProxyEnabled = false;
        statusRow.textContent = res?.error || 'Could not connect to Tor proxy.';
        statusRow.style.color = '#ef4444';
      } else {
        activeWs.torProxyEnabled = proxyToggle.checked;
        statusRow.style.color = '';
        statusRow.textContent = proxyToggle.checked
          ? `Connected via ${res.rule}`
          : 'Proxy disabled (direct connection).';
      }
      persist();
      if (els.torCircuitBtn) {
        els.torCircuitBtn.classList.toggle('hidden', !activeWs.torProxyEnabled);
      }
      renderCircuitList();
    };

    proxyToggle.addEventListener('change', applyProxy);
    ruleInput.addEventListener('change', () => {
      activeWs.torProxyRule = ruleInput.value.trim();
      persist();
      if (proxyToggle.checked) applyProxy();
    });

    els.extensionsList.appendChild(proxyRow);
    els.extensionsList.appendChild(ruleRow);
    els.extensionsList.appendChild(statusRow);
    els.extensionsList.appendChild(shuffleBtn);
    els.extensionsList.appendChild(circuitBox);
    renderCircuitList();
    return;
  }

  const partitionKey = activeWs.partitionId || activeWs.id;
  let profileId = activeWs.chromeProfileId || null;
  if (!profileId && state.chromeProfiles.length > 0) {
    const matched = state.chromeProfiles.find(
      p => `chrome-${p.id.replace(/\s+/g, '-').toLowerCase()}` === partitionKey
    );
    if (matched) profileId = matched.id;
  }

  els.extensionsList.innerHTML = '<div class="shortcut-row"><span>Scanning Chrome extensions...</span></div>';
  const exts = await window.arcAPI.getChromeExtensions(profileId);
  els.extensionsList.innerHTML = '';

  // Built-in AdBlocker row (works reliably across restarts & YouTube)
  const adRow = document.createElement('div');
  adRow.className = 'shortcut-row';
  const adLabel = document.createElement('span');
  adLabel.textContent = 'Built-in AdBlocker (YouTube & Web)';
  const adToggle = document.createElement('input');
  adToggle.type = 'checkbox';
  adToggle.className = 'ext-toggle';
  adToggle.checked = Boolean(activeWs.builtInAdBlock);
  adToggle.addEventListener('change', async () => {
    const enabled = adToggle.checked;
    for (const ws of state.workspaces) {
      if ((ws.partitionId || ws.id) === partitionKey && !ws.ephemeral) {
        ws.builtInAdBlock = enabled;
      }
    }
    await window.arcAPI.setWorkspaceAdBlock({
      partition: `persist:arc-${partitionKey}`,
      enabled
    });
    persist();
    // Apply immediately to open webviews in this workspace partition
    for (const ws of state.workspaces) {
      if ((ws.partitionId || ws.id) !== partitionKey || ws.ephemeral) continue;
      for (const tab of ws.tabs) {
        const wv = els.webviewContainer.querySelector(`webview[data-tab-id="${tab.id}"]`);
        if (wv) {
          if (enabled) injectAdBlockerIntoWebview(wv);
          else wv.reload();
        }
      }
    }
  });
  adRow.appendChild(adLabel);
  adRow.appendChild(adToggle);
  els.extensionsList.appendChild(adRow);

  if (exts.length === 0) {
    return;
  }

  activeWs.enabledExtensions = activeWs.enabledExtensions || [];

  for (const ext of exts) {
    const row = document.createElement('div');
    row.className = 'shortcut-row';
    const label = document.createElement('span');
    label.textContent = `${ext.name} (v${ext.version})`;

    const rightControls = document.createElement('div');
    rightControls.style.display = 'flex';
    rightControls.style.alignItems = 'center';
    rightControls.style.gap = '10px';

    if (ext.popup) {
      const popupBtn = document.createElement('button');
      popupBtn.className = 'signin-btn';
      popupBtn.textContent = 'Open UI';
      popupBtn.addEventListener('click', async () => {
        if (!activeWs.enabledExtensions.includes(ext.path)) {
          activeWs.enabledExtensions.push(ext.path);
          syncExtensionsAcrossPartition(partitionKey, activeWs.enabledExtensions);
          persist();
          toggle.checked = true;
        }
        await window.arcAPI.openExtensionPopup({ partition: `persist:arc-${partitionKey}`, extPath: ext.path });
      });
      rightControls.appendChild(popupBtn);
    }

    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.className = 'ext-toggle';
    toggle.checked = activeWs.enabledExtensions.includes(ext.path);
    toggle.addEventListener('change', async () => {
      if (toggle.checked) {
        if (!activeWs.enabledExtensions.includes(ext.path)) {
          activeWs.enabledExtensions.push(ext.path);
        }
        const res = await window.arcAPI.loadWorkspaceExtensions({
          partition: `persist:arc-${partitionKey}`,
          paths: [ext.path]
        });
        if (res?.errors?.length) {
          label.textContent = `${ext.name} — Error: ${res.errors[0].error}`;
        }
      } else {
        activeWs.enabledExtensions = activeWs.enabledExtensions.filter(p => p !== ext.path);
        await window.arcAPI.unloadWorkspaceExtension({
          partition: `persist:arc-${partitionKey}`,
          extId: ext.id
        });
      }
      syncExtensionsAcrossPartition(partitionKey, activeWs.enabledExtensions);
      persist();
    });
    rightControls.appendChild(toggle);
    row.appendChild(label);
    row.appendChild(rightControls);
    els.extensionsList.appendChild(row);
  }
}

function syncExtensionsAcrossPartition(partitionKey, enabledPaths) {
  for (const ws of state.workspaces) {
    if ((ws.partitionId || ws.id) === partitionKey && !ws.ephemeral) {
      ws.enabledExtensions = [...enabledPaths];
    }
  }
}

els.shortcutsResetBtn.addEventListener('click', () => {
  state.shortcuts = { ...DEFAULT_SHORTCUTS };
  syncShortcutUI();
  persist();
  renderShortcutsModal();
});

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Drag & drop external URLs / links / files:
// - Left panel (#sidebar / #drop-zone): opens in a new "Default" workspace
// - Right panel (#main-area): opens as a new sub-tab in the current active workspace
const mainArea = document.getElementById('main-area');
const dropZone = document.getElementById('drop-zone');

async function extractDroppedTabs(e) {
  const tabs = [];
  if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
    // Snapshot files & paths synchronously before any await clears dataTransfer
    const fileItems = Array.from(e.dataTransfer.files).map(file => ({
      name: file.name,
      filePath: file.path || window.arcAPI.getPathForFile(file)
    }));

    for (const { name, filePath } of fileItems) {
      if (!filePath) continue;
      const lower = filePath.toLowerCase();
      let targetUrl = 'file:///' + filePath.replace(/\\/g, '/');
      if (lower.endsWith('.pptx') || lower.endsWith('.ppt') || lower.endsWith('.docx') || lower.endsWith('.doc')) {
        if (els.sidebarLoader && els.sidebarLoaderText) {
          els.sidebarLoaderText.textContent = `Converting ${name}...`;
          els.sidebarLoader.classList.remove('hidden');
        }
        try {
          const res = await window.arcAPI.convertOfficeToPdf(filePath);
          if (res?.ok && res.url) {
            targetUrl = res.url;
          }
        } finally {
          if (els.sidebarLoader) {
            els.sidebarLoader.classList.add('hidden');
          }
        }
      }
      tabs.push({ id: `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, name, url: targetUrl });
    }
    return tabs;
  }

  const rawUri = e.dataTransfer.getData('text/uri-list') || '';
  const rawText = e.dataTransfer.getData('text/plain') || '';
  const rawHtml = e.dataTransfer.getData('text/html') || '';

  let url = (rawUri + '\n' + rawText)
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(l => /^(https?|file):\/\//i.test(l));

  if (!url && rawHtml) {
    const match = rawHtml.match(/href=["']((?:https?|file):\/\/[^"']+)["']/i);
    if (match) url = match[1];
  }

  if (url) {
    let tabName = 'New Tab';
    try {
      tabName = new URL(url).hostname.replace(/^www\./, '') || url.split('/').pop() || 'New Tab';
    } catch {}
    tabs.push({ id: `tab-${Date.now()}`, name: tabName, url });
  }
  return tabs;
}

async function handleDrop(e, createNewWorkspace) {
  mainArea.classList.remove('drop-active');
  els.workspaceList.classList.remove('drop-active');
  dropZone.classList.remove('drop-active');
  document.body.classList.remove('dragging-external');
  const types = e.dataTransfer?.types || [];
  if (types.includes('application/x-arc-tab') || types.includes('application/x-arc-workspace') || types.includes('application/x-arc-group')) return;

  e.preventDefault();
  e.stopPropagation();
  const droppedTabs = await extractDroppedTabs(e);
  if (droppedTabs.length === 0) return;

  let targetWs;
  if (createNewWorkspace) {
    targetWs = { id: `ws-${Date.now()}`, name: 'Default', email: '', tabs: [] };
    state.workspaces.push(targetWs);
    state.activeWorkspaceId = targetWs.id;
  } else {
    targetWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
    if (!targetWs) {
      targetWs = { id: `ws-${Date.now()}`, name: 'Default', email: '', tabs: [] };
      state.workspaces.push(targetWs);
      state.activeWorkspaceId = targetWs.id;
    }
  }

  for (const t of droppedTabs) {
    targetWs.tabs.push(t);
    activateTab(targetWs, t.id);
  }
  persist();
  render();
}

window.addEventListener('dragenter', (e) => {
  const types = e.dataTransfer?.types || [];
  // Let webview handle file uploads directly when dragging files over it;
  // only disable webview pointer-events for URL/link drops.
  if (!types.includes('application/x-arc-tab') && !types.includes('application/x-arc-workspace') && !types.includes('application/x-arc-group') && !types.includes('Files')) {
    document.body.classList.add('dragging-external');
  }
});

window.addEventListener('dragend', () => {
  document.body.classList.remove('dragging-external');
  mainArea.classList.remove('drop-active');
  els.workspaceList.classList.remove('drop-active');
  dropZone.classList.remove('drop-active');
});

[
  { el: els.workspaceList, newWs: true },
  { el: dropZone, newWs: true },
  { el: mainArea, newWs: false }
].forEach(({ el, newWs }) => {
  el.addEventListener('dragover', (e) => {
    const types = e.dataTransfer?.types || [];
    if (types.includes('application/x-arc-tab') || types.includes('application/x-arc-workspace') || types.includes('application/x-arc-group')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    el.classList.add('drop-active');
  });

  el.addEventListener('dragleave', (e) => {
    if (!el.contains(e.relatedTarget)) {
      el.classList.remove('drop-active');
    }
  });

  el.addEventListener('drop', (e) => handleDrop(e, newWs));
});

function startCircleToSearch() {
  const existing = document.querySelector('.lens-overlay');
  if (existing) {
    if (existing._cleanup) existing._cleanup();
    else existing.remove();
    return;
  }

  const overlay = document.createElement('div');
  overlay.className = 'lens-overlay';
  const hint = document.createElement('div');
  hint.className = 'lens-hint';
  hint.textContent = 'Drag to search on Lens (Press any key to cancel)';
  overlay.appendChild(hint);

  const box = document.createElement('div');
  box.className = 'lens-selection hidden';
  overlay.appendChild(box);
  document.body.appendChild(overlay);

  let startX = 0;
  let startY = 0;
  let dragging = false;

  const cleanup = () => {
    window.removeEventListener('keydown', onAnyKey, true);
    overlay.remove();
  };
  overlay._cleanup = cleanup;

  const onAnyKey = (ev) => {
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(ev.key)) return;
    ev.preventDefault();
    ev.stopPropagation();
    cleanup();
  };
  setTimeout(() => {
    if (document.body.contains(overlay)) {
      window.addEventListener('keydown', onAnyKey, true);
    }
  }, 150);

  overlay.addEventListener('mousedown', (e) => {
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    box.classList.remove('hidden');
    box.style.left = `${startX}px`;
    box.style.top = `${startY}px`;
    box.style.width = '0px';
    box.style.height = '0px';
  });

  overlay.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const x = Math.min(startX, e.clientX);
    const y = Math.min(startY, e.clientY);
    const w = Math.abs(e.clientX - startX);
    const h = Math.abs(e.clientY - startY);
    box.style.left = `${x}px`;
    box.style.top = `${y}px`;
    box.style.width = `${w}px`;
    box.style.height = `${h}px`;
  });

  overlay.addEventListener('mouseup', async (e) => {
    if (!dragging) return;
    dragging = false;
    const rect = {
      x: Math.round(Math.min(startX, e.clientX)),
      y: Math.round(Math.min(startY, e.clientY)),
      width: Math.round(Math.abs(e.clientX - startX)),
      height: Math.round(Math.abs(e.clientY - startY))
    };
    cleanup();

    if (rect.width < 10 || rect.height < 10) return;

    await window.arcAPI.captureRegion(rect);
    openSignInTab('Google Lens', 'lens.google.com', 'https://lens.google.com/');

    // Auto-paste the captured image into Google Lens once loaded
    setTimeout(() => {
      const wv = getActiveWebview();
      if (!wv) return;
      const doPaste = () => {
        try { wv.focus(); wv.paste(); } catch {}
      };
      if (wv.isLoading()) {
        wv.addEventListener('did-finish-load', () => setTimeout(doPaste, 400), { once: true });
      } else {
        setTimeout(doPaste, 250);
      }
    }, 100);
  });
}

function injectAdBlockerIntoWebview(wv) {
  // Keep ad bait elements non-zero/non-display:none so anti-adblock height/style detectors pass,
  // while hiding them off-screen and collapsing nested ad iframes.
  wv.insertCSS(`
    ins.adsbygoogle,
    .adsbygoogle {
      opacity: 0 !important;
      pointer-events: none !important;
      position: fixed !important;
      left: -9999px !important;
      top: -9999px !important;
      width: 1px !important;
      height: 1px !important;
      overflow: hidden !important;
    }
    ins.adsbygoogle iframe,
    .adsbygoogle iframe,
    [id^="google_ads_"],
    [id^="div-gpt-ad"],
    [data-ad-slot],
    [data-google-query-id],
    iframe[src*="doubleclick.net"],
    iframe[src*="googlesyndication.com"],
    iframe[src*="googleadservices.com"],
    iframe[src*="adsterra"],
    iframe[src*="propeller"],
    iframe[src*="monetag"],
    iframe[src*="hilltopads"],
    iframe[src*="exoclick"],
    iframe[src*="admaven"],
    ytd-ad-slot-renderer,
    ytd-in-feed-ad-layout-renderer,
    #masthead-ad,
    .ytp-ad-overlay-container,
    ytd-player-legacy-desktop-watch-ads-renderer {
      display: none !important;
      visibility: hidden !important;
      height: 0 !important;
      min-height: 0 !important;
    }
  `).catch(() => {});

  const url = wv.getURL() || '';
  if (url && /^https?:/i.test(url)) {
    window.arcAPI.getAdBlockCosmetics(url).then((cos) => {
      if (cos?.styles) {
        wv.insertCSS(cos.styles).catch(() => {});
      }
      if (Array.isArray(cos?.scripts)) {
        for (const s of cos.scripts) {
          wv.executeJavaScript(s).catch(() => {});
        }
      }
    }).catch(() => {});
  }

  // Block in-page push prompts, popunder traps, floating scam/promo cards, and anti-adblock modals
  wv.executeJavaScript(`
    (() => {
      if (!window.__arcPopupGuard) {
        window.__arcPopupGuard = true;
        try {
          if (window.Notification) {
            window.Notification.requestPermission = () => Promise.resolve('denied');
          }
        } catch {}
        try {
          const origOpen = window.open;
          window.open = function(targetUrl, ...rest) {
            const u = String(targetUrl || '').toLowerCase();
            if (!u || u === 'about:blank' || /popunder|adclick|doubleclick|monetag|propeller|hilltop|adsterra|clickadu|tsyndicate|realsrv/.test(u)) {
              return null;
            }
            return origOpen.call(this, targetUrl, ...rest);
          };
        } catch {}

        const AD_TEXT_RE = /\\b(free vpn|download now and browse privately|your (pc|computer|device|system) is|allow notifications|click allow to|update your browser|flash player is out|sponsored ad)\\b/i;
        const ANTI_ADBLOCK_RE = /(\\bad\\s*blocker?\\b.*\\b(detected|disable|turn off|pause|whitelist|support us)\\b|\\b(disable|turn off|pause|whitelist)\\b.*\\bad\\s*blocker?\\b|\\busing an ad\\s*blocker\\b|\\badblock detected\\b)/i;
        const AD_SRC_RE = /(doubleclick|googlesyndication|adservice|adsterra|propeller|monetag|hilltop|admaven|richpush|richads|evadav|galaksion|clickadu|exoclick|tsyndicate|realsrv|trafficstars|popads|popcash|a-ads|inpagepush|popunder)/i;

        const cleanPopups = () => {
          const vw = window.innerWidth || 1200;
          const vh = window.innerHeight || 800;

          document.querySelectorAll('iframe').forEach((f) => {
            const src = f.getAttribute('src') || '';
            if (AD_SRC_RE.test(src)) {
              f.remove();
              return;
            }
            const st = getComputedStyle(f);
            if (st.position === 'fixed') {
              const r = f.getBoundingClientRect();
              const z = parseInt(st.zIndex, 10) || 0;
              if (z >= 999 && r.width > 0 && r.height > 0 && r.width <= 460 && r.height <= 360) {
                f.style.setProperty('display', 'none', 'important');
              }
            }
          });

          const candidates = document.querySelectorAll('body > *, html > *');
          candidates.forEach((el) => {
            if (!el || el.nodeType !== 1) return;
            const tag = el.tagName;
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK' || tag === 'BODY' || tag === 'HEAD') return;
            const st = getComputedStyle(el);
            if (st.position !== 'fixed') return;
            const z = parseInt(st.zIndex, 10) || 0;
            if (z < 50) return;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return;

            const txt = ((el.textContent || '') + ' ' + (el.shadowRoot ? el.shadowRoot.textContent || '' : '')).trim();
            if (ANTI_ADBLOCK_RE.test(txt)) {
              el.style.setProperty('display', 'none', 'important');
              if (document.body && getComputedStyle(document.body).overflow === 'hidden') {
                document.body.style.setProperty('overflow', 'auto', 'important');
              }
              if (document.documentElement && getComputedStyle(document.documentElement).overflow === 'hidden') {
                document.documentElement.style.setProperty('overflow', 'auto', 'important');
              }
              return;
            }

            if (z >= 999 && !(r.width > vw * 0.65 && r.height > vh * 0.65) && AD_TEXT_RE.test(txt)) {
              el.style.setProperty('display', 'none', 'important');
            }
          });
        };

        cleanPopups();
        const obs = new MutationObserver(() => cleanPopups());
        obs.observe(document.documentElement || document.body, { childList: true, subtree: true });
        setInterval(cleanPopups, 1000);
      }
    })();
  `).catch(() => {});

  if (!url.includes('youtube.com')) return;
  wv.executeJavaScript(`
    (() => {
      if (window.__arcYtAdSkipper) return;
      window.__arcYtAdSkipper = setInterval(() => {
        const skipBtns = document.querySelectorAll(
          '.ytp-ad-skip-button, .ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button-slot button, button[id^="skip-button"]'
        );
        skipBtns.forEach(btn => {
          btn.click();
          btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        });
        const adShowing = document.querySelector('.ad-showing, .ad-interrupting');
        const video = document.querySelector('video.html5-main-video, .ad-showing video');
        if (adShowing && video) {
          if (!window.__arcAdMuted) {
            window.__arcAdPrevMuted = video.muted;
            window.__arcAdMuted = true;
          }
          video.muted = true;
          if (isFinite(video.duration) && video.duration > 0.5) {
            video.currentTime = Math.max(0, video.duration - 0.1);
          }
          video.playbackRate = 16;
        } else if (video && window.__arcAdMuted) {
          video.playbackRate = 1;
          video.muted = Boolean(window.__arcAdPrevMuted);
          window.__arcAdMuted = false;
        }
      }, 250);
    })();
  `).catch(() => {});
}

function attachYouTubeAdSkipper(wv, ws) {
  if (!ws || ws.ephemeral) return;
  const run = () => {
    if (!ws.builtInAdBlock) return;
    injectAdBlockerIntoWebview(wv);
  };
  wv.addEventListener('dom-ready', run);
  wv.addEventListener('did-navigate-in-page', run);
}

function closeSelectionMenu() {
  const existing = document.querySelector('.selection-menu');
  if (existing) existing.remove();
}

document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('.selection-menu')) closeSelectionMenu();
});

function showSelectionMenu(text, clientX, clientY) {
  if (!text) return;
  closeSelectionMenu();

  const menu = document.createElement('div');
  menu.className = 'selection-menu';
  const left = Math.min(clientX + 8, window.innerWidth - 150);
  const top = Math.max(8, Math.min(clientY + 6, window.innerHeight - 44));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  const searchBtn = document.createElement('button');
  searchBtn.textContent = 'Search';
  searchBtn.addEventListener('click', () => {
    closeSelectionMenu();
    const query = `what is ${text}`;
    const url = `https://www.google.com/search?q=${encodeURIComponent(query)}`;

    const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
    if (!activeWs) return;

    const newTab = { id: `tab-${Date.now()}`, name: `Search: ${text.slice(0, 18)}`, url };
    activeWs.tabs.push(newTab);
    activateTab(activeWs, newTab.id);
    persist();
    render();
  });

  const copyBtn = document.createElement('button');
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', () => {
    navigator.clipboard.writeText(text).catch(() => {});
    closeSelectionMenu();
  });

  menu.appendChild(searchBtn);
  menu.appendChild(copyBtn);
  document.body.appendChild(menu);
}

window.arcAPI.onWebviewSelection((data) => {
  showSelectionMenu(data.text, data.x, data.y);
});

window.arcAPI.onWebviewSearch((text) => {
  if (!text) return;
  const query = `what is ${text}`;
  const url = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
  const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
  if (!activeWs) return;
  const newTab = { id: `tab-${Date.now()}`, name: `Search: ${text.slice(0, 18)}`, url };
  activeWs.tabs.push(newTab);
  activateTab(activeWs, newTab.id);
  persist();
  render();
});

window.arcAPI.onWebviewOpenTab((url) => {
  if (!url) return;
  const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
  if (!activeWs) return;
  let tabName = 'New Tab';
  try {
    tabName = new URL(url).hostname.replace(/^www\./, '') || url.split('/').pop() || 'New Tab';
  } catch {}
  const newTab = { id: `tab-${Date.now()}`, name: tabName, url };
  activeWs.tabs.push(newTab);
  activateTab(activeWs, newTab.id);
  persist();
  render();
});

function attachSelectionMenu(wv) {
  wv.addEventListener('dom-ready', () => {
    wv.executeJavaScript(`
      (() => {
        if (window.__arcSelAttached) return;
        window.__arcSelAttached = true;
        const sendSel = () => {
          const sel = window.getSelection();
          const text = sel ? sel.toString().trim() : '';
          if (!text) {
            console.log('__ARC_SEL_CLEAR__');
            return;
          }
          const range = sel.getRangeAt(0);
          const rect = range.getBoundingClientRect();
          console.log('__ARC_SEL__:' + JSON.stringify({
            text: text.slice(0, 500),
            x: rect.right,
            y: rect.bottom
          }));
        };
        document.addEventListener('mouseup', () => setTimeout(sendSel, 20));
        document.addEventListener('keyup', (e) => {
          if (e.shiftKey) setTimeout(sendSel, 20);
        });
      })();
    `).catch(() => {});
  });

  wv.addEventListener('console-message', (e) => {
    if (e.message === '__ARC_SEL_CLEAR__') {
      closeSelectionMenu();
      return;
    }
    if (!e.message.startsWith('__ARC_SEL__:')) return;
    try {
      const payload = JSON.parse(e.message.slice('__ARC_SEL__:'.length));
      if (!payload.text) return;
      const wvRect = wv.getBoundingClientRect();
      showSelectionMenu(payload.text, wvRect.left + payload.x, wvRect.top + payload.y);
    } catch {}
  });
}

let stickyCleanups = [];
let allPendingNotesOpen = false;

function clearAllStickyNotesDom() {
  for (const fn of stickyCleanups) {
    try { fn(); } catch {}
  }
  stickyCleanups = [];
  document.querySelectorAll('.sticky-note').forEach(el => el.remove());
}

function toggleAllPendingNotes() {
  allPendingNotesOpen = !allPendingNotesOpen;
  if (!allPendingNotesOpen) {
    const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId);
    const activeTab = activeWs?.tabs.find(t => t.id === state.activeTabId) || null;
    renderStickyNote(activeTab);
    return;
  }

  const pendingEntries = [];
  for (const ws of state.workspaces) {
    for (const tab of ws.tabs) {
      if ((tab.stickyNote?.tasks || []).some(t => !t.done)) {
        pendingEntries.push({ ws, tab });
      }
    }
  }

  if (pendingEntries.length === 0) {
    allPendingNotesOpen = false;
    return;
  }

  clearAllStickyNotesDom();
  const cols = Math.max(1, Math.floor((window.innerWidth - 260) / 315));
  pendingEntries.forEach(({ ws, tab }, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = Math.min(window.innerWidth - 310, 260 + col * 315);
    const y = Math.min(window.innerHeight - 260, 64 + row * 295);
    mountStickyNote(tab, {
      title: `${ws.name} · ${tab.name}`,
      overridePos: { x, y },
      multiMode: true,
      onClose: () => {
        if (document.querySelectorAll('.sticky-note').length === 0) {
          allPendingNotesOpen = false;
        }
      }
    });
  });
}

function renderStickyNote(tab) {
  if (allPendingNotesOpen) return;
  clearAllStickyNotesDom();

  if (!tab || !tab.stickyNote || !tab.stickyNote.visible) {
    syncShortcutsPausedState();
    return;
  }
  mountStickyNote(tab, { title: 'Notes' });
}

const STICKY_THEMES = [
  {
    front: 'linear-gradient(145deg, #ffd452 0%, #ffb429 58%, #ff9814 100%)',
    back: 'linear-gradient(145deg, #5eb6ff 0%, #2f89f0 100%)',
    pill: 'rgba(255, 255, 255, 0.95)',
    input: 'rgba(255, 255, 255, 0.9)',
    title: '#5c3100',
    fold: ['#e07000', '#ffa11f', '#ffe58f']
  },
  {
    front: 'linear-gradient(145deg, #27273a 0%, #1a1a2e 58%, #111122 100%)',
    back: 'linear-gradient(145deg, #6366f1 0%, #4338ca 100%)',
    pill: 'rgba(42, 43, 68, 0.95)',
    input: 'rgba(38, 39, 62, 0.92)',
    editBg: 'rgba(24, 25, 42, 0.9)',
    title: '#e2e8f0',
    text: '#f1f5f9',
    placeholder: 'rgba(203, 213, 225, 0.55)',
    icon: '#94a3b8',
    checkBorder: '#818cf8',
    divider: 'rgba(255, 255, 255, 0.16)',
    btnBg: 'rgba(255, 255, 255, 0.14)',
    btnHover: 'rgba(255, 255, 255, 0.25)',
    fold: ['#0f1020', '#2b2d4a', '#4f46e5']
  },
  {
    front: 'linear-gradient(145deg, #a7f3d0 0%, #34d399 60%, #10b981 100%)',
    back: 'linear-gradient(145deg, #c4b5fd 0%, #8b5cf6 100%)',
    pill: 'rgba(236, 253, 245, 0.95)',
    input: 'rgba(236, 253, 245, 0.9)',
    title: '#064e3b',
    fold: ['#059669', '#34d399', '#d1fae5']
  },
  {
    front: 'linear-gradient(145deg, #1f2937 0%, #111827 58%, #090d16 100%)',
    back: 'linear-gradient(145deg, #10b981 0%, #047857 100%)',
    pill: 'rgba(31, 41, 55, 0.95)',
    input: 'rgba(31, 41, 55, 0.92)',
    editBg: 'rgba(17, 24, 39, 0.9)',
    title: '#d1fae5',
    text: '#f3f4f6',
    placeholder: 'rgba(209, 213, 219, 0.55)',
    icon: '#6ee7b7',
    checkBorder: '#34d399',
    divider: 'rgba(167, 243, 208, 0.18)',
    btnBg: 'rgba(255, 255, 255, 0.14)',
    btnHover: 'rgba(255, 255, 255, 0.25)',
    fold: ['#060a10', '#1f2937', '#34d399']
  },
  {
    front: 'linear-gradient(145deg, #fbcfe8 0%, #f472b6 60%, #ec4899 100%)',
    back: 'linear-gradient(145deg, #fde68a 0%, #f59e0b 100%)',
    pill: 'rgba(253, 242, 248, 0.95)',
    input: 'rgba(253, 242, 248, 0.9)',
    title: '#831843',
    fold: ['#be185d', '#f472b6', '#fce7f3']
  },
  {
    front: 'linear-gradient(145deg, #3b1d4a 0%, #271033 58%, #190822 100%)',
    back: 'linear-gradient(145deg, #ec4899 0%, #be185d 100%)',
    pill: 'rgba(64, 30, 82, 0.94)',
    input: 'rgba(58, 26, 74, 0.92)',
    editBg: 'rgba(36, 14, 48, 0.9)',
    title: '#fce7f3',
    text: '#fdf2f8',
    placeholder: 'rgba(249, 168, 212, 0.55)',
    icon: '#f9a8d4',
    checkBorder: '#f472b6',
    divider: 'rgba(251, 207, 232, 0.18)',
    btnBg: 'rgba(255, 255, 255, 0.14)',
    btnHover: 'rgba(255, 255, 255, 0.25)',
    fold: ['#14061c', '#4a235e', '#f472b6']
  },
  {
    front: 'linear-gradient(145deg, #ddd6fe 0%, #a78bfa 60%, #8b5cf6 100%)',
    back: 'linear-gradient(145deg, #67e8f9 0%, #06b6d4 100%)',
    pill: 'rgba(245, 243, 255, 0.95)',
    input: 'rgba(245, 243, 255, 0.9)',
    title: '#3b0764',
    fold: ['#6d28d9', '#a78bfa', '#ede9fe']
  },
  {
    front: 'linear-gradient(145deg, #0f2942 0%, #0a1b2e 58%, #06111f 100%)',
    back: 'linear-gradient(145deg, #06b6d4 0%, #0369a1 100%)',
    pill: 'rgba(18, 46, 74, 0.95)',
    input: 'rgba(16, 41, 66, 0.92)',
    editBg: 'rgba(10, 25, 44, 0.9)',
    title: '#cffafe',
    text: '#ecfeff',
    placeholder: 'rgba(165, 243, 252, 0.55)',
    icon: '#67e8f9',
    checkBorder: '#22d3ee',
    divider: 'rgba(165, 243, 252, 0.18)',
    btnBg: 'rgba(255, 255, 255, 0.14)',
    btnHover: 'rgba(255, 255, 255, 0.25)',
    fold: ['#040c17', '#14385c', '#22d3ee']
  },
  {
    front: 'linear-gradient(145deg, #bae6fd 0%, #38bdf8 60%, #0284c7 100%)',
    back: 'linear-gradient(145deg, #fda4af 0%, #f43f5e 100%)',
    pill: 'rgba(240, 249, 255, 0.95)',
    input: 'rgba(240, 249, 255, 0.9)',
    title: '#0c4a6e',
    fold: ['#0369a1', '#38bdf8', '#e0f2fe']
  },
  {
    front: 'linear-gradient(145deg, #2d241e 0%, #1e1713 58%, #130e0b 100%)',
    back: 'linear-gradient(145deg, #f59e0b 0%, #b45309 100%)',
    pill: 'rgba(52, 41, 34, 0.95)',
    input: 'rgba(46, 36, 30, 0.92)',
    editBg: 'rgba(26, 20, 16, 0.9)',
    title: '#fef3c7',
    text: '#fffbeb',
    placeholder: 'rgba(253, 230, 138, 0.55)',
    icon: '#fcd34d',
    checkBorder: '#fbbf24',
    divider: 'rgba(253, 230, 138, 0.18)',
    btnBg: 'rgba(255, 255, 255, 0.14)',
    btnHover: 'rgba(255, 255, 255, 0.25)',
    fold: ['#0d0907', '#3a2d24', '#f59e0b']
  },
  {
    front: 'linear-gradient(145deg, #fef08a 0%, #fde047 58%, #eab308 100%)',
    back: 'linear-gradient(145deg, #5eead4 0%, #14b8a6 100%)',
    pill: 'rgba(254, 252, 232, 0.95)',
    input: 'rgba(254, 252, 232, 0.9)',
    title: '#713f12',
    fold: ['#ca8a04', '#facc15', '#fef9c3']
  }
];

function sortStickyTasks(tasks) {
  if (!Array.isArray(tasks)) return;
  const rank = (t) => (t.done ? 2 : t.important ? 0 : 1);
  tasks.sort((a, b) => rank(a) - rank(b));
}

function mountStickyNote(tab, opts = {}) {
  const noteData = tab.stickyNote;
  if (!noteData) return;
  if (!Array.isArray(noteData.tasks)) noteData.tasks = [];
  sortStickyTasks(noteData.tasks);

  const theme = STICKY_THEMES[(noteData.themeIndex || 0) % STICKY_THEMES.length];

  const note = document.createElement('div');
  note.className = 'sticky-note';
  note.style.setProperty('--note-front-bg', theme.front);
  note.style.setProperty('--note-back-bg', theme.back);
  note.style.setProperty('--note-pill-bg', theme.pill);
  note.style.setProperty('--note-input-bg', theme.input);
  note.style.setProperty('--note-title-color', theme.title);
  if (theme.editBg) note.style.setProperty('--note-edit-bg', theme.editBg);
  if (theme.text) note.style.setProperty('--note-text-color', theme.text);
  if (theme.placeholder) note.style.setProperty('--note-placeholder-color', theme.placeholder);
  if (theme.icon) note.style.setProperty('--note-icon-color', theme.icon);
  if (theme.checkBorder) note.style.setProperty('--note-check-border', theme.checkBorder);
  if (theme.divider) note.style.setProperty('--note-divider', theme.divider);
  if (theme.btnBg) note.style.setProperty('--note-btn-bg', theme.btnBg);
  if (theme.btnHover) note.style.setProperty('--note-btn-hover', theme.btnHover);
  const posX = opts.overridePos ? opts.overridePos.x : noteData.x;
  const posY = opts.overridePos ? opts.overridePos.y : noteData.y;
  note.style.left = `${posX}px`;
  note.style.top = `${posY}px`;
  if (noteData.width) note.style.width = `${noteData.width}px`;
  if (noteData.height) note.style.height = `${noteData.height}px`;

  const applyNoteScale = (w, h) => {
    const scale = Math.max(0.95, Math.min(1.85, Math.min(w / 270, h / 240)));
    note.style.setProperty('--note-scale', scale.toFixed(2));
  };
  applyNoteScale(noteData.width || 270, noteData.height || 240);

  let onNoteResize = null;
  const resizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const { width, height } = entry.target.getBoundingClientRect();
      if (width && height) applyNoteScale(width, height);
      if (onNoteResize) onNoteResize();
    }
  });
  resizeObserver.observe(note);

  // Save resized dimensions when user drags the bottom-right corner
  note.addEventListener('mouseup', () => {
    const rect = note.getBoundingClientRect();
    if (rect.width && rect.height && (rect.width !== noteData.width || rect.height !== noteData.height)) {
      noteData.width = Math.round(rect.width);
      noteData.height = Math.round(rect.height);
      persist();
    }
  });

  const header = document.createElement('div');
  header.className = 'sticky-header';
  const titleSpan = document.createElement('span');
  titleSpan.textContent = opts.title || 'Notes';
  titleSpan.style.overflow = 'hidden';
  titleSpan.style.textOverflow = 'ellipsis';
  titleSpan.style.whiteSpace = 'nowrap';
  header.appendChild(titleSpan);

  const headerActions = document.createElement('div');
  headerActions.className = 'sticky-header-actions';

  const themeBtn = document.createElement('button');
  themeBtn.className = 'sticky-theme-btn';
  themeBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>`;
  themeBtn.title = 'Shuffle sticky note colors';
  themeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    noteData.themeIndex = ((noteData.themeIndex || 0) + 1) % STICKY_THEMES.length;
    persist();
    if (opts.multiMode) {
      allPendingNotesOpen = false;
      toggleAllPendingNotes();
    } else {
      renderStickyNote(tab);
    }
  });

  const closeBtn = document.createElement('button');
  closeBtn.className = 'sticky-close';
  closeBtn.textContent = '✕';
  closeBtn.addEventListener('click', () => {
    if (!opts.multiMode) {
      noteData.visible = false;
      persist();
    }
    note.remove();
    if (opts.onClose) opts.onClose();
  });
  headerActions.appendChild(themeBtn);
  headerActions.appendChild(closeBtn);
  header.appendChild(headerActions);

  // Draggable header
  let dragging = false;
  let offsetX = 0;
  let offsetY = 0;
  let curX = posX;
  let curY = posY;
  header.addEventListener('mousedown', (e) => {
    if (e.target.closest('.sticky-theme-btn, .sticky-close')) return;
    dragging = true;
    offsetX = e.clientX - curX;
    offsetY = e.clientY - curY;
    e.preventDefault();
  });
  const onMove = (e) => {
    if (!dragging) return;
    curX = Math.max(8, Math.min(window.innerWidth - 280, e.clientX - offsetX));
    curY = Math.max(50, Math.min(window.innerHeight - 100, e.clientY - offsetY));
    if (!opts.multiMode) {
      noteData.x = curX;
      noteData.y = curY;
    }
    note.style.left = `${curX}px`;
    note.style.top = `${curY}px`;
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = false;
    persist();
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  stickyCleanups.push(() => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    resizeObserver.disconnect();
  });

  const tasksWrap = document.createElement('div');
  tasksWrap.className = 'sticky-tasks-wrap';

  const tasksEl = document.createElement('div');
  tasksEl.className = 'sticky-tasks';

  const scrollRail = document.createElement('div');
  scrollRail.className = 'sticky-scroll-rail hidden';
  const upBtn = document.createElement('button');
  upBtn.className = 'sticky-scroll-btn invisible';
  upBtn.title = 'Scroll up';
  upBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m18 15-6-6-6 6"/></svg>';
  const downBtn = document.createElement('button');
  downBtn.className = 'sticky-scroll-btn invisible';
  downBtn.title = 'More tasks below';
  downBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';

  const syncScrollIndicators = () => {
    const hasOverflow = tasksEl.scrollHeight > tasksEl.clientHeight + 2;
    scrollRail.classList.toggle('hidden', !hasOverflow);
    if (hasOverflow) {
      upBtn.classList.toggle('invisible', tasksEl.scrollTop <= 2);
      downBtn.classList.toggle('invisible', tasksEl.scrollTop + tasksEl.clientHeight >= tasksEl.scrollHeight - 2);
    }
  };
  onNoteResize = syncScrollIndicators;
  upBtn.addEventListener('click', () => tasksEl.scrollBy({ top: -60, behavior: 'smooth' }));
  downBtn.addEventListener('click', () => tasksEl.scrollBy({ top: 60, behavior: 'smooth' }));
  tasksEl.addEventListener('scroll', syncScrollIndicators);
  scrollRail.appendChild(upBtn);
  scrollRail.appendChild(downBtn);

  const renderTaskRows = () => {
    const savedScrollTop = tasksEl.scrollTop;
    tasksEl.textContent = '';

    for (const task of noteData.tasks) {
      const row = document.createElement('div');
      row.className = `sticky-task ${task.important ? 'important' : ''}`;
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('application/x-arc-sticky-task', task.id);
        e.dataTransfer.effectAllowed = 'move';
      });
      row.addEventListener('dragover', (e) => {
        if (e.dataTransfer?.types?.includes('application/x-arc-sticky-task')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
        }
      });
      row.addEventListener('drop', (e) => {
        const draggedId = e.dataTransfer.getData('application/x-arc-sticky-task');
        if (!draggedId || draggedId === task.id) return;
        e.preventDefault();
        e.stopPropagation();
        const fromIdx = noteData.tasks.findIndex(t => t.id === draggedId);
        const toIdx = noteData.tasks.findIndex(t => t.id === task.id);
        if (fromIdx !== -1 && toIdx !== -1) {
          const [moved] = noteData.tasks.splice(fromIdx, 1);
          noteData.tasks.splice(toIdx, 0, moved);
          sortStickyTasks(noteData.tasks);
          persist();
          renderTaskRows();
        }
      });

      const check = document.createElement('button');
      check.className = `sticky-check ${task.done ? 'done' : ''}`;
      check.textContent = task.done ? '✓' : '';
      check.addEventListener('click', () => {
        task.done = !task.done;
        sortStickyTasks(noteData.tasks);
        persist();
        renderTaskRows();
      });

      const textSpan = document.createElement('span');
      textSpan.className = `sticky-text ${task.done ? 'done' : ''}`;
      textSpan.textContent = task.text;

      const actions = document.createElement('div');
      actions.className = 'sticky-task-actions';

      const starBtn = document.createElement('button');
      starBtn.className = `sticky-task-btn star ${task.important ? 'active' : ''}`;
      starBtn.innerHTML = task.important
        ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.8"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>'
        : '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
      starBtn.title = 'Mark as important';
      starBtn.addEventListener('click', () => {
        task.important = !task.important;
        sortStickyTasks(noteData.tasks);
        persist();
        renderTaskRows();
      });

      const editBtn = document.createElement('button');
      editBtn.className = 'sticky-task-btn edit';
      editBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>';
      editBtn.title = 'Edit task';
      editBtn.addEventListener('click', () => {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'sticky-add-input';
        input.value = task.text;
        textSpan.replaceWith(input);
        input.focus();
        let finished = false;
        const save = () => {
          if (finished) return;
          finished = true;
          const val = input.value.trim();
          if (val) task.text = val;
          persist();
          renderTaskRows();
        };
        input.addEventListener('blur', save);
        input.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') save();
          if (ev.key === 'Escape') {
            finished = true;
            renderTaskRows();
          }
        });
      });

      const delBtn = document.createElement('button');
      delBtn.className = 'sticky-task-btn del';
      delBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>';
      delBtn.title = 'Delete task';
      delBtn.addEventListener('click', () => {
        noteData.tasks = noteData.tasks.filter(t => t.id !== task.id);
        persist();
        renderTaskRows();
      });

      actions.appendChild(starBtn);
      actions.appendChild(editBtn);
      actions.appendChild(delBtn);

      row.appendChild(check);
      row.appendChild(textSpan);
      row.appendChild(actions);
      tasksEl.appendChild(row);
    }

    tasksEl.scrollTop = savedScrollTop;
    requestAnimationFrame(syncScrollIndicators);
  };

  renderTaskRows();

  tasksWrap.appendChild(tasksEl);
  tasksWrap.appendChild(scrollRail);

  const gradId = `stickyFoldGrad-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const foldSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  foldSvg.setAttribute('class', 'sticky-fold-svg');
  foldSvg.setAttribute('viewBox', '0 0 78 64');
  foldSvg.innerHTML = `
    <defs>
      <linearGradient id="${gradId}" x1="1" y1="1" x2="0" y2="0">
        <stop offset="0%" stop-color="${theme.fold[0]}"/>
        <stop offset="55%" stop-color="${theme.fold[1]}"/>
        <stop offset="100%" stop-color="${theme.fold[2]}"/>
      </linearGradient>
    </defs>
    <path d="M 78 8 C 62 28, 38 48, 10 64 C 24 46, 22 26, 27 16 C 31 9, 41 9, 78 8 Z" fill="url(#${gradId})"/>
  `;

  const backing = document.createElement('div');
  backing.className = 'sticky-backing';

  const pinSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  pinSvg.setAttribute('class', 'sticky-pin-svg');
  pinSvg.setAttribute('viewBox', '0 0 38 42');
  pinSvg.innerHTML = `
    <defs>
      <radialGradient id="pinTopGrad" cx="35%" cy="30%" r="70%">
        <stop offset="0%" stop-color="#ffc4f0"/>
        <stop offset="45%" stop-color="#f86fd0"/>
        <stop offset="100%" stop-color="#b8288b"/>
      </radialGradient>
      <linearGradient id="pinStemGrad" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="#c8329a"/>
        <stop offset="45%" stop-color="#ff9ee5"/>
        <stop offset="100%" stop-color="#a8207d"/>
      </linearGradient>
      <linearGradient id="pinNeedleGrad" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="#9ca3af"/>
        <stop offset="50%" stop-color="#f9fafb"/>
        <stop offset="100%" stop-color="#6b7280"/>
      </linearGradient>
    </defs>
    <ellipse cx="19" cy="39" rx="3.5" ry="1.4" fill="rgba(120, 50, 0, 0.35)"/>
    <polygon points="16.5,27 21.5,27 19,39" fill="url(#pinNeedleGrad)"/>
    <ellipse cx="19" cy="23" rx="12" ry="6.2" fill="rgba(150, 20, 100, 0.35)"/>
    <ellipse cx="19" cy="22" rx="12" ry="6" fill="url(#pinTopGrad)"/>
    <path d="M 12.5 20.5 L 14.2 11 L 23.8 11 L 25.5 20.5 Z" fill="url(#pinStemGrad)"/>
    <ellipse cx="19" cy="10" rx="9.5" ry="6.2" fill="url(#pinTopGrad)"/>
    <ellipse cx="16.2" cy="7.8" rx="3.6" ry="1.8" fill="rgba(255, 255, 255, 0.55)" transform="rotate(-15 16.2 7.8)"/>
  `;

  const paper = document.createElement('div');
  paper.className = 'sticky-paper';

  const paperContent = document.createElement('div');
  paperContent.className = 'sticky-paper-content';

  const addInput = document.createElement('input');
  addInput.type = 'text';
  addInput.className = 'sticky-add-input';
  addInput.placeholder = '+ Add a task (Enter)';
  const commitNewTask = () => {
    const val = addInput.value.trim();
    if (!val) return;
    noteData.tasks.push({ id: `st-${Date.now()}`, text: val, done: false, important: false });
    sortStickyTasks(noteData.tasks);
    addInput.value = '';
    persist();
    renderTaskRows();
  };
  addInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commitNewTask();
  });
  addInput.addEventListener('blur', commitNewTask);

  paperContent.appendChild(header);
  paperContent.appendChild(tasksWrap);
  paperContent.appendChild(addInput);
  paper.appendChild(paperContent);
  paper.appendChild(foldSvg);

  note.appendChild(backing);
  note.appendChild(pinSvg);
  note.appendChild(paper);
  document.body.appendChild(note);
  requestAnimationFrame(syncScrollIndicators);
}

init();
