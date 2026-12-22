'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ZIP_LIMIT = 0xffffffff;
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit++) byte = (byte >>> 1) ^ ((byte & 1) ? 0xedb88320 : 0);
  return byte;
});

async function todaySnapshots(root, tasks, now = new Date()) {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
  const realRoot = await fs.promises.realpath(root);
  const groups = await Promise.all(tasks.map(async (task) => {
    const directory = path.join(realRoot, task.directory, 'shots');
    const realDirectory = await fs.promises.realpath(directory).catch(() => null);
    if (realDirectory !== directory) return [];

    const files = await fs.promises.readdir(directory, { withFileTypes: true });
    const items = await Promise.all(files.filter((file) =>
      file.isFile() && (/^[\w.-]+\.png$/i.test(file.name) || /^manual-[\w.-]+\.json$/i.test(file.name)),
    ).map(async (file) => {
      const absolute = path.join(directory, file.name);
      const stat = await fs.promises.lstat(absolute).catch(() => null);
      if (!stat?.isFile() || stat.mtime < midnight || stat.mtime >= tomorrow) return null;
      return { absolute, name: Buffer.from(`${task.id}/${file.name}`), size: stat.size, modified: stat.mtime };
    }));
    return items.filter(Boolean).sort((a, b) => Buffer.compare(a.name, b.name));
  }));
  const entries = groups.flat();
  const size = entries.reduce((total, entry) => total + 92 + 2 * entry.name.length + entry.size, 22);
  return { entries, filename: `snapshots-${date}.zip`, size, tooLarge: size > ZIP_LIMIT || entries.length > 0xffff };
}

async function* snapshotZip(entries) {
  let offset = 0;
  const directory = [];
  for (const { absolute, name, size, modified } of entries) {
    const time = (modified.getHours() << 11) | (modified.getMinutes() << 5) | (modified.getSeconds() >>> 1);
    const date = ((modified.getFullYear() - 1980) << 9) | ((modified.getMonth() + 1) << 5) | modified.getDate();
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 6); // CRC and sizes follow the streamed file data.
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt16LE(name.length, 26);
    yield header;
    yield name;

    let crc = 0xffffffff;
    let written = 0;
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    for await (const chunk of fs.createReadStream(absolute, { flags })) {
      written += chunk.length;
      if (written > size) throw new Error('快照导出期间文件发生变化，请重试');
      for (const byte of chunk) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
      yield chunk;
    }
    if (written !== size) throw new Error('快照导出期间文件发生变化，请重试');
    crc = (crc ^ 0xffffffff) >>> 0;
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(size, 8);
    descriptor.writeUInt32LE(size, 12);
    yield descriptor;

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 8);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    offset += header.length + name.length + size + descriptor.length;
  }
  let directorySize = 0;
  for (const part of directory) {
    directorySize += part.length;
    yield part;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  yield end;
}

module.exports = { todaySnapshots, snapshotZip };
