'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { pickFoodItem, candidateFoods, eatOnce, createFoodMonitor, countFood, containerFoods, withdrawFood } = require('../lib/features/auto-eat')
const { classifyKickReason } = require('../lib/kick')
const { backoffDelay } = require('../lib/features/auto-reconnect')
const { describeReason, formatPosition } = require('../lib/util/format')
const { maskToken, YggdrasilAuth, OfflineAuth, createAuthProvider } = require('../lib/auth')
const { buildBotOptions } = require('../lib/connection')
const { loadConfig, mergeDefaults } = require('../index')
const { writeConfigDir } = require('./helpers/config')

// 测试用配置：不依赖仓库里（被 gitignore 的）本地配置，也不含真实账号密码。
const TEST_CONFIG_DIR = path.join(os.tmpdir(), `mc-bot-test-${process.pid}`)
writeConfigDir(TEST_CONFIG_DIR, {
  auth: {
    authServer: 'http://127.0.0.1/auth',
    sessionServer: 'http://127.0.0.1/session',
    username: 'test',
    password: 'test'
  }
})
const testConfig = loadConfig(TEST_CONFIG_DIR)
const eatFeature = testConfig.features.autoEat
const noopLogger = { info () {}, warn () {}, debug () {}, error () {} }

const FOODS = {
  apple: { foodPoints: 4 },
  cooked_beef: { foodPoints: 8 },
  bread: { foodPoints: 5 },
  golden_apple: { foodPoints: 4 },
  chorus_fruit: { foodPoints: 4 },
  pufferfish: { foodPoints: 1 },
  rotten_flesh: { foodPoints: 4 }
}

function fakeBot ({ items = [], food = 10, heldItem = null } = {}) {
  const bot = {
    registry: { foodsByName: FOODS },
    inventory: { items: () => items },
    entity: { position: { x: 0, y: 64, z: 0 } },
    food,
    heldItem,
    currentWindow: null,
    equipCalls: [],
    consumeCalls: 0,
    async equip (item, dest) {
      bot.equipCalls.push({ name: item.name, dest })
      bot.heldItem = item
    },
    async consume () {
      bot.consumeCalls++
      bot.food = 20
    },
    async closeWindow () {}
  }
  return bot
}

test('pickFoodItem 优先选择优先级表里的高价值熟食', () => {
  const bot = fakeBot({
    items: [
      { name: 'apple', slot: 36, count: 3 },
      { name: 'cooked_beef', slot: 37, count: 2 },
      { name: 'rotten_flesh', slot: 38, count: 5 },
      { name: 'golden_apple', slot: 39, count: 1 },
      { name: 'chorus_fruit', slot: 40, count: 1 },
      { name: 'pufferfish', slot: 41, count: 1 }
    ]
  })
  assert.strictEqual(pickFoodItem(bot, eatFeature).name, 'cooked_beef')
})

test('金苹果 / 紫颂果 / 负面效果食物永远不会被自动食用', () => {
  const bot = fakeBot({
    items: [
      { name: 'golden_apple', slot: 36, count: 1 },
      { name: 'chorus_fruit', slot: 37, count: 1 },
      { name: 'pufferfish', slot: 38, count: 1 },
      { name: 'rotten_flesh', slot: 39, count: 1 }
    ]
  })
  assert.deepStrictEqual(candidateFoods(bot, eatFeature), [])
  assert.strictEqual(pickFoodItem(bot, eatFeature), null)
})

test('同优先级时按回复饱食度从高到低排序', () => {
  const bot = fakeBot({
    items: [
      { name: 'bread', slot: 36, count: 1 },
      { name: 'apple', slot: 37, count: 1 }
    ]
  })
  const names = candidateFoods(bot, eatFeature).map((entry) => entry.item.name)
  assert.deepStrictEqual(names, ['bread', 'apple'])
})

test('countFood 只统计可安全食用的食物数量', () => {
  const bot = fakeBot({
    items: [
      { name: 'bread', slot: 36, count: 3 },
      { name: 'cooked_beef', slot: 37, count: 5 },
      { name: 'golden_apple', slot: 38, count: 1 },
      { name: 'rotten_flesh', slot: 39, count: 2 },
      { name: 'stone', slot: 40, count: 64 }
    ]
  })
  assert.strictEqual(countFood(bot, eatFeature), 8)
})

