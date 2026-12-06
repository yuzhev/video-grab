// 把几个文件原样打成一个 zip（不压缩，图片和视频本来就压缩过），边读边发。
// 文件由调用方先按「只许在下载目录里、是普通文件」打开好，这里只用这些已打开的文件（审查第 3 轮第 6 条）。
// 超过 4 GB 的不打（不支持 ZIP64），同时最多打 2 个包，对方断开就停（第 5 条）。
import { crc32 } from 'node:zlib';

export const zipLimit = 0xffffffff - 64 * 1024 * 1024;
let running = 0;

async function fileCrc(handle, size, response) {
  let crc = 0;
  for await (const chunk of handle.createReadStream({ start: 0, end: Math.max(0, size - 1), autoClose: false })) {
    if (response.destroyed) throw new Error('对方断开了');
    crc = crc32(chunk, crc);
  }
  return crc >>> 0;
}

function dosTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

// entries: [{ handle, name, size }]（size 用打开后 stat 到的实际大小）；返回 'sent' | 'too-big' | 'busy'
export async function sendZip(response, entries, headers) {
  const total = entries.reduce((s, e) => s + 30 + 46 + Buffer.byteLength(e.name) * 2 + e.size, 22);
  if (total > zipLimit) return 'too-big';
  if (running >= 2) return 'busy';
  running++;
  try { await build(response, entries, headers); } finally { running--; }
  return 'sent';
}

export function zipBusy() { return running >= 2; }

async function build(response, entries, headers) {
  const now = dosTime(new Date());
  const prepared = [];
  for (const e of entries) prepared.push({ ...e, crc: await fileCrc(e.handle, e.size, response), nameBytes: Buffer.from(e.name, 'utf8') });
  const local = e => {
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8);
    h.writeUInt16LE(now.time, 10); h.writeUInt16LE(now.day, 12); h.writeUInt32LE(e.crc, 14);
    h.writeUInt32LE(e.size, 18); h.writeUInt32LE(e.size, 22); h.writeUInt16LE(e.nameBytes.length, 26); h.writeUInt16LE(0, 28);
    return Buffer.concat([h, e.nameBytes]);
  };
  let offset = 0;
  const central = [];
  for (const e of prepared) {
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10);
    c.writeUInt16LE(now.time, 12); c.writeUInt16LE(now.day, 14); c.writeUInt32LE(e.crc, 16);
    c.writeUInt32LE(e.size, 20); c.writeUInt32LE(e.size, 24); c.writeUInt16LE(e.nameBytes.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([c, e.nameBytes]));
    offset += 30 + e.nameBytes.length + e.size;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(prepared.length, 8); end.writeUInt16LE(prepared.length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': offset + centralBytes.length + 22, ...headers });
  const write = chunk => new Promise((done, fail) => {
    if (response.destroyed) return fail(new Error('对方断开了'));
    response.write(chunk, error => (error ? fail(error) : done()));
  });
  for (const e of prepared) {
    await write(local(e));
    for await (const chunk of e.handle.createReadStream({ start: 0, end: Math.max(0, e.size - 1), autoClose: false })) await write(chunk);
  }
  await write(centralBytes);
  response.end(end);
}
