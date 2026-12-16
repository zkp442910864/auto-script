'use strict';

const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { ORIGIN, fillLogin } = require('./auto-login');

function browserOptions(options = {}) {
  const browserMode = options.browserMode ?? 'profile';
  const browserPort = options.browserPort ?? 9222;
  const headless = options.headless ?? false;
  const defaultZoom = options.defaultZoom ?? 80;
  if (!['auto', 'profile'].includes(browserMode)) throw new Error('未知浏览器方式');
  if (!Number.isSafeInteger(browserPort) || browserPort < 1024 || browserPort > 65535) throw new Error('调试端口必须是 1024–65535 的整数');
  if (typeof headless !== 'boolean') throw new Error('无头模式参数必须是布尔值');
  if (!Number.isSafeInteger(defaultZoom) || defaultZoom < 25 || defaultZoom > 500) throw new Error('默认缩放必须是 25–500 的整数');
  return { browserMode, browserPort, headless, defaultZoom };
}

function parseBoolFlag(name, envValue) {
  if (process.argv.includes(`--${name}`)) return true;
  const withValue = process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const raw = withValue ?? envValue;
  if (raw === undefined || raw === '') return false;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  throw new Error('无头模式参数必须是布尔值');
}

function runtimeOptions() {
  const flag = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  return browserOptions({
    browserMode: flag('browser') ?? process.env.AUTO_BROWSER_MODE,
    browserPort: Number(flag('browser-port') ?? process.env.AUTO_BROWSER_PORT ?? 9222),
    headless: parseBoolFlag('headless', process.env.AUTO_BROWSER_HEADLESS),
    defaultZoom: Number(flag('browser-zoom') ?? process.env.AUTO_BROWSER_ZOOM ?? 80),
  });
}

// Only inspect the explicitly selected loopback port. Never follow redirects or
// trust an advertised websocket pointing at another host/service.
function discoverBrowser(port = 9222) {
  browserOptions({ browserPort: port });
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const request = http.get({ hostname: '127.0.0.1', port, path: '/json/version' }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('error', () => finish({ available: false, reason: '调试端口响应中断' }));
      response.on('data', (chunk) => {
        body += chunk;
        if (body.length > 16384) { finish({ available: false, reason: '调试端口响应无效' }); response.destroy(); }
      });
      response.on('end', () => {
        try {
          const data = JSON.parse(body);
          const endpoint = new URL(data.webSocketDebuggerUrl);
          if (response.statusCode !== 200 || !/Chrome|Chromium|Edg\//.test(data.Browser) || endpoint.protocol !== 'ws:' ||
              !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || Number(endpoint.port) !== port ||
              endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !/^\/devtools\/browser\/[\w-]+$/.test(endpoint.pathname)) throw new Error();
          endpoint.hostname = '127.0.0.1';
          finish({ available: true, endpoint: endpoint.href });
        } catch { finish({ available: false, reason: '该端口不是可连接的 Chrome 调试服务' }); }
      });
    });
    const timer = setTimeout(() => { finish({ available: false, reason: '连接调试端口超时' }); request.destroy(); }, 1500);
    request.on('error', () => finish({ available: false, reason: '未检测到已开启调试端口的 Chrome' }));
  });
}

const LOGIN_URL_RE = /login|passport|sign/i;

function reportTaskPhase(phase, reason = '') {
  try {
    process.send?.({ type: 'task-phase', phase, ...(reason ? { reason } : {}) });
  } catch {}
}

function receiveCredentials(timeoutMs = 3000) {
  if (!process.send || !process.connected) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.removeListener('message', onMessage);
      resolve(value);
    };
    const onMessage = (message) => {
      if (message?.type !== 'login-credentials') return;
      if (typeof message.username !== 'string' || typeof message.password !== 'string') return finish(null);
      finish({ username: message.username, password: message.password, acceptAgreement: message.acceptAgreement === true });
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    process.on('message', onMessage);
    try { process.send({ type: 'login-input-ready' }); } catch { finish(null); }
  });
}

async function isLoginRequired(page) {
  if (LOGIN_URL_RE.test(page.url())) return true;
  try {
    const passwordInput = page.locator?.('input[type="password"]')?.first?.();
    if (passwordInput && await passwordInput.count() > 0 && await passwordInput.isVisible()) return true;
  } catch {}
  return false;
}

