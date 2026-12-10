'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let migratedDefaultOnce = false;

function isDirEmptyOrMissing(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return true;
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return false;
    return fs.readdirSync(dirPath).length === 0;
  } catch (e) {
    return false;
  }
}

/**
 * Copies legacy ~/.bridge data into ~/.vizbridge when ~/.bridge exists and ~/.vizbridge
 * does not exist or is completely empty. Non-destructive: keeps ~/.bridge intact as backup.
 */
function migrateLegacyBridgeHome(legacyDir, targetDir) {
  if (!legacyDir || !targetDir) return { migrated: false, reason: 'invalid-path' };
  if (path.resolve(legacyDir).toLowerCase() === path.resolve(targetDir).toLowerCase()) {
    return { migrated: false, reason: 'same-dir' };
  }
  if (!fs.existsSync(legacyDir)) {
    return { migrated: false, reason: 'no-legacy' };
  }
  try {
    if (!fs.statSync(legacyDir).isDirectory()) {
      return { migrated: false, reason: 'legacy-not-dir' };
    }
    if (!isDirEmptyOrMissing(targetDir)) {
      return { migrated: false, reason: 'target-not-empty' };
    }
    const legacyEntries = fs.readdirSync(legacyDir);
    if (legacyEntries.length === 0) {
      return { migrated: false, reason: 'legacy-empty' };
    }
    fs.mkdirSync(targetDir, { recursive: true });
    fs.cpSync(legacyDir, targetDir, { recursive: true, force: false, errorOnExist: false });
    return { migrated: true, copiedEntries: legacyEntries.length };
  } catch (e) {
    return { migrated: false, reason: 'error', error: e.message };
  }
}

function getVizBridgeHomeDir(customDir) {
  if (customDir && String(customDir).trim()) {
    return String(customDir).trim();
  }
  const home = os.homedir();
  const targetDir = path.join(home, '.vizbridge');
  if (!migratedDefaultOnce) {
    migratedDefaultOnce = true;
    const legacyDir = path.join(home, '.bridge');
    migrateLegacyBridgeHome(legacyDir, targetDir);
  }
  return targetDir;
}

module.exports = {
  getVizBridgeHomeDir,
  migrateLegacyBridgeHome,
  isDirEmptyOrMissing
};
