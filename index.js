'use strict'

// ============================================================
// 末地挂机守护进程（Mineflayer + 外置登录 / Yggdrasil）
//
//   * 目标只有一个：让账号一直在线，不掉线、不饿死。
//   * 角色原地不动（关闭物理模拟、不发移动包），不会掉虚空、不消耗饱食度。
//   * 饱食度低于阈值时自动吃背包里的食物。
//   * 掉线自动重连（指数退避），令牌失效自动刷新，刷新失败自动用密码重新登录。
//
//   用法：
//     node index.js                正常挂机
//     node index.js --verbose      输出调试日志
//     node index.js --once         只连一次，用于验证配置
//     node index.js --duration=60  运行 60 秒后退出（测试用）
//     node index.js --simulate-drop=15  进服 15 秒后强制断线，验证自动重连
//     node index.js --block-movement    屏蔽所有移动包（兼容性兜底开关）
//     node index.js --version=26.1      临时覆盖协议版本
// ============================================================

const fs = require('fs')
const path = require('path')

const { Logger } = require('./lib/logger')
const { YggdrasilAuth, AuthError, maskToken } = require('./lib/auth')
const { connectOnce, disposeBot, classifyKickReason, backoffDelay } = require('./lib/bot')

const ROOT = __dirname

const DEFAULTS = {
  server: { host: 'mc.ws01.ltd', port: 25565, version: '1.21.4' },
  auth: { authServer: '', sessionServer: '', username: '', password: '' },
  afk: { eatThreshold: 16, checkIntervalMs: 30000, eatTimeoutMs: 12000 },
  reconnect: {
    minDelayMs: 2000,
    maxDelayMs: 120000,
    authRetryDelayMs: 300000,
    stableResetMs: 120000,
    loginTimeoutMs: 60000,
    spawnTimeoutMs: 90000,
    idleWatchdogMs: 120000,
    duplicateLoginDelayMs: 30000,
    minAuthIntervalMs: 10000
  },
  log: { dir: 'logs', file: 'afk.log', maxBytes: 10 * 1024 * 1024, maxFiles: 5, chat: true }
}

/** 标记为“用户能看懂的配置/参数错误”，只打印消息、不打印堆栈。 */
function userError (message) {
  const err = new Error(message)
  err.userFacing = true
  return err
}

function mergeDefaults (value, defaults) {
  const out = Object.assign({}, defaults, value || {})
  for (const key of Object.keys(defaults)) {
    if (defaults[key] && typeof defaults[key] === 'object' && !Array.isArray(defaults[key]) &&
        value && typeof value[key] === 'object' && value[key] !== null) {
      out[key] = mergeDefaults(value[key], defaults[key])
    }
  }
  return out
}

function loadConfig (file) {
  const configPath = file ? path.resolve(file) : path.join(ROOT, 'config.json')
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch (err) {
    throw userError(`读取配置文件失败 (${configPath}): ${err.message}`)
  }
  const config = mergeDefaults(raw, DEFAULTS)
  const problems = []
  if (!config.server.host) problems.push('server.host 不能为空')
  if (!Number.isInteger(config.server.port)) problems.push('server.port 必须是整数')
  if (!config.server.version) problems.push('server.version 不能为空')
  if (!config.auth.authServer) problems.push('auth.authServer 不能为空')
  if (!config.auth.sessionServer) problems.push('auth.sessionServer 不能为空')
  if (!config.auth.username) problems.push('auth.username 不能为空')
  if (!config.auth.password) problems.push('auth.password 不能为空')
  if (config.afk.eatThreshold < 1 || config.afk.eatThreshold > 20) problems.push('afk.eatThreshold 应在 1-20 之间')
  if (problems.length) throw userError('配置有误:\n  - ' + problems.join('\n  - '))
  return config
}

function parseSeconds (value, flag) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) throw userError(`${flag} 需要一个正数（秒），收到: ${value}`)
  return Math.round(number * 1000)
}

function parseArgs (argv) {
  const args = {
    verbose: false,
    once: false,
    blockMovement: false,
    durationMs: 0,
    simulateDropMs: 0,
    version: null,
    config: null,
    help: false
  }
  for (const arg of argv.slice(2)) {
    if (arg === '-v' || arg === '--verbose') args.verbose = true
    else if (arg === '--once') args.once = true
    else if (arg.startsWith('--duration=')) args.durationMs = parseSeconds(arg.slice('--duration='.length), '--duration')
    else if (arg.startsWith('--simulate-drop=')) args.simulateDropMs = parseSeconds(arg.slice('--simulate-drop='.length), '--simulate-drop')
    else if (arg.startsWith('--version=')) args.version = arg.slice('--version='.length)
    else if (arg.startsWith('--config=')) args.config = arg.slice('--config='.length)
    else if (arg === '--block-movement') args.blockMovement = true
    else if (arg === '--help' || arg === '-h') args.help = true
    else throw userError(`未知参数: ${arg}（用 --help 查看用法）`)
  }
  return args
}

