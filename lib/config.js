'use strict'

// 配置加载与校验。
//
// 配置分四块：
//   server    服务器地址与协议
//   auth      登录方式（mode）与凭据
//   reconnect 重连/超时参数（自动重连是否开启在 features.autoReconnect.enabled）
//   features  各功能模块开关与参数（默认值来自模块自身的 defaults）
//   log       日志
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
  log: { dir: 'data/logs', file: 'afk.log', maxBytes: 10 * 1024 * 1024, maxFiles: 5 }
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
