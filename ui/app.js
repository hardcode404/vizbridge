'use strict';

const state = {
  instances: [],
  selectedId: null,
  activeTab: 'rollback',
  logFilter: 'all',
  showToken: false,
  pendingDeleteId: null,
  pendingRevert: null,
  regenNotifications: []
};

const el = (id) => document.getElementById(id);

function showToast(msg) {
  const toast = el('toast');
  toast.textContent = msg;
  toast.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add('hidden'), 2600);
}

async function copyMcpUrl(inst) {
  if (!inst || !inst.mcpUrl) {
    showToast('Tunnel URL not ready yet');
    return;
  }
  await window.bridgeApi.copyText(inst.mcpUrl);
  showToast(`Copied MCP URL for "${inst.name}"`);
}

function getSelectedInstance() {
  return state.instances.find((i) => i.id === state.selectedId) || null;
}

function getCombinedDotClass(inst) {
  if (inst.serverStatus === 'error' || inst.tunnelStatus === 'error') return 'error';
  if (inst.serverStatus === 'online' && inst.tunnelStatus === 'online') return 'online';
  if (inst.serverStatus === 'stopped' && inst.tunnelStatus === 'stopped') return '';
  return 'connecting';
}

function formatTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString();
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderSidebar() {
  el('instanceCount').textContent = String(state.instances.length);
  const list = el('instanceList');
  list.innerHTML = '';

  for (const inst of state.instances) {
    const item = document.createElement('div');
    item.className = `instance-item ${inst.id === state.selectedId ? 'active' : ''}`;
    item.onclick = () => {
      state.selectedId = inst.id;
      state.showToken = false;
      renderAll();
    };

    const dotClass = getCombinedDotClass(inst);
    const urlText = inst.publicUrl || (inst.tunnelStatus === 'connecting' ? 'Connecting tunnel...' : 'Stopped');

    item.innerHTML = `
      <div class="inst-top">
        <div class="inst-name-wrap">
          <span class="status-dot ${dotClass}"></span>
          <span class="inst-name">${escapeHtml(inst.name)}</span>
        </div>
        <span class="inst-port">:${inst.port}</span>
      </div>
      <div class="inst-path" title="${escapeHtml(inst.projectDir)}">${escapeHtml(inst.projectDir)}</div>
      <div class="inst-actions">
        <span class="inst-url-chip" title="${escapeHtml(inst.mcpUrl || urlText)}">${escapeHtml(urlText)}</span>
        <div class="inst-btn-group">
          <button class="btn btn-secondary btn-xs btn-copy-inst" ${inst.mcpUrl ? '' : 'disabled'} title="Copy MCP URL">Copy</button>
          <button class="btn btn-danger-outline btn-xs btn-del-inst" title="Delete Instance">Del</button>
        </div>
      </div>
    `;

    item.querySelector('.btn-copy-inst').onclick = (e) => {
      e.stopPropagation();
      copyMcpUrl(inst);
    };
    item.querySelector('.btn-del-inst').onclick = (e) => {
      e.stopPropagation();
      openDeleteModal(inst);
    };

    list.appendChild(item);
  }
}

function setBadge(node, label, status) {
  node.textContent = `${label}: ${status}`;
  node.className = 'status-badge';
  if (status === 'online') node.classList.add('online');
  else if (status === 'starting' || status === 'connecting' || status === 'reconnecting' || status === 'restarting') {
    node.classList.add('connecting');
  } else if (status === 'error') {
    node.classList.add('error');
  }
}

