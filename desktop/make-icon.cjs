const fs = require("node:fs");
const path = require("node:path");

const size = 256;
const rowBytes = size * 4;
const xorBytes = rowBytes * size;
const andRowBytes = Math.ceil(size / 32) * 4;
const andBytes = andRowBytes * size;
const headerBytes = 40;
const imageBytes = headerBytes + xorBytes + andBytes;
const iconBytes = 6 + 16 + imageBytes;
const buffer = Buffer.alloc(iconBytes);

buffer.writeUInt16LE(0, 0);
buffer.writeUInt16LE(1, 2);
buffer.writeUInt16LE(1, 4);
buffer.writeUInt8(0, 6);
buffer.writeUInt8(0, 7);
buffer.writeUInt8(0, 8);
buffer.writeUInt8(0, 9);
buffer.writeUInt16LE(1, 10);
buffer.writeUInt16LE(32, 12);
buffer.writeUInt32LE(imageBytes, 14);
buffer.writeUInt32LE(22, 18);

const dib = 22;
buffer.writeUInt32LE(headerBytes, dib);
buffer.writeInt32LE(size, dib + 4);
buffer.writeInt32LE(size * 2, dib + 8);
buffer.writeUInt16LE(1, dib + 12);
buffer.writeUInt16LE(32, dib + 14);
buffer.writeUInt32LE(0, dib + 16);
buffer.writeUInt32LE(xorBytes + andBytes, dib + 20);

function putPixel(x, y, red, green, blue, alpha = 255) {
  const bottomUpIndex = ((size - 1 - y) * size + x) * 4;
  const offset = dib + headerBytes + bottomUpIndex;
  buffer[offset] = blue;
  buffer[offset + 1] = green;
  buffer[offset + 2] = red;
  buffer[offset + 3] = alpha;
}

for (let y = 0; y < size; y++) {
  for (let x = 0; x < size; x++) {
    const dx = x - size / 2;
    const dy = y - size / 2;
    const distance = Math.sqrt(dx * dx + dy * dy);
    if (distance <= 122) putPixel(x, y, 35, 101, 161);
    if (distance >= 48 && distance <= 68 && !(x > 142 && y < 112)) putPixel(x, y, 245, 250, 255);
    if (x >= 124 && x <= 192 && y >= 116 && y <= 140) putPixel(x, y, 245, 250, 255);
  }
}

const iconPath = path.join(__dirname, "icon.ico");
fs.writeFileSync(iconPath, buffer);
console.log("Generated " + iconPath + " (" + size + "x" + size + ")");
