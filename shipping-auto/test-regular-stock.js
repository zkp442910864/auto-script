'use strict';

const http = require('node:http');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { CFG, processRegularStock, processOverseasStock, runStockPreparation } = require('./index.js');

const shops = ['店铺甲', '店铺乙', '店铺丙'];

function shopHeader(shop) {
  return `<div class="account-info_accountInfo__test" style="width:max-content">
    <div class="account-info_mallInfo__test"><span data-testid="beast-core-ellipsis"><span>${shop}</span></span></div>
    <div class="account-info_accountInfoSection__test" hidden>
      <div class="account-info_renderMallList__test">${shops.map((name) => `
        <div class="account-info_mallSection__test">
          <div class="account-info_mallName__test">${name}</div>
          ${name === shop ? '<span>当前登录</span>' : '<button class="account-info_operatorBtn__test">切换</button>'}
        </div>`).join('')}</div>
    </div>
  </div>`;
}

function buildRegularStockHtml({ authorizationChecked, opensPopup, shop, authorizationRedirect } = {}) {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>普通备货建议</title></head>
<body>
  ${shop ? shopHeader(shop) : ''}
  <div class="tabs-top">
    <div class="TAB_cardLabel_5-120-1" data-testid="beast-core-tab-itemLabel" id="tab-regular">
      <span>常规备货</span><div>47</div>
    </div>
    <div class="TAB_cardLabel_5-120-1 TAB_active_5-120-1" data-testid="beast-core-tab-itemLabel" id="tab-overseas">
      <span>海外备货</span><div>16</div>
    </div>
  </div>
  <div class="tabs-status">
    <div class="TAB_capsuleLabel_5-120-1" data-testid="beast-core-tab-itemLabel" id="tab-pending">
      <span>待发货 47</span>
    </div>
    <div class="TAB_capsuleLabel_5-120-1 TAB_active_5-120-1" data-testid="beast-core-tab-itemLabel" id="tab-all">
      <span>全部 8094</span>
    </div>
  </div>
  <div class="toolbar">
    <button disabled class="BTN_outerWrapper_5-120-1 BTN_gray_5-120-1 BTN_disabled_5-120-1" data-testid="beast-core-button" type="button" id="btn-batch-join">
      <span>批量加入发货台</span>
    </button>
  </div>
  <table>
    <thead class="TB_thead_5-120-1" data-testid="beast-core-table-middle-thead">
      <tr class="TB_tr_5-120-1" data-testid="beast-core-table-header-tr">
        <th class="TB_checkCell_5-120-1">
          <label class="CBX_outerWrapper_5-120-1" data-testid="beast-core-checkbox" data-checked="false" data-indeterminate="false" id="select-all">
            <div data-testid="beast-core-checkbox-checkIcon"><input type="checkbox"></div>
          </label>
        </th>
        <th>备货单号</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>
          <label class="CBX_outerWrapper_5-120-1" data-testid="beast-core-checkbox" data-checked="false" id="row-cbx-1">
            <div data-testid="beast-core-checkbox-checkIcon"><input type="checkbox"></div>
          </label>
        </td>
        <td>WB2612054556311</td>
        <td><a disabled="" class="BTN_outerWrapper_5-120-1 BTN_disabled_5-120-1" data-testid="beast-core-button-link"><span>加入发货台</span></a></td>
      </tr>
      <tr>
        <td>
          <label class="CBX_outerWrapper_5-120-1" data-testid="beast-core-checkbox" data-checked="false" id="row-cbx-2">
            <div data-testid="beast-core-checkbox-checkIcon"><input type="checkbox"></div>
          </label>
        </td>
        <td>WB2612074930324</td>
        <td><a class="BTN_outerWrapper_5-120-1" data-testid="beast-core-button-link"><span>加入发货台</span></a></td>
      </tr>
    </tbody>
  </table>
  <ul data-testid="beast-core-pagination" data-status="beast-core-pagination-20-1">
    <li class="PGT_totalText_5-120-1">共有 47 条</li>
    <li class="PGT_sizeChanger_5-120-1">
      每页
      <div data-testid="beast-core-select" id="page-size-select">
        <div data-testid="beast-core-select-header" id="page-size-header">
          <input readonly type="text" data-testid="beast-core-select-htmlInput" id="page-size-input" value="20">
        </div>
      </div>
      条
    </li>
    <li data-testid="beast-core-pagination-next" class="PGT_next_5-120-1" id="next-page">&gt;</li>
  </ul>
  <div id="portal-root"></div>
  <div id="modal-root"></div>
  ${authorizationChecked === undefined ? '' : `
  <div data-testid="beast-core-modal" id="stock-authorization" style="position:fixed;inset:0;background:white">
    <div>即将前往 Seller Central (全球) 的 「<span class="index-module__mallName___test">${shop || '测试店铺'}</span>」店铺</div>
    ${authorizationChecked === null ? '<p>您授权您的账号ID和店铺名称在卖家中心各板块共享，并已阅读并同意隐私政策</p>' : `<label data-testid="beast-core-checkbox" data-checked="${authorizationChecked}">
      <span data-testid="beast-core-checkbox-checkIcon"><input type="checkbox" ${authorizationChecked ? 'checked' : ''}></span>
      您授权您的账号ID和店铺名称在卖家中心各板块共享，并已阅读并同意隐私政策
    </label>`}
    <button type="button">确认授权并前往</button>
  </div>`}
  <script>
    window.__events = [];
    const authorization = document.getElementById('stock-authorization');
    if (authorization) {
      const checkbox = authorization.querySelector('input');
      checkbox?.addEventListener('change', () => {
        checkbox.closest('label').dataset.checked = String(checkbox.checked);
        window.__events.push('authorization:check');
      });
      authorization.querySelector('button').addEventListener('click', () => {
        if (checkbox && !checkbox.checked) return;
        window.__events.push('authorization:continue');
        const redirect = ${JSON.stringify(authorizationRedirect ?? '')};
        if (redirect) {
          authorization.remove();
          setTimeout(() => { location.href = redirect; }, 1500);
        } else if (${Boolean(opensPopup)}) {
          document.cookie = 'stockAuthorized=1; Path=/';
          window.open('/stock/fully-mgt/order-manage', '_blank');
        } else {
          authorization.remove();
        }
      });
    }
    function activate(target, others) {
      for (const el of others) el.classList.remove('TAB_active_5-120-1');
      target.classList.add('TAB_active_5-120-1');
    }
    const tabRegular = document.getElementById('tab-regular');
    const tabOverseas = document.getElementById('tab-overseas');
    tabRegular.addEventListener('click', () => {
      activate(tabRegular, [tabOverseas]);
      window.__events.push('tab:regular');
    });
    tabOverseas.addEventListener('click', () => {
      activate(tabOverseas, [tabRegular]);
      window.__events.push('tab:overseas');
    });
    const tabPending = document.getElementById('tab-pending');
    const tabAll = document.getElementById('tab-all');
    tabPending.addEventListener('click', () => {
      activate(tabPending, [tabAll]);
      window.__events.push('tab:pending');
    });
    const selectHeader = document.getElementById('page-size-header');
    const pageSizeInput = document.getElementById('page-size-input');
    const nextPage = document.getElementById('next-page');
    const portalRoot = document.getElementById('portal-root');
    selectHeader.addEventListener('click', () => {
      portalRoot.innerHTML = '<div data-testid="beast-core-portal-main"><ul><li role="option">20</li><li role="option">50</li><li role="option">100</li></ul></div>';
      portalRoot.querySelectorAll('[role="option"]').forEach((opt) => {
        opt.addEventListener('click', () => {
          pageSizeInput.value = opt.textContent.trim();
          if (pageSizeInput.value === '100') {
            nextPage.classList.add('PGT_disabled_5-120-1');
          }
          portalRoot.innerHTML = '';
          window.__events.push('pageSize:' + pageSizeInput.value);
        });
      });
    });
    const selectAll = document.getElementById('select-all');
    const btnBatchJoin = document.getElementById('btn-batch-join');
    selectAll.addEventListener('click', () => {
      const next = selectAll.getAttribute('data-checked') !== 'true';
      selectAll.setAttribute('data-checked', String(next));
      btnBatchJoin.disabled = !next;
      btnBatchJoin.classList.toggle('BTN_disabled_5-120-1', !next);
      window.__events.push('selectAll:' + next);
    });
    const rowCbx1 = document.getElementById('row-cbx-1');
    const rowCbx2 = document.getElementById('row-cbx-2');
    rowCbx1.addEventListener('click', () => {
      const next = rowCbx1.getAttribute('data-checked') !== 'true';
      rowCbx1.setAttribute('data-checked', String(next));
      window.__events.push('row1:' + next);
    });
    rowCbx2.addEventListener('click', () => {
      const next = rowCbx2.getAttribute('data-checked') !== 'true';
      rowCbx2.setAttribute('data-checked', String(next));
      btnBatchJoin.disabled = !next;
      btnBatchJoin.classList.toggle('BTN_disabled_5-120-1', !next);
      window.__events.push('row2:' + next);
    });
    const modalRoot = document.getElementById('modal-root');
    btnBatchJoin.addEventListener('click', () => {
      window.__events.push('click:batchJoin');
      if (${Boolean(shop)}) {
        const history = JSON.parse(sessionStorage.getItem('stock-runs') || '[]');
        const category = tabRegular.className.includes('TAB_active_') ? '常规' : '海外';
        history.push([${JSON.stringify(shop ?? '')}, category]);
        sessionStorage.setItem('stock-runs', JSON.stringify(history));
      }
      modalRoot.innerHTML = '<div data-testid="beast-core-modal"><div data-testid="beast-core-modal-body">'
        + '<div class="components_confirmTitle__0topE">确认批量加入发货台吗？</div>'
        + '<div class="components_tips__0mBwF">已选中25</div>'
        + '<div><button class="BTN_primary_5-120-1" data-testid="beast-core-button" type="button" id="modal-confirm"><span>确认</span></button>'
        + '<button class="BTN_gray_5-120-1" data-testid="beast-core-button" type="button" id="modal-cancel"><span>取消</span></button></div>'
        + '</div></div>';
      document.getElementById('modal-confirm').addEventListener('click', () => {
        window.__events.push('modal:confirm');
        modalRoot.innerHTML = '';
      });
      document.getElementById('modal-cancel').addEventListener('click', () => {
        window.__events.push('modal:cancel');
        modalRoot.innerHTML = '';
      });
    });
  </script>
</body>
</html>`;
}

(async () => {
  let authorizationChecked = false;
  let shopSwitchFixture = false;
  const server = http.createServer((req, res) => {
    if (shopSwitchFixture) {
      const cookies = Object.fromEntries((req.headers.cookie || '').split('; ').map((item) => item.split('=')));
      const shop = shops[Number(cookies.currentShop || 0)];
      if (req.url === '/enter-stock') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildRegularStockHtml({ shop, authorizationChecked: null, authorizationRedirect: '/stock-authorized' }));
        return;
      }
      if (req.url === '/stock-authorized') {
        res.writeHead(302, { 'Set-Cookie': `stockShop=${shops.indexOf(shop)}; Path=/`, Location: '/stock/fully-mgt/order-manage' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (req.url === '/shipping-desk') {
        res.end(`<!doctype html><meta charset="utf-8">${shopHeader(shop)}
          <a href="/enter-stock" data-report-click-text="我的备货单">我的备货单</a>
          <script>
            const menu = document.querySelector('[class*="account-info_accountInfoSection__"]');
            menu.parentElement.addEventListener('mouseenter', () => { menu.hidden = false; });
            const shops = ${JSON.stringify(shops)};
            for (const button of menu.querySelectorAll('button')) {
              button.parentElement.addEventListener('click', () => {
                const name = button.previousElementSibling.textContent;
                document.cookie = 'currentShop=' + shops.indexOf(name) + '; Path=/';
                location.reload();
              });
            }
          </script>`);
        return;
      }
      res.end(buildRegularStockHtml({ shop: shops[Number(cookies.stockShop || 0)] }));
      return;
    }
    if (authorizationChecked === true && req.url !== '/shipping-desk' && !req.headers.cookie?.includes('stockAuthorized=1')) {
      res.writeHead(302, { Location: '/shipping-desk' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    const authorized = req.headers.cookie?.includes('stockAuthorized=1');
    res.end(buildRegularStockHtml({
      authorizationChecked: authorized ? undefined : authorizationChecked,
      opensPopup: req.url === '/shipping-desk',
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/stock/fully-mgt/order-manage`;
  const origUrl = CFG.regularStockUrl;
  const origShippingUrl = CFG.url;
  const origDry = CFG.dry;
  const origMinimal = CFG.minimal;
  const origSwitchShops = CFG.switchShops;
  const origRegularStock = CFG.regularStock;
  const origOverseasStock = CFG.overseasStock;
  const origShotDir = CFG.shotDir;
  const tmpShotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'regular-stock-shots-'));
  CFG.regularStockUrl = baseUrl;
  CFG.shotDir = tmpShotDir;

  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

    // 1. Dry mode: switches tabs, changes page size to 100, selects all, opens modal, clicks cancel
    CFG.dry = true;
    const dryRes = await processRegularStock(page);
    const dryEvents = await page.evaluate(() => window.__events);
    assert.deepEqual(dryRes, { processedPages: 1, confirmedPages: 0 });
    assert.deepEqual(dryEvents, [
      'authorization:check',
      'authorization:continue',
      'tab:regular',
      'tab:pending',
      'pageSize:100',
      'selectAll:true',
      'click:batchJoin',
      'modal:cancel',
    ]);
    console.log('PASS dry mode:', dryEvents.join(' -> '));

    // 2. Auto mode: switches tabs, changes page size to 100, selects all, opens modal, clicks confirm
    authorizationChecked = true;
    CFG.dry = false;
    const autoRes = await processRegularStock(page);
    const autoEvents = await page.evaluate(() => window.__events);
    assert.deepEqual(autoRes, { processedPages: 1, confirmedPages: 1 });
    assert.deepEqual(autoEvents, [
      'tab:regular',
      'tab:pending',
      'pageSize:100',
      'selectAll:true',
      'click:batchJoin',
      'modal:confirm',
    ]);
    console.log('PASS auto mode:', autoEvents.join(' -> '));

    // 3. Overseas dry mode: switches to 海外备货 (already active on load? reset to regular active first)
    authorizationChecked = undefined;
    CFG.dry = true;
    const overseasDryRes = await processOverseasStock(page);
    const overseasDryEvents = await page.evaluate(() => window.__events);
    assert.deepEqual(overseasDryRes, { processedPages: 1, confirmedPages: 0 });
    assert.deepEqual(overseasDryEvents, [
      'tab:pending',
      'pageSize:100',
      'selectAll:true',
      'click:batchJoin',
      'modal:cancel',
    ]);
    console.log('PASS overseas dry mode:', overseasDryEvents.join(' -> '));

    // 4. Overseas auto mode: when regular is active initially, clicks 海外备货 -> 待发货 -> 100 -> selectAll -> confirm
    CFG.dry = false;
    await page.addInitScript(() => {
      window.addEventListener('DOMContentLoaded', () => {
        document.getElementById('tab-overseas').classList.remove('TAB_active_5-120-1');
        document.getElementById('tab-regular').classList.add('TAB_active_5-120-1');
      });
    });
    const overseasAutoRes = await processOverseasStock(page);
    const overseasAutoEvents = await page.evaluate(() => window.__events);
    assert.deepEqual(overseasAutoRes, { processedPages: 1, confirmedPages: 1 });
    assert.deepEqual(overseasAutoEvents, [
      'tab:overseas',
      'tab:pending',
      'pageSize:100',
      'selectAll:true',
      'click:batchJoin',
      'modal:confirm',
    ]);
    console.log('PASS overseas auto mode:', overseasAutoEvents.join(' -> '));

    // 5. Minimal mode: picks only the 1 joinable row (row 2), skips disabled row 1, confirms and stops
    CFG.dry = false;
    CFG.minimal = true;
    const minimalRes = await processRegularStock(page);
    const minimalEvents = await page.evaluate(() => window.__events);
    assert.deepEqual(minimalRes, { processedPages: 1, confirmedPages: 1 });
    assert.deepEqual(minimalEvents, [
      'tab:pending',
      'pageSize:100',
      'row2:true',
      'click:batchJoin',
      'modal:confirm',
    ]);
    console.log('PASS minimal mode:', minimalEvents.join(' -> '));

    shopSwitchFixture = true;
    CFG.url = new URL('/shipping-desk', baseUrl).href;
    CFG.dry = true;
    CFG.minimal = false;
    CFG.switchShops = true;
    CFG.regularStock = true;
    CFG.overseasStock = true;
    const multiShopPage = await browser.newPage();
    await runStockPreparation(() => multiShopPage, {});
    assert.deepEqual(
      await multiShopPage.evaluate(() => JSON.parse(sessionStorage.getItem('stock-runs'))),
      shops.flatMap((shop) => [[shop, '常规'], [shop, '海外']]),
    );
    assert.equal(await multiShopPage.getByTestId('beast-core-ellipsis').first().innerText(), shops[0]);
    await multiShopPage.close();
    console.log('PASS multi-shop mode: each shop processed once in order and original shop restored');
  } finally {
    CFG.regularStockUrl = origUrl;
    CFG.url = origShippingUrl;
    CFG.dry = origDry;
    CFG.minimal = origMinimal;
    CFG.switchShops = origSwitchShops;
    CFG.regularStock = origRegularStock;
    CFG.overseasStock = origOverseasStock;
    CFG.shotDir = origShotDir;
    fs.rmSync(tmpShotDir, { recursive: true, force: true });
    await browser.close();
    server.close();
  }
})();
