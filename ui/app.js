'use strict';

const state = {
  instances: [],
  selectedId: null,
  activeTab: 'rollback',
  logFilter: 'all',
  showToken: false,
  pendingDeleteId: null,
  pendingRevert: null,
  pendingHistoryAction: null,
  activeCmdLog: null,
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
  renderWorkspaceChips(inst);
  setBadge(el('serverBadge'), 'Server', inst.serverStatus);
  setBadge(el('tunnelBadge'), 'Tunnel', inst.tunnelStatus);

  const isRunning = inst.serverStatus !== 'stopped' || inst.tunnelStatus !== 'stopped';
  const isTailscale = inst.tunnelProvider === 'tailscale';
  el('btnToggleRun').textContent = isRunning ? 'Stop' : 'Start';
  el('btnRestartTunnel').disabled = !isRunning;
  el('btnRestartTunnel').textContent = isTailscale ? 'Re-sync Tunnel' : 'New Tunnel Link';
  el('btnRestartTunnel').title = isTailscale ? 'Re-sync Tailscale Funnel mapping' : 'Generate a fresh Cloudflare URL';
  el('btnCopyHeader').disabled = !inst.mcpUrl;
  el('btnCopyUrlBox').disabled = !inst.mcpUrl;

  el('mcpUrlInput').placeholder = isTailscale
    ? 'Waiting for Tailscale Funnel URL...'
    : 'Waiting for Cloudflare tunnel URL...';
  el('mcpUrlInput').value = inst.mcpUrl || '';
  el('metaPort').textContent = String(inst.port);
  el('metaToken').textContent = state.showToken ? inst.authToken : '••••••••••••••••••••';
  el('btnToggleToken').textContent = state.showToken ? 'Hide' : 'Show';
  el('approvalModeSelect').value = inst.approvalMode;
  el('tunnelProviderSelect').value = isTailscale ? 'tailscale' : 'cloudflare';

  renderApprovals(inst);
  renderTunnelBanner(inst);
  renderRollbackTab(inst);
  renderLogsTab(inst);
  renderCommandsTab(inst);

  el('tabBadgeRollback').textContent = String((inst.conversations?.length || 0) || inst.liveFiles.length || inst.history.length || 0);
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

function renderTunnelBanner(inst) {
  const banner = el('tunnelBanner');
  if (!inst || (inst.tunnelStatus !== 'error' && !inst.tunnelActionUrl)) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }

  const isNotFound = /not found/i.test(inst.errorMessage || '');
  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div style="min-width:0;">
      <strong>Tunnel Issue:</strong>
      <span style="word-break: break-word;">${escapeHtml(inst.errorMessage || 'Tunnel failed to connect.')}</span>
    </div>
    <div style="display:flex; gap:8px; flex-shrink:0;">
      ${isNotFound ? `<button id="btnBannerBrowseTs" class="btn btn-primary btn-sm">Choose tailscale.exe…</button>` : ''}
      ${inst.tunnelActionUrl ? `<button id="btnOpenTunnelAction" class="btn btn-primary btn-sm">Open Tailscale Enable Link</button>` : ''}
      <button id="btnRetryTunnelBanner" class="btn btn-secondary btn-sm">Retry</button>
    </div>
  `;

  if (isNotFound) {
    banner.querySelector('#btnBannerBrowseTs').onclick = async () => {
      const picked = await window.bridgeApi.pickTailscaleExe();
      if (!picked) return;
      await window.bridgeApi.updateSettings({ tailscalePath: picked }, false);
      showToast('Tailscale CLI path saved');
      window.bridgeApi.restartTunnel(inst.id);
    };
  }
  if (inst.tunnelActionUrl) {
    banner.querySelector('#btnOpenTunnelAction').onclick = () => {
      window.bridgeApi.openExternal(inst.tunnelActionUrl);
    };
  }
  banner.querySelector('#btnRetryTunnelBanner').onclick = () => {
    window.bridgeApi.restartTunnel(inst.id);
  };
}

function renderWorkspaceChips(inst) {
  const wrap = el('workspaceChips');
  wrap.innerHTML = '';
  const folders = Array.isArray(inst.folders) && inst.folders.length ? inst.folders : [inst.projectDir];
  for (const folder of folders) {
    const isActive = folder.toLowerCase() === inst.projectDir.toLowerCase();
    const chip = document.createElement('div');
    chip.className = `ws-chip${isActive ? ' active' : ''}`;
    chip.title = folder;
    const label = folder.split(/[\\/]/).filter(Boolean).pop() || folder;
    chip.innerHTML = `
      <span>${isActive ? '● ' : ''}${escapeHtml(label)}</span>
      ${folders.length > 1 ? `<button class="ws-chip-del" title="Remove folder from instance">×</button>` : ''}
    `;
    chip.onclick = async (e) => {
      if (e.target.classList.contains('ws-chip-del')) return;
      if (!isActive) {
        await window.bridgeApi.setActiveFolder(inst.id, folder);
        showToast(`Active folder switched to "${label}"`);
      }
    };
    const delBtn = chip.querySelector('.ws-chip-del');
    if (delBtn) {
      delBtn.onclick = async (e) => {
        e.stopPropagation();
        await window.bridgeApi.removeFolderFromInstance(inst.id, folder);
        showToast(`Removed "${label}"`);
      };
    }
    wrap.appendChild(chip);
  }
}

function renderRollbackTab(inst) {
  const convContainer = el('conversationsList');
  convContainer.innerHTML = '';
  const convs = Array.isArray(inst.conversations) ? inst.conversations : [];
  if (!convs.length) {
    convContainer.innerHTML = `<div class="muted" style="padding: 8px 0;">No conversation edits recorded in this session yet.</div>`;
  } else {
    for (const conv of convs) {
      const steps = Array.isArray(conv.steps) ? conv.steps : [];
      const activeSteps = steps.filter((s) => !s.reverted);
      const card = document.createElement('div');
      card.className = 'conv-card';
      card.innerHTML = `
        <div class="conv-header">
          <div>
            <strong>${escapeHtml(conv.title || conv.id)}</strong>
            <span class="muted" style="margin-left:8px;">${activeSteps.length}/${steps.length} active step(s) · ${formatTime(conv.updatedAt || conv.createdAt)}</span>
          </div>
          <div style="display:flex; gap:6px; flex-shrink:0;">
            <button class="btn btn-secondary btn-xs btn-conv-rollback" ${inst.serverStatus === 'online' && activeSteps.length > 0 ? '' : 'disabled'}>Rollback Entire Conversation</button>
            <button class="btn btn-danger-outline btn-xs btn-conv-del">Delete</button>
          </div>
        </div>
        <div class="conv-steps">
          ${steps.length === 0 ? `<div class="muted">No file edits yet.</div>` : steps.slice(-12).map((s) => `
            <div class="conv-step-row${s.reverted ? ' reverted' : ''}">
              <div>
                <span class="muted">#${s.index}</span>
                <span class="op-pill op-${escapeHtml(s.op)}">${escapeHtml(s.op)}</span>
                <code>${escapeHtml(s.path)}</code>
                <span class="muted">(${escapeHtml(s.tool)})</span>
              </div>
              ${!s.reverted && inst.serverStatus === 'online' ? `<button class="btn btn-ghost btn-xs btn-step-rollback" data-step="${s.index}">Undo from #${s.index}</button>` : `<span class="muted">${s.reverted ? 'Reverted' : ''}</span>`}
            </div>
          `).join('')}
        </div>
      `;
      card.querySelector('.btn-conv-rollback').onclick = () => openHistoryConfirmModal({
        mode: 'rollback-conv',
        instId: inst.id,
        convId: conv.id,
        toStepIndex: 0,
        title: 'Rollback Entire Conversation?',
        msg: `Undo all ${activeSteps.length} active file edit(s) made in "${conv.title || conv.id}" in reverse order?`
      });
      card.querySelector('.btn-conv-del').onclick = () => openHistoryConfirmModal({
        mode: 'delete-conv',
        instId: inst.id,
        convId: conv.id,
        title: 'Delete Conversation Record?',
        msg: `Remove conversation "${conv.title || conv.id}" from the session list? (Files on disk are not changed.)`
      });
      card.querySelectorAll('.btn-step-rollback').forEach((btn) => {
        btn.onclick = () => {
          const idx = Number(btn.dataset.step);
          openHistoryConfirmModal({
            mode: 'rollback-conv',
            instId: inst.id,
            convId: conv.id,
            toStepIndex: Math.max(0, idx - 1),
            title: `Rollback Steps #${idx}–#${steps.length}?`,
            msg: `Undo step #${idx} and all later steps in "${conv.title || conv.id}"?`
          });
        };
      });
      convContainer.appendChild(card);
    }
  }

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
  el('btnClearHistory').disabled = !inst.history.length;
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
        <button class="btn btn-danger-outline btn-xs btn-del-hist" title="Delete history entry">Delete</button>
      `;
      row.querySelector('.btn-del-hist').onclick = () => openHistoryConfirmModal({
        mode: 'delete',
        instId: inst.id,
        entryId: h.id,
        title: 'Delete Rollback History Entry?',
        msg: `Remove saved change record for "${h.path}" (${formatTime(h.ts)})?`
      });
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

function formatCommandLogText(cmd) {
  const header = `Command: ${cmd.command}\nStatus: ${cmd.status}${cmd.code !== null ? ` (exit ${cmd.code})` : ''}\nStarted: ${formatTime(cmd.startTime)}${cmd.endTime ? ` · Ended: ${formatTime(cmd.endTime)}` : ''}`;
  const body = cmd.output && cmd.output.trim() ? cmd.output : '(No output captured yet)';
  return `${header}\n\n${body}`;
}

function updateCmdLogModalIfOpen(inst) {
  if (!state.activeCmdLog || state.activeCmdLog.instId !== inst.id) return;
  const cmd = inst.commands.find((c) => c.id === state.activeCmdLog.cmdId);
  if (!cmd) return;
  el('cmdLogTitle').textContent = `Command: ${cmd.command}`;
  el('cmdLogMeta').textContent = `Status: ${cmd.status}${cmd.code !== null ? ` (exit ${cmd.code})` : ''} · Started: ${formatTime(cmd.startTime)}`;
  const pre = el('cmdLogContent');
  const wasAtBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
  pre.textContent = cmd.output && cmd.output.length ? cmd.output : '(No output captured yet)';
  if (wasAtBottom) pre.scrollTop = pre.scrollHeight;
  const stopBtn = el('btnCmdLogStop');
  if (cmd.status === 'running') {
    stopBtn.classList.remove('hidden');
  } else {
    stopBtn.classList.add('hidden');
  }
}

function openCmdLogModal(inst, cmd) {
  state.activeCmdLog = { instId: inst.id, cmdId: cmd.id };
  updateCmdLogModalIfOpen(inst);
  el('cmdLogModal').classList.remove('hidden');
  const pre = el('cmdLogContent');
  pre.scrollTop = pre.scrollHeight;
}

function renderCommandsTab(inst) {
  const list = el('commandsList');
  list.innerHTML = '';
  if (!inst.commands.length) {
    list.innerHTML = `<div class="muted" style="padding: 8px 0;">No AI commands executed in this session yet.</div>`;
    return;
  }

  // Sort running commands on top (newest first), followed by completed commands (newest first)
  const sorted = [...inst.commands].sort((a, b) => {
    const aRun = a.status === 'running' ? 1 : 0;
    const bRun = b.status === 'running' ? 1 : 0;
    if (aRun !== bRun) return bRun - aRun;
    return (b.startTime || 0) - (a.startTime || 0);
  });

  for (const cmd of sorted) {
    const isRunning = cmd.status === 'running';
    const row = document.createElement('div');
    row.className = `list-row${isRunning ? ' list-row-running' : ''}`;
    row.innerHTML = `
      <div class="row-left">
        <div class="row-title">
          ${isRunning ? `<span class="cmd-running-pill">RUNNING</span>` : ''}
          <code>${escapeHtml(cmd.command)}</code>
        </div>
        <div class="row-sub">Status: ${escapeHtml(cmd.status)} ${cmd.code !== null ? `(exit ${cmd.code})` : ''} · ${formatTime(cmd.startTime)}</div>
      </div>
      <div style="display:flex; gap:6px; flex-shrink:0;">
        <button class="btn btn-secondary btn-xs btn-cmd-view">View Log</button>
        <button class="btn btn-secondary btn-xs btn-cmd-copy">Copy Log</button>
        ${isRunning ? `<button class="btn btn-danger btn-xs btn-cmd-stop">Stop</button>` : ''}
      </div>
    `;
    row.querySelector('.btn-cmd-view').onclick = () => openCmdLogModal(inst, cmd);
    row.querySelector('.btn-cmd-copy').onclick = async () => {
      await window.bridgeApi.copyText(formatCommandLogText(cmd));
      showToast('Copied command log');
    };
    if (isRunning) {
      row.querySelector('.btn-cmd-stop').onclick = async () => {
        await window.bridgeApi.stopCommand(inst.id, cmd.id);
        showToast('Stop signal sent to command');
      };
    }
    list.appendChild(row);
  }

  updateCmdLogModalIfOpen(inst);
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

function openHistoryConfirmModal(action) {
  state.pendingHistoryAction = action;
  el('historyConfirmTitle').textContent = action.title;
  el('historyConfirmMsg').textContent = action.msg;
  el('historyConfirmModal').classList.remove('hidden');
}

function closeHistoryConfirmModal() {
  state.pendingHistoryAction = null;
  el('historyConfirmModal').classList.add('hidden');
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

el('btnAddWorkspaceFolder').onclick = async () => {
  const inst = getSelectedInstance();
  if (!inst) return;
  const folder = await window.bridgeApi.pickFolder();
  if (!folder) return;
  await window.bridgeApi.addFolderToInstance(inst.id, folder);
  showToast('Added workspace folder to instance');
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
  showToast(inst.tunnelProvider === 'tailscale' ? 'Re-syncing Tailscale Funnel...' : 'Regenerating Cloudflare tunnel...');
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

el('tunnelProviderSelect').onchange = async (e) => {
  const inst = getSelectedInstance();
  if (!inst) return;
  await window.bridgeApi.setTunnelProvider(inst.id, e.target.value);
  showToast(`Switched tunnel provider to ${e.target.value === 'tailscale' ? 'Tailscale Funnel' : 'Cloudflare'}`);
};

async function refreshTailscaleStatusUI() {
  const box = el('tsStatusSummary');
  box.innerHTML = '<strong>Status:</strong> <span class="muted">Checking Tailscale...</span>';
  const st = await window.bridgeApi.checkTailscale();
  if (!st.installed) {
    box.innerHTML = `<strong>Status:</strong> <span style="color:var(--red)">Not Installed</span> — <span class="muted">${escapeHtml(st.error)}</span>`;
    return;
  }
  if (!st.connected) {
    box.innerHTML = `<strong>Status:</strong> <span style="color:var(--amber)">${escapeHtml(st.backendState)}</span> — <span class="muted">${escapeHtml(st.error)}</span>`;
    return;
  }
  const httpsText = st.httpsEnabled ? 'HTTPS Ready' : 'Enable HTTPS Certs in Admin -> DNS';
  box.innerHTML = `<strong>Status:</strong> <span style="color:var(--volt)">Connected</span> · <code>${escapeHtml(st.dnsName || 'no MagicDNS')}</code> · <span class="muted">${escapeHtml(httpsText)}</span>`;
}

function openTailscaleGuideModal() {
  el('tailscaleGuideModal').classList.remove('hidden');
  refreshTailscaleStatusUI();
}

el('btnTailscaleGuide').onclick = openTailscaleGuideModal;
el('btnSettingsTailscaleGuide').onclick = openTailscaleGuideModal;
el('btnCheckTailscale').onclick = refreshTailscaleStatusUI;
el('btnGuideBrowseTs').onclick = async () => {
  const picked = await window.bridgeApi.pickTailscaleExe();
  if (!picked) return;
  await window.bridgeApi.updateSettings({ tailscalePath: picked }, false);
  el('setTailscalePath').value = picked;
  showToast('Tailscale CLI path saved');
  refreshTailscaleStatusUI();
};
el('btnBrowseTailscalePath').onclick = async () => {
  const picked = await window.bridgeApi.pickTailscaleExe();
  if (picked) el('setTailscalePath').value = picked;
};
el('btnClearTailscalePath').onclick = () => {
  el('setTailscalePath').value = '';
};
el('btnCmdLogClose').onclick = () => {
  state.activeCmdLog = null;
  el('cmdLogModal').classList.add('hidden');
};

el('btnCmdLogCopy').onclick = async () => {
  if (!state.activeCmdLog) return;
  const inst = state.instances.find((i) => i.id === state.activeCmdLog.instId);
  const cmd = inst && inst.commands.find((c) => c.id === state.activeCmdLog.cmdId);
  if (!cmd) return;
  await window.bridgeApi.copyText(formatCommandLogText(cmd));
  showToast('Copied command log');
};

el('btnCmdLogStop').onclick = async () => {
  if (!state.activeCmdLog) return;
  await window.bridgeApi.stopCommand(state.activeCmdLog.instId, state.activeCmdLog.cmdId);
  showToast('Stop signal sent to command');
};

el('btnCloseTsGuide').onclick = () => el('tailscaleGuideModal').classList.add('hidden');
el('btnOpenTsDownload').onclick = () => window.bridgeApi.openExternal('https://tailscale.com/download');
el('btnOpenTsDns').onclick = () => window.bridgeApi.openExternal('https://login.tailscale.com/admin/dns');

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

el('btnClearHistory').onclick = () => {
  const inst = getSelectedInstance();
  if (!inst || !inst.history.length) return;
  openHistoryConfirmModal({
    mode: 'clear',
    instId: inst.id,
    title: 'Clear All Rollback History?',
    msg: `Delete all ${inst.history.length} saved rollback history entries for "${inst.name}"? This cannot be undone.`
  });
};

el('btnCancelHistoryConfirm').onclick = closeHistoryConfirmModal;
el('btnDoHistoryConfirm').onclick = async () => {
  const act = state.pendingHistoryAction;
  closeHistoryConfirmModal();
  if (!act) return;
  if (act.mode === 'delete') {
    await window.bridgeApi.deleteHistoryEntry(act.instId, act.entryId);
    showToast('Deleted history entry');
  } else if (act.mode === 'clear') {
    await window.bridgeApi.clearHistory(act.instId);
    showToast('Cleared rollback history');
  } else if (act.mode === 'rollback-conv') {
    const res = await window.bridgeApi.rollbackConversation(act.instId, act.convId, act.toStepIndex || 0);
    if (res && res.ok) {
      showToast(`Rolled back ${res.revertedCount} step(s)`);
    } else {
      showToast(`Rollback failed: ${(res && res.error) || 'Unknown error'}`);
    }
  } else if (act.mode === 'delete-conv') {
    await window.bridgeApi.deleteConversation(act.instId, act.convId);
    showToast('Deleted conversation record');
  }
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
  el('setDefaultTunnelProvider').value = s.defaultTunnelProvider || 'cloudflare';
  el('setTailscalePath').value = s.tailscalePath || '';
  el('setDefaultMode').value = s.defaultApprovalMode || 'default';
  el('setBasePort').value = s.basePort || 3737;
  el('setHealthInterval').value = s.tunnelHealthIntervalSec ?? 30;
  el('setAutoCheckpointSec').value = s.autoCheckpointSec ?? 60;
  el('setMaxLogs').value = s.maxLogLines || 500;
  el('setScreenshotRes').value = s.screenshotResolution || '720p';
  el('chkEnableBrowser').checked = s.enableBrowserTool !== false;
  el('chkAllowExternalUrls').checked = Boolean(s.browserAllowExternalUrls);
  el('chkAutoResume').checked = s.autoResumeOnBoot !== false;
  el('chkNotifyRegen').checked = s.notifyLinkRegen !== false;
  el('chkMinimizeToTray').checked = Boolean(s.minimizeToTray);
  el('chkApplyModeExisting').checked = false;
  el('settingsModal').classList.remove('hidden');
};

el('btnCancelSettings').onclick = () => {
  el('settingsModal').classList.add('hidden');
};

el('btnSaveSettings').onclick = async () => {
  const patch = {
    defaultTunnelProvider: el('setDefaultTunnelProvider').value,
    tailscalePath: el('setTailscalePath').value.trim(),
    defaultApprovalMode: el('setDefaultMode').value,
    basePort: Number(el('setBasePort').value) || 3737,
    tunnelHealthIntervalSec: Math.max(0, Number(el('setHealthInterval').value) || 0),
    autoCheckpointSec: Math.max(0, Math.min(300, Number(el('setAutoCheckpointSec').value) ?? 60)),
    maxLogLines: Number(el('setMaxLogs').value) || 500,
    screenshotResolution: el('setScreenshotRes').value,
    enableBrowserTool: el('chkEnableBrowser').checked,
    browserAllowExternalUrls: el('chkAllowExternalUrls').checked,
    autoResumeOnBoot: el('chkAutoResume').checked,
    notifyLinkRegen: el('chkNotifyRegen').checked,
    minimizeToTray: el('chkMinimizeToTray').checked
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

// ==========================================
// External MCPs & Local LLM Hub Modal
// ==========================================
let extMcpsCache = [];
let editingExtIndex = -1;

const EXT_PRESETS = {
  llamacpp: {
    name: 'llama.cpp Server',
    id: 'llamacpp',
    transport: 'openai-http',
    mode: 'direct',
    url: 'http://127.0.0.1:8080/v1',
    model: '',
    apiKey: '',
    timeoutSec: 120
  },
  unsloth: {
    name: 'Unsloth / Strata Engine',
    id: 'local_llm',
    transport: 'openai-http',
    mode: 'direct',
    url: 'http://127.0.0.1:8000/v1',
    model: '',
    apiKey: '',
    timeoutSec: 120
  },
  ollama: {
    name: 'Ollama Local',
    id: 'ollama',
    transport: 'openai-http',
    mode: 'direct',
    url: 'http://127.0.0.1:11434/v1',
    model: '',
    apiKey: '',
    timeoutSec: 120
  },
  blender: {
    name: 'Blender MCP',
    id: 'blender',
    transport: 'stdio',
    mode: 'direct',
    command: 'uvx',
    args: ['blender-mcp'],
    timeoutSec: 120
  },
  'custom-http': {
    name: 'Local HTTP MCP',
    id: 'local_mcp',
    transport: 'http',
    mode: 'direct',
    url: 'http://127.0.0.1:3800/mcp',
    apiKey: '',
    timeoutSec: 120
  },
  'custom-stdio': {
    name: 'Local Stdio MCP',
    id: 'custom_mcp',
    transport: 'stdio',
    mode: 'direct',
    command: 'node',
    args: [],
    timeoutSec: 120
  }
};

function syncExtTransportFields() {
  const tr = el('extTransport').value;
  el('extHttpFields').classList.toggle('hidden', tr === 'stdio');
  el('extStdioFields').classList.toggle('hidden', tr !== 'stdio');
  el('extModelRow').classList.toggle('hidden', tr !== 'openai-http');
}

function readExtEditorConfig() {
  const transport = el('extTransport').value;
  const rawArgs = el('extArgs').value.trim();
  return {
    name: el('extName').value.trim() || el('extId').value.trim() || 'External MCP',
    id: el('extId').value.trim() || el('extName').value.trim() || 'mcp',
    transport,
    mode: el('extMode').value === 'proxy' ? 'proxy' : 'direct',
    enabled: editingExtIndex >= 0 ? extMcpsCache[editingExtIndex].enabled !== false : true,
    url: el('extUrl').value.trim(),
    model: el('extModel').value.trim(),
    apiKey: el('extApiKey').value.trim(),
    timeoutSec: Math.max(5, Math.min(600, Number(el('extTimeout').value) || 120)),
    command: el('extCommand').value.trim(),
    args: rawArgs
  };
}

function openExtEditor(cfg, index = -1) {
  editingExtIndex = index;
  el('extMcpEditorTitle').textContent = index >= 0 ? `Edit Connector: ${cfg.name}` : `Add Connector: ${cfg.name || 'New'}`;
  el('extName').value = cfg.name || '';
  el('extId').value = cfg.id || '';
  el('extTransport').value = cfg.transport || 'openai-http';
  el('extMode').value = cfg.mode === 'proxy' ? 'proxy' : 'direct';
  el('extUrl').value = cfg.url || '';
  el('extModel').value = cfg.model || '';
  el('extApiKey').value = cfg.apiKey || '';
  el('extTimeout').value = cfg.timeoutSec || 120;
  el('extCommand').value = cfg.command || '';
  el('extArgs').value = Array.isArray(cfg.args) ? cfg.args.join(' ') : (cfg.args || '');
  el('extMcpTestStatus').className = 'ext-test-status hidden';
  el('extMcpTestStatus').textContent = '';
  syncExtTransportFields();
  el('extMcpEditor').classList.remove('hidden');
}

function renderExtMcpList() {
  const listEl = el('extMcpList');
  listEl.innerHTML = '';
  if (!extMcpsCache.length) {
    listEl.innerHTML = '<div class="empty-list">No external MCPs or local LLMs configured yet. Use Quick Add above to connect llama.cpp, Unsloth, Strata, or Blender MCP.</div>';
    return;
  }

  extMcpsCache.forEach((cfg, idx) => {
    const row = document.createElement('div');
    row.className = 'list-row';
    const targetDesc = cfg.transport === 'stdio'
      ? `${cfg.command} ${(cfg.args || []).join(' ')}`.trim()
      : (cfg.url || '(no URL)');

    const main = document.createElement('div');
    main.className = 'list-row-main';
    main.innerHTML = `
      <div class="list-row-title">
        <strong>${escapeHtml(cfg.name)}</strong>
        <span class="badge">${escapeHtml(cfg.id)}</span>
        <span class="badge">${escapeHtml(cfg.transport)}</span>
        <span class="badge">${escapeHtml(cfg.mode)}</span>
        ${cfg.enabled === false ? '<span class="badge">disabled</span>' : ''}
      </div>
      <div class="list-row-sub">${escapeHtml(targetDesc)}</div>
    `;

    const actions = document.createElement('div');
    actions.className = 'list-row-actions';

    const btnToggle = document.createElement('button');
    btnToggle.className = 'btn btn-ghost btn-xs';
    btnToggle.textContent = cfg.enabled === false ? 'Enable' : 'Disable';
    btnToggle.onclick = async () => {
      extMcpsCache[idx].enabled = cfg.enabled === false;
      const updated = await window.bridgeApi.updateSettings({ externalMcps: extMcpsCache });
      extMcpsCache = updated.externalMcps || [];
      renderExtMcpList();
    };

    const btnEdit = document.createElement('button');
    btnEdit.className = 'btn btn-secondary btn-xs';
    btnEdit.textContent = 'Edit';
    btnEdit.onclick = () => openExtEditor(cfg, idx);

    const btnDel = document.createElement('button');
    btnDel.className = 'btn btn-danger-outline btn-xs';
    btnDel.textContent = 'Remove';
    btnDel.onclick = async () => {
      extMcpsCache.splice(idx, 1);
      const updated = await window.bridgeApi.updateSettings({ externalMcps: extMcpsCache });
      extMcpsCache = updated.externalMcps || [];
      renderExtMcpList();
      showToast(`Removed ${cfg.name}`);
    };

    actions.append(btnToggle, btnEdit, btnDel);
    row.append(main, actions);
    listEl.appendChild(row);
  });
}

el('btnOpenExternalMcps').onclick = async () => {
  const s = await window.bridgeApi.getSettings();
  extMcpsCache = Array.isArray(s.externalMcps) ? s.externalMcps.map((x) => ({ ...x })) : [];
  el('extMcpEditor').classList.add('hidden');
  renderExtMcpList();
  el('externalMcpsModal').classList.remove('hidden');
};

el('btnCloseExtMcps').onclick = () => {
  el('externalMcpsModal').classList.add('hidden');
};

el('extTransport').onchange = syncExtTransportFields;

document.querySelectorAll('.ext-preset-btn').forEach((btn) => {
  btn.onclick = () => {
    const preset = EXT_PRESETS[btn.dataset.preset];
    if (preset) openExtEditor({ ...preset }, -1);
  };
});

el('btnCancelExtEdit').onclick = () => {
  el('extMcpEditor').classList.add('hidden');
  editingExtIndex = -1;
};

el('btnTestExtMcp').onclick = async () => {
  const statusEl = el('extMcpTestStatus');
  statusEl.className = 'ext-test-status';
  statusEl.textContent = 'Testing connection...';
  statusEl.classList.remove('hidden');
  const res = await window.bridgeApi.testExternalMcp(readExtEditorConfig());
  if (res && res.ok) {
    const toolNames = (res.tools || []).map((t) => t.name).join(', ');
    const modelInfo = res.models && res.models.length ? ` | Models: ${res.models.join(', ')}` : '';
    statusEl.className = 'ext-test-status ok';
    statusEl.textContent = `Connected! Tools (${(res.tools || []).length}): ${toolNames || 'none'}${modelInfo}`;
  } else {
    statusEl.className = 'ext-test-status err';
    statusEl.textContent = `Connection failed: ${(res && res.error) || 'Unknown error'}`;
  }
};

el('btnSaveExtEdit').onclick = async () => {
  const cfg = readExtEditorConfig();
  if (editingExtIndex >= 0) {
    extMcpsCache[editingExtIndex] = cfg;
  } else {
    extMcpsCache.push(cfg);
  }
  const updated = await window.bridgeApi.updateSettings({ externalMcps: extMcpsCache });
  extMcpsCache = updated.externalMcps || [];
  el('extMcpEditor').classList.add('hidden');
  editingExtIndex = -1;
  renderExtMcpList();
  showToast(`Saved ${cfg.name} (live-reloaded to running instances)`);
};