function printHelp () {
  console.log(`末地挂机守护进程

用法: node index.js [选项]

  -v, --verbose              输出调试日志
      --once                 只连接一次（约 20 秒）后退出（验证配置用）
      --duration=秒          运行指定秒数后退出（测试用）
      --simulate-drop=秒     进服后指定秒数强制断开，验证自动重连
      --block-movement       屏蔽所有移动包（兼容性兜底开关）
      --version=版本         临时覆盖协议版本，如 1.21.4 / 26.1
      --config=路径          使用指定的配置文件
  -h, --help                 显示本帮助
`)
}

function isProcessAlive (pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

function acquireLock (file, logger) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const fd = fs.openSync(file, 'wx')
    fs.writeSync(fd, String(process.pid))
    fs.closeSync(fd)
    return true
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
    let pid = 0
    try { pid = Number(fs.readFileSync(file, 'utf8').trim()) } catch { /* 忽略 */ }
    if (pid && pid !== process.pid && isProcessAlive(pid)) {
      logger.error(`已有挂机实例在运行（pid ${pid}），本次退出。若确认没有运行，删除 ${file} 后重试。`)
      return false
    }
    fs.writeFileSync(file, String(process.pid))
    return true
  }
}

function sleepInterruptible (ms, isStopping) {
  return new Promise((resolve) => {
    if (ms <= 0) return resolve(!isStopping())
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (isStopping()) { clearInterval(timer); resolve(false); return }
      if (Date.now() - startedAt >= ms) { clearInterval(timer); resolve(true) }
    }, Math.min(500, ms))
  })
}

