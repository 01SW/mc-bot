'use strict'
// 真实饥饿条件下的进食实测（临时工具）
const path = require('path')
const mineflayer = require('mineflayer')
const { loadConfig } = require('../index')
const { YggdrasilAuth } = require('../lib/auth')
const { Logger } = require('../lib/logger')
const { installTickEndFix } = require('../lib/bot')
const { candidateFoods, eatOnce } = require('../lib/food')

const ROOT = path.join(__dirname, '..')

async function main () {
  const config = loadConfig()
  const logger = new Logger({ dir: path.join(ROOT, 'logs'), file: 'eat-live.log', level: 'debug' })
  const auth = new YggdrasilAuth(config, logger, path.join(ROOT, 'data', 'session.json'))
  const session = await auth.ensureSession({})

  const bot = mineflayer.createBot({
    host: config.server.host, port: config.server.port, username: session.selectedProfile.name,
    version: config.server.version, auth: 'mojang', authServer: config.auth.authServer, sessionServer: config.auth.sessionServer,
    session: { clientToken: session.clientToken, accessToken: session.accessToken, selectedProfile: session.selectedProfile },
    skipValidation: false, hideErrors: true, physicsEnabled: false, profilesFolder: false
  })
  installTickEndFix(bot, logger)
  bot.on('kicked', (r) => console.log('!!! 被踢出:', JSON.stringify(r)))
  bot.on('error', (e) => console.log('!!! 连接错误:', e.message))
  let acked = false
  bot._client.on('entity_status', (p) => { if (bot.entity && p.entityId === bot.entity.id && p.entityStatus === 9) acked = true })

  await new Promise((resolve) => { bot.once('spawn', resolve); setTimeout(resolve, 20000) })
  await new Promise((r) => setTimeout(r, 2000))

  console.log(`进服后状态：生命 ${bot.health}，饱食度 ${bot.food}，饱和 ${bot.foodSaturation}`)
  console.log('背包食物:', JSON.stringify(candidateFoods(bot, config).map((e) => `${e.item.name} x${e.item.count} (恢复${e.points})`)))

  if (bot.food >= 20) {
    console.log('饱食度是满的（20），服务器不允许进食，这次没法测。')
    bot.quit('done')
    setTimeout(() => process.exit(0), 1200)
    return
  }

  // 仅为测试：把阈值抬到当前饱食度，强制走一次真实进食
  const testConfig = JSON.parse(JSON.stringify(config))
  testConfig.afk.eatThreshold = bot.food
  const itemBefore = (() => { const f = candidateFoods(bot, testConfig)[0]; return f ? { name: f.item.name, count: f.item.count, slot: f.item.slot } : null })()
  console.log(`阈值 ${config.afk.eatThreshold}，当前 ${bot.food} -> 触发进食测试`)

  const result = await eatOnce(bot, testConfig, logger)
  console.log('eatOnce 结果:', JSON.stringify(result))
  console.log('服务器是否回了进食确认包(entity_status 9):', acked)
  await new Promise((r) => setTimeout(r, 1500))
  const itemAfter = (() => { const f = candidateFoods(bot, testConfig)[0]; return f ? { name: f.item.name, count: f.item.count } : null })()
  console.log(`进食前后食物：${JSON.stringify(itemBefore)} -> ${JSON.stringify(itemAfter)}`)
  console.log(`进食后状态：生命 ${bot.health}，饱食度 ${bot.food}，手持 ${bot.heldItem ? bot.heldItem.name : '(空)'}`)
  await new Promise((r) => setTimeout(r, 4000))
  console.log(`5 秒后仍然在线：${bot.entity ? '是' : '否'}，饱食度 ${bot.food}`)
  bot.quit('done')
  setTimeout(() => process.exit(0), 1200)
}
main().catch((e) => { console.error(e); process.exit(1) })
