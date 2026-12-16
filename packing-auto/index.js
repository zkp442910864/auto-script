#!/usr/bin/env node
/**
 * 跨境卖货 · 发货单列表（shipping-list）批量装箱发货
 * ---------------------------------------------------------------
 * 参照 shipping-auto 的思路，按下面的循环跑：
 *
 *   1) 打开发货单列表：/main/order-manager/shipping-list
 *   2) 【循环】
 *      2.1 勾选第一行（发货单号 FH 开头的那个）
 *      2.2 点工具栏「批量装箱发货」
 *          → 若弹包裹/发货数提醒，勾选「30天内不再提醒」并点「去装箱发货」
 *          → 若提示发货/收货详细地址均相同，点「一起发货」
 *          → 若弹「同仓库单一起装箱」确认框，点确认
 *      2.3 右侧抽屉「装箱发货」打开
 *          → 填「发货总箱/包数」= 1
 *          → 等仓库/物流信息加载完（物流公司 有值 + 预约取货时间 解除禁用）
 *      2.4 设「预约取货时间」= 最近可选日期，时间优先 20:00，不可选则取最近可选时间
 *      2.5 点「确认发货」，若弹「确认装箱完毕并发货？」再点弹窗内「确认发货」
 *   3) 回到 2)，直到列表没有待装箱数据
 *
 * 用法：
 *   npm run probe      # 探测：开一单抽屉，dump 表单结构 + 日期面板结构，绝不提交
 *   npm run dry        # 演练：走完流程但最后不点「确认发货」
 *   npm run auto       # 正式执行
 *
 *   参数（cmd / PowerShell / Git Bash 写法一致）：
 *   --boxes=1          发货总箱/包数，默认 1
 *   --max-rounds=200   最多处理多少单
 *   --slowmo=120       每步延迟（毫秒），页面卡就调大
 *   --print-pack-labels 先执行前置步骤 01：批量打印商品打包标签，完成后再走装箱发货流程
 *   --minimal          最小执行路线：仅处理 1 条发货单跑通流程
 *   --profile=<dir>    Chrome 配置目录，默认 ../shipping-auto/.pw-profile
 *   --browser=auto --browser-port=9222  优先连接本机用户 Chrome，失败回退原方式
 *   --cdp=http://127.0.0.1:9222   复用已开调试端口的 Chrome
 *   --keep-open        跑完不关浏览器（默认关掉，好让脚本正常退出）
 *   --debug            详细日志
 *
 * 页面 DOM 锚点（2026-10 实测，beast design + 商家后台）：
 *   抽屉          [data-testid="beast-core-drawer"]，标题 .index-module__title-text = 「装箱发货」
 *   批量装箱发货  button[data-tracking-id="R2Lild75FOBx_5nw"]
 *   发货总箱/包数 #expressPackageNum input
 *   发货仓库      #deliveryAddressId
 *   物流公司      #expressCompanyId   (Select，未加载完时带 ST_headDisabled)
 *   预约取货日期  #expectPickUpGoodsDate input   (仓库信息没回来之前是 disabled)
 *   预约取货时间  #expectPickUpGoodsTime input   (同上)
 *   确认发货      button[data-tracking-id="KJ_BATCH_SHIP_CONFIRM_BTN"]
 *   行复选框      label[data-testid="beast-core-checkbox"][data-checked="true|false"]
 *
 * 两个实测出来的页面行为（踩过坑）：
 *   1) 物流公司的值不在 input.value 里，只是一段可见文本（input 是空的搜索框）；
 *   2) 预约取货时间是"双列滚轮"（小时列 + 分钟列，格子只有裸数字），
 *      已经过去 / 不足 1 小时的时段会带 cIL_disabled，
 *      优先选择 20:00；不可选时取每列第一个不带 disabled 的格子。
 *
 * 设计原则（和 shipping-auto 一致）：
 *   · 一律"看页面自己的状态"，不用 sleep 猜：
 *     勾没勾上读 data-checked；仓库/物流好没好读 #expressCompanyId 的值和
 *     预约取货输入的 disabled 状态；提交成不成看抽屉关没关。
 *   · 任何一步没确认成功就停住截图，绝不硬点「确认发货」——
 *     宁可少发一单，不要发出错的单。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { openTaskBrowser, receiveCredentials, reportTaskPhase, runtimeOptions } = require('../shared/browser-session');
const { failureSnapshot } = require('../shared/failure-snapshot');
const { assertPageAlive, isPageClosedError, PostCommitStallError, recoverPage, runWithRecovery } = require('../shared/page-recovery');

/* ------------------------------ 命令行参数 ------------------------------ */
const ARGV = process.argv.slice(2);
const hasFlag = (n) => ARGV.includes(`--${n}`);
const flagVal = (n) => {
  const hit = ARGV.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : null;
};

const CFG = {
  url: 'https://seller.kuajingmaihuo.com/main/order-manager/shipping-list',
  boxCount: Number(flagVal('boxes') || process.env.BOXES || 1),
  profileDir: flagVal('profile') || process.env.PROFILE || path.resolve(__dirname, '../shipping-auto/.pw-profile'),
  shotDir: path.join(__dirname, 'shots'),
  maxRounds: Number(flagVal('max-rounds') || process.env.MAX_ROUNDS || 200),
  slowMo: Number(flagVal('slowmo') || process.env.SLOWMO || 120),
  cdp: flagVal('cdp') || process.env.CDP || '',
  printPackLabels: hasFlag('print-pack-labels') || process.env.PRINT_PACK_LABELS === '1',
  dry: hasFlag('dry') || process.env.DRY === '1',
  minimal: hasFlag('minimal') || process.env.MINIMAL === '1',
  debug: hasFlag('debug') || process.env.DEBUG === '1',
  probe: ARGV.includes('probe') || hasFlag('probe'),
  keepOpen: hasFlag('keep-open'),
};

/* 发货单号：FH + 数字（列表第一列） */
const FH_RE = /FH\d{8,}/;
/* 备货单号：WB + 数字（商品信息列里那个） */
const WB_RE = /WB\d{8,}/;

/* --------------------------- 页面锚点（选择器） --------------------------- */
const SEL = {
  drawer: '[data-testid="beast-core-drawer"]',
  drawerTitle: '.index-module__title-text___2lZPs',
  drawerFooter: '[class*="footer"] [data-testid="beast-core-button"]',
  confirmShip: 'button[data-tracking-id="KJ_BATCH_SHIP_CONFIRM_BTN"]',
  batchPack: 'button[data-tracking-id="R2Lild75FOBx_5nw"]',
  batchPrintPackLabel: 'button[data-tracking-id="zF67D7tXzHFDqtgY"]',
  boxNum: '#expressPackageNum',
  warehouse: '#deliveryAddressId',
  company: '#expressCompanyId',
  pickupDate: '#expectPickUpGoodsDate',
  pickupTime: '#expectPickUpGoodsTime',
  checkbox: '[data-testid="beast-core-checkbox"]',
  deliverMethod: '#deliverMethod',
  dialog: '[data-testid="beast-core-modal"], [role="dialog"], [role="alertdialog"], [class*="Dialog"], [class*="dialog"], [class*="Modal"], [class*="modal"], [class*="Popconfirm"], [class*="opconfirm"]',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
function log(...a) {
  console.log(`[${ts()}]`, ...a);
}
function dlog(...a) {
  if (CFG.debug) console.log(`[${ts()}]   ·`, ...a);
}

/* ------------------------------- 通用工具 ------------------------------- */

/** 等页面稳定：网络空闲 + loading 遮罩消失 */
async function settle(page, extra = 350) {
  await sleep(extra);
  try {
    await page.waitForLoadState('networkidle', { timeout: 8000 });
  } catch {}
}

async function shot(page, name) {
  if (/fail|stuck|same-order-again/.test(name)) {
    return failureSnapshot(page, CFG.shotDir, name, log);
  }
  try {
    fs.mkdirSync(CFG.shotDir, { recursive: true });
    const p = path.join(CFG.shotDir, `${name}-${Date.now()}.png`);
    await page.screenshot({ path: p, fullPage: false });
    log(`  📷 ${p}`);
    return p;
  } catch {
    return null;
  }
}

async function firstVisible(locator) {
  const n = await locator.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const el = locator.nth(i);
    if (await el.isVisible().catch(() => false)) return el;
  }
  return null;
}

async function lastVisible(locator) {
  const n = await locator.count().catch(() => 0);
  for (let i = n - 1; i >= 0; i--) {
    const el = locator.nth(i);
    if (await el.isVisible().catch(() => false)) return el;
  }
  return null;
}

