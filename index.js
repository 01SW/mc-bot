'use strict'

// 入口：解析参数 → 加载配置 → 打印/自检或启动主循环。
//
// 功能与架构说明见 README.md；新增功能模块见 lib/features/index.js。

const path = require('path')
const { parseArgs, printHelp, printConfigCheck, printFeatureList } = require('./lib/cli')
const { loadConfig, mergeDefaults } = require('./lib/config')
const { Logger } = require('./lib/logger')
const { run } = require('./lib/app')

async function main () {
  const args = parseArgs(process.argv)
  if (args.help) {
    printHelp()
    return 0
  }

  const config = loadConfig(args.config)
  if (args.version) config.server.version = args.version
  if (args.blockMovement) {
    if (!config.features.movementGuard.enabled) {
      console.warn('[警告] --block-movement 需要 features.movementGuard.enabled=true，当前已关闭，该参数无效。')
      args.blockMovement = false
    } else {
      config.features.movementGuard.mode = 'block'
    }
  }

  if (args.listFeatures) {
    printFeatureList(config)
    return 0
  }
  if (args.check) {
    printConfigCheck(config, args)
    return 0
  }

  const logger = new Logger({
    dir: path.resolve(__dirname, config.log.dir),
    file: config.log.file,
    maxBytes: config.log.maxBytes,
    maxFiles: config.log.maxFiles,
    level: args.verbose ? 'debug' : 'info'
  })

  return run({ config, args, logger, root: __dirname })
}

if (require.main === module) {
  main()
    // 主循环结束后显式退出：mineflayer 偶尔会残留一个 socket 句柄把事件循环拖住
    .then((code) => { process.exit(code) })
    .catch((err) => {
      if (err && err.userFacing) {
        console.error(`[错误] ${err.message}`)
      } else {
        console.error(`[致命错误] ${err && err.stack ? err.stack : err}`)
      }
      process.exitCode = 1
    })
}

module.exports = { main, loadConfig, parseArgs, mergeDefaults }
