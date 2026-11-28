#!/usr/bin/env node
// 把静态页面、PWA 文件复制到 dist/。GitHub Pages 发布的是仓库根目录。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const files = ['index.html', 'app.html', 'admin.html', 'manifest.webmanifest', 'sw.js', 'shared/pilot.js'];
for (const name of files) {
  const dest = path.join(dist, name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(root, name), dest);
  console.log('copied', name);
}
const icons = path.join(root, 'icons');
for (const name of fs.readdirSync(icons)) {
  const dest = path.join(dist, 'icons', name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(icons, name), dest);
  console.log('copied icons/' + name);
}
