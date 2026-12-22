'use strict';

const $ = (selector) => document.querySelector(selector);
const logs = $('#logs');
const emptyLog = logs.firstElementChild.cloneNode(true);
let connected = false;
let pending = false;
let capturing = false;
let run = null;
let runId = null;
let shots = [];
let exportingShots = false;
let refreshPending = false;
let instance = null;
let revision = -1;
let profiles = {};
const LOGIN_CACHE_KEY = 'auto-console.login.v1';
const BROWSER_CACHE_KEY = 'auto-console.browser.v1';
const TASK_OPTIONS_CACHE_KEY = 'auto-console.tasks.v1';
let checkingBrowser = false;
try {
  const cached = JSON.parse(localStorage.getItem(BROWSER_CACHE_KEY));
  if (cached && ['auto', 'profile'].includes(cached.browserMode)) $('#browser-mode').value = cached.browserMode;
  if (Number.isSafeInteger(cached?.browserPort) && cached.browserPort >= 1024 && cached.browserPort <= 65535) $('#browser-port').value = cached.browserPort;
  if (typeof cached?.headless === 'boolean') $('#browser-headless').checked = cached.headless;
  if (Number.isSafeInteger(cached?.defaultZoom) && cached.defaultZoom >= 25 && cached.defaultZoom <= 500) $('#browser-zoom').value = cached.defaultZoom;
} catch {}
function browserOptions() {
  const browserMode = $('#browser-mode').value;
  return { browserMode, browserPort: browserMode === 'profile' ? 9222 : Number($('#browser-port').value), headless: Boolean($('#browser-headless')?.checked), defaultZoom: Number($('#browser-zoom')?.value || 80) };
}
function browserControlsChanged() {
  const options = browserOptions();
  try { localStorage.setItem(BROWSER_CACHE_KEY, JSON.stringify(options)); } catch {}
  const port = Number.isSafeInteger(options.browserPort) && options.browserPort >= 1024 && options.browserPort <= 65535 ? options.browserPort : 9222;
  const flags = `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`;
  $('#browser-command-mac').textContent = `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ${flags} --user-data-dir="$HOME/.auto-user-chrome"`;
  $('#browser-command-win').textContent = `& "$env:ProgramFiles\\Google\\Chrome\\Application\\chrome.exe" ${flags} "--user-data-dir=$env:LOCALAPPDATA\\AutoUserChrome"`;
  $('#browser-command-linux').textContent = `google-chrome ${flags} --user-data-dir="$HOME/.auto-user-chrome"`;
  $('#browser-check-result').textContent = options.browserMode === 'profile' ? '使用原来的共享 Chrome 配置，无需开启调试端口。' : '执行前可检测调试服务；执行时会重新连接。';
  $('#browser-status').textContent = `${options.browserMode === 'profile' ? '独立 Chrome' : '优先用户浏览器'}${options.headless ? ' · 无头' : ''}`;
  loginControls();
  controls();
}
$('#browser-mode').addEventListener('change', browserControlsChanged);
$('#browser-port').addEventListener('input', browserControlsChanged);
$('#browser-headless').addEventListener('change', browserControlsChanged);
$('#browser-zoom').addEventListener('input', browserControlsChanged);
const taskCards = ['shipping', 'packing'].map((name) => [name, $(`[data-task="${name}"]`)]).filter(([, card]) => Boolean(card));
function cacheTaskOptions() {
  const data = {};
  for (const [name, card] of taskCards) {
    data[name] = {};
    for (const input of card.querySelectorAll('input[name]')) {
      data[name][input.name] = input.type === 'checkbox' ? input.checked : input.value;
    }
  }
  try { localStorage.setItem(TASK_OPTIONS_CACHE_KEY, JSON.stringify(data)); } catch {}
}
function restoreTaskOptions() {
  try {
    const cached = JSON.parse(localStorage.getItem(TASK_OPTIONS_CACHE_KEY));
    if (!cached || typeof cached !== 'object') return;
    for (const [name, card] of taskCards) {
      const saved = cached[name];
      if (!saved || typeof saved !== 'object') continue;
      for (const input of card.querySelectorAll('input[name]')) {
        const value = saved[input.name];
        if (input.type === 'checkbox') {
          if (typeof value === 'boolean') input.checked = value;
        } else if (typeof value === 'string' || typeof value === 'number') {
          const num = Number(value);
          const min = input.min !== '' ? Number(input.min) : -Infinity;
          const max = input.max !== '' ? Number(input.max) : Infinity;
          if (String(value).trim() !== '' && Number.isSafeInteger(num) && num >= min && num <= max) input.value = String(num);
        }
      }
    }
  } catch {}
}
restoreTaskOptions();
for (const [, card] of taskCards) {
  for (const input of card.querySelectorAll('input[name]')) {
    input.addEventListener('input', cacheTaskOptions);
    input.addEventListener('change', cacheTaskOptions);
  }
}
$('#browser-check').addEventListener('click', async () => {
  if ($('#browser-check').disabled || !$('#browser-port').reportValidity()) return;
  const selected = browserOptions();
  checkingBrowser = true; controls();
  $('#browser-check-result').textContent = '正在检测…';
  try {
    const response = await fetch(`/api/browser-check?port=${selected.browserPort}`);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '检测失败');
    $('#browser-check-result').textContent = result.available ? `端口 ${result.port} 可用。执行时尝试连接；请确认该窗口已登录正确店铺。` : `${result.reason}。执行时自动回退原来的独立 Chrome。`;
  } catch (error) { $('#browser-check-result').textContent = error.message; }
  finally { checkingBrowser = false; controls(); }
});