async function main () {
  const args = parseArgs(process.argv)
  if (args.help) { printHelp(); return 0 }

  const config = loadConfig(args.config)
  if (args.version) config.server.version = args.version

  const logger = new Logger({
    dir: path.resolve(ROOT, config.log.dir),
    file: config.log.file,
    maxBytes: config.log.maxBytes,
    maxFiles: config.log.maxFiles,
    level: args.verbose ? 'debug' : 'info'
  })

  const lockFile = path.join(ROOT, 'data', 'instance.lock')
  if (!acquireLock(lockFile, logger)) return 1
  const releaseLock = () => { try { fs.unlinkSync(lockFile) } catch { /* 忽略 */ } }

  logger.info('==========================================================')
  logger.info('  末地挂机守护进程')
  logger.info(`  账号：${config.auth.username}    服务器：${config.server.host}:${config.server.port} (${config.server.version})`)
  logger.info(`  认证：${config.auth.authServer}`)
  logger.info(`  策略：原地不动，饱食度 <= ${config.afk.eatThreshold} 自动进食，掉线自动重连`)
  logger.info('==========================================================')

  const auth = new YggdrasilAuth(config, logger, path.join(ROOT, 'data', 'session.json'))

  let stopping = false
  let currentBot = null
  let forceAuthRefresh = false
  let attempt = 0
  let authFailures = 0
  let skipCachedToken = false
  let blockMovement = args.blockMovement

  const requestStop = (signal) => {
    if (stopping) return
    stopping = true
    logger.warn(`收到 ${signal} 信号，准备退出...`)
    if (currentBot) {
      try { currentBot.quit('bye') } catch { /* 已断开 */ }
    }
    // 兜底：8 秒内还没退出就强制结束，避免卡在某个 await 上
    setTimeout(() => {
      logger.warn('退出超时，强制结束进程。')
      releaseLock()
      process.exit(0)
    }, 8000).unref()
  }
  process.on('SIGINT', () => requestStop('SIGINT'))
  process.on('SIGTERM', () => requestStop('SIGTERM'))

  let crashTimes = []
  const onFatal = (label, err) => {
    logger.error(`${label}：${err && err.stack ? err.stack : err}`)
    crashTimes.push(Date.now())
    crashTimes = crashTimes.filter((t) => Date.now() - t < 60000)
    if (crashTimes.length >= 3) {
      logger.error('1 分钟内连续发生 3 次未捕获异常，退出进程以便外部守护重启。')
      releaseLock()
      process.exit(1)
    }
  }
  process.on('uncaughtException', (err) => onFatal('未捕获异常', err))
  process.on('unhandledRejection', (reason) => onFatal('未处理的 Promise 拒绝', reason))

  // --once 用于验证配置：最多跑 20 秒就退出，不会一直挂着
  const deadline = args.durationMs > 0
    ? Date.now() + args.durationMs
    : (args.once ? Date.now() + 20000 : 0)

  try {
    while (!stopping) {
      if (deadline && Date.now() >= deadline) {
        logger.info('已到达 --duration 指定的运行时长，退出。')
        break
      }

      // ---- 1. 获取可用令牌（缓存 -> 刷新 -> 密码登录）----
      let session
      try {
        session = await auth.ensureSession({ forceRefresh: forceAuthRefresh, skipCache: skipCachedToken })
        authFailures = 0
      } catch (err) {
        authFailures++
        const kind = err instanceof AuthError ? err.kind : 'unknown'
        logger.error(`获取登录令牌失败（${kind}）：${err.message}`)
        let waitMs
        if (kind === 'invalid_credentials' || kind === 'rate_limited') {
          waitMs = config.reconnect.authRetryDelayMs
        } else if (kind === 'config') {
          waitMs = config.reconnect.maxDelayMs
        } else {
          waitMs = Math.min(config.reconnect.maxDelayMs, 15000 * 2 ** Math.min(authFailures - 1, 4))
        }
        logger.warn(`${Math.round(waitMs / 1000)}s 后重试登录...`)
        if (!(await sleepInterruptible(waitMs, () => stopping))) break
        continue
      }
      forceAuthRefresh = false
      logger.debug(`本次会话来源：${session.source}，令牌 ${maskToken(session.accessToken)}`)

      // ---- 2. 连接并保持 ----
      let result
      try {
        result = await connectOnce(session, config, logger, {
          simulateDropMs: args.simulateDropMs,
          blockMovement,
          deadline,
          onBot: (bot) => { currentBot = bot }
        })
      } catch (err) {
        logger.error(`连接过程出现未预期异常：${err.stack || err.message}`)
        result = { kind: 'exception', detail: err.message, kickText: '', lastError: err.message, spawned: false, reachedLogin: false, uptimeMs: 0, bot: null }
      }

      currentBot = result.bot
      disposeBot(result.bot)
      currentBot = null

      if (stopping) break

      // ---- 3. 失败分类：决定是否刷新令牌 / 屏蔽移动包 ----
      let cls = 'other'
      if (result.kind === 'kicked') cls = classifyKickReason(result.kickText)
      if (cls === 'auth' || /invalid token|invalid session|failed to verify/i.test(result.lastError || '')) {
        logger.warn('判定为会话/令牌问题，下次连接前会刷新令牌')
        forceAuthRefresh = true
      }
      if (cls === 'movement') {
        logger.warn('判定为移动包相关踢出，后续连接将屏蔽所有移动包')
        blockMovement = true
      }
      if (cls === 'denied') {
        logger.error('服务器拒绝登录（可能被封禁或不在白名单），仍会继续按退避重试')
      }
      // 服务端连不上认证服务器时会踢 authservers_down。这时不能急着立刻重连，
      // 否则只会继续冲击认证服务，等久一点更稳。
      const authServerDown = /authservers_down|authentication servers/i.test(result.kickText || '')
      if (authServerDown) {
        logger.warn('服务端暂时连不上外置认证服务器（不是账号问题），15 秒后再试')
      }

      // 该服令牌“进服即作废”：进过服就不要再浪费两次请求去校验/刷新旧令牌
      skipCachedToken = result.spawned === true || result.reachedLogin === true

      if (result.spawned && result.uptimeMs >= config.reconnect.stableResetMs) attempt = 0
      if (args.once) {
        logger.info(`--once 模式：本次连接结果 kind=${result.kind}，退出。`)
        break
      }
      if (deadline && Date.now() >= deadline) {
        logger.info('已到达 --duration 指定的运行时长，退出。')
        break
      }

      // ---- 4. 退避重连 ----
      attempt++
      let delay = cls === 'duplicate'
        ? config.reconnect.duplicateLoginDelayMs
        : backoffDelay(config.reconnect, attempt)
      if (authServerDown) delay = Math.max(delay, 15000)
      if (deadline) delay = Math.min(delay, Math.max(0, deadline - Date.now()))
      logger.info(`${(delay / 1000).toFixed(1)}s 后重新连接（连续第 ${attempt} 次）`)
      if (!(await sleepInterruptible(delay, () => stopping))) break
    }
  } finally {
    if (currentBot) {
      try { currentBot.quit('bye') } catch { /* 已断开 */ }
      disposeBot(currentBot)
    }
    releaseLock()
  }

  logger.info('挂机进程已退出。')
  return 0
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