/** 读页面上可见的报错/成功提示 */
async function readToast(page) {
  return page
    .evaluate(() => {
      const vis = (el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      };
      const nodes = document.querySelectorAll(
        '[class*="toast"], [class*="Toast"], [class*="message"], [class*="Message"], [class*="notice"], [class*="Notice"]'
      );
      for (const el of nodes) {
        if (!vis(el)) continue;
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        if (t && t.length < 160 && /超过|不能|不可|请输入|无效|错误|失败|请选择|已提交|成功|完成/.test(t)) return t;
      }
      return '';
    })
    .catch(() => '');
}

/* ------------------------------- 登录/导航 ------------------------------- */

async function ensureListPage(page) {
  assertPageAlive(page, '打开发货单列表');
  log(`打开发货单列表：${CFG.url}`);
  await page.goto(CFG.url, { waitUntil: 'domcontentloaded', timeout: 90000 }).catch((e) => {
    if (isPageClosedError(e)) throw e;
    log('导航异常：', e.message);
  });
  assertPageAlive(page, '打开发货单列表');
  await settle(page, 1200);

  if (/login|passport|sign/i.test(page.url())) {
    log('⚠️ 未登录，请在打开的浏览器窗口里手动完成登录（最长等 5 分钟）…');
    reportTaskPhase('waiting-human', '等待手动登录');
    try {
      await page.waitForURL((u) => !/login|passport|sign/i.test(u.toString()), { timeout: 300000 });
    } finally {
      reportTaskPhase('running');
    }
    log('登录完成，继续。');
    await page.goto(CFG.url, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await settle(page, 1200);
  }
}

/* ------------------------------- 列表 & 勾选 ------------------------------- */

/**
 * 收集表格数据行：只认行文本里带「FHxxxx」的 <tr>，表头/提示行自然过滤掉。
 */
async function collectRows(page) {
  const rows = page.locator('tbody tr');
  const total = await rows.count().catch(() => 0);
  const out = [];
  for (let i = 0; i < total; i++) {
    const el = rows.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const txt = (await el.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    if (!txt) continue;
    const fh = (txt.match(FH_RE) || [])[0];
    if (!fh) continue;
    out.push({ el, fh, wb: (txt.match(WB_RE) || [])[0] || '', text: txt.slice(0, 260), index: out.length });
  }
  return out;
}

/** 行是否被勾选：读 beast 复选框的 data-checked */
async function rowChecked(row) {
  return row.el
    .evaluate((tr) => {
      const box = tr.querySelector('[data-testid="beast-core-checkbox"]');
      if (!box) {
        const inp = tr.querySelector('input[type="checkbox"]');
        return inp ? !!inp.checked : null;
      }
      return box.getAttribute('data-checked') === 'true';
    })
    .catch(() => null);
}

/** 点一行的复选框（点 label 最稳，input 是透明的） */
async function clickRowCheckbox(page, row) {
  const label = row.el.locator('[data-testid="beast-core-checkbox"]').first();
  if ((await label.count().catch(() => 0)) > 0) {
    await label.click({ timeout: 6000, force: true }).catch(() => {});
  } else {
    const bb = await row.el.boundingBox().catch(() => null);
    if (bb) await page.mouse.click(bb.x + 24, bb.y + bb.height / 2);
  }
  await sleep(280);
}

async function selectRow(page, row) {
  if ((await rowChecked(row)) === true) {
    dlog('该行本来就勾着');
    return true;
  }
  await clickRowCheckbox(page, row);
  let ok = (await rowChecked(row)) === true;
  if (!ok) {
    // 再点一次（有些表格点 label 会先聚焦再勾）
    await clickRowCheckbox(page, row);
    ok = (await rowChecked(row)) === true;
  }
  dlog(`勾选 ${row.fh} → ${ok ? '成功' : '失败'}`);
  return ok;
}

/** 清空所有已勾选的行（避免一次带进多张单） */
async function clearSelection(page) {
  for (let round = 0; round < 3; round++) {
    const rows = await collectRows(page);
    const checked = [];
    for (const r of rows) if ((await rowChecked(r)) === true) checked.push(r);
    if (!checked.length) return true;
    log(`  · 清空 ${checked.length} 个已勾选的行`);
    for (const r of checked) {
      await clickRowCheckbox(page, r);
      await sleep(150);
    }
  }
  const rows = await collectRows(page);
  let left = 0;
  for (const r of rows) if ((await rowChecked(r)) === true) left++;
  if (left) log(`  ⚠️ 仍有 ${left} 行勾着，请人工看一眼`);
  return left === 0;
}

/* ------------------------------- 浮层确认框 ------------------------------- */

/** 按阶段匹配已知文案和按钮，始终限定在弹窗内，不复点抽屉的提交按钮。 */
async function findConfirmDialog(page, stage) {
  const specs = stage === 'submit'
    ? [{ text: /确认装箱完毕并发货[？?]/, button: /^确认发货$/ }]
    : [
      { text: /确认包裹和发货数/, button: /^去装箱发货$/, reminder: true },
      { text: /发货\s*\/\s*收货详细地址[\s\S]*均相同/, button: /^一起发货$/, merge: true },
      { text: /易破损[\s\S]*确认装箱发货[？?]/, button: /^确认$/ },
      { text: /同(?:一)?仓库|一起装箱/, button: /^(确认|确定|继续|确认装箱|一起装箱|确认合并)$/ },
    ];
  for (const spec of specs) {
    const roots = page.locator(SEL.dialog).filter({ hasText: spec.text });
    for (let i = 0; i < await roots.count(); i++) {
      const root = roots.nth(i);
      if (!(await root.isVisible())) continue;
      // 排除包含整个表单的抽屉或页面级容器；弹窗本体不会包含箱数字段。
      if (await root.locator(SEL.boxNum).count()) continue;
      const button = await firstVisible(root.getByRole('button', { name: spec.button }));
      if (button) return { root, button, reminder: spec.reminder, merge: spec.merge };
    }
  }
  return null;
}

async function confirmPackingEntryDialog(page) {
  const dlg = await findConfirmDialog(page, 'entry');
  if (!dlg) return false;
  let expected = [];
  if (dlg.merge) {
    const rows = await collectRows(page);
    for (const row of rows) if (await rowChecked(row)) expected.push(row.fh);
    expected.push(...((await dlg.root.innerText()).match(/FH\d{8,}/g) || []));
    expected = [...new Set(expected)];
    if (expected.length < 2) throw new Error('无法确认一起发货的单号，停止处理');
  }
  log(`  ⇢ 出现装箱提示：${(await dlg.root.innerText()).replace(/\s+/g, ' ').slice(0, 90)}`);
  if (dlg.reminder) {
    const label = await firstVisible(dlg.root.locator('label').filter({ hasText: /30\s*天(?:内)?不再提醒/ }));
    if (!label) throw new Error('装箱提醒中找不到「30天内不再提醒」，停止处理');
    const checked = () => label.evaluate((el) => {
      const input = el.querySelector('input[type="checkbox"]');
      return input ? input.checked : el.getAttribute('data-checked') === 'true';
    });
    if (!(await checked())) await label.click({ timeout: 5000 });
    const deadline = Date.now() + 2000;
    while (!(await checked())) {
      if (Date.now() >= deadline) throw new Error('未能勾选「30天内不再提醒」，停止处理');
      await sleep(100);
    }
    log('  ✓ 已勾选「30天内不再提醒」');
  }
  log(`  ⇢ 点击「${(await dlg.button.innerText()).trim()}」`);
  await dlg.button.click({ timeout: 8000 });
  await dlg.root.waitFor({ state: 'hidden', timeout: 8000 });
  if (dlg.merge) {
    log('  ⇢ 等待列表刷新并确认合并的发货单已勾选');
    const deadline = Date.now() + 25000;
    let readySince = 0;
    while (Date.now() < deadline) {
      const rows = await collectRows(page);
      const checked = [];
      for (const row of rows) if (await rowChecked(row)) checked.push(row.fh);
      const btn = await firstVisible(batchPackBtn(page));
      const ready = expected.every((fh) => checked.includes(fh)) && btn && !(await btn.isDisabled());
      if (ready) {
        if (!readySince) readySince = Date.now();
        if (Date.now() - readySince >= 1000) {
          if (!(await clickBatchPack(page))) throw new Error('刷新后无法重新点击「批量装箱发货」');
          return true;
        }
      } else readySince = 0;
      await sleep(250);
    }
    throw new Error('等待合并后的列表刷新超时，停止处理');
  }
  return true;
}

/* ------------------------------- 工具栏动作 ------------------------------- */

function batchPackBtn(page) {
  return page.locator(SEL.batchPack);
}

async function clickBatchPack(page) {
  let btn = await firstVisible(batchPackBtn(page));
  if (!btn) btn = await firstVisible(page.locator('button').filter({ hasText: /^批量装箱发货$/ }));
  if (!btn) {
    log('✗ 找不到「批量装箱发货」按钮');
    return false;
  }
  if (await btn.isDisabled().catch(() => false)) {
    log('✗「批量装箱发货」是禁用状态（没勾选 / 选中的单状态不允许装箱）');
    return false;
  }
  log('点击「批量装箱发货」');
  await btn.click({ timeout: 15000 }).catch((e) => log('  点击异常：', e.message.split('\n')[0]));
  await sleep(1500);
  return true;
}

/* ------------------------------- 抽屉 ------------------------------- */

async function drawerOpened(page) {
  const d = await firstVisible(page.locator(SEL.drawer));
  if (!d) return false;
  const title = await page.locator(SEL.drawerTitle).first().innerText().catch(() => '');
  if (title && !/装箱发货/.test(title)) return false;
  const hasForm = await page.locator(SEL.boxNum).count().catch(() => 0);
  return hasForm > 0;
}

async function waitDrawer(page, timeout = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    await confirmPackingEntryDialog(page);
    if (await drawerOpened(page)) {
      log('  ✓ 装箱发货抽屉已打开');
      return true;
    }
    await sleep(500);
  }
  return false;
}

/**
 * 读一个表单字段的状态。
 * sel 传 form-item 的 id 选择器（#expressPackageNum 这种）。
 *
 * 注意：不是所有值都在 input.value 里——
 *   发货仓库 【沙井仓】   → select 的 input.value
 *   物流公司 圆通专揽特惠 → 只是可见文本（input 是空的搜索框）
 * 所以三级兜底：input.value → .IPT_mirror → item 的 innerText 去掉 label。
 */
async function fieldState(page, sel) {
  const item = page.locator(sel).first();
  if ((await item.count().catch(() => 0)) === 0) return { exists: false, value: '', disabled: true };
  return item
    .evaluate((root) => {
      const inp = root.querySelector('input, textarea');
      const mirror = root.querySelector('[class*="mirror"], [class*="Mirror"]');
      const label = ((root.querySelector('label') || {}).innerText || '').trim();

      let v = inp ? (inp.value || '').trim() : '';
      if (!v && mirror) v = (mirror.innerText || '').trim();
      if (!v) {
        let t = (root.innerText || '').replace(/\s+/g, ' ').trim();
        if (label && t.includes(label)) t = t.slice(t.indexOf(label) + label.length);
        t = t.replace(/^\s*[*＊]\s*/, '').trim();
        // 去掉右侧的说明文案，只留取值本身
        v = t.split(/商家预估承担|根据物流公司提供|为保证能按时履约|可以当日上门取件|号码保护/)[0].trim().slice(0, 80);
      }

      const disabled =
        !!inp &&
        (inp.disabled === true ||
          !!inp.closest('[class*="Disabled"]') ||
          !!inp.closest('[class*="disabled"]'));

      return {
        exists: true,
        value: v,
        disabled,
        placeholder: inp ? inp.placeholder || '' : '',
        label,
        text: (root.innerText || '').replace(/\s+/g, ' ').slice(0, 140),
      };
    })
    .catch(() => ({ exists: true, value: '', disabled: false }));
}

/**
 * 这一单是不是「在线物流下单」——只有这种发货方式才要预约取货时间。
 * 自送 / 自行委托第三方物流 的话，预约取货时间永远是禁用的，别死等。
 */
async function needsPickup(page) {
  const txt = await page
    .locator(SEL.deliverMethod)
    .first()
    .evaluate((root) => {
      const checked = root.querySelector('input[type="radio"]:checked');
      if (checked) {
        const lab = checked.closest('label');
        if (lab) return (lab.innerText || '').trim();
      }
      const active = root.querySelector('[class*="checked"], [class*="Checked"], [class*="active"]');
      const lab = active && active.closest('label');
      return lab ? (lab.innerText || '').trim() : '';
    })
    .catch(() => '');
  if (!txt) return true; // 读不出来就按"需要"处理，保守
  dlog(`发货方式：${txt}`);
  return /在线物流/.test(txt);
}

/** 填「发货总箱/包数」 */
async function fillBoxCount(page, n = CFG.boxCount) {
  const st = await fieldState(page, SEL.boxNum);
  if (String(st.value).trim() === String(n)) {
    log(`  ✓ 发货总箱/包数已经是 ${n}`);
    return true;
  }
  const input = page.locator(`${SEL.boxNum} input`).first();
  if ((await input.count().catch(() => 0)) === 0) {
    log('  ✗ 找不到「发货总箱/包数」输入框');
    await shot(page, 'boxcount-notfound');
    return false;
  }
  log(`  填「发货总箱/包数」= ${n}${st.value ? `（原值 ${st.value}）` : ''}`);

  await input.click({ timeout: 8000 }).catch(() => {});
  await input.fill(String(n)).catch(async () => {
    await input.press('Control+A').catch(() => {});
    await input.pressSequentially(String(n), { delay: 60 });
  });
  await sleep(200);
  await input.press('Tab').catch(() => {}); // 失焦触发校验/重算
  await sleep(700);

  const after = await fieldState(page, SEL.boxNum);
  if (String(after.value).trim() === String(n)) {
    log(`  ✓ 已填 ${n}`);
    return true;
  }
  log(`  ⚠️ 填完后读到的值是「${after.value}」，可能被校验拦下`);
  return false;
}

/**
 * 等仓库信息加载完。
 * 硬判据只有两个：① 发货仓库 有值 ② 预约取货日期框 解除 disabled。
 * 物流公司（#expressCompanyId）会晚一点才被平台自动带出，且它的值只是可见文本，
 * 所以不作为"就绪"的前置条件——真没带出来由 ensureCompany 去补。
 */
async function waitWarehouseReady(page, timeout = 45000) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeout) {
    const wh = await fieldState(page, SEL.warehouse);
    const dateSt = await fieldState(page, SEL.pickupDate);
    const whOk = !!wh.value && !/请选择/.test(wh.value);
    const dateReady = dateSt.exists && !dateSt.disabled;

    if (whOk && dateReady) {
      log(`  ✓ 仓库信息已就绪：仓库=${wh.value}`);
      return true;
    }
    const cur = `仓库=${wh.value || '-'} 日期框=${dateReady ? '可用' : '禁用'}`;
    if (cur !== last) dlog(`等待加载… ${cur}`);
    last = cur;
    await sleep(700);
  }
  const wh = await fieldState(page, SEL.warehouse);
  const dateSt = await fieldState(page, SEL.pickupDate);
  log(`  ⚠️ 等 ${Math.round(timeout / 1000)}s 仍未就绪：仓库=${wh.value || '-'}，日期框=${dateSt.disabled ? '禁用' : '可用'}`);
  await shot(page, 'warehouse-timeout');
  return false;
}

