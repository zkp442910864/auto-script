'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { browserOptions, discoverBrowser } = require('../shared/browser-session');
const { todaySnapshots, snapshotZip } = require('./snapshot-export');

const ROOT = path.resolve(__dirname, '..');
const LOGIN_TASK = { id: 'login', name: '登录与前置准备', directory: 'login-auto' };
const TASKS = [
  { id: 'shipping', name: '创建发货单', directory: 'shipping-auto', description: '修改实际发货数，按仓库分组创建发货单。' },
  { id: 'packing', name: '装箱发货', directory: 'packing-auto', description: '填写箱数、预约取货时间，逐单确认发货。' },
  { id: 'all', name: '一键全流程', directory: 'shared', description: '依次执行创建发货单与装箱发货。' },
];
const MODES = { probe: '快照', dry: '测试演练', minimal: '最小执行', auto: '正式执行', manual: '主动快照', login: '登录 / 打开页面' };
const MAX_LOG_CHARS = 600000;

function taskCommand(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('请求参数必须是对象');
  const task = input.task === 'login' ? LOGIN_TASK : TASKS.find((item) => item.id === input.task);
  if (!task || !Object.hasOwn(MODES, input.mode) || (task.id === 'login') !== (input.mode === 'login')) throw new Error('未知脚本或执行模式');
  const options = input.options ?? {};
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('执行参数格式错误');
  const browser = browserOptions(options);
  const username = options.username ?? '';
  const password = options.password ?? '';
  if (typeof username !== 'string' || typeof password !== 'string' || username.length > 256 || password.length > 1024) throw new Error('账号或密码格式错误');
  if (Boolean(username.trim()) !== Boolean(password)) throw new Error('请同时填写账号和密码，或使用已保存的登录信息');
  if (options.acceptAgreement !== undefined && typeof options.acceptAgreement !== 'boolean') throw new Error('登录协议授权必须是布尔值');
  const credentials = { username: username.trim(), password, acceptAgreement: options.acceptAgreement === true };
  if (task.id === 'login') {
    if (options.profile !== undefined && options.profile !== 'shipping') throw new Error('登录统一使用共享 Chrome 配置，无需选择');
    const profile = 'shipping';
    return { task, args: ['index.js'], cwd: path.join(ROOT, task.directory), credentials, profile, browser };
  }
  if (task.id === 'all' && !['dry', 'minimal', 'auto'].includes(input.mode)) {
    throw new Error('一键全流程仅支持测试演练、最小执行和正式执行');
  }
  const args = [task.id === 'all' ? 'run-all.js' : 'index.js'];
  if (task.id === 'shipping') args.push('--close-browser');
  if (input.mode === 'probe') args.push('probe');
  if (input.mode === 'dry') args.push('--dry', '--debug');
  if (input.mode === 'minimal') args.push('--minimal');
  const number = (key, fallback, min, max, flag) => {
    const value = options[key] ?? fallback;
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${key} 必须是 ${min}–${max} 的整数`);
    args.push(`--${flag}=${value}`);
  };
  if (input.mode === 'minimal') {
    if (options.maxRounds !== undefined && (!Number.isSafeInteger(options.maxRounds) || options.maxRounds < 1 || options.maxRounds > 10000)) {
      throw new Error('maxRounds 必须是 1–10000 的整数');
    }
    args.push('--max-rounds=1');
  } else {
    number('maxRounds', input.mode === 'auto' ? 200 : 1, 1, 10000, 'max-rounds');
  }
  number('slowMo', 120, 0, 10000, 'slowmo');
  if (task.id === 'shipping' || task.id === 'all') {
    number('fill', 99999, 1, 99999999, 'fill');
    if (options.regularStock !== undefined && typeof options.regularStock !== 'boolean') {
      throw new Error('regularStock 必须是布尔值');
    }
    if (options.regularStock === true) args.push('--regular-stock');
    if (options.overseasStock !== undefined && typeof options.overseasStock !== 'boolean') {
      throw new Error('overseasStock 必须是布尔值');
    }
    if (options.overseasStock === true) args.push('--overseas-stock');
    if (options.switchShops !== undefined && typeof options.switchShops !== 'boolean') {
      throw new Error('switchShops 必须是布尔值');
    }
    if (options.switchShops === true && ['dry', 'minimal', 'auto'].includes(input.mode)) {
      args.push('--switch-shops');
    }
  }
  if (task.id === 'packing' || task.id === 'all') {
    number('boxes', 1, 1, 100000, 'boxes');
    if (options.printPackLabels !== undefined && typeof options.printPackLabels !== 'boolean') {
      throw new Error('printPackLabels 必须是布尔值');
    }
    if (options.printPackLabels === true) args.push('--print-pack-labels');
    if (task.id === 'packing') args.push(`--profile=${path.join(ROOT, 'shipping-auto', '.pw-profile')}`);
  }
  if (input.mode === 'manual') {
    args.splice(0, args.length, path.join(__dirname, 'manual-snapshot.js'), task.id);
    if (task.id === 'packing') args.push('--reuse');
  }
  return { task, args, cwd: path.join(ROOT, task.directory), ...(input.mode !== 'manual' ? { credentials } : {}), browser };
}

function createApp({
  spawnProcess = spawn,
  runDir = path.join(ROOT, '.web-runs'),
  profileRoot = ROOT,
  snapshotRoot = ROOT,
  checkBrowser = discoverBrowser,
  stallTimeoutMs = Number(process.env.AUTO_STALL_TIMEOUT_MS || 120000),
  forceKillTimeoutMs = Number(process.env.AUTO_FORCE_KILL_TIMEOUT_MS || 8000),
} = {}) {
  const clients = new Set();
  const instance = randomUUID();
  let revision = 0;
  let current = null;
  let child = null;
  let closing = false;
  let snapshotPending = null;
  let shuttingDown = null;
  let activeCleanupTimers = null;
  function scheduleForceKill(targetChild) {
    if (!targetChild || !Number.isFinite(forceKillTimeoutMs) || forceKillTimeoutMs <= 0) return null;
    const timer = setTimeout(() => {
      if (child !== targetChild) return;
      append('system', `\n⚠️ 进程在 ${Math.max(1, Math.round(forceKillTimeoutMs / 1000))} 秒内未响应停止信号，正在强制终止（SIGKILL）…\n`);
      try { targetChild.kill('SIGKILL'); } catch {}
    }, forceKillTimeoutMs);
    timer.unref?.();
    return timer;
  }
  function profiles() {
    // Chrome creates a Cookies database even when nobody has logged in. Only
    // treat a successfully observed authenticated session as saved login data.
    const marker = path.join(profileRoot, 'shipping-auto', '.pw-profile', '.login-state.json');
    let saved = false;
    try { saved = Boolean(JSON.parse(fs.readFileSync(marker, 'utf8')).savedAt); } catch {}
    return { shipping: { saved } };
  }
  const state = () => ({ instance, revision, tasks: [LOGIN_TASK, ...TASKS], modes: MODES, profiles: profiles(), run: current });
  function send(response, event, data) {
    // Slow clients reconnect and receive the bounded current state instead of accumulating output.
    if (!response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) response.destroy();
  }
  function broadcast(event, data) {
    for (const response of clients) send(response, event, data);
  }
  function append(stream, value) {
    if (!current) return;
    const entry = { stream, text: value, at: new Date().toISOString() };
    current.logs.push(entry);
    current.logChars += value.length;
    while (current.logChars > MAX_LOG_CHARS && current.logs.length > 1) {
      current.logChars -= current.logs.shift().text.length;
      current.truncated = true;
    }
    try { fs.appendFileSync(current.logPath, value); } catch (error) {
      current.logError = `日志文件写入失败：${error.message}`;
    }
    broadcast('log', { id: current.id, entry });
  }
  function json(response, code, value) {
    response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(value));
  }
  async function screenshots() {
    const groups = await Promise.all(TASKS.map(async (task) => {
      const directory = path.join(snapshotRoot, task.directory, 'shots');
      let files;
      try { files = await fs.promises.readdir(directory, { withFileTypes: true }); } catch { return []; }
      return Promise.all(files.filter((file) => file.isFile() && /\.png$/i.test(file.name)).map(async (file) => {
        try {
          const info = await fs.promises.stat(path.join(directory, file.name));
          return { task: task.id, name: file.name, modified: info.mtime.toISOString(), domUrl: file.name.startsWith('manual-') ? `/api/dom/${task.id}/${encodeURIComponent(file.name.replace(/\.png$/i, '.json'))}` : null, url: `/api/shots/${task.id}/${encodeURIComponent(file.name)}` };
        } catch { return null; }
      }));
    }));
    return groups.flat().filter(Boolean).sort((a, b) => b.modified.localeCompare(a.modified)).slice(0, 60);
  }
  function serveFile(response, file, type) {
    fs.open(file, 'r', (error, fd) => {
      if (error) return json(response, 404, { error: '文件不存在' });
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      const stream = fs.createReadStream(file, { fd });
      stream.on('error', () => response.destroy());
      stream.pipe(response);
    });
  }
  const server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    try {
      const host = request.headers.host;
      // This console can execute local scripts; accept only same-origin loopback requests.
      const allowedHosts = new Set([`127.0.0.1:${server.address()?.port}`, `localhost:${server.address()?.port}`]);
      if (!allowedHosts.has(host)) return json(response, 403, { error: '仅允许本机访问' });
      if (request.headers.origin && request.headers.origin !== `http://${host}`) return json(response, 403, { error: '不允许跨站请求' });
      const url = new URL(request.url, `http://${host}`);
      const compliancePath = path.join(runDir, 'compliance.json');
      if (url.pathname === '/api/compliance') {
        response.setHeader('Cache-Control', 'no-store');
        if (request.method === 'GET') {
          return json(response, 200, fs.existsSync(compliancePath) ? JSON.parse(fs.readFileSync(compliancePath, 'utf8')) : {});
        }
        if (request.method !== 'POST' || request.headers['content-type']?.split(';')[0] !== 'application/json') {
          return json(response, 415, { error: '请使用 JSON 请求' });
        }
        const chunks = [];
        let bytes = 0;
        for await (const chunk of request) {
          bytes += chunk.length;
          if (bytes > 14 * 1024 * 1024) return json(response, 413, { error: '图片过大' });
          chunks.push(chunk);
        }
        if (current?.status === 'running') return json(response, 409, { error: '执行期间无法修改配置' });
        let config;
        try { config = JSON.parse(Buffer.concat(chunks).toString()); }
        catch { return json(response, 400, { error: '配置格式错误' }); }
        const { image, code } = config || {};
        if (typeof code !== 'string' || code.length > 256 || typeof image !== 'string' ||
            (image && !/^data:image\/(jpeg;base64,\/9j\/|png;base64,iVBORw0KGgo)[A-Za-z0-9+/]*={0,2}$/.test(image))) {
          return json(response, 400, { error: '请选择 JPG、PNG 图片并检查识别码' });
        }
        fs.mkdirSync(runDir, { recursive: true });
        const temp = compliancePath + '.' + randomUUID();
        fs.writeFileSync(temp, JSON.stringify({ image, code: code.trim() }), { mode: 0o600 });
        fs.renameSync(temp, compliancePath);
        return json(response, 200, { saved: true });
      }
      if (request.method === 'GET' && url.pathname === '/api/state') return json(response, 200, state());
      if (request.method === 'GET' && url.pathname === '/api/browser-check') {
        let port;
        try { port = browserOptions({ browserPort: Number(url.searchParams.get('port') ?? 9222) }).browserPort; }
        catch (error) { return json(response, 400, { error: error.message }); }
        const result = await checkBrowser(port);
        return json(response, 200, { available: result.available, reason: result.reason || '', port });
      }
      if (request.method === 'GET' && url.pathname === '/api/events') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        response.write('retry: 1500\n\n');
        clients.add(response);
        send(response, 'state', state());
        const heartbeat = setInterval(() => response.write(': heartbeat\n\n'), 15000);
        response.on('close', () => { clearInterval(heartbeat); clients.delete(response); });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/shots') return json(response, 200, { shots: await screenshots() });
      if (['GET', 'HEAD'].includes(request.method) && url.pathname === '/api/shots/export') {
        const archive = await todaySnapshots(snapshotRoot, TASKS);
        if (!archive.entries.length) {
          response.writeHead(204, { 'Cache-Control': 'no-store' });
          return response.end();
        }
        if (archive.tooLarge) return json(response, 413, { error: '今日快照过多，超出单个 ZIP 文件大小上限' });
        response.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${archive.filename}"`,
          'Content-Length': archive.size,
          'Cache-Control': 'no-store',
        });
        if (request.method === 'HEAD') return response.end();
        await pipeline(snapshotZip(archive.entries), response);
        return;
      }
      if (request.method === 'GET' && (url.pathname.startsWith('/api/shots/') || url.pathname.startsWith('/api/dom/'))) {
        const parts = url.pathname.split('/');
        const task = TASKS.find((item) => item.id === parts[3]);
        const filename = decodeURIComponent(parts[4] || '');
        const isDom = parts[2] === 'dom';
        if (!task || parts.length !== 5 || path.basename(filename) !== filename || filename.includes('\\') || !(isDom ? /^manual-[\w.-]+\.json$/i : /^[\w.-]+\.png$/i).test(filename)) return json(response, 404, { error: '快照不存在' });
        const directory = path.join(snapshotRoot, task.directory, 'shots');
        const file = path.join(directory, filename);
        const real = await fs.promises.realpath(file).catch(() => '');
        if (!real || path.dirname(real) !== await fs.promises.realpath(directory)) return json(response, 404, { error: '快照不存在' });
        if (isDom) response.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return serveFile(response, file, isDom ? 'application/json; charset=utf-8' : 'image/png');
      }
      if (request.method === 'GET' && url.pathname === '/api/log') {
        if (!current) return json(response, 404, { error: '还没有执行记录' });
        response.setHeader('Content-Disposition', `attachment; filename="${current.id}.log"`);
        return serveFile(response, current.logPath, 'text/plain; charset=utf-8');
      }
      if (request.method === 'POST' && url.pathname === '/api/clear-profile') {
        if (!request.headers['content-type']?.startsWith('application/json')) return json(response, 415, { error: '请使用 JSON 请求' });
        let body = '';
        for await (const chunk of request) {
          body += chunk;
          if (Buffer.byteLength(body) > 8192) return json(response, 413, { error: '请求过大' });
        }
        let profile;
        try { profile = JSON.parse(body).profile; } catch { return json(response, 400, { error: '请求格式错误' }); }
        const task = TASKS.find((item) => item.id === profile);
        if (!task) return json(response, 400, { error: '未知登录配置' });
        if (closing || current?.status === 'running') return json(response, 409, { error: '任务运行中，无法清除登录信息' });
        const directory = path.join(profileRoot, 'shipping-auto', '.pw-profile');
        fs.rmSync(directory, { recursive: true, force: true });
        revision++;
        broadcast('state', state());
        return json(response, 200, { message: '共享 Chrome 登录信息已清除，下次执行时需要重新登录' });
      }
      if (request.method === 'POST' && url.pathname === '/api/snapshot') {
        if (!request.headers['content-type']?.startsWith('application/json')) return json(response, 415, { error: '请使用 JSON 请求' });
        let body = '';
        for await (const chunk of request) {
          body += chunk;
          if (Buffer.byteLength(body) > 8192) return json(response, 413, { error: '请求过大' });
        }
        let id;
        try { id = JSON.parse(body).id; } catch { return json(response, 400, { error: '请求格式错误' }); }
        if (closing || !child?.connected || current?.id !== id || current.status !== 'running' || current.mode !== 'manual' || !current.snapshotReady || current.stopRequested) return json(response, 409, { error: '主动快照会话尚未就绪或已结束' });
        if (snapshotPending) return json(response, 409, { error: '正在抓取，请稍候' });
        const captureId = randomUUID();
        const result = await new Promise((resolve) => {
          const timer = setTimeout(() => done({ error: '抓取超时，请重试' }), 60000);
          const done = (value) => { clearTimeout(timer); snapshotPending = null; resolve(value); };
          snapshotPending = { id: captureId, done };
          child.send({ type: 'snapshot', id: captureId }, (error) => { if (error && snapshotPending?.id === captureId) done({ error: error.message }); });
        });
        return json(response, result.error ? 500 : 200, result);
      }
      if (request.method === 'POST' && url.pathname === '/api/stop') {
        if (!request.headers['content-type']?.startsWith('application/json')) return json(response, 415, { error: '请使用 JSON 请求' });
        let body = '';
        for await (const chunk of request) {
          body += chunk;
          if (Buffer.byteLength(body) > 8192) return json(response, 413, { error: '请求过大' });
        }
        let id;
        try { id = JSON.parse(body).id; } catch { return json(response, 400, { error: '请求格式错误' }); }
        if (!current || current.id !== id || current.status !== 'running' || !child) return json(response, 409, { error: '任务已结束或已切换，请刷新状态' });
        if (current.stopRequested) return json(response, 202, { status: 'stopping' });
        if (!child.kill('SIGTERM')) return json(response, 409, { error: '进程已退出，正在等待清理' });
        current.stopRequested = true;
        activeCleanupTimers?.clearWatchdog();
        activeCleanupTimers?.armForceKill(child);
        append('system', '\n已请求停止，正在等待脚本和浏览器退出…\n');
        revision++;
        broadcast('state', state());
        return json(response, 202, { status: 'stopping' });
      }
      if (request.method === 'POST' && url.pathname === '/api/run') {
        if (closing) return json(response, 503, { error: '服务正在关闭' });
        if (!request.headers['content-type']?.startsWith('application/json')) return json(response, 415, { error: '请使用 JSON 请求' });
        let body = '';
        for await (const chunk of request) {
          body += chunk;
          if (Buffer.byteLength(body) > 8192) return json(response, 413, { error: '请求过大' });
        }
        let command;
        let mode;
        try {
          const input = JSON.parse(body);
          command = taskCommand(input);
          mode = input.mode;
        } catch (error) { return json(response, 400, { error: error.message }); }
        body = '';
        if (closing) return json(response, 503, { error: '服务正在关闭' });
        if (current?.status === 'running') return json(response, 409, { error: '已有任务执行中，请等待结束' });
        if (command.task.id === 'login' && command.browser.browserMode === 'profile' && !command.credentials.username && !profiles()[command.profile].saved) return json(response, 400, { error: '首次登录请填写账号和密码' });
        fs.mkdirSync(runDir, { recursive: true });
        const id = `${Date.now()}-${randomUUID()}`;
        const logPath = path.join(runDir, `${id}.log`);
        fs.writeFileSync(logPath, '');
        current = { id, task: command.task.id, taskName: command.task.name, mode, browserPreference: command.browser, ...(command.profile ? { profile: command.profile } : {}), status: 'running', startedAt: new Date().toISOString(), endedAt: null, exitCode: null, logs: [], logChars: 0, logPath, command: `node ${command.args.join(' ')}` };
        revision++;
        broadcast('state', state());
        append('system', `开始执行：${command.task.name} · ${MODES[current.mode]}\n$ ${current.command}\n\n`);
        let finished = false;
        let watchdogTimer = null;
        let forceKillTimer = null;
        let waitingHuman = false;
        const watchdogEnabled = !['login', 'manual'].includes(current.mode) && Number.isFinite(stallTimeoutMs) && stallTimeoutMs > 0;
        const clearWatchdog = () => {
          if (watchdogTimer) {
            clearTimeout(watchdogTimer);
            watchdogTimer = null;
          }
        };
        const clearForceKill = () => {
          if (forceKillTimer) {
            clearTimeout(forceKillTimer);
            forceKillTimer = null;
          }
        };
        const armForceKill = (targetChild) => {
          if (forceKillTimer) return;
          forceKillTimer = scheduleForceKill(targetChild);
        };
        const resetWatchdog = () => {
          clearWatchdog();
          if (!watchdogEnabled || finished || waitingHuman || current.stopRequested || !child) return;
          const watchedChild = child;
          watchdogTimer = setTimeout(() => {
            watchdogTimer = null;
            if (finished || waitingHuman || current.stopRequested || child !== watchedChild) return;
            current.stalled = true;
            append('system', `\n⚠️ 任务已超过 ${Math.max(1, Math.round(stallTimeoutMs / 1000))} 秒无日志输出，疑似卡死，正在终止进程…\n`);
            revision++;
            broadcast('state', state());
            try { watchedChild.kill('SIGTERM'); } catch {}
            armForceKill(watchedChild);
          }, stallTimeoutMs);
          watchdogTimer.unref?.();
        };
        activeCleanupTimers = { clearWatchdog, clearForceKill, armForceKill };
        const finish = (code, signal) => {
          if (finished) return;
          finished = true;
          clearWatchdog();
          clearForceKill();
          activeCleanupTimers = null;
          snapshotPending?.done({ error: '快照会话已结束' });
          append('system', `\n进程已结束，退出码：${code ?? '无'}${signal ? `，信号：${signal}` : ''}\n`);
          current.status = current.stopRequested ? 'stopped' : code === 0 ? 'succeeded' : 'failed';
          current.exitCode = code;
          current.endedAt = new Date().toISOString();
          child = null;
          revision++;
          broadcast('state', state());
        };
        try {
          // Never run a shell or accept a user-supplied executable/argument string.
          child = spawnProcess(process.execPath, command.args, {
            cwd: command.cwd,
            env: { ...process.env, AUTO_COMPLIANCE_FILE: compliancePath, DRY: current.mode === 'dry' ? '1' : '0', DEBUG: current.mode === 'dry' ? '1' : '0', CDP: '', PROFILE: '', AUTO_BROWSER_MODE: command.browser.browserMode, AUTO_BROWSER_PORT: String(command.browser.browserPort), AUTO_BROWSER_HEADLESS: command.browser.headless && current.mode !== 'login' && current.mode !== 'manual' ? '1' : '0', AUTO_BROWSER_ZOOM: String(command.browser.defaultZoom), FORCE_COLOR: '0', NO_COLOR: '1' },
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'], shell: false,
          });
          resetWatchdog();
          child.on('message', (message) => {
            if (!message || typeof message !== 'object') return;
            if (message.type === 'browser-session' && ['attached', 'profile'].includes(message.mode)) {
              current.browser = { mode: message.mode, ...(typeof message.headless === 'boolean' ? { headless: message.headless } : {}), fallbackReason: typeof message.fallbackReason === 'string' ? message.fallbackReason.slice(0, 200) : '' };
              revision++; broadcast('state', state());
            }
            if (message.type === 'task-phase') {
              if (message.phase === 'waiting-human') {
                waitingHuman = true;
                clearWatchdog();
              } else if (message.phase === 'running') {
                waitingHuman = false;
                resetWatchdog();
              }
            }
            if (message.type === 'login-input-ready' && command.credentials) {
              const credentials = command.credentials;
              delete command.credentials;
              child.send({ type: 'login-credentials', ...credentials }, (error) => {
                if (error && !finished) {
                  append('stderr', '登录信息传递失败，请停止后重试。\n');
                  child?.kill('SIGTERM');
                  armForceKill(child);
                }
              });
            }
            if (message.type === 'login-saved') { revision++; broadcast('state', state()); }
            if (current.mode === 'login' && message.type === 'login-required') { revision++; broadcast('state', state()); }
            if (current.mode === 'manual' && message.type === 'snapshot-ready') { current.snapshotReady = true; revision++; broadcast('state', state()); }
            if (message.type === 'snapshot-result' && snapshotPending?.id === message.id) snapshotPending.done(message);
          });
          for (const stream of ['stdout', 'stderr']) {
            child[stream].setEncoding('utf8');
            child[stream].on('data', (value) => {
              resetWatchdog();
              append(stream, value);
            });
          }
          child.on('error', (error) => append('stderr', `启动失败：${error.message}\n`));
          // close fires after both output streams drain, unlike exit.
          child.on('close', finish);
        } catch (error) {
          append('stderr', `启动失败：${error.message}\n`);
          finish(1);
        }
        return json(response, 202, { id, status: current.status });
      }
      const staticFiles = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'] };
      if (request.method === 'GET' && Object.hasOwn(staticFiles, url.pathname)) {
        const [file, type] = staticFiles[url.pathname];
        return serveFile(response, path.join(__dirname, 'public', file), type);
      }
      json(response, 404, { error: '接口不存在' });
    } catch (error) {
      if (!response.headersSent) json(response, 500, { error: error.message });
      else response.destroy();
    }
  });
  function shutdown() {
    if (shuttingDown) return shuttingDown;
    closing = true;
    for (const response of clients) response.end();
    const stopped = child ? new Promise((resolve) => {
      const target = child;
      activeCleanupTimers?.clearWatchdog();
      const killTimer = scheduleForceKill(target);
      target.once('close', () => {
        if (killTimer) clearTimeout(killTimer);
        resolve();
      });
      try { target.kill('SIGTERM'); } catch { resolve(); }
    }) : Promise.resolve();
    const closed = new Promise((resolve) => {
      server.close(resolve);
      server.closeIdleConnections?.();
    });
    shuttingDown = Promise.all([stopped, closed]);
    return shuttingDown;
  }
  return { server, shutdown };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须是 1–65535 的端口号');
  const app = createApp();
  app.server.on('error', (error) => { console.error(`控制台启动失败：${error.message}`); process.exitCode = 1; });
  app.server.listen(port, '127.0.0.1', () => console.log(`\n自动化控制台：http://127.0.0.1:${port}\n按 Ctrl+C 关闭服务。\n`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.shutdown());
}

module.exports = { createApp, taskCommand };