test('containerFoods 只取安全食物，并按优先级排序', () => {
  const bot = fakeBot({})
  const container = {
    containerItems: () => [
      { name: 'apple', type: 'apple', metadata: 0, count: 2, nbt: null },
      { name: 'cooked_beef', type: 'cooked_beef', metadata: 0, count: 4, nbt: null },
      { name: 'golden_apple', type: 'golden_apple', metadata: 0, count: 1, nbt: null },
      { name: 'stone', type: 'stone', metadata: 0, count: 64, nbt: null }
    ]
  }
  assert.deepStrictEqual(containerFoods(bot, container, eatFeature).map((entry) => entry.item.name), ['cooked_beef', 'apple'])
})

test('withdrawFood 按目标数量取食物，不会超拿', async () => {
  const bot = fakeBot({ items: [] })
  const calls = []
  const container = {
    containerItems: () => [
      { name: 'bread', type: 'bread', metadata: 0, count: 32, nbt: null },
      { name: 'apple', type: 'apple', metadata: 0, count: 8, nbt: null }
    ],
    async withdraw (type, metadata, count, nbt) {
      calls.push({ type, metadata, count })
    }
  }
  const result = await withdrawFood(bot, container, eatFeature, 10, noopLogger)
  assert.strictEqual(result.withdrawn, 10)
  assert.deepStrictEqual(calls, [{ type: 'bread', metadata: 0, count: 10 }])
})

test('eatOnce 正常进食并恢复原本手持物品', async () => {
  const pickaxe = { name: 'stone_pickaxe', slot: 36, count: 1 }
  const bread = { name: 'bread', slot: 37, count: 2 }
  const bot = fakeBot({ items: [pickaxe, bread], food: 12, heldItem: pickaxe })
  const result = await eatOnce(bot, eatFeature, noopLogger)
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.item, 'bread')
  assert.strictEqual(result.foodAfter, 20)
  assert.deepStrictEqual(bot.equipCalls.map((call) => call.name), ['bread', 'stone_pickaxe'])
})

test('eatOnce 在饱食度已满时直接跳过，不会消耗任何食物', async () => {
  const bot = fakeBot({ items: [{ name: 'bread', slot: 36, count: 2 }], food: 20 })
  const result = await eatOnce(bot, eatFeature, noopLogger)
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.reason, 'full')
  assert.strictEqual(bot.consumeCalls, 0)
})

test('eatOnce 在背包没有可食用食物时返回 no-food', async () => {
  const bot = fakeBot({ items: [{ name: 'stone', slot: 36, count: 64 }], food: 10 })
  const result = await eatOnce(bot, eatFeature, noopLogger)
  assert.strictEqual(result.reason, 'no-food')
})

test('classifyKickReason 能正确分类各类踢出原因', () => {
  assert.strictEqual(classifyKickReason('multiplayer.disconnect.invalid_player_movement'), 'movement')
  assert.strictEqual(classifyKickReason('{"translate":"multiplayer.disconnect.invalid_session"}'), 'auth')
  assert.strictEqual(classifyKickReason('Failed to verify username!'), 'auth')
  assert.strictEqual(classifyKickReason('multiplayer.disconnect.unverified_username'), 'auth')
  assert.strictEqual(classifyKickReason('You are already connected to this server'), 'duplicate')
  assert.strictEqual(classifyKickReason('multiplayer.disconnect.not_whitelisted'), 'denied')
  assert.strictEqual(classifyKickReason('Server closed'), 'other')
})

test('backoffDelay 递增且不超过上限', () => {
  const config = { minDelayMs: 2000, maxDelayMs: 120000 }
  const first = backoffDelay(config, 1)
  assert.ok(first >= 2000 * 0.8 && first <= 2000 * 1.2, `第一次退避 ${first}`)
  for (let attempt = 1; attempt <= 20; attempt++) {
    const delay = backoffDelay(config, attempt)
    assert.ok(delay <= 120000, `第 ${attempt} 次退避超过上限：${delay}`)
    assert.ok(delay >= 2000 * 0.8, `第 ${attempt} 次退避过小：${delay}`)
  }
  assert.ok(backoffDelay(config, 20) > backoffDelay(config, 1))
})