const drawers = {
  settings: { drawer: $('#settings-drawer'), overlay: $('#settings-overlay'), toggle: $('#settings-toggle'), close: $('#settings-close') },
};
const openDrawers = { settings: false };
let drawerReturnFocus = null;
function setDrawerOpen(name, open) {
  const target = drawers[name];
  if (!target) return;
  openDrawers[name] = open;
  target.drawer.classList.toggle('open', open);
  target.overlay.classList.toggle('open', open);
  document.body.classList.toggle('drawer-open', Object.values(openDrawers).some(Boolean));
  target.drawer.setAttribute('aria-hidden', String(!open));
  target.drawer.inert = !open;
  target.toggle.setAttribute('aria-expanded', String(open));
  if (open) {
    drawerReturnFocus = document.activeElement;
    target.drawer.focus();
  } else {
    const focusTarget = drawerReturnFocus;
    drawerReturnFocus = null;
    if (focusTarget && focusTarget !== document.body && document.contains(focusTarget) && !focusTarget.disabled) focusTarget.focus();
    else target.toggle.focus();
  }
}
function setSettingsOpen(open) { setDrawerOpen('settings', open); }
drawers.settings.drawer.inert = true;
drawers.settings.toggle.addEventListener('click', () => setDrawerOpen('settings', !openDrawers.settings));
drawers.settings.close.addEventListener('click', () => setDrawerOpen('settings', false));
drawers.settings.overlay.addEventListener('click', () => setDrawerOpen('settings', false));
const moreDock = $('#more-dock');
const moreToggle = $('#more-toggle');
const morePanel = $('#more-panel');
const moreClose = $('#more-close');
function setMoreOpen(open) {
  if (!moreDock || !morePanel || !moreToggle) return;
  moreDock.classList.toggle('open', open);
  moreToggle.setAttribute('aria-expanded', String(open));
  morePanel.setAttribute('aria-hidden', String(!open));
  morePanel.inert = !open;
}
setMoreOpen(false);
moreToggle?.addEventListener('click', () => setMoreOpen(!moreDock.classList.contains('open')));
moreClose?.addEventListener('click', () => setMoreOpen(false));
document.addEventListener('click', (event) => {
  if (moreDock?.classList.contains('open') && !moreDock.contains(event.target)) setMoreOpen(false);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && moreDock?.classList.contains('open')) { event.preventDefault(); setMoreOpen(false); return; }
  const activeDrawer = Object.values(drawers).find((item) => item.drawer.classList.contains('open'))?.drawer;
  if (event.key === 'Escape' && activeDrawer) { event.preventDefault(); setDrawerOpen(Object.keys(drawers).find((name) => drawers[name].drawer === activeDrawer), false); return; }
  if (event.key !== 'Tab' || !activeDrawer) return;
  const focusable = [...activeDrawer.querySelectorAll('button, input, select, summary, a[href]')].filter((el) => !el.disabled && (el.checkVisibility ? el.checkVisibility({ checkVisibilityCSS: true }) : el.offsetParent !== null));
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && (active === first || active === activeDrawer)) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
  else if (!activeDrawer.contains(active)) { event.preventDefault(); first.focus(); }
});

