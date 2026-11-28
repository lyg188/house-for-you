#!/usr/bin/env node
// 把仓库根目录的三个页面复制到 dist/，方便拖到其他静态托管。
// GitHub Pages 当前发布的是仓库根目录，不依赖 dist/。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });
for (const name of ['index.html', 'app.html', 'admin.html']) {
  fs.copyFileSync(path.join(root, name), path.join(dist, name));
  console.log('copied', name);
}