/**
 * 确保「物流公司」有值。
 * 平台一般会根据重量/体积自动带出（选项首部那个"运费相对低、时效相对快"的），
 * 但偶尔迟迟不带 → 这里手动打开下拉选第一项。
 */
async function ensureCompany(page, timeout = 15000) {
  const ok = (v) => !!v && !/请选择/.test(v);
  for (let t = 0; t < timeout; t += 800) {
    const st = await fieldState(page, SEL.company);
    if (ok(st.value)) return st.value;
    await sleep(800);
  }
  log('  · 物流公司迟迟没带出来，手动选第一个');

  const header = page.locator(`${SEL.company} [data-testid="beast-core-select-header"]`).first();
  const target = (await header.count().catch(() => 0)) > 0 ? header : page.locator(SEL.company).first();
  await target.click({ timeout: 8000 }).catch(() => {});
  await sleep(700);
  await page.keyboard.press('ArrowDown').catch(() => {});
  await sleep(250);
  await page.keyboard.press('Enter').catch(() => {});
  await sleep(600);

  const st = await fieldState(page, SEL.company);
  if (ok(st.value)) {
    log(`  ✓ 物流公司 = ${st.value.slice(0, 40)}`);
    return st.value;
  }
  log('  ⚠️ 物流公司仍为空，提交时可能被必填校验拦下');
  return '';
}

