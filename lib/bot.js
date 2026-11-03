'use strict'

// 单次连接的生命周期管理。
//
// 关键点：
//   1. 26.3 服务端要求每个“移动包”之后跟一个 tick_end（见 mineflayer issue #4189），
//      否则第二个位置包就会被踢（multiplayer.disconnect.invalid_player_movement）。
//      这里在协议层补发 tick_end，保证连接长期稳定。
//   2. 关闭物理模拟（physicsEnabled=false），角色不会被本地计算出的重力带着走，
//      不会在末地掉进虚空，也不会因为移动消耗饱食度。
//   3. 连接看门狗：登录超时 / 进服超时 / 长时间收不到任何数据包 都会主动断开重连。

const mineflayer = require('mineflayer')
const { createFoodMonitor } = require('./food')

const MOVEMENT_PACKETS = new Set(['position', 'position_look', 'look', 'flying'])

function installTickEndFix (bot, logger) {
  const client = bot._client
  const origWrite = client.write.bind(client)
  let supported = true
  client.write = function (name, packet) {
    const result = origWrite(name, packet)
    if (supported && MOVEMENT_PACKETS.has(name)) {
      try {
        origWrite('tick_end', {})
      } catch (err) {
        supported = false
        logger.warn(`当前协议不支持 tick_end，已关闭该兼容修复：${err.message}`)
      }
    }
    return result
  }
}

function installMovementBlocker (bot) {
  const client = bot._client
  const origWrite = client.write.bind(client)
  client.write = function (name, packet) {
    if (MOVEMENT_PACKETS.has(name)) return undefined
    return origWrite(name, packet)
  }
}

function describeReason (reason) {
  if (reason == null) return ''
  if (typeof reason === 'string') return reason
  try {
    const text = JSON.stringify(reason)
    return text === '{}' ? String(reason) : text
  } catch {
    return String(reason)
  }
}

const AUTH_KICK_PATTERN = /(invalid|expired|bad|unknown)[ _-]?(session|token)|failed to verify username|invalid token|会话失效|登录失败|验证失败|令牌失效/i
const DUPLICATE_KICK_PATTERN = /already (logged|connected)|duplicate_login|you are already|重复登录|已经在线|已在线/i
const MOVEMENT_KICK_PATTERN = /invalid_player_movement|invalid move player|moved_too_quickly|moved too quickly|ignored movement/i
const DENIED_KICK_PATTERN = /whitelist|banned|not allowed|拒绝|封禁/i

/** 根据踢出原因判断失败类型，决定是否需要刷新令牌或屏蔽移动包。 */
function classifyKickReason (text) {
  const value = String(text || '')
  if (MOVEMENT_KICK_PATTERN.test(value)) return 'movement'
  if (AUTH_KICK_PATTERN.test(value)) return 'auth'
  if (DUPLICATE_KICK_PATTERN.test(value)) return 'duplicate'
  if (DENIED_KICK_PATTERN.test(value)) return 'denied'
  return 'other'
}

function formatPosition (position) {
  if (!position) return '(未知)'
  const round = (n) => (typeof n === 'number' ? n.toFixed(1) : '?')
  return `${round(position.x)}, ${round(position.y)}, ${round(position.z)}`
}

/**
 * 建立一次连接，直到连接结束为止。
 * @returns {Promise<{kind:string, detail:string, kickText:string, lastError:string,
 *                    spawned:boolean, uptimeMs:number, bot:object|null}>}
 */
