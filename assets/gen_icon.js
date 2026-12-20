/**
 * 生成托盘图标 PNG（纯 Node，无第三方依赖）
 * 紫色圆角背景 + 白色时间轴线 + 3 个节点圆点
 * 运行：node assets/gen_icon.js
 */
const fs = require('fs');
const zlib = require('zlib');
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
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

const W = 32, H = 32;
const R = 7; // 圆角半径
const raw = Buffer.alloc((W * 4 + 1) * H);
function inRoundRect(x, y) {
  const cx = Math.min(Math.max(x, R), W - 1 - R);
  const cy = Math.min(Math.max(y, R), H - 1 - R);
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= R * R;
}
function inCircle(x, y, cx, cy, r) {
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}
for (let y = 0; y < H; y++) {
  const rowStart = y * (W * 4 + 1);
  raw[rowStart] = 0; // filter: none
  for (let x = 0; x < W; x++) {
    const off = rowStart + 1 + x * 4;
    let color = [124, 92, 255, 255]; // #7c5cff
    if (!inRoundRect(x, y)) {
      color = [0, 0, 0, 0];
    } else {
      // 白色竖线（时间轴）x=10
      if (x >= 9 && x <= 11 && y >= 6 && y <= 26) color = [255, 255, 255, 255];
      // 三个节点圆点
      [[10, 9], [10, 16], [10, 23]].forEach(([cx, cy]) => {
        if (inCircle(x, y, cx, cy, 3)) color = [255, 255, 255, 255];
      });
      // 右侧三条横向短线（事件条）
      if (x >= 15 && x <= 25) {
        if ((y >= 7 && y <= 9) || (y >= 14 && y <= 16) || (y >= 21 && y <= 23)) color = [255, 255, 255, 255];
      }
    }
    raw[off] = color[0]; raw[off + 1] = color[1]; raw[off + 2] = color[2]; raw[off + 3] = color[3];
  }
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // 8bit RGBA

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw)),
  chunk('IEND', Buffer.alloc(0))
]);

const out = path.join(__dirname, 'icon.png');
fs.writeFileSync(out, png);
console.log('生成图标:', out, png.length, 'bytes');
