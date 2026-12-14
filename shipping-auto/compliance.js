'use strict';

const fs = require('node:fs');

function loadConfig() {
  const filename = process.env.AUTO_COMPLIANCE_FILE;
  if (!filename || !fs.existsSync(filename)) return null;
  const { image, code } = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (!image || !code?.trim()) return null;
  const [header, data] = image.split(',');
  const mimeType = header.slice(5, -7);
  return { code, file: { name: mimeType === 'image/png' ? 'label.png' : 'label.jpg', mimeType, buffer: Buffer.from(data, 'base64') } };
}

async function withPopup(parent, link, action, shot) {
  const [popup] = await Promise.all([
    parent.waitForEvent('popup', { timeout: 15000 }),
    link.click({ timeout: 6000 })
  ]);
  popup.setDefaultTimeout(12000);
  try {
    await action(popup);
  } catch (error) {
    if (!popup.isClosed()) await shot(popup, 'compliance-failed');
    throw error;
  } finally {
    if (!popup.isClosed()) await popup.close().catch(() => {});
    await parent.bringToFront();
  }
}

async function waitReady(scope, target, stage) {
  const busy = scope.locator('.rocket-spin-spinning:visible, .rocket-skeleton:visible, [aria-busy="true"]:visible, [class*="skeleton" i]:visible, [role="progressbar"]:visible').first();
  const deadline = Date.now() + 60000;
  let loading = false;
  while (Date.now() < deadline) {
    loading = await busy.isVisible() ||
      await scope.locator(':text-matches("^数据加载中[.…。]*$"):visible').first().isVisible();
    if (!loading && await target.isVisible()) return;
    if (!loading && !stage) return;
    await target.page().waitForTimeout(250);
  }
  throw new Error((stage || target.toString()) + (loading ? '仍显示加载动画或骨架屏' : '未出现'));
}

async function reveal(scope, target, loadingStage) {
  const visible = timeout => target.waitFor({ state: 'visible', timeout }).then(() => true, error => {
    if (error.name !== 'TimeoutError') throw error;
    return false;
  });
  if (!await visible(1000)) {
    const deadline = Date.now() + 8000;
    for (let step = 0; step < 24 && Date.now() < deadline; step++) {
      const moved = await scope.evaluate((root, reset) => {
        const containers = [root, ...root.querySelectorAll('*')].filter(element =>
          element.clientHeight > 40 && element.scrollHeight > element.clientHeight + 1 &&
          (element === document.scrollingElement || /auto|scroll/.test(getComputedStyle(element).overflowY))
        );
        const scroller = containers.sort((left, right) => right.clientHeight - left.clientHeight)[0];
        if (!scroller) return false;
        const previous = scroller.scrollTop;
        scroller.scrollTop = reset ? 0 : previous + Math.floor(scroller.clientHeight * 0.75);
        return reset || previous !== scroller.scrollTop;
      }, step === 0, { timeout: 3000 });
      if (await visible(220)) break;
      if (!moved) break;
    }
  }
  await waitReady(scope, target, loadingStage);
  await target.scrollIntoViewIfNeeded({ timeout: 4000 });
}

function field(panel, name) {
  return panel.locator('.rocket-form-field-item').filter({ has: panel.page().locator('label').filter({ hasText: name }) });
}

async function choose(panel, name, warning = false) {
  const select = field(panel, name).locator('.rocket-select');
  await reveal(panel, select);
  await select.hover();
  const clear = select.locator('.rocket-select-clear');
  if (await clear.count()) await clear.click();
  const remove = select.locator('.rocket-select-selection-item-remove, .rocket-tag-close-icon');
  for (let count = await remove.count(); count > 0; count--) await remove.first().click();
  await select.locator('.rocket-select-selector').click();
  const options = panel.page().locator('.rocket-select-dropdown:visible .rocket-select-item-option');
  const target = warning ? options.filter({ hasText: '无需警示' }) : options.first();
  if (warning) await reveal(panel.page().locator('.rocket-select-dropdown:visible').last(), target);
  await target.click();
  if (await options.first().isVisible()) await panel.page().keyboard.press('Escape');
  const selected = select.locator('.rocket-select-selection-item:not(:has(.rocket-tag)), .rocket-tag');
  await (warning ? selected.filter({ hasText: '无需警示' }) : selected.first()).waitFor().catch(error => {
    throw new Error(name + '选中值未显示，' + error.message.split('\n')[0]);
  });
  if (await selected.count() !== 1) throw new Error(name + '未能覆盖原值');
}

