'use strict';

const { failureSnapshot } = require('./failure-snapshot');

class StallTimeoutError extends Error {
  constructor(label, timeoutMs) {
    super(`${label}超过 ${Math.round(timeoutMs / 1000)} 秒未完成，疑似卡死`);
    this.name = 'StallTimeoutError';
    this.code = 'STALL_TIMEOUT';
    this.stage = label;
    this.timeoutMs = timeoutMs;
  }
}

class PostCommitStallError extends Error {
  constructor(label, cause) {
    super(`${label}在提交后出现异常或超时，已停止自动重试提交以避免重复操作：${cause?.message || cause}`);
    this.name = 'PostCommitStallError';
    this.code = 'POST_COMMIT_STALL';
    this.stage = label;
    this.cause = cause;
  }
}

const PAGE_CLOSED_RE = /Target page, context or browser has been closed|Target closed|Page closed|Browser has been closed|Context has been closed|Session closed/i;
const TIMEOUT_RE = /Timeout|timed out|STALL_TIMEOUT|疑似卡死|超时/i;
const TRANSIENT_RE = /Execution context was destroyed|Navigation failed because page was closed|frame was detached|net::ERR_|ERR_ABORTED|ERR_TIMED_OUT|ERR_CONNECTION/i;

function isPageClosedError(error) {
  const message = String(error?.message || error || '');
  return PAGE_CLOSED_RE.test(message);
}

function isTimeoutError(error) {
  if (!error) return false;
  if (error.name === 'TimeoutError' || error.name === 'StallTimeoutError' || error.code === 'STALL_TIMEOUT') return true;
  return TIMEOUT_RE.test(String(error.message || error));
}

function isRecoverableError(error) {
  if (!error || error.code === 'POST_COMMIT_STALL') return false;
  if (isPageClosedError(error) || isTimeoutError(error)) return true;
  return TRANSIENT_RE.test(String(error.message || error));
}

function assertPageAlive(page, label = '页面操作') {
  if (!page || page.isClosed?.()) {
    throw new Error(`${label}失败：Target page, context or browser has been closed`);
  }
}

function withTimeout(fnOrPromise, timeoutMs, label = '当前步骤') {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return typeof fnOrPromise === 'function' ? Promise.resolve().then(fnOrPromise) : Promise.resolve(fnOrPromise);
  }
  let timer;
  const task = typeof fnOrPromise === 'function' ? Promise.resolve().then(fnOrPromise) : Promise.resolve(fnOrPromise);
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new StallTimeoutError(label, timeoutMs)), timeoutMs);
  });
  return Promise.race([task, timeout]).finally(() => clearTimeout(timer));
}

async function dismissInterference(page, log = console.log) {
  if (!page || page.isClosed?.()) return false;
  let dismissed = false;
  try {
    await page.keyboard?.press?.('Escape').catch(() => {});
    const modalSel = '[data-testid="beast-core-modal"], [role="dialog"], [class*="Modal"], [class*="modal"], [class*="Dialog"], [class*="dialog"]';
    const closeSelectors = [
      `${modalSel} button[aria-label="Close"]`,
      `${modalSel} [aria-label="close"]`,
      `${modalSel} .close`,
    ];
    for (const sel of closeSelectors) {
      const loc = page.locator?.(sel)?.first?.();
      if (loc && await loc.isVisible?.().catch(() => false)) {
        await loc.click({ timeout: 2000 }).catch(() => {});
        dismissed = true;
        break;
      }
    }
    if (!dismissed && page.locator) {
      const safeBtn = page
        .locator(`${modalSel} button, ${modalSel} a[role="button"]`)
        .filter({ hasText: /^(我知道了|知道了|关闭|稍后再说|暂不处理|取消)$/ })
        .first();
      if (await safeBtn.isVisible?.().catch(() => false)) {
        await safeBtn.click({ timeout: 2000 }).catch(() => {});
        dismissed = true;
      }
    }
    if (dismissed) log('  ↻ 已尝试关闭遮挡弹窗/干扰层');
  } catch {}
  return dismissed;
}