test('maskToken 不会泄露完整令牌', () => {
  const token = 'eyJhbGciOiJSUzUxMiIsInR5cCI6IkpXVCJ9.payload.signature'
  const masked = maskToken(token)
  assert.ok(!masked.includes('payload.signature'))
  assert.ok(masked.startsWith('eyJhbG'))
  assert.strictEqual(maskToken(''), '(none)')
})

test('describeReason 兼容字符串与 JSON 组件', () => {
  assert.strictEqual(describeReason('hello'), 'hello')
  assert.match(describeReason({ translate: 'multiplayer.disconnect.invalid_session' }), /invalid_session/)
})

test('formatPosition 处理空值', () => {
  assert.strictEqual(formatPosition(null), '(未知)')
  assert.strictEqual(formatPosition({ x: 1.234, y: 5, z: -2.5 }), '1.2, 5.0, -2.5')
})

test('mergeDefaults 深层合并且不破坏数组', () => {
  const merged = mergeDefaults({ features: { autoEat: { eatThreshold: 12 } }, log: { file: 'custom.log' } }, {
    features: { autoEat: { eatThreshold: 16, checkIntervalMs: 30000 } },
    log: { file: 'afk.log' }
  })
  assert.strictEqual(merged.features.autoEat.eatThreshold, 12)
  assert.strictEqual(merged.features.autoEat.checkIntervalMs, 30000)
  assert.strictEqual(merged.log.file, 'custom.log')
})

test('本地 data/config 存在时能通过校验', (t) => {
  const localConfigPath = path.join(__dirname, '..', 'data', 'config', 'config.toml')
  if (!fs.existsSync(localConfigPath)) return t.skip('没有本地 data/config/config.toml')
  const config = loadConfig()
  assert.ok(config.auth.username)
  assert.ok(config.features.autoEat.eatThreshold > 0)
})

function makeAuth (cacheFile) {
  return new YggdrasilAuth({
    auth: { authServer: 'https://example.invalid/auth', username: 'u', password: 'p' },
    reconnect: { minAuthIntervalMs: 0 }
  }, noopLogger, cacheFile)
}

