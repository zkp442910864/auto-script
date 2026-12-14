'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { handleFailures, orderLinks } = require('./compliance');
const { createApp } = require('../web/server');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

test('本地控制台持久化配置，按订单处理两个弹窗并重试一次', async context => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'label-test-'));
  const app = createApp({ runDir });
  const browser = await chromium.launch({ channel: 'chrome' });
  context.after(async () => {
    await browser.close();
    await app.shutdown();
    fs.rmSync(runDir, { recursive: true, force: true });
    delete process.env.AUTO_COMPLIANCE_FILE;
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto('http://127.0.0.1:' + app.server.address().port);
  await page.locator('.compliance summary').click();
  await page.getByText('未启用', { exact: true }).waitFor();
  await page.locator('#label-file').setInputFiles({
    name: 'test.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  });
  await page.locator('#label-preview').waitFor();
  await page.locator('#label-code').fill('0012');
  await page.locator('#label-save').click();
  await page.getByText('已启用', { exact: true }).waitFor();
  await page.reload();
  await page.locator('.compliance summary').click();
  await page.getByText('已启用', { exact: true }).waitFor();
  assert.equal(await page.locator('#label-code').inputValue(), '0012');
  await page.locator('#label-image').evaluate(image => image.decode());
  process.env.AUTO_COMPLIANCE_FILE = path.join(runDir, 'compliance.json');

  const fields = ['警示类型', '欧盟负责人', '制造商信息', '土耳其负责人'].map(name =>
    `<div class="rocket-form-field-item"><label>${name}</label><div class="rocket-select">
    <button class="rocket-select-selector" onclick="this.nextElementSibling.hidden=false">选择</button>
    <div class="rocket-select-dropdown" hidden><button class="rocket-select-item-option"
    onclick="this.parentNode.hidden=true;this.parentNode.parentNode.insertAdjacentHTML('beforeend','${name === '警示类型' ? '<span class=rocket-select-selection-item>无需警示</span>' : '<span class=rocket-tag>第一条</span>'}')">无需警示</button></div></div></div>`).join('');
  const info = `<div class="rocket-table-row"><button onclick="panel.hidden=false;setTimeout(() => loading.remove(), 1500)">编辑</button></div>
    <div class="rocket-drawer" id="panel" hidden>编辑合规信息${fields}
    <div id="loading">数据加载中</div>
    <script>panel.addEventListener('click', () => {
      if (document.getElementById('loading')) panel.dataset.early = 'true';
    }, true)</script>
    <div class="rocket-form-field-item"><label>商品识别码</label><input id="code" placeholder="请填写"></div>
    <button onclick="if(code.value==='0012' && !panel.dataset.early){panel.hidden=true;document.querySelector('.rocket-table-row').textContent='土耳其负责人 上传成功'}">确 认</button></div>`;
  const picture = '<span><span><img width="20" height="20" onclick="this.parentNode.parentNode.remove()"></span><div class="rocket-image"></div>标签图</span>';
  const label = `<div class="rocket-form-field-item">商品主体实拍图${picture}
    <div class="rocket-upload-select">标签图<input type="file" onchange="if(!document.querySelector('.rocket-image'))this.parentNode.insertAdjacentHTML('beforebegin','<span><div class=rocket-image></div>标签图</span>')"></div></div>
    <button onclick="if(!this.dataset.done){this.dataset.done=1;dialogBox.hidden=false}else this.textContent='识别成功'">上传并识别</button>
    <div class="rocket-modal" id="dialogBox" hidden>识别结果有异常
    <div style="height:120px;overflow:auto" onscroll="if(this.scrollTop>150)this.querySelector('table').hidden=false">
    <div style="height:400px"></div>
    <table hidden><tr><td>土耳其标签合规-土耳其负责人<a href="/info" target="_blank">商品合规信息</a></td></tr></table></div>
    <button class="rocket-modal-close" onclick="dialogBox.hidden=true">关闭</button></div>`;
  const delayedLabel = `<div id="loading" class="rocket-skeleton">加载中</div><template id="formTemplate">${label}</template>
    <script>
      setTimeout(() => {
        loading.className = 'rocket-spin-spinning';
        document.body.append(formTemplate.content.cloneNode(true));
        document.querySelector('input').onchange = () => { throw Error('加载期间不能上传'); };
      }, 1500);
      setTimeout(() => {
        document.querySelector('.rocket-form-field-item').remove();
        document.querySelector('button').remove();
        document.querySelector('.rocket-modal').remove();
        loading.replaceWith(formTemplate.content.cloneNode(true));
      }, 7000);
    </script>`;
  let firstLabel = true;
  await page.context().route('https://example.test/**', route => route.fulfill({
    contentType: 'text/html; charset=utf-8', body: route.request().url().endsWith('/info') ? info : firstLabel ? delayedLabel : label
  }));
  const markup = `<div role="dialog">加入发货台失败<table>
    <tr><td rowspan="2">WB123</td><td>土耳其标签缺失</td><td><a target="_blank" href="https://example.test/label">去处理</a></td></tr>
    <tr><td>实拍图</td><td>去处理</td></tr>
    <tr><td>WB234</td><td>标签缺失</td><td><a target="_blank" href="https://example.test/label">去处理</a></td></tr>
    </table><button onclick="this.parentNode.remove()">我知道了</button></div>`;
  await page.goto('about:blank');
  for (const minimal of [true, false]) {
    await page.setContent(markup);
    assert.equal((await orderLinks(page.locator('[role=dialog]'))).length, 2);
    const logs = [];
    await handleFailures(page, { minimal, log: message => logs.push(message), shot: async () => {} });
    firstLabel = false;
    assert.equal(logs.filter(message => message === '标签识别成功').length, minimal ? 1 : 2, logs.join('\n'));
    assert.equal(page.context().pages().length, 1);
  }
  await page.goto('http://127.0.0.1:' + app.server.address().port);
  await page.locator('.compliance summary').click();
  await page.getByText('已启用', { exact: true }).waitFor();
  await page.locator('#label-delete').click();
  await page.getByText('未启用', { exact: true }).waitFor();
  await page.goto('about:blank');
  await page.setContent(markup);
  const logs = [];
  await handleFailures(page, { minimal: false, log: message => logs.push(message) });
  assert.match(logs.join(''), /未配置/);
  assert.equal(page.context().pages().length, 1);
});