function renderMainView() {
  const inst = getSelectedInstance();
  if (!inst) {
    el('emptyState').classList.remove('hidden');
    el('instanceView').classList.add('hidden');
    return;
  }

  el('emptyState').classList.add('hidden');
  el('instanceView').classList.remove('hidden');

  el('viewName').textContent = inst.name;
  el('viewPath').textContent = inst.projectDir;
  setBadge(el('serverBadge'), 'Server', inst.serverStatus);
  setBadge(el('tunnelBadge'), 'Tunnel', inst.tunnelStatus);

  const isRunning = inst.serverStatus !== 'stopped' || inst.tunnelStatus !== 'stopped';
  el('btnToggleRun').textContent = isRunning ? 'Stop' : 'Start';
  el('btnRestartTunnel').disabled = !isRunning;
  el('btnCopyHeader').disabled = !inst.mcpUrl;
  el('btnCopyUrlBox').disabled = !inst.mcpUrl;

  el('mcpUrlInput').value = inst.mcpUrl || '';
  el('metaPort').textContent = String(inst.port);
  el('metaToken').textContent = state.showToken ? inst.authToken : '••••••••••••••••••••';
  el('btnToggleToken').textContent = state.showToken ? 'Hide' : 'Show';
  el('approvalModeSelect').value = inst.approvalMode;

  renderApprovals(inst);
  renderRollbackTab(inst);
  renderLogsTab(inst);
  renderCommandsTab(inst);

  el('tabBadgeRollback').textContent = String(inst.liveFiles.length || inst.history.length || 0);
  el('tabBadgeLogs').textContent = String(inst.logs.length);
  el('tabBadgeCommands').textContent = String(inst.commands.length);
}