function cacheLogin() {
  try {
    const username = $('#login-username').value;
    const password = $('#login-password').value;
    const acceptAgreement = $('#login-consent').checked;
    if (username || password || acceptAgreement) localStorage.setItem(LOGIN_CACHE_KEY, JSON.stringify({ username, password, acceptAgreement }));
    else localStorage.removeItem(LOGIN_CACHE_KEY);
    $('#login-cache-note').textContent = '账号密码自动缓存在当前浏览器本地，刷新后恢复；点击「清除登录信息」可删除。';
  } catch {
    $('#login-cache-note').textContent = '当前浏览器无法保存本地缓存，本页输入仍会保留。';
  }
}
function restoreLogin() {
  try {
    const value = JSON.parse(localStorage.getItem(LOGIN_CACHE_KEY));
    if (!value || typeof value.username !== 'string' || typeof value.password !== 'string' || value.username.length > 256 || value.password.length > 1024) return;
    $('#login-username').value = value.username;
    $('#login-password').value = value.password;
    if (typeof value.acceptAgreement === 'boolean') $('#login-consent').checked = value.acceptAgreement;
  } catch { /* Unavailable storage or an invalid cache must not block the console. */ }
}
function resetLoginFields() {
  $('#login-username').value = '';
  $('#login-password').value = '';
  $('#login-consent').checked = false;
}
restoreLogin();
for (const input of [$('#login-username'), $('#login-password')]) {
  input.addEventListener('input', cacheLogin);
  input.addEventListener('change', cacheLogin);
}
$('#login-consent').addEventListener('change', cacheLogin);
window.addEventListener('storage', (event) => {
  if ((event.key === LOGIN_CACHE_KEY || event.key === null) && event.newValue === null) resetLoginFields();
});

function loginControls() {
  const auto = $('#browser-mode').value === 'auto';
  const saved = !auto && Boolean(profiles.shipping?.saved);
  $('#login-fields').hidden = saved;
  $('#login-saved').hidden = !saved;
  $('#login-username').required = !saved && !auto;
  $('#login-password').required = !saved && !auto;
  $('#login-consent-label').hidden = saved;
  $('#login-consent').required = !saved && !auto;
  $('#login-start').textContent = saved || auto ? '打开页面 / 登录准备' : '登录并打开页面';
  const loginStatus = auto ? '已有登录可留空账号密码' : saved ? '已保存登录信息' : '首次登录';
  for (const status of [$('#login-status'), $('#login-settings-status')]) if (status) status.textContent = loginStatus;
}

