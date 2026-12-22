#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const { receiveCredentials } = require('./browser-session');

const ROOT = path.resolve(__dirname, '..');
const PROFILE_DIR = path.join(ROOT, 'shipping-auto', '.pw-profile');

const COMMON_FLAGS = new Set(['--dry', '--debug', '--minimal', '--headless']);
const COMMON_PREFIXES = ['--max-rounds=', '--slowmo=', '--browser=', '--browser-port=', '--browser-zoom=', '--headless=', '--cdp='];
const SHIPPING_FLAGS = new Set(['--regular-stock', '--overseas-stock', '--switch-shops']);
const SHIPPING_PREFIXES = ['--fill='];
const PACKING_FLAGS = new Set(['--print-pack-labels']);
const PACKING_PREFIXES = ['--boxes='];

function pickArgs(argv, flags, prefixes) {
  return argv.filter((arg) => flags.has(arg) || prefixes.some((prefix) => arg.startsWith(prefix)));
}

function buildStepArgs(argv) {
  const common = pickArgs(argv, COMMON_FLAGS, COMMON_PREFIXES);
  const shipping = ['index.js', '--close-browser', ...common, ...pickArgs(argv, SHIPPING_FLAGS, SHIPPING_PREFIXES)];
  const packing = ['index.js', `--profile=${PROFILE_DIR}`, ...common, ...pickArgs(argv, PACKING_FLAGS, PACKING_PREFIXES)];
  return { shipping, packing };
}

function runStep(name, cwd, args, { onChild, credentials = null } = {}) {
  return new Promise((resolve, reject) => {
    console.log(`\n==============================`);
    console.log(`▶ ${name}`);
    console.log(`==============================\n`);
    const child = spawn(process.execPath, args, {
      cwd,
      env: process.env,
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      shell: false,
    });
    onChild?.(child);
    child.on('message', (message) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'browser-session' || message.type === 'login-saved' || message.type === 'task-phase') {
        process.send?.(message);
      }
      if (message.type === 'login-input-ready') {
        try {
          child.send({
            type: 'login-credentials',
            username: credentials?.username || '',
            password: credentials?.password || '',
            acceptAgreement: credentials?.acceptAgreement === true,
          });
        } catch {}
      }
    });
    child.on('error', (error) => reject(error));
    child.on('exit', (code, signal) => {
      if (signal) resolve({ ok: false, code: 143, signal });
      else resolve({ ok: code === 0, code: code ?? 1, signal: null });
    });
  });
}

async function main() {
  const { shipping, packing } = buildStepArgs(process.argv.slice(2));
  const credentials = await receiveCredentials();
  let activeChild = null;
  let stopping = false;

  const stop = (signal = 'SIGTERM') => {
    if (stopping) return;
    stopping = true;
    console.log('\n收到停止信号，正在终止当前步骤…');
    if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
      activeChild.kill(signal);
    } else {
      process.exit(143);
    }
  };

  const onSigterm = () => stop('SIGTERM');
  const onSigint = () => stop('SIGINT');
  const onDisconnect = () => stop('SIGTERM');
  const cleanup = () => {
    if (credentials) {
      credentials.username = '';
      credentials.password = '';
    }
    process.removeListener('SIGTERM', onSigterm);
    process.removeListener('SIGINT', onSigint);
    process.removeListener('disconnect', onDisconnect);
    if (process.connected) process.disconnect();
  };

  process.once('SIGTERM', onSigterm);
  process.once('SIGINT', onSigint);
  if (process.send) process.once('disconnect', onDisconnect);

  try {
    const step1 = await runStep('步骤 1/2：创建发货单 (shipping-auto)', path.join(ROOT, 'shipping-auto'), shipping, {
      onChild: (child) => { activeChild = child; },
      credentials,
    });
    activeChild = null;
    if (stopping || !step1.ok) {
      if (!stopping) console.error(`\n✗ 创建发货单未成功（退出码 ${step1.code}），已跳过装箱发货。`);
      process.exit(stopping ? 143 : step1.code);
    }

    const step2 = await runStep('步骤 2/2：装箱发货 (packing-auto)', path.join(ROOT, 'packing-auto'), packing, {
      onChild: (child) => { activeChild = child; },
      credentials,
    });
    activeChild = null;
    if (stopping || !step2.ok) {
      if (!stopping) console.error(`\n✗ 装箱发货未成功（退出码 ${step2.code}）。`);
      process.exit(stopping ? 143 : step2.code);
    }

    console.log('\n✅ 一键全流程执行完成（创建发货单 → 装箱发货）。');
  } finally {
    cleanup();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('一键全流程执行异常：', error.message || error);
    process.exit(1);
  });
}

module.exports = { buildStepArgs };
