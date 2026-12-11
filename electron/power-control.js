'use strict';

const { execFile } = require('node:child_process');

const VALID_POWER_ACTIONS = new Set(['sleep', 'hibernate', 'shutdown']);

function normalizePowerAction(action) {
  const clean = String(action || '').trim().toLowerCase();
  if (!VALID_POWER_ACTIONS.has(clean)) {
    throw Object.assign(
      new Error('Invalid power action. Must be "sleep", "hibernate", or "shutdown".'),
      { statusCode: 400 }
    );
  }
  return clean;
}

function getPowerCommandSpec(action, platform = process.platform) {
  const clean = normalizePowerAction(action);

  if (platform === 'win32') {
    if (clean === 'sleep') {
      // System.Windows.Forms.Application.SetSuspendState triggers true Sleep (Suspend)
      // even when Windows hibernation is enabled (unlike rundll32 powrprof.dll which may hibernate).
      return {
        file: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle', 'Hidden',
          '-Command',
          'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false) | Out-Null'
        ],
        label: 'Sleep PC'
      };
    }
    if (clean === 'hibernate') {
      return {
        file: 'shutdown.exe',
        args: ['/h'],
        label: 'Hibernate PC'
      };
    }
    return {
      file: 'shutdown.exe',
      args: ['/s', '/t', '3'],
      label: 'Shut Down PC'
    };
  }

  if (platform === 'darwin') {
    if (clean === 'sleep' || clean === 'hibernate') {
      return {
        file: 'pmset',
        args: ['sleepnow'],
        label: clean === 'hibernate' ? 'Hibernate / Sleep Mac' : 'Sleep Mac'
      };
    }
    return {
      file: 'osascript',
      args: ['-e', 'tell application "System Events" to shut down'],
      label: 'Shut Down Mac'
    };
  }

  // Linux / POSIX
  if (clean === 'sleep') {
    return { file: 'systemctl', args: ['suspend'], label: 'Suspend PC' };
  }
  if (clean === 'hibernate') {
    return { file: 'systemctl', args: ['hibernate'], label: 'Hibernate PC' };
  }
  return { file: 'systemctl', args: ['poweroff'], label: 'Shut Down PC' };
}

function defaultRunner(spec) {
  return new Promise((resolve) => {
    execFile(spec.file, spec.args, { windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        resolve({
          ok: false,
          error: String(stderr || stdout || err.message || 'Power command failed').trim()
        });
        return;
      }
      resolve({ ok: true });
    });
  });
}

function executeSystemPowerAction(action, {
  delayMs = 800,
  platform = process.platform,
  runner = defaultRunner
} = {}) {
  const clean = normalizePowerAction(action);
  const spec = getPowerCommandSpec(clean, platform);
  const delay = Math.max(0, Math.min(5000, Number(delayMs) || 0));

  const runNow = () => Promise.resolve(runner(spec, clean)).catch(() => ({ ok: false }));

  if (delay === 0) {
    return runNow().then((res) => ({
      ok: Boolean(res && res.ok !== false),
      action: clean,
      label: spec.label,
      scheduledInMs: 0,
      error: res && res.error ? res.error : ''
    }));
  }

  const timer = setTimeout(() => {
    runNow();
  }, delay);
  if (typeof timer.unref === 'function') timer.unref();

  return Promise.resolve({
    ok: true,
    action: clean,
    label: spec.label,
    scheduledInMs: delay
  });
}

module.exports = {
  VALID_POWER_ACTIONS,
  normalizePowerAction,
  getPowerCommandSpec,
  executeSystemPowerAction
};
