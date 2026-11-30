'use strict'

// 主循环：登录 → 连接 → 判定结果 → 按策略重连。
//
// 这里只做编排，不包含任何具体功能：
//   * 认证交给 lib/auth（按 auth.mode 选择 provider）；
//   * 单次连接与功能模块交给 lib/connection + lib/features；
//   * 重连策略交给 features.autoReconnect；
//   * 告警与离线判断交给 lib/alerts；
//   * 关闭自动重连后，连接断开即退出。

const path = require('path')
const { createAuthProvider, getAuthMode } = require('./auth')
const { connectOnce, disposeBot } = require('./connection')
const { classifyKickReason, isAuthServerDown } = require('./kick')
const { connectionFeatures, enabledFeatureNames, getFeature, listFeatures } = require('./features')
const { acquireLock, releaseLock } = require('./lock')
const { sleepInterruptible } = require('./util/async')
const { ConsoleUI, isInteractiveTTY } = require('./console')
const { createConsoleCommands } = require('./console-commands')
const { createAlertService } = require('./alerts')
const { createOfflineMonitor } = require('./alerts/offline-monitor')
const { formatTime } = require('./logger')
const { formatDuration, formatPosition } = require('./util/format')

const AUTH_ERROR_PATTERN = /invalid token|invalid session|failed to verify/i

function scopeLabel (scope) {
  return scope === 'session' ? '会话级' : '连接级'
}

function logStartup (config, logger) {
  const authMode = getAuthMode(config.auth.mode)
  logger.info('==========================================================')
  logger.info('  mc-bot —— Minecraft 基地自动化机器人')
  const authLabel = authMode ? authMode.label : config.auth.mode
  logger.info(`  配置目录：${config.dir}`)
  logger.info(`  账号：${config.auth.username || '(未填写)'}    服务器：${config.server.host}:${config.server.port} (${config.server.version})`)
  logger.info(`  登录方式：${authLabel} (auth.mode=${config.auth.mode})`)
  logger.info(`  已启用模块：${enabledFeatureNames(config).join(', ') || '(无)'}`)
  if (config.features.movementGuard.enabled) {
    logger.info(`  移动包守卫：mode=${config.features.movementGuard.mode}`)
  }
  logger.info('==========================================================')
  for (const warning of config.warnings || []) {
    logger.warn(warning)
  }
  const disabled = listFeatures()
    .filter((feature) => {
      const featureConfig = config.features[feature.name]
      return !(featureConfig && featureConfig.enabled)
    })
    .map((feature) => `${feature.name}(${scopeLabel(feature.scope)})`)
  if (disabled.length) logger.debug(`已关闭模块：${disabled.join(', ')}`)
}

/**
 * 运行主循环。
 * @param {{config:object, args:object, logger:object, root:string}} options
 * @returns {Promise<number>} 退出码
 */
