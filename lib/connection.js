'use strict'

// 单次连接的生命周期管理（不含任何具体功能）。
//
// 只负责：
//   * 用统一 session 结构创建 mineflayer 客户端；
//   * 登录 / 进服超时、连接结束与结果分类所需的状态；
//   * 按配置创建并驱动功能模块（feature）的 start / stop；
//   * 把连接控制面（control）暴露给模块：onSpawn / later / disconnect / isActive...
//
// 具体行为（自动进食、重生、看门狗、移动包补丁……）全部在 lib/features/ 下，
// 由配置 features.<name>.enabled 决定是否创建。

const mineflayer = require('mineflayer')
const { formatPosition, formatDuration, describeReason } = require('./util/format')
const { TaskLock } = require('./task-lock')
const { createInventoryWhitelist } = require('./inventory-whitelist')
const { createMovement } = require('./movement')

/**
 * 把已认证好的微软 session 注入 minecraft-protocol。
 *
 * 不直接使用 auth: 'microsoft'：那会让 mineflayer 再走一遍设备码/令牌流程。
 * createClient 在自定义 auth 回调返回后才安装协议处理，因此把 connect 推迟到
 * setImmediate，避免 'connect' 事件早于协议监听器。
 */
function createMicrosoftSessionAuth (session) {
  return function microsoftSessionAuth (client, options) {
    setImmediate(() => {
      if (!session.accessToken || !session.selectedProfile) {
        client.emit('error', new Error('微软会话缺少 accessToken 或 selectedProfile'))
        return
      }
      options.accessToken = session.accessToken
      options.haveCredentials = true
      options.username = session.selectedProfile.name
      client.session = {
        accessToken: session.accessToken,
        selectedProfile: session.selectedProfile,
        availableProfile: [session.selectedProfile]
      }
      client.username = session.selectedProfile.name
      if (session.profileKeys) client.profileKeys = session.profileKeys
      client.emit('session', client.session)
      options.connect(client)
    })
  }
}

/** 死亡告警内容；放在连接层，保证即使 deathRespawn 关闭也能收到死亡邮件。 */
function buildDeathAlert (bot, startedAt) {
  const position = bot && bot.entity ? formatPosition(bot.entity.position) : '(未知)'
  const dimension = bot && bot.game && bot.game.dimension ? bot.game.dimension : '(未知)'
  const uptime = startedAt ? formatDuration(Date.now() - startedAt) : '(未知)'
  return {
    event: 'bot-death',
    options: {
      level: 'error',
      title: '机器人死亡',
      message: '角色在游戏中死亡，可能被怪物/玩家击杀、掉入伤害源或饥饿。',
      details: [
        `死亡位置：${position}`,
        `维度：${dimension}`,
        `生命 / 饱食度：${bot ? (bot.health ?? '?') : '?'} / ${bot ? (bot.food ?? '?') : '?'}`,
        `本次在线：${uptime}`,
        '处理：deathRespawn 模块启用时会按配置自动重生'
      ],
      dedupeKey: 'bot-death'
    }
  }
}

/** 由统一 session 结构生成 mineflayer 客户端参数。 */
function buildBotOptions (session, config) {
  const options = {
    host: config.server.host,
    port: config.server.port,
    username: session.username,
    version: config.server.version,
    auth: session.auth || 'mojang',
    hideErrors: true,
    // 移动是基础能力：物理开启，但没有任务调用 pathfinder 时不会产生任何移动。
    // movementGuard=block / --block-movement 的连接会在 connectOnce 里重新关掉。
    physicsEnabled: true,
    // 不要把 minecraft-protocol 的 launcher_accounts.json 写到工作目录
    profilesFolder: false
  }

  // 微软登录在 lib/auth 里已经完成，这里只负责把令牌交给协议层
  if (session.auth === 'microsoft') {
    options.auth = createMicrosoftSessionAuth(session)
    return options
  }

  if (session.authServer) options.authServer = session.authServer
  if (session.sessionServer) options.sessionServer = session.sessionServer
  if (session.accessToken) {
    options.skipValidation = false
    options.session = {
      accessToken: session.accessToken,
      clientToken: session.clientToken,
      selectedProfile: session.selectedProfile
    }
  }
  return options
}

