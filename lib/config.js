'use strict'

// 配置加载与校验。
//
// 配置分六块：
//   server    服务器地址与协议
//   auth      登录方式（mode）与凭据
//   reconnect 重连/超时参数（自动重连是否开启在 features.autoReconnect.enabled）
//   features  各功能模块开关与参数（默认值来自模块自身的 defaults）
//   log       日志
//   alert     邮件告警（SMTP + 告警策略）
//
// 配置文件为 TOML（固定 <项目根>/data/config.toml，可用 --config 显式指定），
// 支持 # 注释。data/ 全部是运行时数据，整个目录不进 Git。
//
// 新增功能模块时不需要改这里：默认值与校验由 lib/features/index.js 汇总。

const fs = require('fs')
const path = require('path')
const toml = require('@iarna/toml')
const { featureDefaults, isKnownFeature, validateFeatures } = require('./features')
const { getAuthMode, supportedAuthModes } = require('./auth')

const ROOT = path.join(__dirname, '..')
const CONFIG_RELATIVE_PATH = path.join('data', 'config.toml')

const DEFAULTS = {
  server: { host: 'mc.ws01.ltd', port: 25565, version: '1.21.4' },
  auth: {
    mode: 'yggdrasil',
    authServer: '',
    sessionServer: '',
    username: '',
    password: ''
  },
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
  features: featureDefaults(),
  log: { dir: 'data/logs', file: 'afk.log', maxBytes: 10 * 1024 * 1024, maxFiles: 5 },
  alert: {
    enabled: false,
    minLevel: 'error',
    dedupeMs: 10 * 60 * 1000,
    maxPerHour: 12,
    includeRecentLogs: 40,
    startupNotify: false,
    shutdownNotify: false,
    offlineAlertMs: 10 * 60 * 1000,
    offlineRepeatMs: 24 * 60 * 60 * 1000,
    heartbeatHours: 0,
    email: {
      host: '',
      port: 465,
      secure: true,
      requireTLS: true,
      user: '',
      password: '',
      from: '',
      to: [],
      subjectPrefix: '[mc-bot]',
      timeoutMs: 20000,
      tlsRejectUnauthorized: true
    }
  }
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

/**
 * 解析配置文件位置：默认 <root>/data/config.toml。
 * @param {string} [file] 显式指定（--config），优先级最高
 * @param {string} [root] 项目根目录
 * @returns {string} 绝对路径
 */
function resolveConfigPath (file, root = ROOT) {
  if (file) return path.resolve(file)
  return path.join(root, CONFIG_RELATIVE_PATH)
}

function isPositiveNumber (value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function isNonNegativeNumber (value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/

function extractEmailAddress (value) {
  const text = String(value == null ? '' : value).trim()
  const match = text.match(/<([^>]+)>/)
  return match ? match[1].trim() : text
}

function isValidEmail (value) {
  return EMAIL_PATTERN.test(extractEmailAddress(value))
}

/** 把 TOML 里允许简写的字段整理成内部统一格式（to 支持字符串或数组）。 */
function normalizeAlert (config) {
  const alert = config && config.alert
  if (!alert || typeof alert !== 'object') return
  alert.minLevel = typeof alert.minLevel === 'string' ? alert.minLevel.toLowerCase() : alert.minLevel

  const email = alert.email
  if (!email || typeof email !== 'object') return
  email.host = typeof email.host === 'string' ? email.host.trim() : ''
  email.user = typeof email.user === 'string' ? email.user.trim() : ''
  email.from = typeof email.from === 'string' ? email.from.trim() : ''
  email.password = typeof email.password === 'string' ? email.password : ''
  email.subjectPrefix = typeof email.subjectPrefix === 'string' && email.subjectPrefix.trim()
    ? email.subjectPrefix.trim()
    : '[mc-bot]'

  if (typeof email.to === 'string') email.to = [email.to]
  if (!Array.isArray(email.to)) email.to = []
  email.to = email.to.map((value) => String(value == null ? '' : value).trim()).filter(Boolean)

  // from 留空时默认使用 SMTP 账号（QQ/163/Gmail 都要求发件人与登录账号一致）
  if (!email.from) email.from = email.user
}

function validateAlert (config, problems, warnings) {
  const alert = config.alert
  if (!alert || typeof alert !== 'object') {
    problems.push('alert 配置缺失（默认配置应已补齐）')
    return
  }
  if (typeof alert.enabled !== 'boolean') {
    problems.push('alert.enabled 必须是 true/false')
    return
  }
  if (!alert.enabled) return

  if (!['warn', 'error'].includes(alert.minLevel)) {
    problems.push(`alert.minLevel 必须是 warn / error 之一，收到 ${JSON.stringify(alert.minLevel)}`)
  }
  if (!isNonNegativeNumber(alert.dedupeMs)) problems.push('alert.dedupeMs 必须是 >= 0 的毫秒数')
  if (!Number.isInteger(alert.maxPerHour) || alert.maxPerHour < 0) {
    problems.push('alert.maxPerHour 必须是 >= 0 的整数（0 = 不限制）')
  }
  if (!Number.isInteger(alert.includeRecentLogs) || alert.includeRecentLogs < 0 || alert.includeRecentLogs > 200) {
    problems.push('alert.includeRecentLogs 必须是 0-200 的整数')
  }
  for (const key of ['startupNotify', 'shutdownNotify']) {
    if (typeof alert[key] !== 'boolean') problems.push(`alert.${key} 必须是 true/false`)
  }
  if (!isNonNegativeNumber(alert.offlineAlertMs)) problems.push('alert.offlineAlertMs 必须是 >= 0 的毫秒数（0 = 关闭）')
  if (!isNonNegativeNumber(alert.offlineRepeatMs)) problems.push('alert.offlineRepeatMs 必须是 >= 0 的毫秒数（0 = 只提醒一次）')
  if (!isNonNegativeNumber(alert.heartbeatHours)) problems.push('alert.heartbeatHours 必须是 >= 0 的小时数（0 = 关闭）')

  const email = alert.email
  if (!email || typeof email !== 'object') {
    problems.push('alert.email 配置缺失')
    return
  }
  if (!email.host) problems.push('alert.email.host 不能为空')
  if (!Number.isInteger(email.port) || email.port < 1 || email.port > 65535) {
    problems.push('alert.email.port 必须是 1-65535 的整数')
  }
  if (typeof email.secure !== 'boolean') problems.push('alert.email.secure 必须是 true/false（465 用 true，587 用 false）')
  if (typeof email.requireTLS !== 'boolean') problems.push('alert.email.requireTLS 必须是 true/false')
  if (typeof email.tlsRejectUnauthorized !== 'boolean') {
    problems.push('alert.email.tlsRejectUnauthorized 必须是 true/false')
  }
  if (email.password && !email.user) problems.push('alert.email.password 已填写，但 user 为空')
  if (email.user && !email.password) warnings.push('alert.email: 已填写 user 但 password 为空，多数 SMTP 服务会拒绝登录')

  if (!email.from) {
    problems.push('alert.email.from 不能为空（可留空，但 user 必须填写）')
  } else if (!isValidEmail(email.from)) {
    problems.push(`alert.email.from 不是有效邮箱：${email.from}`)
  }
  if (!Array.isArray(email.to) || email.to.length === 0) {
    problems.push('alert.email.to 至少填写一个收件人')
  } else {
    for (const address of email.to) {
      if (!isValidEmail(address)) problems.push(`alert.email.to 不是有效邮箱：${address}`)
    }
  }
  if (typeof email.subjectPrefix !== 'string' || !email.subjectPrefix) {
    problems.push('alert.email.subjectPrefix 不能为空')
  }
  if (!isPositiveNumber(email.timeoutMs)) problems.push('alert.email.timeoutMs 必须大于 0')

  if (email.secure === true && email.port === 587) {
    warnings.push('alert.email: 587 端口通常用 secure = false（STARTTLS），当前 secure = true 可能连不上')
  }
  if (email.secure === false && email.port === 465) {
    warnings.push('alert.email: 465 端口通常用 secure = true（隐式 TLS），当前 secure = false 可能连不上')
  }
  if (email.tlsRejectUnauthorized === false) {
    warnings.push('alert.email: 已关闭 TLS 证书校验，仅建议自签证书的内网 SMTP 使用')
  }
  if (email.secure === false && email.requireTLS === false && email.user) {
    warnings.push('alert.email: 将用明文发送 SMTP 账号密码，请确认网络可信（内网中继可忽略）')
  }
}

function validateConfig (config) {
  const problems = []
  const warnings = []

  // ---- server ----
  if (!config.server.host) problems.push('server.host 不能为空')
  if (!Number.isInteger(config.server.port)) problems.push('server.port 必须是整数')
  if (!config.server.version) problems.push('server.version 不能为空')

  // ---- auth ----
  const authMode = getAuthMode(config.auth.mode)
  if (!authMode) {
    problems.push(`auth.mode 未知：${config.auth.mode}（可用：${supportedAuthModes().join(', ')}）`)
  } else if (!authMode.supported) {
    problems.push(`auth.mode = "${authMode.id}"（${authMode.label}）尚未实现，当前可用：${supportedAuthModes().join(', ')}`)
  } else if (typeof authMode.validate === 'function') {
    problems.push(...authMode.validate(config.auth))
  }

  // ---- reconnect ----
  const reconnect = config.reconnect
  for (const key of ['minDelayMs', 'maxDelayMs', 'duplicateLoginDelayMs', 'minAuthIntervalMs']) {
    if (!(Number.isFinite(reconnect[key]) && reconnect[key] >= 0)) problems.push(`reconnect.${key} 必须是 >= 0 的数字`)
  }
  if (reconnect.minDelayMs > reconnect.maxDelayMs) problems.push('reconnect.minDelayMs 不能大于 reconnect.maxDelayMs')
  for (const key of ['authRetryDelayMs', 'stableResetMs', 'loginTimeoutMs', 'spawnTimeoutMs', 'idleWatchdogMs']) {
    if (!isPositiveNumber(reconnect[key])) problems.push(`reconnect.${key} 必须大于 0`)
  }

  // ---- features ----
  for (const name of Object.keys(config.features || {})) {
    if (!isKnownFeature(name)) warnings.push(`未知的功能模块 features.${name}（已忽略）`)
  }
  problems.push(...validateFeatures(config))

  // ---- alert ----
  validateAlert(config, problems, warnings)

  // ---- log ----
  if (!config.log.dir) problems.push('log.dir 不能为空')
  if (!config.log.file) problems.push('log.file 不能为空')
  if (!isPositiveNumber(config.log.maxBytes)) problems.push('log.maxBytes 必须大于 0')
  if (!Number.isInteger(config.log.maxFiles) || config.log.maxFiles < 1) problems.push('log.maxFiles 必须是 >= 1 的整数')

  return { problems, warnings }
}

/**
 * 读取并校验 TOML 配置。
 * @param {string} [file] 配置文件路径，默认 <项目根>/data/config.toml
 */
function loadConfig (file) {
  const configPath = resolveConfigPath(file)
  let source
  try {
    source = fs.readFileSync(configPath, 'utf8')
  } catch (err) {
    const hint = err.code === 'ENOENT'
      ? '\n提示：首次运行请执行 cp config.example.toml data/config.toml 并填写账号密码，或用 --config=路径 指定其他文件'
      : ''
    throw userError(`读取配置文件失败 (${configPath}): ${err.message}${hint}`)
  }

  let raw
  try {
    raw = toml.parse(source)
  } catch (err) {
    throw userError(`解析配置文件失败 (${configPath}): ${err.message}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw userError(`配置文件必须是 JSON 对象 (${configPath})`)
  }

  const config = mergeDefaults(raw, DEFAULTS)
  normalizeAlert(config)
  const { problems, warnings } = validateConfig(config)
  if (problems.length) {
    throw userError('配置有误:\n  - ' + problems.join('\n  - '))
  }

  config.warnings = warnings
  config.path = configPath
  return config
}

module.exports = {
  DEFAULTS,
  CONFIG_RELATIVE_PATH,
  loadConfig,
  validateConfig,
  resolveConfigPath,
  mergeDefaults,
  userError
}
