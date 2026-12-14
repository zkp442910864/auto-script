'use strict';

const http = require('node:http');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { CFG, processBatchPrintPackLabels } = require('./index.js');

function buildPackingListHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>发货单列表</title></head>
<body>
  <div class="toolbar">
    <button data-tracking-id="R2Lild75FOBx_5nw" disabled class="BTN_outerWrapper_5-117-0 BTN_disabled_5-117-0" data-testid="beast-core-button" type="button" id="btn-batch-pack">
      <span>批量装箱发货</span>
    </button>
    <button data-tracking-id="zF67D7tXzHFDqtgY" disabled class="BTN_outerWrapper_5-117-0 BTN_secondary_5-117-0 BTN_disabled_5-117-0" data-testid="beast-core-button" type="button" id="btn-batch-print">
      <span>批量打印商品打包标签</span>
    </button>
  </div>
  <table>
    <thead class="TB_thead_5-117-0" data-testid="beast-core-table-middle-thead">
      <tr class="TB_tr_5-117-0" data-testid="beast-core-table-header-tr">
        <th class="TB_checkCell_5-117-0">
          <label class="CBX_outerWrapper_5-117-0" data-testid="beast-core-checkbox" data-checked="false" data-indeterminate="false" id="select-all">
            <div data-testid="beast-core-checkbox-checkIcon"><input type="checkbox"></div>
          </label>
        </th>
        <th>发货单号</th>
        <th>商品信息</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>
          <label class="CBX_outerWrapper_5-117-0" data-testid="beast-core-checkbox" data-checked="false" id="row-cbx-1">
            <div data-testid="beast-core-checkbox-checkIcon"><input type="checkbox"></div>
          </label>
        </td>
        <td>FH2612142862762</td>
        <td>备货单号: WB261210712639</td>
      </tr>
      <tr>
        <td>
          <label class="CBX_outerWrapper_5-117-0" data-testid="beast-core-checkbox" data-checked="false" id="row-cbx-2">
            <div data-testid="beast-core-checkbox-checkIcon"><input type="checkbox"></div>
          </label>
        </td>
        <td>FH2612142856704</td>
        <td>备货单号: WB261212528099</td>
      </tr>
    </tbody>
  </table>
  <ul data-testid="beast-core-pagination" data-status="beast-core-pagination-20-1">
    <li class="PGT_totalText_5-117-0">共有 23 条</li>
    <li class="PGT_sizeChanger_5-117-0">
      每页
      <div data-testid="beast-core-select" id="page-size-select">
        <div data-testid="beast-core-select-header" id="page-size-header">
          <input readonly type="text" data-testid="beast-core-select-htmlInput" id="page-size-input" value="20">
        </div>
      </div>
      条
    </li>
    <li data-testid="beast-core-pagination-next" class="PGT_next_5-117-0" id="next-page">&gt;</li>
  </ul>
  <div id="portal-root"></div>
  <div id="modal-root"></div>
  <div id="popover-root"></div>
  <script>
    window.__events = [];
    const selectAll = document.getElementById('select-all');
    const rowCbx1 = document.getElementById('row-cbx-1');
    const rowCbx2 = document.getElementById('row-cbx-2');
    const btnBatchPrint = document.getElementById('btn-batch-print');
    const selectHeader = document.getElementById('page-size-header');
    const pageSizeInput = document.getElementById('page-size-input');
    const nextPage = document.getElementById('next-page');
    const portalRoot = document.getElementById('portal-root');
    const modalRoot = document.getElementById('modal-root');
    const popoverRoot = document.getElementById('popover-root');

    function syncToolbar() {
      const checkedCount = [rowCbx1, rowCbx2].filter((el) => el.getAttribute('data-checked') === 'true').length;
      btnBatchPrint.disabled = checkedCount === 0;
      btnBatchPrint.classList.toggle('BTN_disabled_5-117-0', checkedCount === 0);
      selectAll.setAttribute('data-checked', String(checkedCount === 2));
    }

    selectHeader.addEventListener('click', () => {
      portalRoot.innerHTML = '<div data-testid="beast-core-portal-main"><ul><li role="option">20</li><li role="option">50</li><li role="option">100</li></ul></div>';
      portalRoot.querySelectorAll('[role="option"]').forEach((opt) => {
        opt.addEventListener('click', () => {
          pageSizeInput.value = opt.textContent.trim();
          if (pageSizeInput.value === '100') {
            nextPage.classList.add('PGT_disabled_5-117-0');
          }
          portalRoot.innerHTML = '';
          window.__events.push('pageSize:' + pageSizeInput.value);
        });
      });
    });

    selectAll.addEventListener('click', () => {
      const next = selectAll.getAttribute('data-checked') !== 'true';
      rowCbx1.setAttribute('data-checked', String(next));
      rowCbx2.setAttribute('data-checked', String(next));
      syncToolbar();
      window.__events.push('selectAll:' + next);
    });

    rowCbx1.addEventListener('click', () => {
      const next = rowCbx1.getAttribute('data-checked') !== 'true';
      rowCbx1.setAttribute('data-checked', String(next));
      syncToolbar();
      window.__events.push('row1:' + next);
    });

    rowCbx2.addEventListener('click', () => {
      const next = rowCbx2.getAttribute('data-checked') !== 'true';
      rowCbx2.setAttribute('data-checked', String(next));
      syncToolbar();
      window.__events.push('row2:' + next);
    });

    btnBatchPrint.addEventListener('click', () => {
      const count = [rowCbx1, rowCbx2].filter((el) => el.getAttribute('data-checked') === 'true').length;
      window.__events.push('click:batchPrint:' + count);
      if (window.__alreadyPrintedMode) {
        modalRoot.innerHTML = '<div data-testid="beast-core-modal"><div data-testid="beast-core-modal-body">'
          + '<div>部分发货单已打印过打包标签，不支持批量打印，请先剔除或者单独打印。</div>'
          + '<div><button class="BTN_primary_5-117-0" data-testid="beast-core-button" type="button" id="btn-known"><span>我知道了</span></button></div>'
          + '</div></div>';
        document.getElementById('btn-known').addEventListener('click', () => {
          window.__events.push('alreadyPrintedModal:known');
          modalRoot.innerHTML = '';
        });
        return;
      }
      modalRoot.innerHTML = '<div data-testid="beast-core-modal"><div data-testid="beast-core-modal-body">'
        + '<span class="refactor-shipping-mark-print_title__6-lnf">已选' + count + '个发货单，请选择打包标签打印顺序：</span>'
        + '<div class="refactor-shipping-mark-print_footer__YipiX">'
        + '<button data-tracking-id="-ZfBDfEKlB4oddZ4" class="BTN_primary_5-111-0" data-testid="beast-core-button" type="button" id="btn-continue-print"><span>继续打印</span></button>'
        + '<button data-tracking-id="ruksEpzYp3k9-ind" class="BTN_gray_5-111-0" data-testid="beast-core-button" type="button" id="btn-order-cancel"><span>取消</span></button>'
        + '</div></div></div>';
      document.getElementById('btn-order-cancel').addEventListener('click', () => {
        window.__events.push('orderModal:cancel');
        modalRoot.innerHTML = '';
      });
      document.getElementById('btn-continue-print').addEventListener('click', () => {
        window.__events.push('click:continuePrint');
        popoverRoot.innerHTML = '<div data-testid="beast-core-portal-main"><div class="PP_popoverContent_5-117-0">'
          + '<div class="body-module__title___HgVX6">确认后包裹商品件数不再支持调整，确认继续？</div>'
          + '<div class="body-module__footer___6f7xn">'
          + '<button class="BTN_primary_5-117-0" data-testid="beast-core-button" type="button" id="btn-pop-confirm"><span>确认</span></button>'
          + '<button class="BTN_gray_5-117-0" data-testid="beast-core-button" type="button" id="btn-pop-cancel"><span>取消</span></button>'
          + '</div></div></div>';
        document.getElementById('btn-pop-cancel').addEventListener('click', () => {
          window.__events.push('confirmPop:cancel');
          popoverRoot.innerHTML = '';
        });
        document.getElementById('btn-pop-confirm').addEventListener('click', () => {
          window.__events.push('confirmPop:confirm');
          popoverRoot.innerHTML = '';
          modalRoot.innerHTML = '';
        });
      });
    });
  </script>