/**
 * 在浮层面板里取"第一个可用格"。
 *
 * 不能全页找数字：抽屉里还有「已选发货单 1」「序号 1」之类。
 * 所以先把面板找出来——absolute/fixed、可见、有面积、离触发框最近的那个，
 * 只在面板内部挑格子；面板里凑不够数才退回全局。
 *
 * kind='day'  → 1~31 的纯数字
 * kind='time' → HH:mm
 *
 * 排序按"从上到下、从左到右"，第一个 = 最近可选。
 */
async function pickFirstInPanel(page, box, kind = 'day') {
  const hit = await page
    .evaluate(
      ({ bx, by, bw, bh, kind }) => {
        const vis = (el) => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
        };
        const isDisabled = (el) => {
          let n = el;
          for (let d = 0; d < 4 && n; d++) {
            if (n.disabled === true) return true;
            if (n.getAttribute && n.getAttribute('aria-disabled') === 'true') return true;
            const cls = String(n.className || '');
            if (/(^|[-_\s])(disabled|forbid|not-allowed|gray|grey|unavailable)([-_\s]|$)/i.test(cls)) return true;
            if (/(disabled|Disabled|forbid|Forbid)/.test(cls)) return true;
            if (getComputedStyle(n).pointerEvents === 'none') return true;
            n = n.parentElement;
          }
          return parseFloat(getComputedStyle(el).opacity || '1') < 0.6;
        };
        const isCell = (el) => {
          if (el.children.length > 2) return false;
          const t = (el.innerText || el.textContent || '').trim();
          if (kind === 'day') {
            if (!/^\d{1,2}$/.test(t)) return false;
            const v = Number(t);
            if (v < 1 || v > 31) return false;
          } else {
            if (!/^\d{1,2}:\d{2}$/.test(t)) return false;
          }
          if (!vis(el) || isDisabled(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 8 || r.height < 8 || r.width > 120 || r.height > 90) return false;
          return true;
        };

        const panels = [];
        for (const el of document.querySelectorAll('body *')) {
          const cs = getComputedStyle(el);
          if (cs.position !== 'absolute' && cs.position !== 'fixed') continue;
          if (!vis(el) || cs.pointerEvents === 'none') continue;
          const r = el.getBoundingClientRect();
          if (r.width < 120 || r.height < 70 || r.width > 900 || r.height > 760) continue;
          panels.push({ el, r, z: Number(cs.zIndex || 0) });
        }
        const dist = (r) => {
          const dy = r.top >= by + bh - 8 ? r.top - (by + bh) : Math.abs(r.top - by) + 200;
          const dx = r.left > bx + bw ? r.left - (bx + bw) : bx - r.right > 0 ? bx - r.right : 0;
          return dy + dx;
        };
        panels.sort((a, b) => dist(a.r) - dist(b.r) || b.z - a.z);

        const threshold = kind === 'day' ? 15 : 5;
        let cells = [];
        let where = 'panel';
        for (const p of panels.slice(0, 4)) {
          const c = Array.from(p.el.querySelectorAll('div,span,td,li'))
            .filter(isCell)
            .map((el) => ({
              label: (el.innerText || '').trim(),
              r: el.getBoundingClientRect(),
            }));
          if (c.length >= threshold) {
            cells = c;
            break;
          }
        }
        if (!cells.length) {
          where = 'global';
          cells = Array.from(document.querySelectorAll('div,span,td,li'))
            .filter(isCell)
            .filter((el) => {
              let n = el;
              for (let d = 0; d < 10 && n; d++) {
                const cs = getComputedStyle(n);
                if (/picker|calendar|panel|popup|popover|dropdown|overlay/i.test(String(n.className || ''))) return true;
                if ((cs.position === 'absolute' || cs.position === 'fixed') && Number(cs.zIndex || 0) >= 10) return true;
                n = n.parentElement;
              }
              return false;
            })
            .map((el) => ({ label: (el.innerText || '').trim(), r: el.getBoundingClientRect() }));
        }
        if (!cells.length) return null;

        cells.sort(
          (a, b) => Math.round(a.r.top / 8) - Math.round(b.r.top / 8) || Math.round(a.r.left) - Math.round(b.r.left)
        );
        const f = cells[0];
        return {
          label: f.label,
          count: cells.length,
          where,
          x: f.r.x + f.r.width / 2,
          y: f.r.y + f.r.height / 2,
        };
      },
      { bx: (box && box.x) || 0, by: (box && box.y) || 0, bw: (box && box.width) || 0, bh: (box && box.height) || 0, kind }
    )
    .catch(() => null);

  if (!hit) return null;
  dlog(`面板候选 ${hit.count} 个（${hit.where}），取「${hit.label}」`);
  await page.mouse.click(hit.x, hit.y);
  await sleep(700);
  return hit;
}

/**
 * 时间选择是「小时列 + 分钟列」的滚轮列表：
 *   ul[class*="TPK_ul"]  →  li[class*="cIL_item"]（禁用时带 cIL_disabled）
 * 优先选 20:00；小时 20 或对应分钟 00 不可选时，重新选择最近可选的小时和分钟。
 * 点完小时后重新查询分钟列，避免使用切换小时前的可用状态。
 */
async function pickTimeWheel(page) {
  const lists = page.locator('[class*="TPK_ul"]:visible');
  if (await lists.count() < 2) return false;
  const choices = (column) => lists.nth(column).locator(
    '[class*="cIL_item"]:visible:not([class*="disabled" i]):not([aria-disabled="true"]):not([disabled])'
  );
  const choose = async (opt, column) => {
    const label = (await opt.innerText().catch(() => '')).trim();
    await opt.scrollIntoViewIfNeeded();
    await sleep(120);
    await opt.click({ timeout: 5000 });
    await sleep(400);
    dlog(`滚轮第 ${column + 1} 列 → ${label}`);
  };

  const hour20 = choices(0).filter({ hasText: /^20$/ }).first();
  if (await hour20.count()) {
    await choose(hour20, 0);
    const minute00 = choices(1).filter({ hasText: /^0{1,2}$/ }).first();
    if (await minute00.count()) {
      await choose(minute00, 1);
      log('  ✓ 已优先选择取货时间 20:00');
      return true;
    }
  }
  log('  · 20:00 不可选，改选最近可选时间');
  for (let column = 0; column < 2; column++) {
    const opt = choices(column).first();
    if (!(await opt.count())) return false;
    await choose(opt, column);
  }
  return true;
}

/**
 * 设「预约取货时间」= 最近可选日期，时间优先 20:00。
 * 日期框、时间框是两个独立控件（#expectPickUpGoodsDate / #expectPickUpGoodsTime）。
 */
async function setPickupNearest(page) {
  const dateInput = page.locator(`${SEL.pickupDate} input`).first();
  const timeInput = page.locator(`${SEL.pickupTime} input`).first();

  if ((await dateInput.count().catch(() => 0)) === 0) {
    log('  ✗ 找不到「预约取货时间」日期框');
    await shot(page, 'pickup-notfound');
    return false;
  }
  if (await dateInput.isDisabled().catch(() => false)) {
    log('  ✗ 日期框还是禁用状态，说明可预约时段还没拉回来');
    await shot(page, 'pickup-disabled');
    return false;
  }

  // ① 日期
  let dv = (await dateInput.inputValue().catch(() => '')).trim();
  if (!/\d{4}-\d{2}-\d{2}/.test(dv)) {
    const box = await dateInput.boundingBox().catch(() => null);
    await dateInput.click({ timeout: 8000 }).catch(() => {});
    await sleep(800);

    const picked = await pickFirstInPanel(page, box, 'day');
    if (!picked) {
      dlog('日期面板没抓到日期格，试键盘 ↓ + Enter');
      await page.keyboard.press('ArrowDown').catch(() => {});
      await sleep(300);
      await page.keyboard.press('Enter').catch(() => {});
      await sleep(600);
    } else {
      dlog(`日期取「${picked.label}」`);
    }
    dv = (await dateInput.inputValue().catch(() => '')).trim();

    // 有些面板要再点一次「确定」
    if (!/\d{4}-\d{2}-\d{2}/.test(dv)) {
      const ok = await firstVisible(page.locator('button').filter({ hasText: /^(确定|确认|完成)$/ }));
      if (ok) {
        dlog('面板内点「确定」');
        await ok.click({ timeout: 5000 }).catch(() => {});
        await sleep(600);
        dv = (await dateInput.inputValue().catch(() => '')).trim();
      }
    }
  }
  if (!/\d{4}-\d{2}-\d{2}/.test(dv)) {
    log(`  ✗ 日期没落上（当前值「${dv}」）`);
    await shot(page, 'pickup-date-fail');
    return false;
  }

  // ② 时间（双列滚轮）
  let tv = (await timeInput.inputValue().catch(() => '')).trim();
  if (tv !== '20:00') {
    await timeInput.click({ timeout: 8000 }).catch(() => {});
    await sleep(900);

    const ok = await pickTimeWheel(page);
    if (!ok) {
      log('  ✗ 时间滚轮没找到可选项，试键盘 ↓ + Enter');
      await page.keyboard.press('ArrowDown').catch(() => {});
      await sleep(300);
      await page.keyboard.press('Enter').catch(() => {});
      await sleep(500);
    }
    tv = (await timeInput.inputValue().catch(() => '')).trim();

    if (!tv) {
      const ok2 = await firstVisible(page.locator('button').filter({ hasText: /^(确定|确认|完成)$/ }));
      if (ok2) {
        dlog('时间面板点「确定」');
        await ok2.click({ timeout: 5000 }).catch(() => {});
        await sleep(500);
        tv = (await timeInput.inputValue().catch(() => '')).trim();
      }
    }
  }

  await page.keyboard.press('Escape').catch(() => {}); // 关掉残留面板
  await sleep(300);

  if (!/\d{1,2}:\d{2}/.test(tv)) {
    log(`  ✗ 时间没落上（当前值「${tv}」）`);
    await shot(page, 'pickup-time-fail');
    return false;
  }
  log(`  ✓ 预约取货时间 = ${dv} ${tv}`);
  return true;
}

