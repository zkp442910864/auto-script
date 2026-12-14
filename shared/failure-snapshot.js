'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

async function failureSnapshot(page, directory, name, log) {
  const prefix = path.join(directory, `manual-${name}-${Date.now()}-${randomUUID()}`);
  let timer;
  try {
    await fs.mkdir(directory, { recursive: true });
    const capturedAt = new Date().toISOString();
    const url = page.url();
    const frames = page.frames().map(frame => ({ url: frame.url(), html: null }));
    const captures = page.frames().map(async (frame, index) => {
      frames[index].html = await frame.content();
    });
    const screenshot = page.screenshot({ path: prefix + '.png', timeout: 5000 })
      .then(() => log('异常截图：' + prefix + '.png'), () => log('页面无响应，无法获取截图'));
    await Promise.race([
      Promise.allSettled([...captures, screenshot]),
      new Promise(resolve => { timer = setTimeout(resolve, 5500); })
    ]);
    await fs.writeFile(prefix + '.json', JSON.stringify({ capturedAt, url, frames }));
    log('异常快照：' + prefix + '.json');
  } catch (error) {
    log('异常快照保存失败：' + error.message);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { failureSnapshot };
