#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { once } = require('node:events');
const { openBrowser, runtimeOptions } = require('../shared/browser-session');
const { ORIGIN, firstVisible, fillLogin } = require('../shared/auto-login');

async function isLoggedIn(page) {
  if (page.isClosed() || !page.url().startsWith(`${ORIGIN}/main/`)) return false;
  if (await firstVisible(page.locator('input[type="password"]'))) return false;
  return Boolean(await firstVisible(page.getByText(/^(发货台|发货单列表|创建发货单|退出登录|切换店铺)$/)));
}

async function captureLoginPage(page, directory, name) {
  await fs.mkdir(directory, { recursive: true });
  const filename = `login-${name}-${Date.now()}`;
  const fields = await page.locator('input').evaluateAll((nodes) => nodes.map((node) => ({
    id: node.id, name: node.name, type: node.type, placeholder: node.placeholder,
    disabled: node.disabled, checked: node.type === 'checkbox' ? node.checked : undefined,
  })));
  const texts = await page.locator('button').allTextContents();
  await page.screenshot({ path: path.join(directory, `${filename}.png`), fullPage: true, mask: [page.locator('input')] });
  await fs.writeFile(path.join(directory, `${filename}.json`), JSON.stringify({ url: page.url(), capturedAt: new Date().toISOString(), fields, buttons: texts }, null, 2));
  return filename;
}

async function openSession({ chromium, profileDir, credentials, probe = false, log = console.log, onSaved = () => {}, onRequired = () => {}, ...browserConfig }) {
  const session = await openBrowser({ chromium, profileDir, log, ...browserConfig, headless: false });
  const { context, page } = session;
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  const keepAlive = setInterval(() => {}, 60000);
  let timer;
  const ended = () => {
    clearInterval(keepAlive); clearInterval(timer);
    resolveClosed();
  };
  context.once('close', ended);
  if (session.attached) {
    session.browser.once('disconnected', ended);
    page.once('close', () => { ended(); session.close(); });
  } else {
    const watchPage = (candidate) => candidate.once('close', () => {
      if (!context.pages().length) session.close();
    });
    context.pages().forEach(watchPage);
    context.on('page', watchPage);
  }
  const prepare = async () => {
    let stage = '打开页面';
    try {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      });
      await page.goto(probe ? `${ORIGIN}/login` : `${ORIGIN}/main/order-manager/shipping-desk`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      if (probe) {
        const directory = path.join(__dirname, 'shots');
        await page.getByText('手机号登录', { exact: true }).waitFor({ state: 'visible', timeout: 20000 });
        for (const [name, tab] of [['qr', null], ['phone', '手机号登录'], ['email', '邮箱登录']]) {
          if (tab) await page.getByText(tab, { exact: true }).click();
          log(`登录页面快照已保存：${await captureLoginPage(page, directory, name)}`);
        }
        log('快照完成，Chrome 保持打开；请关闭窗口或手动停止。');
        return;
      }
      if (credentials.username) {
        // An existing valid session needs no login attempt.
        stage = '识别登录表单';
        const result = await isLoggedIn(page) ? 'saved' : await fillLogin(page, credentials, ORIGIN, 15000, (value) => { stage = value; });
        log({ saved: '已复用登录状态。', submitted: '已自动切换登录方式、填写账号密码并提交登录；如出现验证码，请在 Chrome 中完成。', filled: '已填写账号密码，请在 Chrome 中确认登录。', 'agreement-required': '请先在 Chrome 中阅读并同意登录协议，再确认登录；或停止后在控制台授权自动勾选。', manual: '未找到账号密码表单，请在 Chrome 中手动继续。' }[result]);
      } else log('已打开页面并复用浏览器登录信息；若登录已失效，请在 Chrome 中重新登录。');
    } catch (error) {
      if (!context.pages().length) return;
      // Raw Playwright errors can include the password passed to fill().
      log(`自动登录未完成：${stage}${error.name === 'TimeoutError' ? '超时' : '失败'}。Chrome 保持打开，可手动继续或停止后重试。`);
    } finally {
      credentials.username = '';
      credentials.password = '';
    }
    log('前置准备会话已就绪：可手动完成登录、选择店铺等操作。完成后请关闭任务页面或点击「停止准备」，再运行后续脚本。');
    let checking = false;
    let saved = false;
    let required = false;
    const check = async () => {
      if (checking || saved) return;
      checking = true;
      try {
        for (const candidate of session.pages()) {
          if (!await isLoggedIn(candidate)) {
            if (!required && candidate.url().startsWith(`${ORIGIN}/login`)) {
              required = true;
              if (!session.attached) await fs.rm(path.join(profileDir, '.login-state.json'), { force: true });
              onRequired();
            }
            continue;
          }
          if (!session.attached) await fs.writeFile(path.join(profileDir, '.login-state.json'), JSON.stringify({ savedAt: new Date().toISOString() }), { mode: 0o600 });
          saved = true;
          log(session.attached ? '已确认用户浏览器登录状态；后续请继续连接该浏览器。' : '登录状态已保存在本机，后续可直接打开页面。');
          onSaved();
          clearInterval(timer);
          break;
        }
      } catch { /* Navigation and closed tabs are normal during manual preparation. */ }
      finally { checking = false; }
    };
    if (context.pages().length) {
      timer = setInterval(check, 2000);
      await check();
    }
  };
  return { context, page, closed, prepare, close: session.close };
}

async function main() {
  if (process.argv.slice(2).some((arg) => arg !== '--probe' && !/^--(browser|browser-port)=/.test(arg))) throw new Error('未知参数');
  const browserConfig = runtimeOptions();
  const { chromium } = require('../shipping-auto/node_modules/playwright-core');
  let session;
  let launching;
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    // A stop during Chrome startup must also close the window once it launches.
    if (launching) session = await launching.catch(() => null);
    if (session) await session.close();
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.once('disconnect', stop);
  let credentials = { username: '', password: '' };
  if (process.send) {
    const received = once(process, 'message');
    process.send({ type: 'login-input-ready' });
    const [message] = await received;
    if (message?.type !== 'login-credentials' || typeof message.username !== 'string' || typeof message.password !== 'string') throw new Error('登录信息格式错误');
    credentials = { username: message.username, password: message.password, acceptAgreement: message.acceptAgreement === true };
  }
  const profileDir = path.resolve(__dirname, '../shipping-auto/.pw-profile');
  launching = openSession({ chromium, profileDir, credentials, ...browserConfig, probe: process.argv.includes('--probe'), onSaved: () => process.send?.({ type: 'login-saved' }), onRequired: () => process.send?.({ type: 'login-required' }) });
  session = await launching;
  if (stopping) return;
  session.closed.then(() => process.exit(0));
  await session.prepare();
  await session.closed;
}

if (require.main === module) main().catch(() => {
  console.error('无法启动登录准备会话，请确认 Chrome 已安装、依赖已安装，且没有其他窗口占用该登录配置。');
  process.exit(1);
});

module.exports = { fillLogin, openSession, captureLoginPage };