/** 点「确认发货」并确认抽屉关掉 */
async function submitDrawer(page, needPickup = true, { onBeforeCommit } = {}) {
  // 提交前体检
  const boxes = await fieldState(page, SEL.boxNum);
  let bad = !boxes.value;
  let detail = `箱数=「${boxes.value}」`;
  if (needPickup) {
    const d = await fieldState(page, SEL.pickupDate);
    const t = await fieldState(page, SEL.pickupTime);
    detail += ` 日期=「${d.value}」时间=「${t.value}」`;
    if (!/\d{4}-\d{2}-\d{2}/.test(d.value) || !t.value) bad = true;
  }
  if (bad) {
    log(`  ✗ 提交前检查未过：${detail} → 不提交`);
    await shot(page, 'pre-submit-check');
    return false;
  }

  const drawer = await firstVisible(page.locator(SEL.drawer));
  let btn = drawer && await firstVisible(drawer.locator(SEL.confirmShip));
  if (!btn && drawer) btn = await firstVisible(drawer.getByRole('button', { name: /^确认发货$/ }));
  if (!btn) {
    log('  ✗ 找不到「确认发货」按钮');
    await shot(page, 'submit-notfound');
    return false;
  }

  if (CFG.dry) {
    await btn.scrollIntoViewIfNeeded();
    log('  [演练] 已完成装箱填写，停在「确认发货」前；不点击提交或二次确认');
    await shot(page, 'dry-ready');
    return true;
  }

  log('点击「确认发货」');
  onBeforeCommit?.();
  await btn.click({ timeout: 15000 });

  // 在整个提交等待期轮询二次确认，兼容异步加载；每次提交最多确认一次。
  const t0 = Date.now();
  let confirmed = false;
  while (Date.now() - t0 < 20000) {
    const dlg = await findConfirmDialog(page, 'submit');
    if (dlg && !confirmed) {
      log('  二次确认：「确认装箱完毕并发货？」→ 点击弹窗内「确认发货」');
      await dlg.button.click({ timeout: 8000 });
      confirmed = true;
    } else if (!dlg && !(await drawerOpened(page))) {
      const toast = await readToast(page);
      log(`  ✓ 抽屉已关闭，提交完成${toast ? `（提示：${toast}）` : ''}`);
      return true;
    }
    await sleep(500);
  }

  const toast = await readToast(page);
  log(`  ✗ 抽屉没关，提交可能失败${toast ? `：${toast}` : ''}`);
  await shot(page, 'submit-fail');
  return false;
}

/* ------------------------------- 前置步骤 01：批量打印商品打包标签 ------------------------------- */

async function setPackListPageSize(page, size = 100) {
  const pager = page.locator('ul[data-testid="beast-core-pagination"]').first();
  if (!(await pager.isVisible().catch(() => false))) return false;
  const select = pager.locator('[data-testid="beast-core-select"]').first();
  if (!(await select.isVisible().catch(() => false))) return false;

  const input = select.locator('input[data-testid="beast-core-select-htmlInput"]').first();
  const current = (await input.inputValue().catch(() => '')).trim();
  if (current === String(size)) {
    dlog(`每页条数已是 ${size}`);
    return true;
  }

  log(`调整每页条数：${current || '默认'} → ${size}`);
  const header = select.locator('[data-testid="beast-core-select-header"]').first();
  await header.scrollIntoViewIfNeeded().catch(() => {});
  await header.click({ timeout: 5000 });
  await sleep(300);

  const targetRe = new RegExp(`^\\s*${size}\\s*$`);
  const optionSelectors = [
    '[data-testid="beast-core-portal-main"] [role="option"]',
    '[data-testid="beast-core-portal-main"] li',
    '[role="option"]',
    '[class*="ST_item"]',
    '[class*="ST_option"]',
  ];
  let picked = false;
  for (const sel of optionSelectors) {
    const opt = await lastVisible(page.locator(sel).filter({ hasText: targetRe }));
    if (opt) {
      await opt.click({ timeout: 5000 });
      picked = true;
      break;
    }
  }
  if (!picked) {
    log(`⚠️ 未找到每页 ${size} 条选项，保持当前分页继续处理`);
    await page.keyboard.press('Escape').catch(() => {});
    return false;
  }
  await settle(page, 1000);
  const updated = (await input.inputValue().catch(() => '')).trim();
  dlog(`切换后每页条数：${updated}`);
  return updated === String(size);
}

async function selectAllPackRows(page) {
  let cbx = await firstVisible(
    page.locator('thead[data-testid="beast-core-table-middle-thead"] th label[data-testid="beast-core-checkbox"]')
  );
  if (!cbx) {
    cbx = await firstVisible(page.locator('thead label[data-testid="beast-core-checkbox"]'));
  }
  if (!cbx) return false;

  const checked = (await cbx.getAttribute('data-checked').catch(() => '')) === 'true';
  if (!checked) {
    await cbx.scrollIntoViewIfNeeded().catch(() => {});
    await cbx.click({ timeout: 5000 }).catch(async () => {
      const icon = cbx.locator('[data-testid="beast-core-checkbox-checkIcon"]').first();
      await icon.click({ force: true, timeout: 5000 });
    });
    await settle(page, 500);
  }
  return (await cbx.getAttribute('data-checked').catch(() => '')) === 'true';
}

async function findBatchPrintPackLabelButton(page) {
  let btn = await firstVisible(page.locator(SEL.batchPrintPackLabel));
  if (!btn) {
    btn = await firstVisible(
      page.locator('button[data-testid="beast-core-button"]').filter({ hasText: /^批量打印商品打包标签$/ })
    );
  }
  if (!btn) {
    btn = await firstVisible(page.getByRole('button', { name: '批量打印商品打包标签' }));
  }
  if (!btn) return null;
  const disabled = await btn
    .evaluate((el) => Boolean(el.disabled) || el.getAttribute('disabled') !== null || /disabled/i.test(el.className || ''))
    .catch(() => true);
  return { el: btn, disabled };
}

