/**
 * 生成正式 Windows ICO 图标（纯 Node，无第三方依赖）
 * 沿用主视觉：紫色圆角背景 + 白色时间轴 + 3 个节点圆点 + 右侧事件条
 * 包含多尺寸 256/128/64/48/32/16，供 exe 图标与托盘使用
 * 运行：node assets/gen_ico.js
 */
const fs = require('fs');
const path = require('path');

function crc32(buf) {
  let c, crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    c = (crc ^ buf[i]) & 0xff;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

// 生成指定尺寸的 RGBA PNG 缓冲区（图标图形按比例缩放）
function makePng(S) {
  const raw = Buffer.alloc((S * 4 + 1) * S);
  const u = S / 32; // 以 32 为设计基准缩放
  const inRoundRect = (x, y) => {
    const R = 7 * u;
    const cx = Math.min(Math.max(x, R), S - 1 - R);
    const cy = Math.min(Math.max(y, R), S - 1 - R);
    const dx = x - cx, dy = y - cy;
    return dx * dx + dy * dy <= R * R;
  };
  const inCircle = (x, y, cx, cy, r) => {
    const dx = x - cx, dy = y - cy;
    return dx * dx + dy * dy <= r * r;
  };
  for (let y = 0; y < S; y++) {
    const rowStart = y * (S * 4 + 1);
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < S; x++) {
      const off = rowStart + 1 + x * 4;
      let color = [124, 92, 255, 255]; // #7c5cff
      if (!inRoundRect(x, y)) {
        color = [0, 0, 0, 0];
      } else {
        if (x >= 9 * u && x <= 11 * u && y >= 6 * u && y <= 26 * u) color = [255, 255, 255, 255];
        [[10, 9], [10, 16], [10, 23]].forEach(([cx, cy]) => {
          if (inCircle(x, y, cx * u, cy * u, 3 * u)) color = [255, 255, 255, 255];
        });
        if (x >= 15 * u && x <= 25 * u) {
          if ((y >= 7 * u && y <= 9 * u) || (y >= 14 * u && y <= 16 * u) || (y >= 21 * u && y <= 23 * u)) {
            color = [255, 255, 255, 255];
          }
        }
      }
      raw[off] = color[0]; raw[off + 1] = color[1]; raw[off + 2] = color[2]; raw[off + 3] = color[3];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // 8bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', require('zlib').deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

// ICO 容器：6 字节头 + N 个 16 字节目录项 + 各尺寸 PNG 数据
const sizes = [256, 128, 64, 48, 32, 16];
const pngs = sizes.map((s) => ({ size: s, data: makePng(s) }));
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);      // reserved
header.writeUInt16LE(1, 2);      // type: icon
header.writeUInt16LE(pngs.length, 4);
let offset = 6 + 16 * pngs.length;
const dirs = [];
for (const p of pngs) {
  const d = Buffer.alloc(16);
  d[0] = p.size === 256 ? 0 : p.size; // 0 表示 256
  d[1] = p.size === 256 ? 0 : p.size;
  d[2] = 0; d[3] = 0;
  d.writeUInt16LE(1, 4);  // planes
  d.writeUInt16LE(32, 6); // bpp
  d.writeUInt32LE(p.data.length, 8);
  d.writeUInt32LE(offset, 12);
  offset += p.data.length;
  dirs.push(d);
}
const ico = Buffer.concat([header, ...dirs, ...pngs.map((p) => p.data)]);
const out = path.join(__dirname, 'icon.ico');
fs.writeFileSync(out, ico);
console.log('生成 ICO:', out, ico.length, 'bytes, sizes:', sizes.join('/'));

// 同时生成 256x256 PNG，供 electron-builder 备用
const outPng = path.join(__dirname, 'icon256.png');
fs.writeFileSync(outPng, makePng(256));
console.log('生成 PNG:', outPng, fs.statSync(outPng).size, 'bytes');