async function editInfo(page, code) {
  const edit = page.locator('.rocket-table-row').getByText('编辑', { exact: true }).first();
  await reveal(page.locator('html'), edit, '商品合规信息「编辑」入口');
  await edit.click();
  const panel = page.locator('.rocket-drawer').filter({ hasText: '编辑合规信息' });
  await panel.waitFor({ state: 'visible', timeout: 30000 });
  const warning = field(panel, '警示类型').locator('.rocket-select:not(.rocket-select-disabled):not([aria-disabled="true"]) .rocket-select-selector');
  await waitReady(panel, warning, '编辑合规信息「警示类型」');
  await choose(panel, '警示类型', true);
  for (const name of ['欧盟负责人', '制造商信息', '土耳其负责人']) await choose(panel, name);
  const input = field(panel, '商品识别码').locator('input[placeholder="请填写"]').first();
  await reveal(panel, input);
  await input.fill(code);
  const custom = page.locator('.rocket-select-dropdown:visible').getByText('自定义输入', { exact: true });
  if (await custom.isVisible()) await custom.click();
  await input.blur();
  if (await input.inputValue() !== code) throw new Error('识别码未正确填写');
  await panel.getByRole('button', { name: /^确\s*[认定]$/ }).click();
  await panel.waitFor({ state: 'hidden', timeout: 30000 });
  await page.locator('.rocket-table-row').filter({ hasText: '土耳其负责人' })
    .filter({ hasText: /上传成功|验证成功/ }).first().waitFor({ timeout: 30000 });
}

async function replaceLabel(page, file) {
  const section = page.locator('.rocket-form-field-item').filter({ hasText: '商品主体实拍图' });
  const pictures = section.locator('span:has(> .rocket-image)').filter({ hasText: /^标签图$/ });
  await reveal(page.locator('html'), section, '合规中心「商品主体实拍图」表单');
  for (let count = await pictures.count(); count > 0; count--) {
    await pictures.first().locator(':scope > span > img').click();
    await pictures.nth(count - 1).waitFor({ state: 'detached' });
  }
  const upload = section.locator('.rocket-upload-select').filter({ hasText: '标签图' });
  await upload.locator('input[type=file]').setInputFiles(file);
  await pictures.first().waitFor({ timeout: 30000 });
}

async function recognize(page) {
  const modal = page.locator('.rocket-modal').filter({ hasText: '识别结果有异常' });
  const success = page.getByText(/^(上传并识别成功|识别成功|上传成功|提交成功|保存成功)[！!。]?$/).first();
  await success.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '上传并识别' }).click();
  await modal.or(success).first().waitFor({ timeout: 60000 });
  return await modal.isVisible() ? modal : null;
}

async function processLabel(page, config, shot) {
  await replaceLabel(page, config.file);
  const modal = await recognize(page);
  if (!modal) return;
  const link = modal.locator('tr').filter({ hasText: '土耳其标签合规-土耳其负责人' }).getByText('商品合规信息', { exact: true });
  await reveal(modal, link);
  await withPopup(page, link, info => editInfo(info, config.code), shot);
  await modal.locator('.rocket-modal-close').click();
  await modal.waitFor({ state: 'hidden' });
  if (await recognize(page)) throw new Error('再次识别仍有异常');
}

async function orderLinks(modal) {
  const rows = modal.locator('tr');
  const orders = await rows.evaluateAll(elements => {
    const entries = new Map();
    let order = '';
    elements.forEach((row, index) => {
      const number = row.innerText.match(/WB\d+/)?.[0];
      if (number || row.cells.length >= 3) order = number;
      if (!order || !/标签|实拍图/.test(row.innerText) || !row.innerText.includes('去处理')) return;
      if (!entries.has(order) || row.innerText.includes('土耳其标签缺失')) entries.set(order, index);
    });
    return [...entries.values()];
  });
  return orders.map(index => rows.nth(index).getByText('去处理', { exact: true }));
}

async function handleFailures(page, { minimal, log, shot }) {
  const modal = page.locator('[data-testid="beast-core-modal"], [role="dialog"]').filter({ hasText: '加入发货台失败' }).last();
  if (!await modal.waitFor({ timeout: 3500 }).then(() => true, () => false)) return;
  const config = loadConfig();
  if (config) {
    const links = await orderLinks(modal);
    for (const [index, link] of links.entries()) {
      log(`合规处理 ${index + 1}/${links.length}`);
      try {
        await withPopup(page, link, label => {
          log('合规中心已打开，等待商品主体实拍图表单加载');
          return processLabel(label, config, shot);
        }, shot);
        log('标签识别成功');
      } catch (error) {
        await shot(page, 'compliance-skip');
        log('合规处理跳过：' + error.message.split('\n').slice(0, 3).join(' '));
        if (page.isClosed()) return;
      }
      if (minimal) break;
    }
  } else log('图片或商品识别码未配置，跳过合规处理');
  await modal.getByText('我知道了', { exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
}

module.exports = { handleFailures, orderLinks };
