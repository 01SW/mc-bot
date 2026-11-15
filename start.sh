#!/usr/bin/env bash
# 后台启动挂机进程（脱离终端，关闭 SSH 也不会退出）
set -uo pipefail
cd "$(dirname "$0")" || exit 1

mkdir -p data/logs data

PID_FILE=data/bot.pid
if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "${OLD_PID:-}" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "已经在运行（pid $OLD_PID）。如需重启请先执行 ./stop.sh"
    exit 1
  fi
  rm -f "$PID_FILE"
fi

if [ ! -d node_modules/mineflayer ] || [ ! -d node_modules/nodemailer ]; then
  echo "未找到依赖，正在执行 npm install ..."
  npm install --no-audit --no-fund || exit 1
fi

setsid nohup node index.js --no-console "$@" >> data/logs/console.log 2>&1 &
NEW_PID=$!
echo "$NEW_PID" > "$PID_FILE"

sleep 1
if kill -0 "$NEW_PID" 2>/dev/null; then
  echo "已启动（pid $NEW_PID）"
  echo "运行日志：data/logs/afk.log    控制台输出：data/logs/console.log"
  echo "停止：./stop.sh"
else
  echo "启动失败，请查看 data/logs/console.log"
  rm -f "$PID_FILE"
  exit 1
fi
