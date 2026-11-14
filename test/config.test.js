'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const toml = require('@iarna/toml')
const { loadConfig, mergeDefaults, DEFAULTS, resolveConfigPath } = require('../lib/config')
const {
  listFeatures,
  getFeature,
  connectionFeatures,
  enabledFeatureNames
} = require('../lib/features')
const { classifyKickReason } = require('../lib/kick')
const { supportedAuthModes } = require('../lib/auth')

function baseConfig (overrides = {}) {
  const base = {
    auth: {
      authServer: 'http://127.0.0.1/auth',
      sessionServer: 'http://127.0.0.1/session',
      username: 'tester',
      password: 'secret'
    }
  }
  return mergeDefaults(overrides, base)
}

/** 写临时配置并加载，返回解析后的配置对象。 */
function loadWith (overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bot-cfg-'))
  const file = path.join(dir, 'config.toml')
  fs.writeFileSync(file, toml.stringify(baseConfig(overrides)))
  try {
    return loadConfig(file)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('默认配置包含全部功能模块，默认启用状态以模块自身 defaults 为准', () => {
  const config = loadWith({})
  assert.strictEqual(config.log.dir, 'data/logs', '日志默认应写入 data/logs')
  assert.match(config.path, /config\.toml$/)
  const names = listFeatures().map((feature) => feature.name)
  for (const feature of listFeatures()) {
    assert.ok(config.features[feature.name], `缺少默认配置 features.${feature.name}`)
    assert.strictEqual(
      config.features[feature.name].enabled,
      feature.defaults.enabled,
      `${feature.name} 的默认启用状态应与模块 defaults 一致`
    )
  }
  assert.deepStrictEqual(Object.keys(config.features).sort(), names.sort())
  assert.strictEqual(config.features.treeFarm.enabled, false, 'treeFarm 需要坐标，必须默认关闭')
})

test('关闭 autoEat 后不再校验它的参数（开启时才会校验）', () => {
  const config = loadWith({ features: { autoEat: { enabled: false, eatThreshold: 99 } } })
  assert.strictEqual(config.features.autoEat.enabled, false)
  assert.strictEqual(config.features.autoEat.eatThreshold, 99)
  assert.throws(
    () => loadWith({ features: { autoEat: { enabled: true, eatThreshold: 99 } } }),
    /eatThreshold/
  )
})

test('autoEat 食物点位配置校验', () => {
  const config = loadWith({
    features: {
      autoEat: {
        minFoodCount: 10,
        restockFoodCount: 64,
        foodPoints: [{ x: -121986, y: 64, z: 82387, stand: { x: -121985, y: 64, z: 82387 } }]
      }
    }
  })
  assert.strictEqual(config.features.autoEat.minFoodCount, 10)
  assert.deepStrictEqual(config.features.autoEat.foodPoints[0].stand, { x: -121985, y: 64, z: 82387 })
  assert.throws(
    () => loadWith({ features: { autoEat: { minFoodCount: 10, foodPoints: [] } } }),
    /foodPoints/
  )
  assert.throws(
    () => loadWith({ features: { autoEat: { minFoodCount: 10, restockFoodCount: 5, foodPoints: [{ x: 0, y: 64, z: 0 }] } } }),
    /restockFoodCount/
  )
  assert.throws(
    () => loadWith({ features: { autoEat: { minFoodCount: 10, foodPoints: [{ x: 0, y: 400, z: 0 }] } } }),
    /foodPoints\[0\]\.y/
  )
  assert.throws(
    () => loadWith({ features: { autoEat: { minFoodCount: 10, foodPoints: [{ x: 0, y: 64, z: 0, stand: { x: 0, y: 400, z: 0 } }] } } }),
    /foodPoints\[0\]\.stand\.y/
  )
})

test('trash 通用垃圾箱配置校验', () => {
  const config = loadWith({
    features: {
      trash: {
        enabled: true,
        points: [{ x: -121986, y: 64, z: 82387, stand: { x: -121985, y: 64, z: 82387 } }]
      }
    }
  })
  assert.strictEqual(config.features.trash.enabled, true)
  assert.deepStrictEqual(config.features.trash.points[0].stand, { x: -121985, y: 64, z: 82387 })
  assert.throws(
    () => loadWith({ features: { trash: { enabled: true, points: [{ x: 0, y: 400, z: 0 }] } } }),
    /points\[0\]\.y/
  )
  assert.throws(
    () => loadWith({ features: { trash: { enabled: true, points: [{ x: 0, y: 64, z: 0, stand: { x: 0, y: 400, z: 0 } }] } } }),
    /points\[0\]\.stand\.y/
  )
  assert.throws(
    () => loadWith({ features: { trash: { enabled: true, containerTypes: ['furnace'] } } }),
    /containerTypes/
  )
})

test('功能模块参数非法时给出带模块名的错误', () => {
  assert.throws(
    () => loadWith({ features: { movementGuard: { mode: 'teleport' } } }),
    /features\.movementGuard: mode/
  )
  assert.throws(
    () => loadWith({ features: { idleWatchdog: { intervalMs: 10 } } }),
    /features\.idleWatchdog/
  )
})

test('未知功能模块只产生告警，不影响启动', () => {
  const config = loadWith({ features: { futureThing: { enabled: true } } })
  assert.ok(config.warnings.some((warning) => warning.includes('futureThing')))
})

test('未知登录方式在配置阶段就报错', () => {
  assert.throws(() => loadWith({ auth: { mode: 'nope' } }), /auth\.mode 未知/)
})

test('离线登录只需要用户名，配置可通过校验', () => {
  assert.ok(supportedAuthModes().includes('offline'))
  const config = loadWith({ auth: { mode: 'offline', username: 'OfflineBot', password: '' } })
  assert.strictEqual(config.auth.mode, 'offline')
  assert.strictEqual(config.auth.username, 'OfflineBot')
})

test('微软登录只需要账号标识，配置可通过校验', () => {
  assert.ok(supportedAuthModes().includes('microsoft'))
  const config = loadWith({ auth: { mode: 'microsoft', username: 'user@example.com', password: '' } })
  assert.strictEqual(config.auth.mode, 'microsoft')
  assert.strictEqual(config.auth.username, 'user@example.com')
})

test('微软登录的账号标识缺失时在配置阶段报错', () => {
  assert.throws(
    () => loadWith({ auth: { mode: 'microsoft', username: '' } }),
    /auth\.username 不能为空/
  )
  assert.throws(
    () => loadWith({ auth: { mode: 'microsoft', username: 'bad identifier' } }),
    /不能包含空白/
  )
})

test('离线登录的用户名缺失或非法时在配置阶段报错', () => {
  assert.throws(
    () => loadWith({ auth: { mode: 'offline', username: '' } }),
    /auth\.username 不能为空/
  )
  assert.throws(
    () => loadWith({ auth: { mode: 'offline', username: 'bad name' } }),
    /不能包含空白/
  )
  assert.throws(
    () => loadWith({ auth: { mode: 'offline', username: 'a'.repeat(17) } }),
    /最多 16 个字符/
  )
})

test('connectionFeatures 只返回已启用的连接级模块，并按注册顺序排列', () => {
  const config = loadWith({ features: { autoEat: { enabled: false }, healthAlert: { enabled: false } } })
  const modules = connectionFeatures(config).map((entry) => entry.module.name)
  assert.ok(!modules.includes('autoEat'))
  assert.ok(!modules.includes('healthAlert'))
  assert.ok(!modules.includes('autoReconnect'), '会话级模块不应出现在连接级列表里')
  assert.strictEqual(modules[0], 'movementGuard', 'movementGuard 必须最先安装')
  assert.deepStrictEqual(enabledFeatureNames(config).includes('autoReconnect'), true)
})

test('autoReconnect 关闭后连接结束即停止', () => {
  const config = loadWith({ features: { autoReconnect: { enabled: false } } })
  const controller = getFeature('autoReconnect').createController({
    config,
    featureConfig: config.features.autoReconnect
  })
  const decision = controller.onResult({ spawned: false, uptimeMs: 0, kickText: '' }, { classification: 'other' })
  assert.strictEqual(decision.stop, true)
})

test('autoReconnect 对重复登录/认证服抽风使用更长等待，稳定在线后清零计数', () => {
  const config = loadWith({})
  const controller = getFeature('autoReconnect').createController({
    config,
    featureConfig: config.features.autoReconnect
  })
  const dup = classifyKickReason('You are already connected to this server')
  const decision = controller.onResult(
    { spawned: false, uptimeMs: 0, kickText: 'You are already connected to this server' },
    { classification: dup }
  )
  assert.strictEqual(decision.stop, false)
  assert.strictEqual(decision.delayMs, config.reconnect.duplicateLoginDelayMs)

  const down = controller.onResult(
    { spawned: true, uptimeMs: 1000, kickText: 'multiplayer.disconnect.authservers_down' },
    { classification: 'other' }
  )
  assert.ok(down.delayMs >= 15000, `认证服抽风应至少等 15s，实际 ${down.delayMs}`)

  // 稳定在线超过 stableResetMs 后计数清零，下一次从第 1 次重新开始
  const stable = controller.onResult(
    { spawned: true, uptimeMs: config.reconnect.stableResetMs + 1000, kickText: '' },
    { classification: 'other' }
  )
  assert.strictEqual(stable.attempt, 1)
})

test('movementGuard 会为移动包补发 tick_end', () => {
  const feature = getFeature('movementGuard')
  const calls = []
  const bot = { _client: { write (name) { calls.push(name) } } }
  const instance = feature.create({
    bot,
    logger: { info () {}, warn () {}, debug () {}, error () {} },
    featureConfig: feature.defaults,
    options: {}
  })
  instance.start()
  bot._client.write('position', {})
  bot._client.write('chat', {})
  assert.deepStrictEqual(calls, ['position', 'tick_end', 'chat'])
})

test('DEFAULTS 中 features 的默认值来自模块自身', () => {
  for (const feature of listFeatures()) {
    assert.deepStrictEqual(DEFAULTS.features[feature.name], feature.defaults)
  }
})


test('默认配置路径固定为 data/config.toml，--config 可覆盖', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bot-root-'))
  const dataConfig = path.join(root, 'data', 'config.toml')

  assert.strictEqual(resolveConfigPath(undefined, root), dataConfig)

  const explicit = path.join(root, 'custom.json')
  assert.strictEqual(resolveConfigPath(explicit, root), explicit)

  fs.rmSync(root, { recursive: true, force: true })
})


test('配置文件使用 TOML，支持中文注释；语法错误会带出文件路径', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bot-toml-'))
  const goodFile = path.join(dir, 'config.toml')
  fs.writeFileSync(goodFile, `# 这是中文注释
[server]
host = "example.com"
port = 25565
version = "1.21.4"

[auth]
mode = "yggdrasil"
authServer = "http://127.0.0.1/auth"
sessionServer = "http://127.0.0.1/session"
username = "tester"   # 行尾中文注释
password = "secret"
`)
  const config = loadConfig(goodFile)
  assert.strictEqual(config.server.host, 'example.com')
  assert.strictEqual(config.auth.username, 'tester')

  const badFile = path.join(dir, 'bad.toml')
  fs.writeFileSync(badFile, 'host = "没有闭合的引号\n')
  assert.throws(() => loadConfig(badFile), /解析配置文件失败.*bad\.toml/s)

  fs.rmSync(dir, { recursive: true, force: true })
})