/**
 * 建立一次连接，直到连接结束为止。
 *
 * @param {object} session 认证模块返回的统一 session
 * @param {object} config 完整配置
 * @param {object} logger
 * @param {object} options
 * @param {Array<{module:object, config:object}>} options.features 本次连接要启用的功能模块
 * @param {number} options.simulateDropMs 自测：进服后强制断开
 * @param {boolean} options.blockMovement 屏蔽所有移动包（由主循环在判定移动包踢出后置为 true）
 * @param {number} options.deadline 运行时限（毫秒时间戳，0 表示不限）
 * @param {Function} options.onBot 连接对象创建后回调，便于外部停止
 * @param {Function} options.onSpawn 进服（spawn）后回调，用于更新离线监控
 * @param {object} options.alerts 进程级邮件告警服务（可空）
 *
 * @returns {Promise<{kind:string, detail:string, kickText:string, lastError:string,
 *                    spawned:boolean, reachedLogin:boolean, uptimeMs:number, bot:object|null}>}
 */
function connectOnce (session, config, logger, options = {}) {
  const {
    features = [],
    simulateDropMs = 0,
    blockMovement = false,
    deadline = 0,
    onBot = null,
    onSpawn = null,
    alerts = null
  } = options
  const startedAt = Date.now()

  return new Promise((resolve) => {
    let bot
    try {
      bot = mineflayer.createBot(buildBotOptions(session, config))
    } catch (err) {
      resolve({
        kind: 'create-error',
        detail: err.message,
        kickText: '',
        lastError: err.message,
        spawned: false,
        reachedLogin: false,
        uptimeMs: 0,
        bot: null
      })
      return
    }

    let spawned = false
    let loggedIn = false
    let reachedLogin = false
    let settled = false
    let spawnLogged = false
    let lastPacketAt = Date.now()
    let kickText = ''
    let lastError = ''
    const timers = new Set()
    const cleanups = []
    const spawnHooks = []
    const featureInstances = []

    // 把 bot 交给上层，保证收到停止信号时能立刻把它关掉
    if (typeof onBot === 'function') {
      try { onBot(bot) } catch { /* 忽略上层回调异常 */ }
    }

    // ---- 基础能力：任务锁 + 移动 + 背包白名单 ----
    // 每个连接一把锁，所有会操作角色的模块共用；移动服务即使没人调用也不会产生动作。
    // 白名单由各模块在 create() 里注册（autoEat 的食物、treeFarm 的树苗/原木……），
    // inventoryCleanup 每轮汇总一次，只清理不在名单里的物品。
    const tasks = new TaskLock()
    const whitelist = createInventoryWhitelist()
    const guardConfig = config.features && config.features.movementGuard
    const guardBlocked = Boolean(guardConfig && guardConfig.enabled && guardConfig.mode === 'block')
    const movementBlocked = Boolean(blockMovement) || guardBlocked
    if (movementBlocked) {
      // 屏蔽移动包时客户端也不应该模拟移动，否则会和服务端位置不同步。
      try { bot.physicsEnabled = false } catch { /* 旧版本/测试桩可能没有该字段 */ }
    }
    const movement = createMovement(bot, logger, {
      blocked: movementBlocked,
      reason: blockMovement ? '主循环/--block-movement 要求屏蔽移动包' : 'movementGuard.mode=block'
    })

    /** 延迟执行，返回取消函数；连接结束时统一清理。 */
    const later = (ms, fn) => {
      const timer = setTimeout(() => { timers.delete(timer); fn() }, ms)
      timers.add(timer)
      return () => { clearTimeout(timer); timers.delete(timer) }
    }

    const runHook = (fn, feature) => {
      try {
        fn()
      } catch (err) {
        logger.error(`功能模块 ${feature || '?'} onSpawn 异常：${err.message}`, {
          feature,
          event: 'feature-error'
        })
      }
    }

    const runSpawnHooks = () => {
      for (const hook of spawnHooks.splice(0)) {
        runHook(hook.fn, hook.feature)
      }
    }

    /** 给每个模块一个带 feature 标记的 logger，告警邮件里能看出是哪个模块。 */
    const featureLogger = (name) => {
      const withMeta = (extra) => Object.assign({ feature: name }, extra || {})
      return {
        debug: (msg, extra) => logger.debug(msg, withMeta(extra)),
        info: (msg, extra) => logger.info(msg, withMeta(extra)),
        warn: (msg, extra) => logger.warn(msg, withMeta(extra)),
        error: (msg, extra) => logger.error(msg, withMeta(extra)),
        recentLines: (count) => logger.recentLines(count)
      }
    }

    const finish = (kind, detail) => {
      if (settled) return
      settled = true

      // 先停功能模块（倒序），再清理定时器，避免模块 stop 时用到已清空的定时器
      for (const entry of featureInstances.splice(0).reverse()) {
        const instance = entry.instance
        if (!instance || typeof instance.stop !== 'function') continue
        try {
          instance.stop()
        } catch (err) {
          logger.error(`功能模块 ${entry.module.name || '?'} 停止异常：${err.message}`, {
            feature: entry.module.name,
            event: 'feature-error'
          })
        }
      }
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup()
        } catch (err) {
          logger.error(`功能模块清理异常：${err.message}`)
        }
      }
      // 先停移动服务，再取消等待锁的任务；两者都不应该让连接结束流程失败。
      try { movement.close() } catch (err) { logger.debug(`移动服务关闭异常：${err.message}`) }
      tasks.cancelAll('连接结束')
      for (const timer of timers) clearTimeout(timer)
      timers.clear()

      const uptimeMs = Date.now() - startedAt
      const suffix = detail ? `：${detail}` : ''
      logger.info(`连接结束（${kind}${suffix}，本次在线 ${(uptimeMs / 1000).toFixed(1)}s，进程内存 ${Math.round(process.memoryUsage().rss / 1048576)}MB）`)
      try {
        if (bot._client && bot._client.state !== 'closed') bot._client.end('mc-bot-close')
      } catch { /* 已断开 */ }
      resolve({ kind, detail: detail || '', kickText, lastError, spawned, reachedLogin, uptimeMs, bot })
    }

    // ---- 连接控制面：功能模块只通过它和外部交互 ----
    // services 是跨模块的共享服务注册表：模块在 create() 里把服务挂上去，后创建的模块
    // 通过 control.services 取用（例如 taskQueue 写入 queue，treeFarm/farm/autoEat 读取）。
    // 只用一个普通对象，不引入依赖注入框架；同一个连接内共享，连接结束随实例一起丢弃。
    const services = {}
    const control = {
      startedAt,
      isActive: () => !settled,
      lastPacketAt: () => lastPacketAt,
      onSpawn (fn, feature) {
        if (settled) return
        if (spawned) { later(0, () => runHook(fn, feature)); return }
        spawnHooks.push({ fn, feature })
      },
      later,
      addCleanup (fn) { if (typeof fn === 'function') cleanups.push(fn) },
      disconnect: (kind, detail) => finish(kind, detail),
      // 连接级任务互斥：autoEat 用 tryAcquire/isBusy，生产任务用 acquire/release。
      tasks,
      services
    }

    // ---- 创建功能模块（按注册顺序，movementGuard 在最前）----
    for (const entry of features) {
      const module = entry && entry.module
      if (!module || typeof module.create !== 'function') continue
      // 模块只拿到属于自己的 control 包装：onSpawn 注册时能记录模块名。
      const featureControl = Object.create(control)
      featureControl.onSpawn = (fn) => control.onSpawn(fn, module.name)
      try {
        const instance = module.create({
          bot,
          logger: featureLogger(module.name),
          config,
          featureConfig: entry.config,
          control: featureControl,
          startedAt,
          options,
          tasks,
          services,
          movement,
          whitelist,
          alerts
        })
        featureInstances.push({ module, instance })
        if (instance && typeof instance.start === 'function') instance.start()
      } catch (err) {
        logger.error(`功能模块 ${module.name || '?'} 启动失败（已跳过）：${err.message}`, {
          feature: module.name,
          event: 'feature-error'
        })
      }
    }

    // ---- 连接基础事件（与具体功能无关）----
    bot.on('login', () => {
      loggedIn = true
      reachedLogin = true // 走到这一步说明服务端已经完成会话校验，这枚令牌已被消耗
      logger.info('认证通过，正在进入服务器...')
    })

    const logSpawned = () => {
      if (spawnLogged) return
      spawnLogged = true
      logger.info(`已进入服务器：位置 (${formatPosition(bot.entity && bot.entity.position)})，` +
        `生命 ${bot.health}，饱食度 ${bot.food}，服务端 ${bot.game && bot.game.serverBrand ? bot.game.serverBrand : '?'}`)
    }

    bot.once('spawn', () => {
      spawned = true
      if (typeof onSpawn === 'function') {
        try {
          onSpawn(bot)
        } catch (err) {
          logger.error(`连接 onSpawn 回调异常：${err.message}`, { event: 'connection-error' })
        }
      }
      // 生命/饱食度是 spawn 之后单独同步的，稍等再打印，避免出现 undefined
      later(1000, logSpawned)
      runSpawnHooks()
    })

    bot.on('health', () => {
      if (!spawned) return
      logSpawned()
      logger.debug(`生命/饱食度更新：生命 ${bot.health}，饱食度 ${bot.food}，饱和 ${bot.foodSaturation}`)
    })

    bot.on('death', () => {
      if (!alerts || typeof alerts.notify !== 'function') return
      const alert = buildDeathAlert(bot, startedAt)
      try {
        alerts.notify(alert.event, alert.options)
      } catch (err) {
        logger.warn(`死亡告警发送异常：${err.message}`, { silent: true })
      }
    })

    bot.on('kicked', (reason) => {
      kickText = describeReason(reason)
      logger.warn(`被服务器踢出：${kickText || '(无原因)'}`)
    })

    bot.on('end', (reason) => {
      finish('end', describeReason(reason) || '连接已关闭')
    })

    bot.on('error', (err) => {
      lastError = err && err.message ? err.message : String(err)
      logger.error(`连接错误：${lastError}`)
      // 客户端在会话校验阶段失败时只会抛 "Invalid token"，此时必须刷新令牌
      if (/invalid token|invalid session|failed to verify/i.test(lastError)) kickText = kickText || lastError
    })

    bot.on('playerJoined', (player) => logger.debug(`玩家上线：${player.username}`))
    bot.on('playerLeft', (player) => logger.debug(`玩家下线：${player.username}`))

    // 任何入站数据都算“活着”，供 idleWatchdog 判断连接是否假死
    bot._client.on('packet', () => { lastPacketAt = Date.now() })

    // ---- 登录 / 进服超时（连接基础安全，不受功能开关影响）----
    later(config.reconnect.loginTimeoutMs, () => {
      if (!loggedIn && !settled) finish('timeout', '登录超时')
    })
    later(config.reconnect.spawnTimeoutMs, () => {
      if (!spawned && !settled) finish('timeout', '进入服务器超时')
    })

    if (simulateDropMs > 0) {
      bot.once('spawn', () => {
        later(simulateDropMs, () => {
          if (settled) return
          logger.warn(`[自测] 按 --simulate-drop=${simulateDropMs / 1000}s 强制断开连接，验证重连`)
          finish('simulated', '自测强制断开')
        })
      })
    }

    if (deadline > 0) {
      later(Math.max(0, deadline - Date.now()), () => finish('deadline', '达到指定运行时长'))
    }
  })
}

/** 关闭并释放一个（可能已结束的）bot，避免残留 socket 和定时器。 */
function disposeBot (bot) {
  if (!bot) return
  try {
    if (bot._client && bot._client.state !== 'closed') bot._client.end('dispose')
  } catch { /* 已关闭 */ }
  try {
    if (bot._client && bot._client.socket) bot._client.socket.destroy()
  } catch { /* 已关闭 */ }
}

module.exports = { buildBotOptions, createMicrosoftSessionAuth, connectOnce, disposeBot, buildDeathAlert }
