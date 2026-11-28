#!/bin/bash
# 可选：在本机起静态服务。有 cloudflared 时再开临时隧道。
# GitHub Pages 不使用这个脚本。用法：bash deploy.sh

set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
PORT="${PORT:-8001}"
URL_FILE="$ROOT/.public_url"

echo "房找人 - 本地服务"

if curl -sf -o /dev/null "http://127.0.0.1:$PORT/index.html"; then
  echo "HTTP 已在端口 $PORT"
else
  if command -v lsof >/dev/null 2>&1; then
    kill $(lsof -ti:"$PORT") 2>/dev/null || true
  fi
  nohup python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$ROOT" > /tmp/http-${PORT}.log 2>&1 &
  sleep 1
  curl -sf -o /dev/null "http://127.0.0.1:$PORT/index.html"
  echo "HTTP 已启动: http://127.0.0.1:$PORT/"
fi

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "未安装 cloudflared，仅保留本机地址。"
  echo "页面: /  /app.html  /admin.html"
  exit 0
fi

echo "检测到 cloudflared，尝试临时隧道（地址会变）"
CF_LOG="/tmp/cloudflared_tunnel.log"
: > "$CF_LOG"
nohup cloudflared tunnel --url "http://127.0.0.1:$PORT" --no-autoupdate > "$CF_LOG" 2>&1 &
sleep 8
NEW_URL="$(grep -o 'https://[a-z0-9.-]*\.trycloudflare\.com' "$CF_LOG" | tail -1 || true)"
if [ -n "$NEW_URL" ]; then
  echo "$NEW_URL" > "$URL_FILE"
  echo "临时地址: $NEW_URL"
else
  echo "隧道未就绪，请查看 $CF_LOG。本机地址仍可用。"
fi