function controls() {
  const busy = !connected || pending || checkingBrowser || run?.status === 'running';
  document.body.classList.toggle('busy', busy);
  document.querySelectorAll('button, input, select').forEach((item) => { item.disabled = busy; });
  // The settings drawer stays reachable while a task runs; only its inputs are locked.
  $('#settings-toggle').disabled = false;
  $('#settings-close').disabled = false;
  if (moreToggle) moreToggle.disabled = false;
  if (moreClose) moreClose.disabled = false;
  $('#download').disabled = busy || !run;
  $('#export-shots').disabled = busy || exportingShots;
  $('#browser-port').disabled = busy || $('#browser-mode').value === 'profile';
  $('#browser-check').disabled = busy || $('#browser-mode').value === 'profile';
  $('#browser-headless').disabled = busy;
  $('#browser-zoom').disabled = busy;
  $('#browser-run').textContent = run?.browser ? `本次任务：${run.browser.mode === 'attached' ? '使用用户浏览器，结束后保留窗口' : run.browser.headless ? '无头模式（独立 Chrome 后台运行）' : '使用原来的独立 Chrome'}${run.browser.fallbackReason ? `；说明：${run.browser.fallbackReason}` : ''}` : run?.status === 'running' ? '正在准备浏览器连接…' : '尚未执行任务。';
  $('#stop').disabled = !connected || pending || run?.status !== 'running' || Boolean(run?.stopRequested);
  $('#login-stop').hidden = run?.task !== 'login' || run?.status !== 'running';
  $('#login-stop').disabled = $('#stop').disabled;
  $('#login-stop').textContent = run?.stopRequested ? '正在停止…' : '■ 停止准备';
  $('#capture').disabled = !connected || capturing || pending || run?.status !== 'running' || run?.mode !== 'manual' || !run?.snapshotReady || Boolean(run?.stopRequested);
  $('#capture').textContent = capturing ? '正在抓取…' : '▣ 抓取当前页面';
  $('#stop').textContent = run?.status === 'running' && run.stopRequested ? '正在停止…' : run?.mode === 'manual' ? '结束快照' : run?.mode === 'login' ? '■ 停止准备' : '■ 停止执行';
  document.querySelectorAll('.shot, .brand').forEach((link) => {
    link.setAttribute('aria-disabled', String(busy));
    link.tabIndex = busy ? -1 : 0;
  });
  document.querySelectorAll('.task-card').forEach((card) => card.classList.toggle('active', run?.status === 'running' && card.dataset.task === run.task));
  const notice = $('#notice');
  notice.classList.toggle('running', Boolean(run?.status === 'running'));
  notice.textContent = !connected ? '服务连接已断开，正在自动重连；同步状态后才能继续操作。' : pending ? '正在启动脚本，请稍候…' : run?.status === 'running' ? run.mode === 'login' && !run.stopRequested ? '前置准备会话运行中 · 请在 Chrome 中完成操作，关闭窗口或点击「停止准备」后即可运行后续脚本。' : `正在${run.stopRequested ? '停止' : '执行'}「${run.taskName} · ${modeLabel(run.mode)}」，其他操作已锁定。` : '准备就绪 · 先在设置中完成登录与前置准备，再查看快照、测试演练，最后正式执行。';
  $('#connection-dot').classList.toggle('offline', !connected);
  $('#connection-text').textContent = connected ? '服务已连接' : '正在连接服务';
}
function modeLabel(mode) { return { probe: '快照', dry: '测试演练', minimal: '最小执行', auto: '正式执行', manual: '主动快照', login: '登录 / 打开页面' }[mode] || mode; }
function clock(value) { return new Date(value).toLocaleString('zh-CN', { hour12: false }); }
function updateTime() {
  if (!run) return;
  const duration = Math.max(0, Math.floor((new Date(run.endedAt || Date.now()) - new Date(run.startedAt)) / 1000));
  $('#run-time').textContent = `${clock(run.startedAt)} · ${run.status === 'running' ? '运行中' : '用时'} ${Math.floor(duration / 60)}分${duration % 60}秒`;
}
function append(entry) {
  if (logs.querySelector('.log-placeholder')) logs.replaceChildren();
  const element = document.createElement('span');
  element.className = `log-entry ${entry.stream}`;
  element.textContent = entry.text;
  logs.append(element);
  while (logs.childElementCount > 1200) logs.firstElementChild.remove();
  if ($('#follow').checked) logs.scrollTop = logs.scrollHeight;
}
function applyState(data) {
  if (data.instance === instance && data.revision < revision) return;
  instance = data.instance;
  revision = data.revision;
  profiles = data.profiles || {};
  loginControls();
  const previous = run;
  run = data.run;
  connected = true;
  pending = false;
  if (run) {
    // Rebuild from the server's bounded buffer on every reconnect; no missing or duplicated chunks.
    logs.replaceChildren();
    if (run.truncated) append({ stream: 'system', text: '较早的输出已折叠，下载日志可查看完整记录。\n' });
    for (const entry of run.logs) append(entry);
    if (run.logError) $('#error').textContent = run.logError;
    if (run.logError) $('#error').hidden = false;
    runId = run.id;
    $('#run-title').textContent = `${run.taskName} / ${modeLabel(run.mode)}`;
    $('#run-status').textContent = { running: 'RUNNING', succeeded: 'EXIT 0', stopped: 'STOPPED', failed: `FAILED · ${run.exitCode ?? 'ERROR'}` }[run.status];
    $('#log-count').textContent = run.status === 'running' ? 'stdout / stderr · 实时同步' : '进程结束 · 请核对业务日志';
    updateTime();
  } else {
    runId = null;
    logs.replaceChildren(emptyLog.cloneNode(true));
    $('#run-title').textContent = '等待执行';
    $('#run-status').textContent = 'IDLE';
    $('#run-time').textContent = '尚未执行任务';
    $('#log-count').textContent = 'stdout / stderr · 实时同步';
  }
  controls();
  if (!previous || previous.id !== run?.id || previous.status !== run?.status) refreshShots();
}
async function refreshShots() {
  if (refreshPending) return;
  refreshPending = true;
  try {
    const response = await fetch('/api/shots');
    if (!response.ok) throw new Error('快照加载失败');
    shots = (await response.json()).shots;
    $('#shots').replaceChildren();
    for (const shot of shots.slice(0, 8)) {
      const link = document.createElement('a');
      link.className = 'shot'; link.href = shot.url; link.target = '_blank'; link.rel = 'noopener';
      const img = document.createElement('img'); img.src = shot.url; img.alt = shot.name; img.loading = 'lazy';
      const info = document.createElement('div'); info.className = 'shot-info';
      const title = document.createElement('span'); title.className = 'shot-title'; title.textContent = shot.name; title.title = shot.name;
      const time = document.createElement('span'); time.className = 'shot-time'; time.textContent = `${shot.task === 'shipping' ? '创建发货单' : '装箱发货'} · ${clock(shot.modified)}`;
      info.append(title, time); link.append(img, info); $('#shots').append(link);
      if (shot.domUrl) {
        const dom = document.createElement('a');
        dom.className = 'shot'; dom.href = shot.domUrl; dom.textContent = `↓ 下载 DOM · ${shot.name}`;
        $('#shots').append(dom);
      }
    }
    $('#shot-count').textContent = `最近 ${Math.min(shots.length, 8)} 张`;
    $('#shots-empty').hidden = shots.length > 0;
    controls();
  } catch (error) { $('#shot-count').textContent = error.message; }
  finally { refreshPending = false; }
}
$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!connected || pending || run?.status === 'running') return;
  cacheLogin();
  if (!$('#browser-port').reportValidity()) return;
  if (!$('#browser-zoom').reportValidity()) return;
  const options = browserOptions();
  if (options.browserMode === 'auto' || !profiles.shipping?.saved) {
    options.username = $('#login-username').value.trim();
    options.password = $('#login-password').value;
    options.acceptAgreement = $('#login-consent').checked;
    if (Boolean(options.username) !== Boolean(options.password) || (options.browserMode === 'profile' && !options.username)) {
      $('#error').textContent = '请同时填写账号和密码，或留空后在 Chrome 中手动登录'; $('#error').hidden = false; return;
    }
    if (options.username && !options.acceptAgreement) {
      $('#error').textContent = '自动登录前请阅读并勾选登录协议授权；也可留空账号密码后手动登录。'; $('#error').hidden = false; return;
    }
  }
  pending = true; $('#error').hidden = true; controls();
  try {
    const response = await fetch('/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task: 'login', mode: 'login', options }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '启动失败');
  } catch (error) {
    $('#error').textContent = error.message; $('#error').hidden = false;
    pending = false; connected = false; events.close(); connect();
  } finally {
    delete options.username; delete options.password;
    controls();
  }
});
const labelCode = $('#label-code');
const labelFile = $('#label-file');
const labelState = $('#compliance-state');
let labelImage = '';
let labelReady = false;