</body>
</html>`;
}

(async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(buildPackingListHtml());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/main/order-manager/shipping-list`;
  const origUrl = CFG.url;
  const origDry = CFG.dry;
  const origMinimal = CFG.minimal;
  const origShotDir = CFG.shotDir;
  const tmpShotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-pack-labels-shots-'));
  CFG.url = baseUrl;
  CFG.shotDir = tmpShotDir;

  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

    // 1. Dry mode: pageSize 100 -> selectAll -> batchPrint -> continuePrint -> cancel popover & modal
    CFG.dry = true;
    CFG.minimal = false;
    const dryRes = await processBatchPrintPackLabels(page);
    const dryEvents = await page.evaluate(() => window.__events);
    assert.deepEqual(dryRes, { processedPages: 1, confirmedPages: 0 });
    assert.deepEqual(dryEvents, [
      'pageSize:100',
      'selectAll:true',
      'click:batchPrint:2',
      'click:continuePrint',
      'confirmPop:cancel',
      'orderModal:cancel',
    ]);
    console.log('PASS dry mode:', dryEvents.join(' -> '));

    // 2. Minimal mode: picks only row 1 -> batchPrint(1) -> continuePrint -> confirm
    CFG.dry = false;
    CFG.minimal = true;
    const minRes = await processBatchPrintPackLabels(page);
    const minEvents = await page.evaluate(() => window.__events);
    assert.deepEqual(minRes, { processedPages: 1, confirmedPages: 1 });
    assert.deepEqual(minEvents, [
      'row1:true',
      'click:batchPrint:1',
      'click:continuePrint',
      'confirmPop:confirm',
    ]);
    console.log('PASS minimal mode:', minEvents.join(' -> '));

    // 3. Auto mode: pageSize 100 -> selectAll -> batchPrint(2) -> continuePrint -> confirm
    CFG.dry = false;
    CFG.minimal = false;
    const autoRes = await processBatchPrintPackLabels(page);
    const autoEvents = await page.evaluate(() => window.__events);
    assert.deepEqual(autoRes, { processedPages: 1, confirmedPages: 1 });
    assert.deepEqual(autoEvents, [
      'pageSize:100',
      'selectAll:true',
      'click:batchPrint:2',
      'click:continuePrint',
      'confirmPop:confirm',
    ]);
    console.log('PASS auto mode:', autoEvents.join(' -> '));

    // 4. Already printed modal: clicks "我知道了" and skips cleanly
    CFG.dry = false;
    CFG.minimal = false;
    await page.addInitScript(() => {
      window.__alreadyPrintedMode = true;
    });
    const skipRes = await processBatchPrintPackLabels(page);
    const skipEvents = await page.evaluate(() => window.__events);
    assert.deepEqual(skipRes, { processedPages: 1, confirmedPages: 0 });
    assert.deepEqual(skipEvents, [
      'pageSize:100',
      'selectAll:true',
      'click:batchPrint:2',
      'alreadyPrintedModal:known',
    ]);
    console.log('PASS already-printed skip mode:', skipEvents.join(' -> '));
  } finally {
    CFG.url = origUrl;
    CFG.dry = origDry;
    CFG.minimal = origMinimal;
    CFG.shotDir = origShotDir;
    fs.rmSync(tmpShotDir, { recursive: true, force: true });
    await browser.close();
    server.close();
  }
})();
