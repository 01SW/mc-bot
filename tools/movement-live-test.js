'use strict'

// 基础移动能力实测工具（不依赖 treeFarm）。
//
//   node tools/movement-live-test.js
//   node tools/movement-live-test.js --config=data/offline-test-server/config.toml
//
// 会真实登录服务器，向前走 4 格再停下；用于验证：
//   * pathfinder 能否加载、物理是否生效；
//   * 26.3/ViaVersion 的移动包补丁是否够用；
//   * 是否被服务端回弹/踢出。
//
// 只适合在测试服或基地安全区域运行；不要在危险地形/玩家附近测试。

const path = require('path')
const mineflayer = require('mineflayer')
const { loadConfig } = require('../lib/config')
const { createAuthProvider } = require('../lib/auth')
const { Logger } = require('../lib/logger')
const { buildBotOptions } = require('../lib/connection')
const { installTickEndFix } = require('../lib/protocol/movement')
const { createMovement } = require('../lib/movement')
const { formatPosition } = require('../lib/util/format')

const ROOT = path.join(__dirname, '..')

async function main () {
  const configArg = process.argv.find((arg) => arg.startsWith('--config='))
  const config = loadConfig(configArg ? configArg.slice('--config='.length) : undefined)
  const logger = new Logger({
    dir: path.join(ROOT, 'data', 'logs'),
    file: 'movement-live.log',
    level: 'debug'
  })
  const auth = createAuthProvider(config, logger, path.join(ROOT, 'data', 'session.json'))
  const session = await auth.ensureSession({})

  const bot = mineflayer.createBot(buildBotOptions(session, config))
  installTickEndFix(bot, logger)
  const movement = createMovement(bot, logger)

  const errors = []
  bot.on('kicked', (reason) => errors.push(`kicked: ${JSON.stringify(reason)}`))
  bot.on('error', (err) => errors.push(`error: ${err.message}`))

  await new Promise((resolve) => {
    bot.once('spawn', resolve)
    setTimeout(resolve, 20000)
  })
  if (!bot.entity) throw new Error('20 秒内没有进入服务器')
  await new Promise((resolve) => setTimeout(resolve, 1000))

  console.log(`进服位置：${formatPosition(bot.entity.position)}`)
  console.log(`移动能力可用：${movement.available}${movement.available ? '' : `（${movement.unavailableReason}）`}`)
  if (!movement.available) throw new Error('移动能力不可用')

  await movement.waitForChunks(10000)
  const start = bot.entity.position.clone()
  const target = start.offset(4, 0, 0)
  console.log(`目标：${formatPosition(target)}，开始寻路...`)
  await movement.gotoNear(target, 1, { timeoutMs: 20000 })
  await new Promise((resolve) => setTimeout(resolve, 1000))

  const end = bot.entity.position.clone()
  const distance = start.distanceTo(end)
  console.log(`结束位置：${formatPosition(end)}，水平位移 ${distance.toFixed(2)} 格`)
  console.log(`移动包守卫：mode=${config.features.movementGuard.mode}`)
  if (errors.length) console.log(`连接错误/踢出：\n  ${errors.join('\n  ')}`)
  console.log(distance >= 1 ? '移动测试通过' : '移动测试失败：位置没有明显变化')

  movement.close()
  bot.quit('done')
  setTimeout(() => process.exit(distance >= 1 && errors.length === 0 ? 0 : 1), 1500)
}

main().catch((err) => {
  console.error(err.stack || err.message)
  process.exit(1)
})
