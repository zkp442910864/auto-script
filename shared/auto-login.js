'use strict';

const ORIGIN = 'https://seller.kuajingmaihuo.com';

async function firstVisible(locator) {
  for (let i = 0; i < await locator.count(); i++) {
    const item = locator.nth(i);
    if (await item.isVisible() && await item.isEnabled()) return item;
  }
  return null;
}

// One attempt only: a rejected password or a verification prompt is left to the user.
// Never log Playwright fill errors: their call logs can contain the password.
async function tryFillLogin(page, credentials, origin, onStep) {
  for (const frame of page.frames()) {
    if (new URL(frame.url(), origin).origin !== origin) continue;
    // Verified on the actual seller login page: it opens in QR mode; phone
    // and email have separate tabs and different account input IDs.
    const email = credentials.username.includes('@');
    const accountId = email ? '#userEmailId' : '#usernameId';
    const tab = await firstVisible(frame.getByText(email ? '邮箱登录' : '手机号登录', { exact: true }));
    if (tab && !await firstVisible(frame.locator(accountId))) {
      onStep(email ? '切换邮箱登录' : '切换手机号登录');
      await tab.click({ timeout: 5000 });
      await frame.locator(accountId).waitFor({ state: 'visible', timeout: 5000 });
    }
    let password = await firstVisible(frame.locator('input[type="password"]'));
    if (!password) {
      const switcher = await firstVisible(frame.getByText(/^(账号密码登录|密码登录|使用密码登录|账号登录)$/));
      if (switcher) {
        await switcher.click({ timeout: 3000 });
        await frame.locator('input[type="password"]').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        password = await firstVisible(frame.locator('input[type="password"]'));
      }
    }
    if (!password) continue;
    const account = await firstVisible(frame.locator(accountId)) || await firstVisible(frame.getByPlaceholder(/账号|账户|手机|邮箱|用户名/)) ||
      await firstVisible(frame.locator('input[autocomplete="username"], input[name="username"], input[name="account"], input[type="tel"], input[type="email"]'));
    if (!account) continue;
    onStep('填写账号');
    await account.fill(credentials.username, { timeout: 5000 });
    onStep('填写密码');
    await password.fill(credentials.password, { timeout: 5000 });
    const agreement = frame.locator('input[type="checkbox"]').first();
    if (await agreement.count() && !await agreement.isChecked()) {
      if (!credentials.acceptAgreement) return 'agreement-required';
      onStep('勾选登录协议');
      // The visible square covers the native input. The label also contains
      // agreement links, so its complete text is longer than this phrase.
      const square = await firstVisible(frame.locator('[data-testid="beast-core-checkbox-checkIcon"]').filter({ has: agreement }));
      const label = await firstVisible(frame.getByText('我已阅读并同意', { exact: false }));
      if (square) await square.click({ timeout: 5000 });
      else if (label) await label.click({ timeout: 5000, position: { x: 4, y: 4 } });
      else await agreement.check({ timeout: 5000 });
      if (!await agreement.isChecked()) return 'agreement-required';
    }
    const submit = await firstVisible(frame.getByRole('button', { name: /^登\s*录$/ })) ||
      await firstVisible(frame.locator('button[type="submit"], input[type="submit"]'));
    if (!submit) return 'filled';
    onStep('提交登录');
    await submit.click({ timeout: 5000 });
    return 'submitted';
  }
  return 'manual';
}

async function fillLogin(page, credentials, origin = ORIGIN, timeout = 15000, onStep = () => {}) {
  const deadline = Date.now() + timeout;
  do {
    const result = await tryFillLogin(page, credentials, origin, onStep);
    if (result !== 'manual') return result;
    // The login form is commonly rendered by the SPA after DOMContentLoaded.
    if (Date.now() >= deadline) return 'manual';
    await page.waitForTimeout(250);
  } while (!page.isClosed());
  return 'manual';
}

module.exports = { ORIGIN, firstVisible, fillLogin };