async function run ({ config, args, logger, root }) {
  const lockFile = path.join(root, 'data', 'instance.lock')
  if (!acquireLock(lockFile, logger)) return 1
  const release = () => releaseLock(lockFile)

  const auth = createAuthProvider(config, logger, path.join(root, 'data', 'session.json'))
  const reconnect = getFeature('autoReconnect').createController({
    config,
    featureConfig: config.features.autoReconnect,
    logger
  })
  const features = connectionFeatures(config)
  const alerts = createAlertService({ config, logger })

  let stopping = false
  let currentBot = null
  let currentSession = null
  let connectionStartedAt = 0
  let forceAuthRefresh = false
  let skipCachedToken = false
  let blockMovement = Boolean(args.blockMovement)
  let authFailures = 0
  let exitCode = 0
  let manualReconnect = false
  let ui = null
  let offlineWatch = null
  let offlineTimer = null
  let heartbeatTimer = null
  let lastDisconnect = null
  let fatalExiting = false
  let shutdownNotified = false

  const offlineDetails = (state) => {
    const info = state.info || {}
    const lines = [
      `开始时间：${formatTime(new Date(state.since))}`,
      `已离线：${formatDuration(state.elapsedMs)}`,
      `当前状态：${state.online ? '短暂连上，但尚未稳定' : '未连接'}`
    ]
    if (info.kind) lines.push(`最近一次断开：${info.kind}${info.detail ? `（${info.detail}）` : ''}`)
    if (info.kickText) lines.push(`踢出原因：${info.kickText}`)
    if (info.lastError) lines.push(`最后错误：${info.lastError}`)
    lines.push(`连续重连次数：${reconnect.attempt}`)
    if (state.count > 1) lines.push(`这是第 ${state.count} 次提醒；恢复后会自动发送恢复通知。`)
    return lines
  }

  offlineWatch = createOfflineMonitor({
    offlineAlertMs: config.alert.offlineAlertMs,
    repeatMs: config.alert.offlineRepeatMs,
    stableMs: config.reconnect.stableResetMs,
    onOffline: (state) => {
      const minutes = Math.max(1, Math.round(state.elapsedMs / 60000))
      alerts.notify('bot-offline', {
        level: 'error',
        title: state.count > 1
          ? `机器人仍未恢复在线（已离线 ${minutes} 分钟）`
          : `机器人离线超过 ${minutes} 分钟`,
        message: '机器人连续离线，或连接一直无法稳定，可能无法继续执行任务。',
        details: offlineDetails(state),
        dedupeKey: 'bot-offline'
      })
    },
    onRecovered: (state) => {
      const info = state.info || {}
      alerts.notify('bot-recovered', {
        level: 'info',
        title: `机器人已恢复在线（此前离线 ${formatDuration(state.downtimeMs)}）`,
        message: '连接已持续稳定在线，之前的离线告警解除。',
        details: [
          `恢复时间：${formatTime(new Date())}`,
          `本次离线：${formatDuration(state.downtimeMs)}`,
          info.at ? `离线开始：${formatTime(new Date(info.at))}` : '',
          info.kind ? `最近一次断开：${info.kind}${info.detail ? `（${info.detail}）` : ''}` : ''
        ].filter(Boolean),
        dedupeKey: 'bot-recovered'
      })
    }
  })

  const buildAlertContext = () => {
    const bot = currentBot
    const offline = offlineWatch ? offlineWatch.status() : null
    const sessionName = currentSession && (currentSession.selectedProfile
      ? currentSession.selectedProfile.name
      : currentSession.username)
    return {
      account: sessionName || config.auth.username,
      server: `${config.server.host}:${config.server.port}`,
      configDir: config.dir,
      online: Boolean(offline && offline.online),
      stable: Boolean(offline && offline.stable),
      connectionUptimeMs: connectionStartedAt ? Date.now() - connectionStartedAt : 0,
      position: bot && bot.entity ? formatPosition(bot.entity.position) : '',
      health: bot ? bot.health : null,
      food: bot ? bot.food : null,
      dimension: bot && bot.game ? bot.game.dimension : '',
      reconnectAttempt: reconnect.attempt,
      enabledFeatures: enabledFeatureNames(config),
      offline,
      lastDisconnect
    }
  }
  alerts.setContextProvider(buildAlertContext)

  if (alerts.enabled) {
    logger.setAlertSink((record) => alerts.onLog(record), { minLevel: config.alert.minLevel })

    // 即使关闭了离线告警，也运行 tick 来维护“稳定在线”状态（心跳报告会用到）
    offlineTimer = setInterval(() => {
      if (!stopping) offlineWatch.tick()
    }, 30000)
    if (typeof offlineTimer.unref === 'function') offlineTimer.unref()

    if (config.alert.heartbeatHours > 0) {
      const periodMs = config.alert.heartbeatHours * 3600000
      const tickMs = Math.max(1000, Math.min(300000, periodMs / 4))
      let lastHeartbeatAt = Date.now()
      heartbeatTimer = setInterval(() => {
        if (stopping) return
        const at = Date.now()
        if (at - lastHeartbeatAt < periodMs) return
        lastHeartbeatAt = at
        const offline = offlineWatch.status()
        alerts.notify('heartbeat', {
          level: 'info',
          title: '机器人定时状态报告',
          message: '这是一封按 alert.heartbeatHours 定时发送的状态报告。',
          details: [
            `在线状态：${offline.stable ? '稳定在线' : offline.online ? '在线但尚未稳定' : '离线/重连中'}`,
            `已连续离线：${offline.stable ? '0s' : formatDuration(offline.elapsedMs)}`
          ],
          dedupeKey: 'heartbeat'
        })
      }, tickMs)
      if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref()
    }
  }

  const notifyShutdown = (reason) => {
    if (!alerts.enabled || !config.alert.shutdownNotify || shutdownNotified) return
    shutdownNotified = true
    const offline = offlineWatch ? offlineWatch.status() : null
    alerts.notify('bot-stop', {
      level: 'info',
      title: '机器人进程正在退出',
      message: '进程即将结束，不再接收游戏事件。',
      details: [
        `原因：${reason}`,
        `在线状态：${offline && offline.stable ? '稳定在线' : offline && offline.online ? '在线但尚未稳定' : '离线'}`
      ],
      dedupeKey: 'bot-stop'
    })
  }

  const closeConsole = () => {
    if (!ui) return
    logger.clearConsoleSink()
    const instance = ui
    ui = null
    try { instance.stop() } catch { /* 终端已关闭 */ }
  }

  const requestStop = (reason) => {
    if (stopping) return
    stopping = true
    if (offlineTimer) { clearInterval(offlineTimer); offlineTimer = null }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
    if (offlineWatch) {
      offlineWatch.markOffline({ kind: 'exit', detail: '进程退出' })
      offlineWatch.stop()
    }

    notifyShutdown(`收到退出请求：${reason}`)
    logger.warn(`准备退出（${reason}）...`, { silent: true })
    if (currentBot) {
      try { currentBot.quit('bye') } catch { /* 已断开 */ }
    }
    // 兜底：8 秒内还没退出就强制结束，避免卡在某个 await 上
    setTimeout(() => {
      logger.warn('退出超时，强制结束进程。', { silent: true })
      Promise.resolve(alerts.flush(2000)).catch(() => {}).finally(() => {
        closeConsole()
        release()
        process.exit(0)
      })
    }, 8000).unref()
  }

  const requestReconnect = ({ refreshAuth = false } = {}) => {
    if (stopping) return false
    manualReconnect = true
    if (refreshAuth) forceAuthRefresh = true
    if (currentBot) {
      logger.info(refreshAuth ? '收到重新登录请求，正在断开当前连接...' : '收到重连请求，正在断开当前连接...')
      try { currentBot.quit('console-reconnect') } catch { /* 已断开 */ }
    } else {
      logger.info(refreshAuth
        ? '收到重新登录请求；当前没有活动连接，下一次重试会立即开始。'
        : '收到重连请求；当前没有活动连接，下一次重试会立即开始。')
    }
    return true
  }

  const runtime = {
    getBot: () => currentBot,
    getSession: () => currentSession,
    getConnectionStartedAt: () => connectionStartedAt,
    getAlerts: () => alerts,
    getOfflineStatus: () => (offlineWatch ? offlineWatch.status() : null),
    sendTestAlert: () => alerts.sendTest(),
    requestStop,
    requestReconnect
  }

  // 交互控制台只在真实终端启用；后台脚本/管道/systemd 自动退回普通日志。
  if (!args.noConsole && isInteractiveTTY()) {
    try {
      ui = new ConsoleUI({
        historyFile: path.join(root, 'data', 'console_history'),
        onExit: () => requestStop('控制台 Ctrl+C'),
        onDetach: () => {
          logger.clearConsoleSink()
          ui = null
        }
      })
      const commands = createConsoleCommands({ config, logger, ui, runtime })
      ui.setCommandHandler((line) => commands.execute(line))
      ui.setCommandNames(commands.names)
      ui.start()
      logger.setConsoleSink((level, line) => ui.writeLog(level, line))
    } catch (err) {
      logger.clearConsoleSink()
      if (ui) {
        try { ui.stop() } catch { /* 忽略 */ }
        ui = null
      }
      logger.warn(`交互控制台启动失败，改为普通日志输出：${err.message}`)
    }
  }

  const onProcessExit = () => closeConsole()
  process.on('exit', onProcessExit)

  process.on('SIGINT', () => requestStop('SIGINT'))
  process.on('SIGTERM', () => requestStop('SIGTERM'))

  let crashTimes = []
  const onFatal = (label, err) => {
    logger.error(`${label}：${err && err.stack ? err.stack : err}`, { event: 'process-error' })
    crashTimes.push(Date.now())
    crashTimes = crashTimes.filter((t) => Date.now() - t < 60000)
    if (crashTimes.length >= 3 && !fatalExiting) {
      fatalExiting = true
      logger.error('1 分钟内连续发生 3 次未捕获异常，退出进程以便外部守护重启。', { event: 'process-error' })
      if (offlineTimer) { clearInterval(offlineTimer); offlineTimer = null }
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
      if (offlineWatch) offlineWatch.stop()
      logger.clearAlertSink()

      let exited = false
      const exitNow = () => {
        if (exited) return
        exited = true
        closeConsole()
        release()
        process.exit(1)
      }
      const hardTimeout = setTimeout(exitNow, 6000)
      if (typeof hardTimeout.unref === 'function') hardTimeout.unref()
      Promise.resolve(alerts.flush(5000)).catch(() => {}).finally(() => {
        clearTimeout(hardTimeout)
        exitNow()
      })
    }
  }
  process.on('uncaughtException', (err) => onFatal('未捕获异常', err))
  process.on('unhandledRejection', (reason) => onFatal('未处理的 Promise 拒绝', reason))

  logStartup(config, logger)
  if (alerts.enabled && config.alert.startupNotify) {
    alerts.notify('bot-start', {
      level: 'info',
      title: '机器人进程已启动',
      message: 'mc-bot 已启动，之后的异常会通过邮件通知。',
      details: [
        `配置目录：${config.dir}`,
        `账号 / 服务器：${config.auth.username || '(未填写)'} @ ${config.server.host}:${config.server.port}`,
        `已启用模块：${enabledFeatureNames(config).join(', ') || '(无)'}`,
        `Node.js：${process.version}`,
        `启动时间：${formatTime(new Date())}`
      ],
      dedupeKey: 'bot-start'
    })
  }

  // --once 用于验证配置：最多跑 20 秒就退出，不会一直挂着。
  // 首次微软授权可能超过 20 秒（设备码登录），成功拿到会话后再给一次 20 秒连接窗口。
  let deadline = args.durationMs > 0
    ? Date.now() + args.durationMs
    : (args.once ? Date.now() + 20000 : 0)

  try {
    while (!stopping) {
      if (deadline && Date.now() >= deadline) {
        logger.info('已到达指定运行时长，退出。')
        break
      }

      // ---- 1. 获取可用会话 ----
      let session
      try {
        session = await auth.ensureSession({ forceRefresh: forceAuthRefresh, skipCache: skipCachedToken })
        authFailures = 0
      } catch (err) {
        authFailures++
        const kind = err && err.kind ? err.kind : 'unknown'
        lastDisconnect = {
          at: Date.now(),
          kind: 'auth-failure',
          detail: err.message,
          lastError: err.message,
          spawned: false,
          uptimeMs: 0,
          classification: 'auth'
        }
        if (offlineWatch) offlineWatch.markOffline(lastDisconnect)
        logger.error(`获取登录令牌失败（${kind}）：${err.message}`)
        if (!reconnect.enabled) {
          logger.error('自动重连已关闭（features.autoReconnect.enabled=false），认证失败后退出。')
          exitCode = 1
          break
        }
        let waitMs
        if (kind === 'invalid_credentials' || kind === 'rate_limited') {
          waitMs = config.reconnect.authRetryDelayMs
        } else if (kind === 'config') {
          waitMs = config.reconnect.maxDelayMs
        } else {
          waitMs = Math.min(config.reconnect.maxDelayMs, 15000 * 2 ** Math.min(authFailures - 1, 4))
        }
        logger.warn(`${Math.round(waitMs / 1000)}s 后重试登录...`)
        const slept = await sleepInterruptible(waitMs, () => stopping || manualReconnect)
        if (!slept) {
          if (stopping) break
          if (manualReconnect) {
            manualReconnect = false
            logger.info('控制台请求立即重试登录，已跳过等待。')
            continue
          }
        }
        continue
      }
      currentSession = session
      forceAuthRefresh = false
      logger.debug(`本次会话来源：${session.source}`)
      if (manualReconnect) {
        manualReconnect = false
        logger.info('已拿到新会话，立即继续连接。')
      }
      if (args.once) {
        // 授权/设备码可能占用原定窗口，拿到会话后统一给满 20 秒连接时间
        deadline = Date.now() + 20000
      }

      // ---- 2. 连接并保持（功能模块随连接创建）----
      let result
      try {
        result = await connectOnce(session, config, logger, {
          features,
          simulateDropMs: args.simulateDropMs,
          blockMovement,
          deadline,
          onBot: (bot) => {
            currentBot = bot
            connectionStartedAt = Date.now()
            if (manualReconnect) {
              manualReconnect = false
              logger.debug('连接已建立，清除之前无活动连接时的重连标记')
            }
          },
          onSpawn: (bot) => {
            if (!offlineWatch) return
            offlineWatch.markOnline({
              position: bot.entity ? formatPosition(bot.entity.position) : '',
              health: bot.health,
              food: bot.food
            })
          },
          alerts
        })
      } catch (err) {
        logger.error(`连接过程出现未预期异常：${err.stack || err.message}`)
        result = {
          kind: 'exception',
          detail: err.message,
          kickText: '',
          lastError: err.message,
          spawned: false,
          reachedLogin: false,
          uptimeMs: 0,
          bot: null
        }
      }

      currentBot = result.bot
      disposeBot(result.bot)
      currentBot = null
      connectionStartedAt = 0

      if (stopping) break

      // ---- 3. 结果分类：决定是否刷新令牌 / 屏蔽移动包 ----
      const classification = result.kind === 'kicked'
        ? classifyKickReason(result.kickText)
        : 'other'

      lastDisconnect = {
        at: Date.now(),
        kind: result.kind,
        detail: result.detail,
        kickText: result.kickText,
        lastError: result.lastError,
        spawned: result.spawned,
        uptimeMs: result.uptimeMs,
        classification
      }
      if (offlineWatch) offlineWatch.markOffline(lastDisconnect)

      if (classification === 'auth' || AUTH_ERROR_PATTERN.test(result.lastError || '')) {
        logger.warn('判定为会话/令牌问题，下次连接前会刷新令牌')
        forceAuthRefresh = true
      }
      if (classification === 'movement') {
        if (config.features.movementGuard.enabled) {
          logger.warn('判定为移动包相关踢出，后续连接将屏蔽所有移动包')
          blockMovement = true
        } else {
          logger.warn('判定为移动包相关踢出，但 features.movementGuard 已关闭，无法自动屏蔽移动包')
        }
      }
      if (classification === 'denied') {
        logger.error('服务器拒绝登录（可能被封禁或不在白名单），仍会继续按策略重试')
      }
      const authServerDown = isAuthServerDown(result.kickText)
      if (authServerDown) {
        logger.warn('服务端暂时连不上认证服务器（不是账号问题），至少等待 15 秒再试')
      }

      // 该服令牌“进服即作废”：进过服就不要再浪费两次请求去校验/刷新旧令牌
      skipCachedToken = result.spawned === true || result.reachedLogin === true

      if (args.once) {
        logger.info(`--once 模式：本次连接结果 kind=${result.kind}，退出。`)
        break
      }
      if (deadline && Date.now() >= deadline) {
        logger.info('已到达指定运行时长，退出。')
        break
      }

      if (manualReconnect) {
        manualReconnect = false
        logger.info('控制台请求立即重连，跳过退避等待。')
        continue
      }

      // ---- 4. 重连决策（策略在 features.autoReconnect 里）----
      const decision = reconnect.onResult(result, { classification, deadline })
      if (decision.stop) {
        logger.info('自动重连已关闭（features.autoReconnect.enabled=false），连接结束后退出。')
        break
      }
      logger.info(`${(decision.delayMs / 1000).toFixed(1)}s 后重新连接（连续第 ${decision.attempt} 次）`)
      const slept = await sleepInterruptible(decision.delayMs, () => stopping || manualReconnect)
      if (!slept) {
        if (stopping) break
        if (manualReconnect) {
          manualReconnect = false
          logger.info('控制台请求立即重连，已跳过退避等待。')
          continue
        }
      }
    }
  } finally {
    if (currentBot) {
      try { currentBot.quit('bye') } catch { /* 已断开 */ }
      disposeBot(currentBot)
    }
    if (offlineTimer) { clearInterval(offlineTimer); offlineTimer = null }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
    if (offlineWatch) {
      offlineWatch.markOffline({ kind: 'exit', detail: '进程结束' })
      offlineWatch.stop()
    }
    if (!fatalExiting) notifyShutdown(exitCode ? `进程结束（退出码 ${exitCode}）` : '进程正常结束')
    process.removeListener('exit', onProcessExit)
    closeConsole()
    logger.clearAlertSink()
    try {
      await alerts.close(5000)
    } catch { /* 告警关闭失败不能影响退出和锁释放 */ }
    release()
  }

  logger.info('进程已退出。')
  return exitCode
}

module.exports = { run }
