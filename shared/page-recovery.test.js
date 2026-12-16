'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  PostCommitStallError,
  assertPageAlive,
  isPageClosedError,
  runWithRecovery,
} = require('./page-recovery');
const { openBrowser } = require('./browser-session');

function fakePage(id, { closed = false, url = 'https://example.test/list' } = {}) {
  const state = { id, closed, url, reloads: 0, gotos: [], escaped: 0, screenshots: 0 };
  return {
    state,
    url: () => state.url,
    isClosed: () => state.closed,
    frames: () => [{ url: () => state.url, content: async () => '<html><body>ok</body></html>' }],
    keyboard: { press: async (key) => { if (key === 'Escape') state.escaped++; } },
    locator: () => ({
      first: () => ({ isVisible: async () => false }),
      filter: () => ({ first: () => ({ isVisible: async () => false }) }),
    }),
    screenshot: async ({ path: filePath }) => {
      state.screenshots++;
      fs.writeFileSync(filePath, 'png');
    },
    reload: async () => { state.reloads++; },
    goto: async (nextUrl) => { state.gotos.push(nextUrl); state.url = nextUrl; },
    waitForTimeout: async () => {},
    setDefaultTimeout: () => {},
    on: () => {},
    close: async () => { state.closed = true; },
  };
}

test('超时卡死时先轻补救（Esc+刷新）再重开标签页并最终成功', async () => {
  const shotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-recovery-test-'));
  try {
    const p1 = fakePage('p1');
    const p2 = fakePage('p2');
    let active = p1;
    let recreated = 0;
    const session = {
      get page() { return active; },
      set page(v) { active = v; },
      recreatePage: async () => {
        recreated++;
        active = p2;
        return p2;
      },
    };

    let calls = 0;
    const result = await runWithRecovery(async (ctx) => {
      calls++;
      if (calls === 1) {
        await new Promise((r) => setTimeout(r, 80));
      }
      if (calls === 2) {
        const err = new Error('locator.click: Timeout 5000ms exceeded');
        err.name = 'TimeoutError';
        throw err;
      }
      return `ok:${ctx.page.state.id}`;
    }, {
      label: '测试步骤',
      stage: 'unit-step',
      session,
      getPage: () => active,
      setPage: (p) => { active = p; },
      targetUrl: 'https://example.test/target',
      shotDir,
      log: () => {},
      maxRecoveries: 2,
      stepTimeoutMs: 30,
    });

    assert.equal(result, 'ok:p2');
    assert.equal(calls, 3);
    assert.equal(p1.state.escaped, 1);
    assert.equal(p1.state.reloads, 1);
    assert.equal(recreated, 1);
    assert.deepEqual(p2.state.gotos, ['https://example.test/target']);
    const files = fs.readdirSync(shotDir);
    assert.ok(files.some((f) => f.includes('stall-unit-step-a1') && f.endsWith('.png')));
    assert.ok(files.some((f) => f.includes('stall-unit-step-a2') && f.endsWith('.png')));
  } finally {
    fs.rmSync(shotDir, { recursive: true, force: true });
  }
});

test('页面意外关闭时不再静默跳过，直接触发重开标签页恢复', async () => {
  const p1 = fakePage('p1', { closed: true });
  const p2 = fakePage('p2');
  let active = p1;
  let recreated = 0;
  const session = {
    recreatePage: async () => {
      recreated++;
      return p2;
    },
  };

  assert.equal(isPageClosedError(new Error('page.goto: Target page, context or browser has been closed')), true);

  const result = await runWithRecovery(async (ctx) => {
    assertPageAlive(ctx.page, '打开发货台');
    return ctx.page.state.id;
  }, {
    label: '打开发货台',
    stage: 'open-list',
    session,
    getPage: () => active,
    setPage: (p) => { active = p; },
    targetUrl: 'https://example.test/list',
    log: () => {},
    maxRecoveries: 1,
    stepTimeoutMs: 500,
  });

  assert.equal(result, 'p2');
  assert.equal(recreated, 1);
  assert.equal(p1.state.reloads, 0);
});

test('调用 markCommitted 后发生超时，禁止自动重试提交并保存提交后快照', async () => {
  const shotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-recovery-commit-'));
  try {
    const p1 = fakePage('p1');
    let calls = 0;
    await assert.rejects(
      () => runWithRecovery(async (ctx) => {
        calls++;
        ctx.markCommitted();
        await new Promise((r) => setTimeout(r, 80));
      }, {
        label: '确认发货',
        stage: 'submit-order',
        getPage: () => p1,
        shotDir,
        log: () => {},
        maxRecoveries: 2,
        stepTimeoutMs: 25,
      }),
      (err) => err instanceof PostCommitStallError && err.code === 'POST_COMMIT_STALL'
    );

    assert.equal(calls, 1);
    assert.equal(p1.state.reloads, 0);
    const files = fs.readdirSync(shotDir);
    assert.ok(files.some((f) => f.includes('stall-post-commit-submit-order') && f.endsWith('.png')));
  } finally {
    fs.rmSync(shotDir, { recursive: true, force: true });
  }
});

test('用户浏览器模式下 session.recreatePage 只替换任务标签页且不关闭用户 context', async () => {
  const userTab = fakePage('user-tab');
  const created = [];
  let contextClosed = false;
  const context = {
    pages: () => [userTab, ...created],
    newPage: async () => {
      const next = fakePage(`task-${created.length + 1}`);
      created.push(next);
      return next;
    },
    on: () => {},
    removeListener: () => {},
    close: async () => { contextClosed = true; },
  };
  const browser = {
    contexts: () => [context],
    close: async () => {},
  };
  const chromium = {
    connectOverCDP: async () => browser,
  };

  const session = await openBrowser({
    chromium,
    profileDir: '/tmp/unused',
    browserMode: 'auto',
    browserPort: 9222,
    discover: async () => ({ available: true, endpoint: 'ws://127.0.0.1:9222/devtools/browser/test' }),
    log: () => {},
  });
  assert.equal(session.attached, true);
  const firstTaskPage = session.page;
  assert.deepEqual(session.pages(), [firstTaskPage]);

  const secondTaskPage = await session.recreatePage({ defaultTimeout: 15000 });
  assert.notEqual(secondTaskPage, firstTaskPage);
  assert.equal(firstTaskPage.state.closed, true);
  assert.equal(userTab.state.closed, false);
  assert.equal(contextClosed, false);
  assert.deepEqual(session.pages(), [secondTaskPage]);
  await session.close();
  assert.equal(contextClosed, false);
});