function connectOnce (session, config, logger, options = {}) {
  const { simulateDropMs = 0, blockMovement = false, deadline = 0, onBot = null } = options
  const startedAt = Date.now()

  return new Promise((resolve) => {
    let bot
    try {
      bot = mineflayer.createBot({
        host: config.server.host,
        port: config.server.port,
        username: session.selectedProfile.name,
        version: config.server.version,
        auth: 'mojang',
        authServer: config.auth.authServer,
        sessionServer: config.auth.sessionServer,
        session: {
          clientToken: session.clientToken,
          accessToken: session.accessToken,
          selectedProfile: session.selectedProfile
        },
        skipValidation: false,
        hideErrors: true,
        physicsEnabled: false,
        // 不要把 minecraft-protocol 的 launcher_accounts.json 写到工作目录
        profilesFolder: false
      })
    } catch (err) {
      resolve({ kind: 'create-error', detail: err.message, kickText: '', lastError: err.message, spawned: false, reachedLogin: false, uptimeMs: 0, bot: null })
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
    let lowHealthWarned = false
    const timers = new Set()
    let foodMonitor = null
    let heartbeatTimer = null
    let watchdogTimer = null

    // 把 bot 交给上层，保证收到停止信号时能立刻把它关掉
    if (typeof onBot === 'function') {
      try { onBot(bot) } catch { /* 忽略上层回调异常 */ }
    }

    if (blockMovement) {
      logger.warn('本次连接屏蔽所有移动包（position / look / flying），角色完全静止')
      installMovementBlocker(bot)
    } else {
      installTickEndFix(bot, logger)
    }

    const later = (ms, fn) => {
      const timer = setTimeout(() => { timers.delete(timer); fn() }, ms)
      timers.add(timer)
      return timer
    }

    const clearTimers = () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      if (foodMonitor) foodMonitor.stop()
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      if (watchdogTimer) clearInterval(watchdogTimer)
      foodMonitor = heartbeatTimer = watchdogTimer = null
    }

    const finish = (kind, detail) => {
      if (settled) return
      settled = true
      clearTimers()
      const uptimeMs = Date.now() - startedAt
      const suffix = detail ? `：${detail}` : ''
      logger.info(`连接结束（${kind}${suffix}，本次在线 ${(uptimeMs / 1000).toFixed(1)}s，进程内存 ${Math.round(process.memoryUsage().rss / 1048576)}MB）`)
      try {
        if (bot._client && bot._client.state !== 'closed') bot._client.end('afk-close')
      } catch { /* 已断开 */ }
      resolve({ kind, detail: detail || '', kickText, lastError, spawned, reachedLogin, uptimeMs, bot })
    }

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
      // 生命/饱食度是 spawn 之后单独同步的，稍等再打印，避免出现 undefined
      later(1000, logSpawned)
      startFoodMonitor()
      startHeartbeat()
    })

    bot.on('health', () => {
      if (!spawned) return
      logSpawned()
      logger.debug(`生命/饱食度更新：生命 ${bot.health}，饱食度 ${bot.food}，饱和 ${bot.foodSaturation}`)
      // 掉血说明有人在末地打你，提醒一次，方便上线处理
      if (bot.health <= 10 && !lowHealthWarned) {
        lowHealthWarned = true
        logger.warn(`生命值偏低（${bot.health}），角色可能正在被攻击`)
      }
      if (bot.health > 14) lowHealthWarned = false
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

    bot.on('death', () => {
      logger.warn('角色死亡，1.5s 后自动重生（保持在线）')
      later(1500, () => {
        if (settled) return
        try {
          bot.respawn()
        } catch (err) {
          logger.warn(`重生失败：${err.message}`)
        }
      })
    })

    if (config.log.chat) {
      bot.on('message', (jsonMsg) => {
        let text = ''
        try { text = jsonMsg.toString().trim() } catch { return }
        if (text) logger.info(`[聊天/系统] ${text}`)
      })
    }

    bot.on('playerJoined', (player) => logger.debug(`玩家上线：${player.username}`))
    bot.on('playerLeft', (player) => logger.debug(`玩家下线：${player.username}`))

    // 任何入站数据都算“活着”，用于判断连接是否假死
    bot._client.on('packet', () => { lastPacketAt = Date.now() })

    // ---- 看门狗 & 超时 ----
    watchdogTimer = setInterval(() => {
      if (settled) return
      const idleMs = Date.now() - lastPacketAt
      if (idleMs > config.reconnect.idleWatchdogMs) {
        finish('idle-timeout', `${Math.round(idleMs / 1000)}s 未收到任何数据包`)
      }
    }, 10000)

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

    function startFoodMonitor () {
      foodMonitor = createFoodMonitor(bot, config, logger, {
        isActive: () => !settled && spawned
      })
      // 进服后立刻检查一次，不必等第一个周期
      later(1000, foodMonitor.check)
    }

    function startHeartbeat () {
      heartbeatTimer = setInterval(() => {
        if (settled) return
        logger.info(`在线状态：生命 ${bot.health}，饱食度 ${bot.food}，位置 (${formatPosition(bot.entity && bot.entity.position)})，` +
          `本次连接 ${Math.round((Date.now() - startedAt) / 1000)}s，进程内存 ${Math.round(process.memoryUsage().rss / 1048576)}MB`)
      }, 5 * 60 * 1000)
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

/** 指数退避，带 ±20% 抖动，避免服务器重启时所有客户端同时重连。 */
function backoffDelay (config, attempt) {
  const base = config.minDelayMs
  const max = config.maxDelayMs
  const exponent = Math.max(0, Math.min(attempt - 1, 10))
  const raw = Math.min(max, base * 2 ** exponent)
  const jitter = 0.8 + Math.random() * 0.4
  return Math.round(Math.min(max, Math.max(base, raw * jitter)))
}

module.exports = {
  MOVEMENT_PACKETS,
  connectOnce,
  disposeBot,
  classifyKickReason,
  backoffDelay,
  describeReason,
  formatPosition,
  installTickEndFix
}