function safeSlug(text) {
  return String(text || 'step')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'step';
}

async function recoverPage({
  session,
  page,
  targetUrl,
  stage = 'step',
  shotDir,
  log = console.log,
  attempt = 1,
  recreate = false,
  defaultTimeout = 20000,
  onDialog,
} = {}) {
  let currentPage = page || session?.page;
  const closed = !currentPage || currentPage.isClosed?.();
  const currentUrl = closed ? '(页面已关闭)' : (() => { try { return currentPage.url(); } catch { return '(未知URL)'; } })();
  log(`⚠️ [${stage}] 触发卡死/异常补救（第 ${attempt} 次），当前页面：${currentUrl}`);

  if (!closed && shotDir) {
    await failureSnapshot(currentPage, shotDir, `stall-${safeSlug(stage)}-a${attempt}`, log);
  }

  const shouldRecreate = recreate || closed || attempt >= 2;
  if (!shouldRecreate) {
    await dismissInterference(currentPage, log);
    log(`  ↻ [${stage}] 尝试刷新当前页面…`);
    try {
      await currentPage.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
      await currentPage.waitForTimeout?.(800).catch(() => {});
      if (!currentPage.isClosed?.()) return currentPage;
    } catch (reloadErr) {
      log(`  ⚠️ 刷新失败（${reloadErr.message}），尝试重新打开目标页…`);
      if (targetUrl && !currentPage.isClosed?.()) {
        try {
          await currentPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
          await currentPage.waitForTimeout?.(800).catch(() => {});
          if (!currentPage.isClosed?.()) return currentPage;
        } catch {}
      }
    }
  }

  if (session?.recreatePage) {
    log(`  ↻ [${stage}] 尝试重开任务标签页并重新加载…`);
    currentPage = await session.recreatePage({ defaultTimeout, onDialog });
    if (targetUrl) {
      await currentPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await currentPage.waitForTimeout?.(800).catch(() => {});
    }
    return currentPage;
  }

  if (!currentPage || currentPage.isClosed?.()) {
    throw new Error(`[${stage}] 页面已关闭且无法重建标签页`);
  }
  if (targetUrl) {
    await currentPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await currentPage.waitForTimeout?.(800).catch(() => {});
  }
  return currentPage;
}

async function runWithRecovery(fn, {
  label = '业务步骤',
  stage = 'step',
  session = null,
  getPage,
  setPage,
  targetUrl = '',
  shotDir = '',
  log = console.log,
  maxRecoveries = 2,
  stepTimeoutMs = 90000,
  defaultTimeout = 20000,
  onDialog,
} = {}) {
  let attempt = 0;
  while (true) {
    let committed = false;
    const page = getPage ? getPage() : session?.page;
    const ctx = {
      page,
      attempt,
      markCommitted: () => { committed = true; },
      isCommitted: () => committed,
    };
    try {
      return await withTimeout(() => fn(ctx), stepTimeoutMs, label);
    } catch (error) {
      if (committed) {
        const livePage = getPage ? getPage() : session?.page;
        if (livePage && !livePage.isClosed?.() && shotDir) {
          await failureSnapshot(livePage, shotDir, `stall-post-commit-${safeSlug(stage)}`, log);
        }
        throw new PostCommitStallError(label, error);
      }
      if (attempt >= maxRecoveries || !isRecoverableError(error)) {
        throw error;
      }
      attempt++;
      log(`⚠️ [${label}] 执行异常：${error?.message || error}`);
      const recovered = await recoverPage({
        session,
        page: getPage ? getPage() : session?.page,
        targetUrl,
        stage,
        shotDir,
        log,
        attempt,
        recreate: isPageClosedError(error),
        defaultTimeout,
        onDialog,
      });
      if (setPage) setPage(recovered);
    }
  }
}

module.exports = {
  StallTimeoutError,
  PostCommitStallError,
  isPageClosedError,
  isTimeoutError,
  isRecoverableError,
  assertPageAlive,
  withTimeout,
  dismissInterference,
  recoverPage,
  runWithRecovery,
};
