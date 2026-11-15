#!/usr/bin/env bash
# 前台运行挂机程序（测试阶段推荐）
#
#   ./run.sh              正常挂机，日志同时显示在终端并写入 data/logs/afk.log
#   ./run.sh --verbose    额外打印每 30 秒的饱食度检查等细节
#   ./run.sh --once       只连一次（约 20 秒）验证配置
#   ./run.sh --no-console 关闭交互命令行，只输出普通日志
#
# 终端模式会显示命令提示符，输入 help 查看命令；Ctrl+C 两次退出。
set -uo pipefail
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "没有找到 node，请先安装 Node.js（>= 18）"
  exit 1
fi

mkdir -p data

if [ ! -d node_modules/mineflayer ] || [ ! -d node_modules/nodemailer ]; then
  echo "未找到依赖，正在执行 npm install ..."
  npm install --no-audit --no-fund || exit 1
fi

# exec 让 node 直接接管终端：Ctrl+C 直达程序，退出码也原样返回
exec node index.js "$@"