function renderApprovals(inst) {
  const banner = el('approvalBanner');
  if (!inst.approvals || inst.approvals.length === 0) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }

  const req = inst.approvals[0];
  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div>
      <strong>Approval Required (${inst.approvals.length}):</strong>
      <span>${escapeHtml(req.action)}</span> — <code>${escapeHtml(req.detail)}</code>
      ${req.reason ? `<div class="muted">${escapeHtml(req.reason)}</div>` : ''}
    </div>
    <div style="display:flex; gap:8px; flex-shrink:0;">
      <button id="btnApproveReq" class="btn btn-primary btn-sm">Approve</button>
      <button id="btnDenyReq" class="btn btn-danger btn-sm">Deny</button>
    </div>
  `;

  banner.querySelector('#btnApproveReq').onclick = () => window.bridgeApi.answerApproval(inst.id, req.id, true);
  banner.querySelector('#btnDenyReq').onclick = () => window.bridgeApi.answerApproval(inst.id, req.id, false);
}

function renderRollbackTab(inst) {
  const liveContainer = el('liveFilesList');
  liveContainer.innerHTML = '';

  if (!inst.liveFiles.length) {
    liveContainer.innerHTML = `<div class="muted" style="padding: 8px 0;">No live file edits in this session yet.</div>`;
  } else {
    for (const f of inst.liveFiles) {
      const row = document.createElement('div');
      row.className = 'list-row';
      const lastTs = f.times && f.times.length ? formatTime(f.times[f.times.length - 1]) : '';
      const diffText = (f.added !== null && f.removed !== null) ? `+${f.added} / -${f.removed}` : '';
      row.innerHTML = `
        <div class="row-left">
          <div class="row-title">
            <span class="op-pill op-${escapeHtml(f.op)}">${escapeHtml(f.op)}</span>
            <code>${escapeHtml(f.path)}</code>
          </div>
          <div class="row-sub">${diffText ? `${diffText} · ` : ''}Tools: ${(f.tools || []).join(', ') || 'AI'} ${lastTs ? `· ${lastTs}` : ''}</div>
        </div>
        <button class="btn btn-secondary btn-sm btn-revert" ${inst.serverStatus === 'online' ? '' : 'disabled'}>Rollback</button>
      `;
      row.querySelector('.btn-revert').onclick = () => openRevertModal(inst.id, f.path);
      liveContainer.appendChild(row);
    }
  }

  const histContainer = el('historyList');
  histContainer.innerHTML = '';
  if (!inst.history.length) {
    histContainer.innerHTML = `<div class="muted" style="padding: 8px 0;">No saved change history for this instance yet.</div>`;
  } else {
    for (const h of inst.history.slice(0, 80)) {
      const row = document.createElement('div');
      row.className = 'list-row';
      row.innerHTML = `
        <div class="row-left">
          <div class="row-title">
            <span class="op-pill op-${escapeHtml(h.op)}">${escapeHtml(h.op)}</span>
            <code>${escapeHtml(h.path)}</code>
          </div>
          <div class="row-sub">+${h.added || 0} / -${h.removed || 0} · ${escapeHtml(h.tool)} · ${formatTime(h.ts)}</div>
        </div>
      `;
      histContainer.appendChild(row);
    }
  }
}

function renderLogsTab(inst) {
  const box = el('logsContainer');
  const filtered = inst.logs.filter((entry) => {
    if (state.logFilter === 'all') return true;
    if (state.logFilter === 'error') return entry.level === 'error' || entry.level === 'warn';
    return entry.source === state.logFilter;
  });

  if (!filtered.length) {
    box.innerHTML = `<div class="muted">No logs matching filter.</div>`;
    return;
  }

  box.innerHTML = filtered.map((entry) => `
    <div class="log-line">
      <span class="log-ts">[${formatTime(entry.ts)}]</span>
      <span class="log-src ${escapeHtml(entry.source)}">${escapeHtml(entry.source.toUpperCase())}</span>
      <span class="log-msg ${escapeHtml(entry.level)}">${escapeHtml(entry.message)}</span>
    </div>
  `).join('');

  if (el('chkAutoScroll').checked) {
    box.scrollTop = box.scrollHeight;
  }
}

function renderCommandsTab(inst) {
  const list = el('commandsList');
  list.innerHTML = '';
  if (!inst.commands.length) {
    list.innerHTML = `<div class="muted" style="padding: 8px 0;">No AI commands executed in this session yet.</div>`;
    return;
  }

  for (const cmd of [...inst.commands].reverse()) {
    const row = document.createElement('div');
    row.className = 'list-row';
    row.innerHTML = `
      <div class="row-left">
        <div class="row-title"><code>${escapeHtml(cmd.command)}</code></div>
        <div class="row-sub">Status: ${escapeHtml(cmd.status)} ${cmd.code !== null ? `(exit ${cmd.code})` : ''} · ${formatTime(cmd.startTime)}</div>
      </div>
    `;
    list.appendChild(row);
  }
}

function renderAll() {
  if (state.instances.length > 0 && !getSelectedInstance()) {
    state.selectedId = state.instances[0].id;
  }
  renderSidebar();
  renderMainView();
}

// Modals
function openDeleteModal(inst) {
  state.pendingDeleteId = inst.id;
  el('deleteTargetName').textContent = inst.name;
  el('deleteTargetPath').textContent = inst.projectDir;
  el('deleteModal').classList.remove('hidden');
}

function closeDeleteModal() {
  state.pendingDeleteId = null;
  el('deleteModal').classList.add('hidden');
}

function openRevertModal(id, filePath) {
  state.pendingRevert = { id, filePath };
  el('revertTargetPath').textContent = filePath;
  el('revertModal').classList.remove('hidden');
}

function closeRevertModal() {
  state.pendingRevert = null;
  el('revertModal').classList.add('hidden');
}

function showRegenModal(info) {
  // Avoid duplicates for the same instance
  state.regenNotifications = state.regenNotifications.filter((n) => n.instanceId !== info.instanceId);
  state.regenNotifications.push(info);

  const list = el('regenList');
  list.innerHTML = '';
  for (const item of state.regenNotifications) {
    const div = document.createElement('div');
    div.className = 'regen-item';
    div.innerHTML = `
      <div><strong>${escapeHtml(item.name)}</strong> <span class="muted">(${escapeHtml(item.projectDir)})</span></div>
      <div class="muted" style="margin-top:4px;">Old: <code>${escapeHtml(item.oldUrl)}</code></div>
      <div class="regen-item-url">
        <input type="text" readonly value="${escapeHtml(item.mcpUrl)}" />
        <button class="btn btn-primary btn-xs btn-copy-regen">Copy New Link</button>
      </div>
    `;
    div.querySelector('.btn-copy-regen').onclick = async () => {
      await window.bridgeApi.copyText(item.mcpUrl);
      showToast(`Copied new MCP URL for "${item.name}"`);
    };
    list.appendChild(div);
  }
  el('regenModal').classList.remove('hidden');
}

// Event Wiring
async function handleAddFolder() {
  const folderPath = await window.bridgeApi.pickFolder();
  if (!folderPath) return;
  try {
    const created = await window.bridgeApi.addInstance({ projectDir: folderPath });
    const idx = state.instances.findIndex((i) => i.id === created.id);
    if (idx === -1) state.instances.push(created);
    else state.instances[idx] = created;
    state.selectedId = created.id;
    renderAll();
    showToast(`Added "${created.name}" on port ${created.port}`);
  } catch (err) {
    showToast(`Error: ${err.message}`);
  }
}

el('btnAddFolder').onclick = handleAddFolder;
el('btnEmptyAdd').onclick = handleAddFolder;

el('btnOpenFolder').onclick = () => {
  const inst = getSelectedInstance();
  if (inst) window.bridgeApi.openFolder(inst.projectDir);
};

el('btnToggleRun').onclick = async () => {
  const inst = getSelectedInstance();
  if (!inst) return;
  const isRunning = inst.serverStatus !== 'stopped' || inst.tunnelStatus !== 'stopped';
  if (isRunning) {
    await window.bridgeApi.stopInstance(inst.id);
  } else {
    await window.bridgeApi.startInstance(inst.id);
  }
};

el('btnRestartTunnel').onclick = async () => {
  const inst = getSelectedInstance();
  if (!inst) return;
  await window.bridgeApi.restartTunnel(inst.id);
  showToast('Regenerating Cloudflare tunnel...');
};

el('btnCopyHeader').onclick = () => copyMcpUrl(getSelectedInstance());
el('btnCopyUrlBox').onclick = () => copyMcpUrl(getSelectedInstance());

el('btnDeleteHeader').onclick = () => {
  const inst = getSelectedInstance();
  if (inst) openDeleteModal(inst);
};

el('btnToggleToken').onclick = () => {
  state.showToken = !state.showToken;
  renderMainView();
};

el('approvalModeSelect').onchange = async (e) => {
  const inst = getSelectedInstance();
  if (!inst) return;
  await window.bridgeApi.setApprovalMode(inst.id, e.target.value);
};

el('btnClearLogs').onclick = async () => {
  const inst = getSelectedInstance();
  if (inst) await window.bridgeApi.clearLogs(inst.id);
};

el('btnCancelDelete').onclick = closeDeleteModal;
el('btnConfirmDelete').onclick = async () => {
  const id = state.pendingDeleteId;
  closeDeleteModal();
  if (!id) return;
  await window.bridgeApi.deleteInstance(id);
  state.instances = state.instances.filter((i) => i.id !== id);
  if (state.selectedId === id) {
    state.selectedId = state.instances[0]?.id || null;
  }
  renderAll();
  showToast('Instance deleted');
};

el('btnCancelRevert').onclick = closeRevertModal;
el('btnConfirmRevert').onclick = async () => {
  const req = state.pendingRevert;
  closeRevertModal();
  if (!req) return;
  const res = await window.bridgeApi.revertFile(req.id, req.filePath);
  if (res && res.ok) {
    showToast(`Rolled back ${req.filePath}`);
  } else {
    showToast(`Rollback failed: ${(res && res.error) || 'Unknown error'}`);
  }
};

el('btnCloseRegen').onclick = () => {
  state.regenNotifications = [];
  el('regenModal').classList.add('hidden');
};

el('btnOpenSettings').onclick = async () => {
  const s = await window.bridgeApi.getSettings();
  el('setDefaultMode').value = s.defaultApprovalMode || 'default';
  el('setBasePort').value = s.basePort || 3737;
  el('setHealthInterval').value = s.tunnelHealthIntervalSec ?? 30;
  el('setMaxLogs').value = s.maxLogLines || 500;
  el('setScreenshotRes').value = s.screenshotResolution || '720p';
  el('chkEnableBrowser').checked = s.enableBrowserTool !== false;
  el('chkAllowExternalUrls').checked = Boolean(s.browserAllowExternalUrls);
  el('chkAutoResume').checked = s.autoResumeOnBoot !== false;
  el('chkNotifyRegen').checked = s.notifyLinkRegen !== false;
  el('chkApplyModeExisting').checked = false;
  el('settingsModal').classList.remove('hidden');
};

el('btnCancelSettings').onclick = () => {
  el('settingsModal').classList.add('hidden');
};

el('btnSaveSettings').onclick = async () => {
  const patch = {
    defaultApprovalMode: el('setDefaultMode').value,
    basePort: Number(el('setBasePort').value) || 3737,
    tunnelHealthIntervalSec: Math.max(0, Number(el('setHealthInterval').value) || 0),
    maxLogLines: Number(el('setMaxLogs').value) || 500,
    screenshotResolution: el('setScreenshotRes').value,
    enableBrowserTool: el('chkEnableBrowser').checked,
    browserAllowExternalUrls: el('chkAllowExternalUrls').checked,
    autoResumeOnBoot: el('chkAutoResume').checked,
    notifyLinkRegen: el('chkNotifyRegen').checked
  };
  const applyExisting = el('chkApplyModeExisting').checked;
  await window.bridgeApi.updateSettings(patch, applyExisting);
  el('settingsModal').classList.add('hidden');
  showToast(applyExisting ? 'Settings saved & mode applied to all instances' : 'Settings saved');
};

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.onclick = () => {
    state.activeTab = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${state.activeTab}`));
  };
});