function renderLabel(saved) {
  labelReady = saved;
  $('#label-preview').hidden = !labelImage;
  if (labelImage) $('#label-image').src = labelImage;
  else $('#label-image').removeAttribute('src');
  labelState.textContent = !saved ? '未保存' : labelImage && labelCode.value.trim() ? '已启用' : '未启用';
}

async function syncLabel(save) {
  const panel = $('.compliance');
  panel.inert = true;
  labelReady = false;
  try {
    const response = await fetch('/api/compliance', save ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: labelImage, code: labelCode.value.trim() })
    } : {});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (!save) {
      labelImage = result.image || '';
      labelCode.value = result.code || '';
    }
    renderLabel(true);
  } catch (error) {
    labelState.textContent = '配置未同步，请重试：' + error.message;
  } finally {
    panel.inert = false;
  }
}
syncLabel(false);
labelCode.oninput = () => renderLabel(false);
labelFile.onchange = () => {
  const file = labelFile.files[0];
  if (!file) return;
  labelFile.value = '';
  if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > 10 * 1024 * 1024) {
    return alert('请选择不超过 10 MB 的 JPG 或 PNG 图片');
  }
  const reader = new FileReader();
  labelReady = false;
  $('.compliance').inert = true;
  reader.onload = () => { labelImage = reader.result; renderLabel(false); };
  reader.onerror = () => { labelState.textContent = '读取失败，请重新选择'; };
  reader.onloadend = () => { $('.compliance').inert = false; };
  reader.readAsDataURL(file);
};
$('#label-delete').onclick = () => { labelImage = ''; renderLabel(false); syncLabel(true); };
$('#label-save').onclick = () => syncLabel(true);