async function confirmBatchPrintPackLabelFlow(page, pageNo, { onBeforeCommit } = {}) {
  const orderModalLocator = page
    .locator('[data-testid="beast-core-modal"], [role="dialog"]')
    .filter({ hasText: /请选择打包标签打印顺序/ });
  const alreadyPrintedLocator = page
    .locator('[data-testid="beast-core-modal"], [role="dialog"], [role="alertdialog"], [class*="MDL_outerWrapper"]')
    .filter({ hasText: /已打印过打包标签|不支持批量打印/ });

  let orderModal = null;
  let alreadyPrintedModal = null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    alreadyPrintedModal = await lastVisible(alreadyPrintedLocator);
    if (alreadyPrintedModal) break;
    orderModal = await lastVisible(orderModalLocator);
    if (orderModal) break;
    await sleep(200);
  }

  if (alreadyPrintedModal) {
    const tipText = (await alreadyPrintedModal.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    log(`⚠️ 提示不支持批量打印：${tipText.slice(0, 80)} → 点击确认并跳过`);
    await shot(page, `print-pack-label-already-printed-p${pageNo}`);
    let okBtn = await firstVisible(
      alreadyPrintedModal.locator('button[data-testid="beast-core-button"]').filter({ hasText: /^(?:我知道了|确定|确认)$/ })
    );
    if (!okBtn) {
      okBtn = await firstVisible(alreadyPrintedModal.getByRole('button', { name: /^(?:我知道了|确定|确认)$/ }));
    }
    if (okBtn) {
      await okBtn.click({ timeout: 5000 }).catch(() => {});
      await alreadyPrintedModal.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
    }
    await settle(page, 400);
    return { confirmed: false, skipped: true, dry: CFG.dry };
  }

  if (!orderModal) {
    log('⚠️ 点击「批量打印商品打包标签」后未出现打印顺序弹窗');
    await shot(page, `print-pack-label-no-modal-p${pageNo}`);
    return { confirmed: false, dry: CFG.dry };
  }

  const titleText = (await orderModal.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  const countMatch = titleText.match(/已选\s*\d+\s*个发货单/);
  log(`打印顺序弹窗已出现：${countMatch ? countMatch[0] : titleText.slice(0, 60)}`);
  await shot(page, `print-pack-label-order-p${pageNo}`);

  let continueBtn = await firstVisible(orderModal.locator('button[data-tracking-id="-ZfBDfEKlB4oddZ4"]'));
  if (!continueBtn) {
    continueBtn = await firstVisible(
      orderModal.locator('button[data-testid="beast-core-button"]').filter({ hasText: /^继续打印$/ })
    );
  }
  if (!continueBtn) {
    continueBtn = await firstVisible(orderModal.getByRole('button', { name: '继续打印' }));
  }
  if (!continueBtn) {
    log('✗ 打印顺序弹窗中未找到「继续打印」按钮');
    await shot(page, `print-pack-label-no-continue-p${pageNo}`);
    return { confirmed: false, dry: CFG.dry };
  }

  log('点击「继续打印」');
  await continueBtn.click({ timeout: 5000 });

  const confirmPop = page
    .locator('[data-testid="beast-core-portal-main"], [class*="PP_popoverContent"], [data-testid="beast-core-modal"], [role="dialog"]')
    .filter({ hasText: /确认后包裹商品件数不再支持调整/ })
    .last();
  try {
    await confirmPop.waitFor({ state: 'visible', timeout: 8000 });
  } catch {
    log('⚠️ 点击「继续打印」后未出现二次确认弹窗');
    await shot(page, `print-pack-label-no-confirm-pop-p${pageNo}`);
    return { confirmed: false, dry: CFG.dry };
  }

  log('二次确认气泡已出现：确认后包裹商品件数不再支持调整，确认继续？');
  await shot(page, `print-pack-label-confirm-p${pageNo}`);

  if (CFG.dry) {
    log('[DRY] 演练模式：跳过点击「确认」，关闭二次确认与打印顺序弹窗');
    const cancelPopBtn = await firstVisible(
      confirmPop.locator('button[data-testid="beast-core-button"]').filter({ hasText: /^取消$/ })
    );
    if (cancelPopBtn) {
      await cancelPopBtn.click({ timeout: 5000 }).catch(() => {});
      await confirmPop.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    }
    const cancelModalBtn = await firstVisible(
      orderModal.locator('button[data-testid="beast-core-button"]').filter({ hasText: /^取消$/ })
    );
    if (cancelModalBtn) {
      await cancelModalBtn.click({ timeout: 5000 }).catch(() => {});
      await orderModal.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    }
    return { confirmed: false, dry: true };
  }

  let confirmBtn = await firstVisible(
    confirmPop.locator('button[data-testid="beast-core-button"]').filter({ hasText: /^确认$/ })
  );
  if (!confirmBtn) {
    confirmBtn = await firstVisible(confirmPop.getByRole('button', { name: '确认' }));
  }
  if (!confirmBtn) {
    log('✗ 二次确认气泡中未找到「确认」按钮');
    await shot(page, `print-pack-label-no-confirm-btn-p${pageNo}`);
    return { confirmed: false, dry: false };
  }

  log('点击二次确认「确认」按钮');
  onBeforeCommit?.();
  await confirmBtn.click({ timeout: 5000 });
  await confirmPop.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
  await orderModal.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
  await page.bringToFront().catch(() => {});
  await settle(page, 1200);
  const toast = await readToast(page);
  if (toast) log('  提示：', toast);
  return { confirmed: true, dry: false };
}

async function processBatchPrintPackLabels(page, { session = null, setPage, onDialog } = {}) {
  let activePage = page;
  const updatePage = (next) => {
    activePage = next;
    setPage?.(next);
  };
  const recoveryBase = {
    session,
    getPage: () => activePage,
    setPage: updatePage,
    targetUrl: CFG.url,
    shotDir: CFG.shotDir,
    log,
    onDialog,
  };
  log('\n========== 前置步骤 01：批量打印商品打包标签 ==========');
  const hasRows = await runWithRecovery(async (ctx) => {
    const p = ctx.page;
    await ensureListPage(p);
    await settle(p, 900);
    const empty0 = await firstVisible(p.getByText(/暂无数据|暂无待|没有数据/));
    const rows0 = await collectRows(p);
    if (empty0 || !rows0.length) return false;
    if (!CFG.minimal) {
      await setPackListPageSize(p, 100);
    }
    return true;
  }, { ...recoveryBase, label: '批量打印打包标签·页面准备', stage: 'print-labels-init', stepTimeoutMs: 120000 });
  if (!hasRows) {
    log('列表无待装箱发货单，跳过前置步骤 01');
    return { processedPages: 0, confirmedPages: 0 };
  }

  let processedPages = 0;
  let confirmedPages = 0;
  const maxPages = CFG.minimal ? 1 : 20;

  for (let pageNo = 1; pageNo <= maxPages; pageNo++) {
    let outcome;
    try {
      outcome = await runWithRecovery(async (ctx) => {
        const p = ctx.page;
        assertPageAlive(p, `批量打印打包标签第 ${pageNo} 页`);
        if (ctx.attempt > 0) {
          await ensureListPage(p);
          await settle(p, 900);
          if (!CFG.minimal) await setPackListPageSize(p, 100);
        }
        const empty = await firstVisible(p.getByText(/暂无数据|暂无待|没有数据/));
        const rows = await collectRows(p);
        if (empty || !rows.length) {
          log(`第 ${pageNo} 页无数据，结束批量打印商品打包标签`);
          return { stop: true };
        }

        await clearSelection(p);

        let selected = false;
        if (CFG.minimal) {
          const target = rows[0];
          selected = await selectRow(p, target);
          if (selected) {
            log(`[最小执行] 已勾选第 1 条发货单：${target.fh}${target.wb ? ' / ' + target.wb : ''}`);
          }
        } else {
          selected = await selectAllPackRows(p);
        }

        if (!selected) {
          log(`第 ${pageNo} 页未能勾选发货单，停止前置步骤 01`);
          await shot(p, `print-pack-label-no-select-p${pageNo}`);
          return { stop: true, counted: true };
        }
        await shot(p, `print-pack-label-selected-p${pageNo}`);

        const btn = await findBatchPrintPackLabelButton(p);
        if (!btn) {
          log(`⚠️ 第 ${pageNo} 页未找到「批量打印商品打包标签」按钮`);
          await shot(p, `print-pack-label-no-btn-p${pageNo}`);
          return { stop: true, counted: true };
        }

        let confirmed = false;
        if (btn.disabled) {
          log(`第 ${pageNo} 页「批量打印商品打包标签」不可用，跳过本页`);
        } else {
          log(`第 ${pageNo} 页点击「批量打印商品打包标签」`);
          await btn.el.scrollIntoViewIfNeeded().catch(() => {});
          await btn.el.click({ timeout: 5000 });
          const res = await confirmBatchPrintPackLabelFlow(p, pageNo, { onBeforeCommit: ctx.markCommitted });
          if (res.confirmed) confirmed = true;
          if (res.dry || CFG.minimal) return { stop: true, counted: true, confirmed };
        }

        if (CFG.minimal) return { stop: true, counted: true, confirmed };

        const nextBtn = p.locator('li[data-testid="beast-core-pagination-next"]').first();
        if (!(await nextBtn.isVisible().catch(() => false))) return { stop: true, counted: true, confirmed };
        const nextDisabled = await nextBtn
          .evaluate((el) => /disabled/i.test(el.className || '') || el.getAttribute('aria-disabled') === 'true')
          .catch(() => true);
        if (nextDisabled) return { stop: true, counted: true, confirmed };

        log(`翻到发货单列表第 ${pageNo + 1} 页`);
        await nextBtn.click({ timeout: 5000 });
        await settle(p, 1000);
        return { stop: false, counted: true, confirmed };
      }, { ...recoveryBase, label: `批量打印打包标签第 ${pageNo} 页`, stage: `print-labels-p${pageNo}`, stepTimeoutMs: 180000 });
    } catch (error) {
      if (error instanceof PostCommitStallError) {
        log(`⚠️ ${error.message}`);
        break;
      }
      throw error;
    }
    if (outcome.counted) processedPages++;
    if (outcome.confirmed) confirmedPages++;
    if (outcome.stop) break;
  }

  log(`✅ 前置步骤 01：批量打印商品打包标签 完成（检查 ${processedPages} 页，确认打印 ${confirmedPages} 页），准备进入装箱发货流程`);
  return { processedPages, confirmedPages };
}

/* ------------------------------- 探测模式 ------------------------------- */

async function probe(page) {
  log('=== 探测模式：只选择、只打开抽屉，绝不提交 ===');
  await ensureListPage(page);
  await settle(page, 1500);
  await shot(page, 'probe-list');

  if (CFG.printPackLabels) {
    const printBtn = await findBatchPrintPackLabelButton(page);
    log(`前置步骤 01 探测：「批量打印商品打包标签」按钮=${printBtn ? (printBtn.disabled ? '禁用' : '可用') : '未找到'}`);
  }

  await clearSelection(page);
  const rows = await collectRows(page);
  log(`识别到数据行 ${rows.length} 行`);
  rows.slice(0, 8).forEach((r, i) => log(`  #${i + 1} ${r.fh}${r.wb ? ' / ' + r.wb : ''}`));
  if (!rows.length) {
    log('⚠️ 没识别到行，先看 shots/probe-list-*.png');
    return;
  }

  const ok = await selectRow(page, rows[0]);
  log(`勾选第一行：${ok ? '成功' : '失败'}`);
  if (!ok) {
    await shot(page, 'probe-select-fail');
    return;
  }

  if (!(await clickBatchPack(page))) return;
  if (!(await waitDrawer(page))) {
    await shot(page, 'probe-drawer-fail');
    return;
  }
  await shot(page, 'probe-drawer');

  // 1) 填箱数
  const boxOk = await fillBoxCount(page);
  log(`填箱数：${boxOk ? 'OK' : '失败'}`);

  // 2) 等仓库信息就绪（关键：日期框要解除 disabled 才谈得上选时间）
  const ready = await waitWarehouseReady(page, 60000);
  log(`仓库信息就绪：${ready ? '是' : '否'}`);

  const wh = await fieldState(page, SEL.warehouse);
  const cp = await fieldState(page, SEL.company);
  log(`发货仓库 = ${wh.value}（${wh.disabled ? '禁用' : '可用'}）`);
  log(`物流公司 = ${cp.value.slice(0, 60)}（${cp.disabled ? '禁用' : '可用'}）`);

  // 3) 点开日期面板，把真实结构 dump 出来
  const dateInput = page.locator(`${SEL.pickupDate} input`).first();
  if ((await dateInput.count().catch(() => 0)) > 0) {
    const disabled = await dateInput.isDisabled().catch(() => false);
    log(`日期框 disabled=${disabled}`);
    if (!disabled) {
      const box = await dateInput.boundingBox().catch(() => null);
      await dateInput.click({ timeout: 8000 }).catch(() => {});
      await sleep(1200);
      await shot(page, 'probe-date-panel');

      const dump = await page
        .evaluate(() => {
          const vis = (el) => {
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
          };
          const panels = [];
          for (const el of document.querySelectorAll('body *')) {
            const cs = getComputedStyle(el);
            if (cs.position !== 'absolute' && cs.position !== 'fixed') continue;
            if (!vis(el)) continue;
            const r = el.getBoundingClientRect();
            if (r.width < 120 || r.height < 70) continue;
            const text = (el.innerText || '').replace(/\s+/g, ' ').slice(0, 300);
            panels.push({
              cls: String(el.className || '').slice(0, 160),
              rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
              z: Number(cs.zIndex || 0),
              text,
            });
          }
          // 单元格样本
          const cells = [];
          for (const el of document.querySelectorAll('div,span,td,li')) {
            if (el.children.length > 1) continue;
            const t = (el.innerText || '').trim();
            if (!/^\d{1,2}$/.test(t) && !/^\d{1,2}:\d{2}$/.test(t)) continue;
            if (!vis(el)) continue;
            const cls = String(el.className || '');
            if (!/cell|Cell|item|Item|day|Day/.test(cls)) continue;
            const r = el.getBoundingClientRect();
            cells.push({ t, cls: cls.slice(0, 120), disabled: /disabled|Disabled|forbid/.test(cls), rect: [Math.round(r.x), Math.round(r.y)] });
            if (cells.length > 12) break;
          }
          return { panels: panels.slice(0, 6), cells };
        })
        .catch(() => ({}));
      console.log('--- 浮层 ---');
      console.log(JSON.stringify(dump.panels, null, 2));
      console.log('--- 格子样本 ---');
      console.log(JSON.stringify(dump.cells, null, 2));

      // 实际点一下第一个可用日期，看能不能落上
      const picked = await pickFirstInPanel(page, box, 'day');
      log(`选中的日期格：${picked ? picked.label : '无'}`);
      const dv = (await dateInput.inputValue().catch(() => '')).trim();
      log(`点完后日期框 = ${dv || '(空)'}`);
      await shot(page, 'probe-date-picked');
    }
  } else {
    log('⚠️ 定位不到预约取货日期框');
  }

  // 4) 时间面板
  const timeInput = page.locator(`${SEL.pickupTime} input`).first();
  if ((await timeInput.count().catch(() => 0)) > 0) {
    const disabled = await timeInput.isDisabled().catch(() => false);
    log(`时间框 disabled=${disabled}`);
    if (!disabled) {
      const tbox = await timeInput.boundingBox().catch(() => null);
      await timeInput.click({ timeout: 8000 }).catch(() => {});
      await sleep(1000);
      await shot(page, 'probe-time-panel');

      // 时间面板是"小时列 + 分钟列"的滚轮，格子只有裸数字，
      // 所以按几何范围（输入框下方 ±300px）dump 一下候选，再实际点一下
      const sample = await page
        .evaluate(({ bx, by, bw, bh }) => {
          const vis = (el) => {
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
          };
          const out = [];
          for (const el of document.querySelectorAll('body *')) {
            if (el.children.length > 2) continue;
            const t = (el.innerText || '').trim();
            if (!/^\d{1,2}$/.test(t) && !/^\d{1,2}:\d{2}$/.test(t)) continue;
            if (!vis(el)) continue;
            const r = el.getBoundingClientRect();
            if (r.top < by + bh - 10 || r.top > by + bh + 420) continue;
            if (r.left < bx - 320 || r.left > bx + bw + 320) continue;
            out.push({
              t,
              cls: String(el.className || '').slice(0, 120),
              xy: [Math.round(r.x), Math.round(r.y)],
              parentCls: String((el.parentElement && el.parentElement.className) || '').slice(0, 120),
            });
            if (out.length > 8) break;
          }
          return out;
        }, { bx: (tbox && tbox.x) || 0, by: (tbox && tbox.y) || 0, bw: (tbox && tbox.width) || 0, bh: (tbox && tbox.height) || 0 })
        .catch(() => []);
      console.log('--- 时间格样本（前 8 个）---');
      console.log(JSON.stringify(sample, null, 1));

      const wheelOk = await pickTimeWheel(page);
      const tv = (await timeInput.inputValue().catch(() => '')).trim();
      log(`时间滚轮点击=${wheelOk ? '有' : '无'}，点完后时间框 = ${tv || '(空)'}`);
      await shot(page, 'probe-time-picked');
    }
  }

  // 5) 物流公司
  const cpFinal = await fieldState(page, SEL.company);
  log(`物流公司 = 「${cpFinal.value}」`);

  fs.mkdirSync(CFG.shotDir, { recursive: true });
  const htmlPath = path.join(CFG.shotDir, 'probe.html');
  fs.writeFileSync(htmlPath, await page.content(), 'utf8');
  log(`页面 HTML 已存：${htmlPath}`);
  log('（探测到此为止：没有点「确认发货」）');
}

/* ------------------------------- 主流程 ------------------------------- */

async function launch() {
  return openTaskBrowser({ chromium, profileDir: CFG.profileDir, slowMo: CFG.slowMo, cdp: CFG.cdp, ...runtimeOptions(), log });
}

/** 处理一单：勾选 → 批量装箱发货 → 抽屉填表 → 提交 */
async function processOne(page, target, { onBeforeCommit } = {}) {
  const sel = await selectRow(page, target);
  const cnt = (await collectRows(page)).length;
  log(`  勾选结果：${sel ? '已勾' : '未勾'}`);
  if (!sel) {
    await shot(page, 'select-fail');
    return false;
  }
  // 保险：确认只有这一行勾着
  const rows = await collectRows(page);
  const checkedRows = [];
  for (const r of rows) if ((await rowChecked(r)) === true) checkedRows.push(r.fh);
  if (checkedRows.length > 1) {
    log(`  · 勾了 ${checkedRows.length} 行（${checkedRows.join(',')}），清空后只勾第一行`);
    await clearSelection(page);
    if (!(await selectRow(page, target))) {
      await shot(page, 'select-again-fail');
      return false;
    }
  }
  dlog(`列表当前 ${cnt} 行`);

  if (!(await clickBatchPack(page))) {
    await shot(page, 'batchbtn-fail');
    return false;
  }

  if (!(await waitDrawer(page))) {
    await shot(page, 'drawer-fail');
    return false;
  }

  if (!(await fillBoxCount(page))) return false;

  const needPickup = await needsPickup(page);
  if (needPickup) {
    if (!(await waitWarehouseReady(page))) {
      log('  ✗ 仓库信息没加载全，不往下走（否则预约取货时段是无效的）');
      return false;
    }
    if (!(await setPickupNearest(page))) {
      log('  ✗ 预约取货时间没设好，不提交');
      return false;
    }
  } else {
    log('  · 发货方式不是「在线物流下单」，跳过预约取货时间');
    if (!(await waitWarehouseReady(page, 15000))) {
      log('  ⚠️ 仓库信息没完全就绪，继续尝试提交（这种单不依赖预约时段）');
    }
  }

  // 物流公司：等平台自动带出，带不出来就手动选第一项
  await ensureCompany(page);

  return submitDrawer(page, needPickup, { onBeforeCommit });
}

async function main() {
  const credentials = await receiveCredentials();
  const session = await launch();

  try {
    let activePage = await session.ensureLoggedIn(CFG.url, { credentials });
    const onDialog = (d) => d.accept().catch(() => {});
    const setPage = (next) => { activePage = next; };
    activePage.on('dialog', onDialog);
    activePage.setDefaultTimeout(20000);
    if (CFG.probe) {
      await probe(activePage);
      return;
    }
    if (CFG.printPackLabels) {
      await processBatchPrintPackLabels(activePage, { session, setPage, onDialog });
    }
    await runLoop(activePage, { session, setPage, onDialog });
  } finally {
    // 默认收工关浏览器，脚本能正常退出；要看现场就加 --keep-open
    if (!CFG.keepOpen) {
      await session.close();
      log(session.attached ? '已断开用户浏览器连接，窗口保留' : '浏览器已关闭（想保留窗口请加 --keep-open）');
    }
  }
}

async function runLoop(page, { session = null, setPage, onDialog } = {}) {
  let activePage = page;
  const updatePage = (next) => {
    activePage = next;
    setPage?.(next);
  };
  let success = 0;
  let consecutiveFail = 0;
  const handled = new Set();
  const maxRounds = CFG.minimal ? 1 : CFG.maxRounds;
  if (CFG.minimal) log('=== 最小执行模式：仅处理 1 条发货单跑通流程 ===');

  for (let round = 1; round <= maxRounds; round++) {
    log(`\n========== 第 ${round} 轮 ==========`);
    let currentTargetFh = '';
    let roundOutcome;
    try {
      roundOutcome = await runWithRecovery(async (ctx) => {
        const p = ctx.page;
        await ensureListPage(p);
        await settle(p, 900);

        const empty = await firstVisible(p.getByText(/暂无数据|暂无待|没有数据/));
        const rows0 = await collectRows(p);
        if (empty || !rows0.length) {
          log('✅ 列表已无待装箱数据，全部处理完成');
          return { status: 'done' };
        }
        await shot(p, `round-${round}-list`);

        await clearSelection(p);
        const rows = await collectRows(p);
        if (!rows.length) {
          log('✅ 没有可处理的行，结束');
          return { status: 'done' };
        }
        const target = rows[0];
        currentTargetFh = target.fh;
        log(`第一行：${target.fh}${target.wb ? ' / ' + target.wb : ''}`);

        if (handled.has(target.fh)) {
          return { status: 'duplicate', fh: target.fh };
        }

        const ok = await processOne(p, target, {
          onBeforeCommit: () => {
            handled.add(target.fh);
            ctx.markCommitted();
          },
        });
        handled.add(target.fh);
        return { status: ok ? 'ok' : 'fail', fh: target.fh };
      }, {
        label: `装箱发货第 ${round} 轮`,
        stage: `packing-r${round}`,
        session,
        getPage: () => activePage,
        setPage: updatePage,
        targetUrl: CFG.url,
        shotDir: CFG.shotDir,
        log,
        stepTimeoutMs: 180000,
        onDialog,
      });
    } catch (error) {
      if (error instanceof PostCommitStallError) {
        log(`⚠️ ${error.message}`);
        log(`  ↻ 刷新发货单列表核对 ${currentTargetFh || '目标单号'} 是否已提交…`);
        const recovered = await recoverPage({
          session,
          page: activePage,
          targetUrl: CFG.url,
          stage: `packing-r${round}-verify`,
          shotDir: CFG.shotDir,
          log,
          attempt: 1,
          onDialog,
        });
        updatePage(recovered);
        await settle(activePage, 1000);
        const rowsAfter = await collectRows(activePage);
        const stillPresent = currentTargetFh && rowsAfter.some((row) => row.fh === currentTargetFh);
        if (currentTargetFh && !stillPresent) {
          success++;
          consecutiveFail = 0;
          log(`✓ 核对列表后确认 ${currentTargetFh} 已不在待装箱列表，视为第 ${round} 轮提交成功（累计 ${success} 单）`);
          if (CFG.dry) break;
          await settle(activePage, 1200);
          continue;
        }
        log(`✗ 提交后卡住且 ${currentTargetFh || '目标单号'} 仍在待装箱列表，停止并保留现场以免重复发货`);
        await shot(activePage, `round-${round}-post-commit-fail`);
        break;
      }
      throw error;
    }

    if (roundOutcome.status === 'done') break;
    if (roundOutcome.status === 'duplicate') {
      consecutiveFail++;
      log(`⚠️ 这个单号刚才处理过（第 ${consecutiveFail} 次碰到），可能没提交成功，停止`);
      await shot(activePage, 'same-order-again');
      break;
    }
    if (roundOutcome.status === 'ok') {
      success++;
      consecutiveFail = 0;
      log(CFG.dry ? '✓ 测试演练完成，未确认发货' : `✓ 第 ${round} 轮完成（累计 ${success} 单）`);
    } else {
      consecutiveFail++;
      log(`✗ 第 ${round} 轮失败（连续 ${consecutiveFail} 次）`);
      await shot(activePage, `round-${round}-fail`);
      if (consecutiveFail >= 2) {
        log('✗ 连续 2 轮失败，停止，保留现场请人工检查');
        break;
      }
    }

    // 演练只检查第一单；即使 CLI 未限制轮数，也不重新进入列表或处理下一单。
    if (CFG.dry) break;
    await settle(activePage, 1200);
  }

  log(CFG.dry ? `\n结束：演练完成 ${success} 单，未确认发货` : `\n结束：成功提交 ${success} 单`);
}

if (require.main === module) {
  main()
    .catch((e) => {
      console.error('\n❌ 脚本异常：', e && e.message);
      console.error(e && e.stack);
      process.exitCode = 1;
    })
    .finally(() => {
      log(CFG.keepOpen ? '脚本结束（浏览器窗口保留，可手动检查）' : '脚本结束');
    });
}

module.exports = {
  CFG,
  SEL,
  collectRows,
  selectRow,
  clearSelection,
  clickBatchPack,
  processOne,
  waitDrawer,
  fieldState,
  fillBoxCount,
  waitWarehouseReady,
  setPickupNearest,
  submitDrawer,
  settle,
  setPackListPageSize,
  selectAllPackRows,
  findBatchPrintPackLabelButton,
  confirmBatchPrintPackLabelFlow,
  processBatchPrintPackLabels,
};