async function launchProfileContext({ chromium, profileDir, slowMo, headless, defaultZoom = 80, log }) {
  const launchOptions = headless
    ? {
        channel: 'chrome', headless: true, viewport: { width: 1440, height: 900 },
        args: ['--disable-blink-features=AutomationControlled'], slowMo,
      }
    : {
        channel: 'chrome', headless: false, viewport: null,
        args: ['--start-maximized', '--disable-blink-features=AutomationControlled'], slowMo,
      };
  const context = await chromium.launchPersistentContext(profileDir, launchOptions);
  const page = context.pages()[0] || await context.newPage();
  if (!headless) {
    try {
      await page.goto('chrome://settings/appearance', { waitUntil: 'domcontentloaded', timeout: 5000 });
      const targetZoom = defaultZoom / 100;
      const zoom = await page.evaluate(async (value) => {
        await chrome.settingsPrivate.setDefaultZoom(value);
        return chrome.settingsPrivate.getDefaultZoom();
      }, targetZoom);
      if (Math.abs(zoom - targetZoom) > 0.001) throw new Error('缩放比例未生效');
      log(`独立 Chrome 默认缩放已设为 ${defaultZoom}%`);
    } catch (error) {
      log('无法设置 Chrome 默认缩放：' + error.message);
    }
  }
  await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => undefined }));
  return { context, page };
}