document.querySelectorAll('[data-mode]').forEach((button) => button.addEventListener('click', async () => {
  if (!connected || pending || run?.status === 'running') return;
  const card = button.closest('[data-task]');
  if (!$('#browser-port').reportValidity()) return;
  if (!$('#browser-zoom').reportValidity()) return;
  const options = browserOptions();
  if (button.dataset.mode !== 'manual') {
    const username = $('#login-username')?.value.trim() || '';
    const password = $('#login-password')?.value || '';
    if (username && password) {
      options.username = username;
      options.password = password;
      options.acceptAgreement = Boolean($('#login-consent')?.checked);
    }
  }
  if ((card.dataset.task === 'shipping' || card.dataset.task === 'all') && !labelReady && ['minimal', 'auto'].includes(button.dataset.mode)) {
    $('.compliance').open = true;
    return alert('请先确认商品合规配置已保存');
  }
  const sourceCards = card.dataset.task === 'all'
    ? [$('[data-task="shipping"]'), $('[data-task="packing"]')].filter(Boolean)
    : [card];
  for (const source of sourceCards) {
    for (const input of source.querySelectorAll('input[name]')) {
      if (!input.reportValidity()) return;
      if (input.name === 'maxRounds' && options.maxRounds !== undefined) continue;
      options[input.name] = input.type === 'checkbox' ? input.checked : Number(input.value);
    }
  }
  // Tests exercise one round, regardless of the limit intended for production.
  if (button.dataset.mode !== 'auto') options.maxRounds = 1;
  pending = true;
  if (card.dataset.task === 'all') setMoreOpen(false);
  $('#error').hidden = true;
  controls();
  try {
    const response = await fetch('/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task: card.dataset.task, mode: button.dataset.mode, options }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '启动失败');
    // SSE is the sole state authority; its ordered events also restore state on reconnect.
  } catch (error) {
    $('#error').textContent = error.message; $('#error').hidden = false;
    pending = false;
    // A failed fetch may still have started the process: reconnect before enabling controls.
    connected = false; events.close(); connect();
  }
  controls();
}));
$('#capture').addEventListener('click', async () => {
  if ($('#capture').disabled) return;
  capturing = true; controls();
  try {
    const response = await fetch('/api/snapshot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: run.id }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '抓取失败');
    $('#error').hidden = true;
    await refreshShots();
  } catch (error) { $('#error').textContent = error.message; $('#error').hidden = false; }
  finally { capturing = false; controls(); }
});
document.querySelectorAll('[data-clear]').forEach((button) => button.addEventListener('click', async () => {
  if (!connected || pending || run?.status === 'running') return;
  const profile = 'shipping';
  if (!window.confirm('确定清除项目共享 Chrome 登录配置和本地缓存的账号密码吗？原方式的三个流程都需重新登录。请先关闭脚本打开的独立 Chrome 窗口。用户浏览器的登录信息保留，如需清除请在该窗口中退出登录。')) return;
  pending = true; controls();
  try {
    const response = await fetch('/api/clear-profile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '清除失败');
    resetLoginFields();
    cacheLogin();
    profiles[profile] = { saved: false };
    loginControls();
    $('#error').hidden = true;
    window.alert(result.message);
  } catch (error) {
    $('#error').textContent = error.message; $('#error').hidden = false;
  } finally { pending = false; controls(); }
}));
async function stopRun() {
  if (!connected || pending || run?.status !== 'running' || run.stopRequested) return;
  const id = run.id;
  pending = true; controls();
  try {
    const response = await fetch('/api/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '停止失败');
    pending = false; controls();
  } catch (error) {
    $('#error').textContent = error.message; $('#error').hidden = false;
    pending = false; connected = false; events.close(); connect(); controls();
  }
}
$('#stop').addEventListener('click', stopRun);
$('#login-stop').addEventListener('click', stopRun);
$('#download').addEventListener('click', () => { window.location.href = '/api/log'; });
$('#export-shots').addEventListener('click', async () => {
  const url = '/api/shots/export';
  const status = $('#export-shots-status');
  exportingShots = true;
  status.hidden = true;
  controls();
  try {
    const response = await fetch(url, { method: 'HEAD' });
    if (response.status === 204) throw new Error('今天还没有可导出的快照');
    if (response.status === 413) throw new Error('今日快照过多，超出单个 ZIP 文件大小上限');
    if (!response.ok) throw new Error('快照导出失败，请重试');
    window.location.href = url;
  } catch (error) {
    status.textContent = error.message;
    status.hidden = false;
  } finally {
    exportingShots = false;
    controls();
  }
});
document.addEventListener('click', (event) => {
  if (document.body.classList.contains('busy') && event.target.closest('a')) event.preventDefault();
});
let events;
function connect() {
  events = new EventSource('/api/events');
  events.addEventListener('state', (event) => applyState(JSON.parse(event.data)));
  events.addEventListener('log', (event) => {
    const data = JSON.parse(event.data);
    if (data.id === runId) append(data.entry);
  });
  events.onerror = () => { connected = false; controls(); };
}
browserControlsChanged();
connect();
refreshShots();
setInterval(updateTime, 1000);
setInterval(() => { if (connected && run?.status === 'running') refreshShots(); }, 5000);
