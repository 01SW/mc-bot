#!/usr/bin/env bash
# 停止后台挂机进程
set -uo pipefail
cd "$(dirname "$0")" || exit 1

PID_FILE=data/bot.pid
if [ ! -f "$PID_FILE" ]; then
  echo "没有找到 $PID_FILE，可能没有在运行。"
  exit 0
fi

PID="$(cat "$PID_FILE" 2>/dev/null || true)"
if [ -z "${PID:-}" ]; then
  rm -f "$PID_FILE"
  echo "pid 文件为空，已清理。"
  exit 0
fi

if ! kill -0 "$PID" 2>/dev/null; then
  echo "进程 $PID 已不存在，清理 pid 文件。"
  rm -f "$PID_FILE" data/instance.lock
  exit 0
fi

echo "正在停止（pid $PID）..."
kill -TERM "-$PID" 2>/dev/null || kill -TERM "$PID" 2>/dev/null

for _ in $(seq 1 20); do
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
  sleep 0.5
done

if kill -0 "$PID" 2>/dev/null; then
  echo "进程未响应 TERM，强制结束。"
  kill -KILL "-$PID" 2>/dev/null || kill -KILL "$PID" 2>/dev/null
fi

rm -f "$PID_FILE" data/instance.lock
echo "已停止。"