async function openBrowser({ chromium, profileDir, slowMo = 120, cdp = '', browserMode = 'profile', browserPort = 9222, headless = false, defaultZoom = 80, log = console.log, discover = discoverBrowser }) {
  browserOptions({ browserMode, browserPort, headless, defaultZoom });
  let browser;
  let context;
  let page;
  let fallbackReason = '';
  if (cdp || browserMode === 'auto') {
    const found = cdp ? { available: true, endpoint: cdp } : await discover(browserPort);
    if (found.available) {
      try {
        browser = await chromium.connectOverCDP(found.endpoint, { timeout: 4000, slowMo });
        context = browser.contexts()[0];
        if (!context) throw new Error('No default context');
        // Use the existing profile's cookies without navigating an unrelated tab.
        page = await context.newPage();
      } catch (error) {
        await browser?.close().catch(() => {});
        browser = null;
        if (cdp) throw error;
        fallbackReason = 'Chrome 连接或新建任务标签页失败';
      }
    } else fallbackReason = found.reason;
    if (fallbackReason) log(`用户浏览器不可用：${fallbackReason}；回退到原来的独立 Chrome。`);
  }
  const attached = Boolean(browser);
  let isHeadless = false;
  if (!attached) {
    isHeadless = Boolean(headless);
    log(isHeadless ? '以无头模式启动独立 Chrome（后台运行，未登录时将自动弹出窗口）。' : '启动独立 Chrome，使用原来的共享登录配置。');
    const launched = await launchProfileContext({ chromium, profileDir, slowMo, headless: isHeadless, defaultZoom, log });
    context = launched.context;
    page = launched.page;
  } else log('已连接用户浏览器：复用登录状态，在新标签页中操作。结束时仅断开连接，保留浏览器和标签页。');

  // Track only task pages/popups when attached, so snapshots and login checks
  // cannot include unrelated tabs in the user's browser.
  const taskPages = new Set([page]);
  const watchPage = async (candidate) => {
    try { if (taskPages.has(await candidate.opener())) taskPages.add(candidate); } catch {}
  };
  if (attached) context.on('page', watchPage);
  let closing;
  const session = {
    context,
    page,
    browser,
    attached,
    headless: isHeadless,
    info: { mode: attached ? 'attached' : 'profile', headless: isHeadless, fallbackReason },
    pages: () => attached ? [...taskPages].filter((item) => !item.isClosed()) : session.context.pages(),
  };
  session.recreatePage = async ({ defaultTimeout = 20000, onDialog } = {}) => {
    const prev = session.page;
    const next = await session.context.newPage();
    if (attached) {
      taskPages.add(next);
      taskPages.delete(prev);
    }
    if (typeof defaultTimeout === 'number' && defaultTimeout > 0) {
      next.setDefaultTimeout?.(defaultTimeout);
    }
    if (typeof onDialog === 'function') {
      next.on?.('dialog', onDialog);
    }
    if (prev && prev !== next && !prev.isClosed?.()) {
      await prev.close().catch(() => {});
    }
    session.page = next;
    return next;
  };
  const close = () => {
    if (!closing) {
      session.context.removeListener('page', watchPage);
      // With connectOverCDP, browser.close disconnects the transport. Never
      // close the user's default context (that would close their other tabs).
      closing = Promise.resolve().then(() => attached ? browser.close() : session.context.close()).catch(() => {});
    }
    return closing;
  };
  session.close = close;
  session.ensureLoggedIn = async (targetUrl, { credentials = null, settleMs = 800, loginTimeoutMs = 300000, autoLoginTimeoutMs = 15000, autoLogin = fillLogin } = {}) => {
    const clearCredentials = () => {
      if (credentials && typeof credentials === 'object') {
        credentials.username = '';
        credentials.password = '';
      }
    };
    const markSaved = async () => {
      if (!session.attached && profileDir) {
        await fs.writeFile(path.join(profileDir, '.login-state.json'), JSON.stringify({ savedAt: new Date().toISOString() }), { mode: 0o600 }).catch(() => {});
      }
      process.send?.({ type: 'login-saved' });
    };
    if (!session.headless && !(credentials?.username && credentials?.password)) return session.page;
    log(`${session.headless ? '无头模式' : ''}检测登录状态：${targetUrl}`);
    await session.page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 90000 }).catch((error) => log('导航异常：', error.message));
    if (settleMs > 0) await session.page.waitForTimeout?.(settleMs);
    if (!(await isLoginRequired(session.page))) {
      clearCredentials();
      if (session.headless) log('无头模式登录状态正常，继续后台执行。');
      return session.page;
    }

    let autoLoginReason = '';
    if (credentials?.username && credentials?.password) {
      log('⚠️ 检测到未登录，尝试自动登录…');
      let stage = '识别登录表单';
      try {
        const origin = (() => { try { return new URL(targetUrl).origin; } catch { return ORIGIN; } })();
        const result = await autoLogin(session.page, credentials, origin, autoLoginTimeoutMs, (value) => { stage = value; });
        if (result === 'submitted') {
          await session.page.waitForURL((u) => !LOGIN_URL_RE.test(u.toString()), { timeout: autoLoginTimeoutMs });
          if (settleMs > 0) await session.page.waitForTimeout?.(settleMs);
          if (!(await isLoginRequired(session.page))) {
            await markSaved();
            log(session.headless ? '自动登录成功，继续无头后台执行。' : '自动登录成功，继续执行。');
            await session.page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 90000 }).catch((error) => log('导航异常：', error.message));
            return session.page;
          }
          autoLoginReason = '提交后仍停留在登录页（可能需要验证码或密码有误）';
        } else {
          autoLoginReason = {
            'agreement-required': '尚未勾选登录协议授权，无法自动提交',
            filled: '已填写账号密码但未找到登录按钮',
            manual: '未识别到账号密码登录表单',
          }[result] || '自动登录未完成';
        }
      } catch (error) {
        // Never log raw Playwright errors as they may contain the password.
        autoLoginReason = `${stage}${error?.name === 'TimeoutError' ? '超时' : '失败'}（可能需要验证码或手动确认）`;
      } finally {
        clearCredentials();
      }
      log(`⚠️ 自动登录未成功：${autoLoginReason}；转为手动登录。`);
    } else {
      clearCredentials();
    }

    if (session.headless && !session.attached) {
      log('⚠️ 无头模式下需要手动登录，正在切换为可见 Chrome 窗口…');
      await session.context.close().catch(() => {});
      const headed = await launchProfileContext({ chromium, profileDir, slowMo, headless: false, defaultZoom, log });
      session.context = headed.context;
      session.page = headed.page;
      session.headless = false;
      session.info = { mode: 'profile', headless: false, fallbackReason: autoLoginReason ? `无头自动登录失败（${autoLoginReason}），已切换可见窗口手动登录` : '无头模式未登录，已切换为可见窗口手动登录' };
      process.send?.({ type: 'browser-session', ...session.info });
      await session.page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 90000 }).catch((error) => log('导航异常：', error.message));
    }
    log('⚠️ 请在打开的浏览器窗口里手动完成登录（最长等 5 分钟）…');
    reportTaskPhase('waiting-human', '等待手动登录');
    try {
      await session.page.waitForURL((u) => !LOGIN_URL_RE.test(u.toString()), { timeout: loginTimeoutMs });
    } finally {
      reportTaskPhase('running');
    }
    await markSaved();
    log('登录完成，继续。');
    await session.page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 90000 }).catch((error) => log('导航异常：', error.message));
    return session.page;
  };
  process.send?.({ type: 'browser-session', ...session.info });
  return session;
}

// Install termination handlers before the first startup await. A stop during
// CDP discovery/Chrome launch must wait for ownership-aware cleanup as well.
async function openTaskBrowser(options) {
  let stopping = false;
  const opening = openBrowser(options);
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    const session = await opening.catch(() => null);
    await session?.close();
    process.exit(143);
  };
  const remove = () => {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    process.removeListener('disconnect', stop);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  if (process.send) process.once('disconnect', stop);
  try {
    const session = await opening;
    const close = session.close;
    session.close = () => { remove(); return close(); };
    if (stopping) return await new Promise(() => {}); // stop() owns cleanup and exit
    return session;
  } catch (error) { remove(); throw error; }
}

module.exports = { browserOptions, runtimeOptions, discoverBrowser, receiveCredentials, isLoginRequired, reportTaskPhase, openBrowser, openTaskBrowser };