test('ensureSession 在缓存令牌有效时直接复用，不重新登录', async () => {
  const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-'))
  const cacheFile = path.join(dir, 'session.json')
  fs.writeFileSync(cacheFile, JSON.stringify({
    accessToken: 'old-token', clientToken: 'ct', selectedProfile: { id: 'x', name: 'End_Shulker' }
  }))
  const auth = makeAuth(cacheFile)
  let validated = 0
  let authenticated = 0
  auth.validate = async () => { validated++; return true }
  auth.authenticate = async () => { authenticated++; throw new Error('不应该走到密码登录') }

  const session = await auth.ensureSession({})
  assert.strictEqual(session.accessToken, 'old-token')
  assert.strictEqual(session.source, 'cache')
  assert.strictEqual(session.auth, 'mojang')
  assert.strictEqual(session.username, 'End_Shulker')
  assert.strictEqual(validated, 1)
  assert.strictEqual(authenticated, 0)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('ensureSession 在 skipCache 时直接密码登录（进服后令牌已作废）', async () => {
  const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-'))
  const cacheFile = path.join(dir, 'session.json')
  fs.writeFileSync(cacheFile, JSON.stringify({
    accessToken: 'consumed-token', clientToken: 'ct', selectedProfile: { id: 'x', name: 'End_Shulker' }
  }))
  const auth = makeAuth(cacheFile)
  let validated = 0
  let refreshed = 0
  auth.validate = async () => { validated++; return false }
  auth.refresh = async () => { refreshed++; throw new Error('不应该尝试刷新') }
  auth.authenticate = async () => ({
    accessToken: 'fresh-token', clientToken: 'ct2', selectedProfile: { id: 'x', name: 'End_Shulker' }, source: 'password'
  })

  const session = await auth.ensureSession({ skipCache: true })
  assert.strictEqual(session.accessToken, 'fresh-token')
  assert.strictEqual(validated, 0)
  assert.strictEqual(refreshed, 0)
  const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
  assert.strictEqual(saved.accessToken, 'fresh-token')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('OfflineAuth 返回统一的离线 session，不写令牌缓存', async () => {
  const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-'))
  const cacheFile = path.join(dir, 'session.json')
  const auth = createAuthProvider({
    auth: { mode: 'offline', username: 'OfflineBot', password: '不会用到' }
  }, noopLogger, cacheFile)
  assert.ok(auth instanceof OfflineAuth, '注册表应能创建离线 provider')

  const session = await auth.ensureSession({ forceRefresh: true, skipCache: true })
  assert.deepStrictEqual(session, { auth: 'offline', username: 'OfflineBot', source: 'offline' })
  assert.strictEqual(fs.existsSync(cacheFile), false, '离线登录不应生成 session.json')

  const options = buildBotOptions(session, {
    server: { host: '127.0.0.1', port: 25565, version: '1.21.4' }
  })
  assert.strictEqual(options.auth, 'offline')
  assert.strictEqual(options.username, 'OfflineBot')
  assert.strictEqual(options.host, '127.0.0.1')
  assert.strictEqual(options.physicsEnabled, true, '移动是基础能力，物理应默认开启')
  assert.ok(!('accessToken' in options), '离线登录不应携带 accessToken')
  assert.ok(!('session' in options), '离线登录不应携带正版 session')

  fs.rmSync(dir, { recursive: true, force: true })
})

test('OfflineAuth 直接调用时也会拒绝非法用户名', async () => {
  for (const [username, pattern] of [
    ['', /不能为空/],
    ['name with space', /空白/],
    ['a'.repeat(17), /最多 16 个字符/]
  ]) {
    const auth = new OfflineAuth({ auth: { username } }, noopLogger)
    await assert.rejects(auth.ensureSession(), (err) => err instanceof Error && err.kind === 'config' && pattern.test(err.message))
  }
})

test('饱食度监控：满饱食度不动作，掉到阈值以下自动进食', async () => {
  const bot = fakeBot({ items: [{ name: 'bread', slot: 36, count: 3 }], food: 20 })
  const monitor = createFoodMonitor(bot, eatFeature, noopLogger, { autoStart: false })

  await monitor.check()
  assert.strictEqual(bot.consumeCalls, 0, '饱食度满时不应该进食')

  bot.food = 14
  await monitor.check()
  assert.strictEqual(bot.consumeCalls, 1, '低于阈值应该进食一次')
  assert.strictEqual(bot.food, 20)
  monitor.stop()

  // 停止后不再检查
  bot.food = 10
  await monitor.check()
  assert.strictEqual(bot.consumeCalls, 1)
})

test('饱食度监控：没有食物时不崩溃，只记录一次告警', async () => {
  const bot = fakeBot({ items: [{ name: 'stone', slot: 36, count: 64 }], food: 8 })
  const warnings = []
  const logger = { info () {}, warn () {}, debug () {}, error (m) { warnings.push(m) } }
  const monitor = createFoodMonitor(bot, eatFeature, logger, { autoStart: false })
  await monitor.check()
  await monitor.check()
  await monitor.check()
  assert.strictEqual(bot.consumeCalls, 0)
  assert.strictEqual(warnings.length, 1, '10 分钟内只提醒一次')
  monitor.stop()
})

test('饱食度监控：其他任务占用角色时跳过本轮进食', async () => {
  const bot = fakeBot({ items: [{ name: 'bread', slot: 36, count: 3 }], food: 10 })
  const monitor = createFoodMonitor(bot, eatFeature, noopLogger, {
    autoStart: false,
    isBusy: () => true
  })
  await monitor.check()
  assert.strictEqual(bot.consumeCalls, 0, 'busy 时不应该进食')
  monitor.stop()
})

test('饱食度监控：背包食物低于 minFoodCount 时触发食物点位补货', async () => {
  const bot = fakeBot({ items: [{ name: 'bread', slot: 36, count: 9 }], food: 20 })
  const feature = { ...eatFeature, minFoodCount: 10, restockFoodCount: 64, foodPoints: [{ x: 0, y: 64, z: 0 }] }
  let calls = 0
  let held = false
  const monitor = createFoodMonitor(bot, feature, noopLogger, {
    autoStart: false,
    tryAcquire: () => {
      held = true
      return () => { held = false }
    },
    restockFood: async () => {
      calls++
      assert.strictEqual(held, true, '补货期间必须持有任务锁')
      return { ok: true, reason: 'withdrawn', withdrawn: 55, foodBefore: 9, foodAfter: 64 }
    }
  })
  await monitor.check()
  assert.strictEqual(calls, 1)
  assert.strictEqual(held, false, '补货结束后必须释放任务锁')
  assert.strictEqual(bot.consumeCalls, 0, '饱食度已满时补货后不应进食')
  monitor.stop()
})

test('饱食度监控：食物数量足够或任务忙时不会去食物点位', async () => {
  const enough = fakeBot({ items: [{ name: 'bread', slot: 36, count: 10 }], food: 20 })
  const feature = { ...eatFeature, minFoodCount: 10, restockFoodCount: 64, foodPoints: [{ x: 0, y: 64, z: 0 }] }
  let calls = 0
  const monitorA = createFoodMonitor(enough, feature, noopLogger, {
    autoStart: false,
    restockFood: async () => { calls++; return { ok: true, reason: 'enough', withdrawn: 0 } }
  })
  await monitorA.check()
  monitorA.stop()
  assert.strictEqual(calls, 0)

  const low = fakeBot({ items: [{ name: 'bread', slot: 36, count: 3 }], food: 20 })
  const monitorB = createFoodMonitor(low, feature, noopLogger, {
    autoStart: false,
    isBusy: () => true,
    restockFood: async () => { calls++; return { ok: true, reason: 'withdrawn', withdrawn: 61 } }
  })
  await monitorB.check()
  monitorB.stop()
  assert.strictEqual(calls, 0)
})

test('饱食度监控：进食期间获取并在结束后释放任务锁', async () => {
  const bot = fakeBot({ items: [{ name: 'bread', slot: 36, count: 3 }], food: 10 })
  let held = false
  const monitor = createFoodMonitor(bot, eatFeature, noopLogger, {
    autoStart: false,
    tryAcquire: () => {
      held = true
      return () => { held = false }
    }
  })
  await monitor.check()
  assert.strictEqual(bot.consumeCalls, 1)
  assert.strictEqual(held, false, '进食结束后必须释放锁')
  monitor.stop()
})

test('饱食度监控：队列模式下低饱食度只入队，由队列任务执行进食并排队拿锁', async () => {
  const bot = fakeBot({ items: [{ name: 'bread', slot: 36, count: 3 }], food: 10 })
  const calls = []
  const queue = { enqueue (key, options) { calls.push({ key, options }); return true } }
  let held = false
  const monitor = createFoodMonitor(bot, eatFeature, noopLogger, {
    autoStart: false,
    queue,
    acquireLock: async () => {
      held = true
      return () => { held = false }
    }
  })

  await monitor.check()
  assert.strictEqual(bot.consumeCalls, 0, '队列模式不应直接进食，必须先入队')
  assert.strictEqual(calls.length, 1)
  assert.strictEqual(calls[0].key, 'eat')

  await monitor.eatNow()
  assert.strictEqual(bot.consumeCalls, 1)
  assert.strictEqual(held, false, '进食结束后必须释放锁')
  monitor.stop()
})

test('饱食度监控：队列模式下食物不足只入队补货任务', async () => {
  const bot = fakeBot({ items: [{ name: 'bread', slot: 36, count: 3 }], food: 20 })
  const feature = { ...eatFeature, minFoodCount: 10, restockFoodCount: 64, foodPoints: [{ x: 0, y: 64, z: 0 }] }
  const keys = []
  const queue = { enqueue (key) { keys.push(key); return true } }
  let held = false
  let restocks = 0
  const monitor = createFoodMonitor(bot, feature, noopLogger, {
    autoStart: false,
    queue,
    acquireLock: async () => {
      held = true
      return () => { held = false }
    },
    restockFood: async () => {
      restocks++
      assert.strictEqual(held, true, '补货期间必须持有任务锁')
      return { ok: true, reason: 'withdrawn', withdrawn: 61 }
    }
  })

  await monitor.check()
  assert.deepStrictEqual(keys, ['restockFood'])
  assert.strictEqual(restocks, 0, '队列模式不应直接去补货')

  await monitor.restockNow()
  assert.strictEqual(restocks, 1)
  assert.strictEqual(held, false)
  monitor.stop()
})

test('饱食度监控：队列模式没有食物时退避，不会每轮都请求插队', async () => {
  const bot = fakeBot({ items: [{ name: 'stone', slot: 36, count: 64 }], food: 8 })
  const calls = []
  const queue = { enqueue (key) { calls.push(key); return true } }
  const monitor = createFoodMonitor(bot, eatFeature, noopLogger, {
    autoStart: false,
    queue,
    acquireLock: async () => () => {}
  })

  await monitor.check()
  assert.deepStrictEqual(calls, ['eat'])

  await monitor.eatNow()
  assert.strictEqual(bot.consumeCalls, 0, '没有食物时不应进食')

  await monitor.check()
  assert.deepStrictEqual(calls, ['eat'], '退避期内不应再次入队插队')
  monitor.stop()
})

test('eatOnce 第一口没生效时会自动再吃一口', async () => {
  const { EventEmitter } = require('node:events')
  const bus = new EventEmitter()
  const bread = { name: 'bread', slot: 37, count: 3 }
  let eats = 0
  const bot = fakeBot({ items: [bread], food: 12 })
  bot.on = bus.on.bind(bus)
  bot.removeListener = bus.removeListener.bind(bus)
  bot.consume = async function () {
    eats++
    bot.consumeCalls = eats
    // 第一口“吃了没效果”，之后每口 +5，一直吃到饱（20）
    if (eats >= 2) {
      bot.food = Math.min(20, bot.food + 5)
      bus.emit('health')
    }
  }

  const result = await eatOnce(bot, eatFeature, noopLogger)

  // 第一口无效 -> 重试生效（17），继续吃到 20 再停
  assert.strictEqual(bot.consumeCalls, 3)
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.ineffective, false)
  assert.strictEqual(result.attempts, 3)
  assert.strictEqual(result.foodAfter, 20)
})

test('eatOnce 会一次吃到饱，而不是只吃一口', async () => {
  const { EventEmitter } = require('node:events')
  const bus = new EventEmitter()
  const bread = { name: 'bread', slot: 37, count: 8 }
  const bot = fakeBot({ items: [bread], food: 12 })
  bot.on = bus.on.bind(bus)
  bot.removeListener = bus.removeListener.bind(bus)
  bot.consume = async function () {
    bot.consumeCalls++
    bot.food = Math.min(20, bot.food + 3)
    bus.emit('health')
  }

  const result = await eatOnce(bot, eatFeature, noopLogger)

  // 12 -> 15 -> 18 -> 20，每次 3 点
  assert.strictEqual(bot.consumeCalls, 3)
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.foodAfter, 20)
  assert.strictEqual(result.items.length, 3)
})

test('eatOnce 两次都没生效时标记 ineffective，不会无限重试', async () => {
  const { EventEmitter } = require('node:events')
  const bus = new EventEmitter()
  const bread = { name: 'bread', slot: 37, count: 3 }
  const bot = fakeBot({ items: [bread], food: 12 })
  bot.on = bus.on.bind(bus)
  bot.removeListener = bus.removeListener.bind(bus)
  bot.consume = async function () { bot.consumeCalls++ }

  const result = await eatOnce(bot, eatFeature, noopLogger)

  assert.strictEqual(bot.consumeCalls, 2)
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.ineffective, true)
  assert.strictEqual(result.foodAfter, 12)
})