document.querySelectorAll('.filter-btn').forEach((btn) => {
  btn.onclick = () => {
    state.logFilter = btn.dataset.filter;
    document.querySelectorAll('.filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
    const inst = getSelectedInstance();
    if (inst) renderLogsTab(inst);
  };
});

// IPC Subscriptions
window.bridgeApi.onInstanceUpdated((updated) => {
  const idx = state.instances.findIndex((i) => i.id === updated.id);
  if (idx === -1) state.instances.push(updated);
  else state.instances[idx] = updated;
  renderAll();
});

window.bridgeApi.onInstanceLog(({ instanceId, entry }) => {
  const inst = state.instances.find((i) => i.id === instanceId);
  if (!inst) return;
  inst.logs.push(entry);
  if (inst.logs.length > 500) inst.logs.shift();
  if (state.selectedId === instanceId) {
    el('tabBadgeLogs').textContent = String(inst.logs.length);
    if (state.activeTab === 'logs') renderLogsTab(inst);
  }
});

window.bridgeApi.onInstanceDeleted((id) => {
  state.instances = state.instances.filter((i) => i.id !== id);
  if (state.selectedId === id) state.selectedId = state.instances[0]?.id || null;
  renderAll();
});

window.bridgeApi.onLinkRegenerated((info) => {
  showRegenModal(info);
});

window.bridgeApi.onGlobalStatus((msg) => {
  const bar = el('globalStatusBar');
  if (!msg) {
    bar.classList.add('hidden');
  } else {
    bar.textContent = msg;
    bar.classList.remove('hidden');
  }
});

// Initial Load
(async () => {
  state.instances = await window.bridgeApi.listInstances();
  if (state.instances.length > 0) {
    state.selectedId = state.instances[0].id;
  }
  renderAll();
})();
