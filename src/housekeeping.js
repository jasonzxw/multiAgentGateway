import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_RETENTION_DAYS = 14;
export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * Recursively remove files older than `maxAgeMs` inside `dirPath` and prune empty subdirs.
 */
export function pruneOldFiles(dirPath, { maxAgeMs, nowMs = Date.now() } = {}) {
  let removedFiles = 0;
  if (!dirPath || !maxAgeMs || maxAgeMs <= 0) return removedFiles;
  if (!fs.existsSync(dirPath)) return removedFiles;

  function walk(currentDir, isRoot) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, false);
        try {
          if (fs.readdirSync(fullPath).length === 0) {
            fs.rmdirSync(fullPath);
          }
        } catch {
          // ignore
        }
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          if (nowMs - stat.mtimeMs > maxAgeMs) {
            fs.unlinkSync(fullPath);
            removedFiles += 1;
          }
        } catch {
          // ignore
        }
      }
    }

    if (!isRoot) {
      try {
        if (fs.readdirSync(currentDir).length === 0) {
          fs.rmdirSync(currentDir);
        }
      } catch {
        // ignore
      }
    }
  }

  walk(dirPath, true);
  return removedFiles;
}

/**
 * Copy-and-truncate log rotation so launchd's open stdout/stderr file descriptors stay valid.
 */
export function rotateLogIfOversized(logPath, { maxBytes = DEFAULT_MAX_LOG_BYTES } = {}) {
  if (!logPath || !maxBytes || maxBytes <= 0) return false;
  try {
    if (!fs.existsSync(logPath)) return false;
    const stat = fs.statSync(logPath);
    if (!stat.isFile() || stat.size <= maxBytes) return false;
    const backupPath = `${logPath}.1`;
    fs.copyFileSync(logPath, backupPath);
    fs.truncateSync(logPath, 0);
    return true;
  } catch {
    return false;
  }
}

export function runHousekeepingOnce({
  pruneDirs = [],
  logFiles = [],
  retentionDays = DEFAULT_RETENTION_DAYS,
  maxLogBytes = DEFAULT_MAX_LOG_BYTES,
  nowMs = Date.now(),
  log = () => {},
} = {}) {
  const maxAgeMs = retentionDays * 24 * 60 * 60 * 1000;
  let totalRemoved = 0;
  for (const dir of pruneDirs) {
    totalRemoved += pruneOldFiles(dir, { maxAgeMs, nowMs });
  }
  let rotatedCount = 0;
  for (const logFile of logFiles) {
    if (rotateLogIfOversized(logFile, { maxBytes: maxLogBytes })) {
      rotatedCount += 1;
    }
  }
  if (totalRemoved > 0 || rotatedCount > 0) {
    log('info', `[housekeeping] Pruned ${totalRemoved} expired file(s), rotated ${rotatedCount} oversized log(s).`);
  }
  return { totalRemoved, rotatedCount };
}

export function startHousekeeping({
  getConfig,
  logFiles = [],
  intervalMs = 6 * 60 * 60 * 1000,
  log = () => {},
} = {}) {
  const execute = () => {
    const cfg = getConfig();
    const pruneDirs = [
      cfg.weixin?.inboxDir,
      cfg.weixin?.deliverablesDir,
      cfg.feishuInboxDir,
      cfg.telegramInboxDir,
      cfg.a2a?.storageDir,
      path.join(cfg.dataDir, 'replied'),
    ].filter(Boolean);
    return runHousekeepingOnce({
      pruneDirs,
      logFiles,
      retentionDays: cfg.retentionDays || DEFAULT_RETENTION_DAYS,
      maxLogBytes: cfg.maxLogBytes || DEFAULT_MAX_LOG_BYTES,
      log,
    });
  };

  execute();
  const timer = setInterval(execute, intervalMs);
  timer.unref?.();

  return {
    runNow: execute,
    stop() {
      clearInterval(timer);
    },
  };
}
