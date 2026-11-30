'use strict'

// 配置加载与校验。
//
// 配置是一个目录（默认 <项目根>/data/config，可用 --config=目录 指定），
// 而不是单个大文件。目录结构如下：
//
//   config.toml                 基础参数：server / auth / reconnect / log
//   alert/config.toml           邮件告警策略
//   alert/email.toml            SMTP 账号
//   <模块名>/config.toml         该模块的开关（enabled）与参数
//   <模块名>/<点位目录>/*.toml    每个文件一个点位，可任意多
//
// 模块名就是 lib/features/ 里的模块名（treeFarm / farm / trash / autoEat ...）；
// 点位目录名由各模块自己的 collections 声明（见 lib/features/index.js），例如：
//
//   farm/config.toml
//   farm/farms/西边小麦田.toml      ← 一个农田
//   farm/chests/1号箱.toml          ← 一个容器
//   treeFarm/trees/东边第一棵.toml   ← 一个树点
//
// 所有文件都是 TOML，支持 # 注释；点位文件里直接写 x/y/z 等字段，
// 不要再套 [[...]] 表。文件名（去掉 .toml）就是该点位的名字/标签。
//
// 只有 config.toml 是必需的；模块目录、点位目录、alert/ 缺失时都用默认值。

const fs = require('fs')
const path = require('path')
const toml = require('@iarna/toml')
const { listFeatures, isKnownFeature, validateFeatures, featureDefaults } = require('./features')
const { getAuthMode, supportedAuthModes } = require('./auth')
const { markSource } = require('./util/source')

const ROOT = path.join(__dirname, '..')
const CONFIG_DIR_RELATIVE_PATH = path.join('data', 'config')

const BASIC_CONFIG_FILE = 'config.toml'
const ALERT_DIR = 'alert'
const ALERT_CONFIG_FILE = 'config.toml'
const ALERT_EMAIL_FILE = 'email.toml'

const BASIC_KEYS = ['server', 'auth', 'reconnect', 'log']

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

// 基础 config.toml 只接受这几块；features / alert 各自有独立目录。
const BASIC_DEFAULTS = {
  server: DEFAULTS.server,
  auth: DEFAULTS.auth,
  reconnect: DEFAULTS.reconnect,
  log: DEFAULTS.log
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

function isDirectory (target) {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

function exists (target) {
  try {
    fs.accessSync(target)
    return true
  } catch {
    return false
  }
}

/** 配置目录里的相对路径统一用 /，跨平台显示一致。 */
function relativePath (configDir, target) {
  return path.relative(configDir, target).split(path.sep).join('/')
}

function isTomlName (name) {
  return name.toLowerCase().endsWith('.toml')
}

function firstMissingHint () {
  return '\n提示：首次运行请执行 cp -r config.example data/config 并填写账号密码；' +
    '或用 --config=目录 指定其他配置目录'
}

/**
 * 解析配置目录位置：默认 <root>/data/config。
 * @param {string} [dir] 显式指定（--config），优先级最高
 * @param {string} [root] 项目根目录
 * @returns {string} 绝对路径
 */
function resolveConfigDir (dir, root = ROOT) {
  if (dir) return path.resolve(dir)
  return path.join(root, CONFIG_DIR_RELATIVE_PATH)
}

/**
 * 读取一个 TOML 文件；不存在时返回 null（由调用方决定是否必需）。
 * 解析失败的报错带完整路径，方便直接定位。
 */
function readTomlFile (file) {
  let source
  try {
    source = fs.readFileSync(file, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw userError(`读取配置文件失败 (${file}): ${err.message}`)
  }
  let data
  try {
    data = toml.parse(source)
  } catch (err) {
    throw userError(`解析配置文件失败 (${file}): ${err.message}`)
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw userError(`配置文件必须是 TOML 表 (${file})`)
  }
  return data
}

/** 只保留允许的键，避免模块参数里混进来的未知项继续往下传。 */
function pickKnownKeys (raw, allowed) {
  const out = {}
  for (const key of Object.keys(raw)) {
    if (allowed.has(key)) out[key] = raw[key]
  }
  return out
}

/**
 * 读取一个“点位目录”：每个 *.toml 文件是一个点位表，可任意多。
 * 目录不存在或没有文件时返回空数组。
 * @param {string} configDir 配置根目录
 * @param {string} moduleName 模块名
 * @param {string} key 配置键（如 foodPoints），用于识别误写进点位文件的 [[表]]
 * @param {{dir: string, labelKey?: string}} spec 点位目录声明
 * @param {string[]} files 已读取文件列表（用于 --check 展示）
 * @returns {object[]} 点位数组（按文件名排序）
 */
function loadCollection (configDir, moduleName, key, spec, files) {
  const collectionDir = path.join(configDir, moduleName, spec.dir)
  if (!isDirectory(collectionDir)) return []

  const names = fs.readdirSync(collectionDir)
    .filter((name) => isTomlName(name))
    .filter((name) => !isDirectory(path.join(collectionDir, name)))
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }))

  const entries = []
  for (const name of names) {
    const file = path.join(collectionDir, name)
    const rel = relativePath(configDir, file)
    const data = readTomlFile(file)
    if (!data) continue
    // 常见错误：把旧的 [[points]] 数组写法整段粘进一个点位文件
    if (Array.isArray(data[key])) {
      throw userError(
        `点位文件 ${rel} 里不能再写 [[${key}]]：一个文件就是一个点位，` +
        '直接写 x = ... / y = ... 等字段即可'
      )
    }
    if (spec.labelKey && data[spec.labelKey] == null) {
      data[spec.labelKey] = path.basename(name, path.extname(name))
    }
    markSource(data, rel)
    entries.push(data)
    files.push(rel)
  }
  return entries
}

/** 检查模块目录里有没有放错位置的文件/目录（例如把点位写成单一 TOML 文件）。 */
function checkModuleEntries (feature, moduleDir, warnings) {
  if (!isDirectory(moduleDir)) return
  const collections = feature.collections || {}
  const allowed = new Set([BASIC_CONFIG_FILE, ...Object.values(collections).map((spec) => spec.dir)])
  const pointDirs = Object.values(collections).map((spec) => spec.dir)
  for (const name of fs.readdirSync(moduleDir)) {
    if (allowed.has(name)) continue
    const full = path.join(moduleDir, name)
    if (!isDirectory(full) && !isTomlName(name)) continue
    const hint = pointDirs.length ? `；可用的点位目录：${pointDirs.join(', ')}` : ''
    warnings.push(`${feature.name}/${name}: 未识别的配置项（已忽略${hint}）`)
  }
}

function loadFeature (feature, configDir, warnings, files) {
  const moduleDir = path.join(configDir, feature.name)
  const configFile = path.join(moduleDir, BASIC_CONFIG_FILE)
  const collections = feature.collections || {}
  const raw = readTomlFile(configFile) || {}

  // 点位必须一文件一个，不能继续塞回模块 config.toml
  for (const [key, spec] of Object.entries(collections)) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      throw userError(
        `${feature.name}/config.toml 不能直接写 ${key}：点位请拆成每个点位一个文件放到 ` +
        `${feature.name}/${spec.dir}/ 目录（例如 ${feature.name}/${spec.dir}/1号.toml）`
      )
    }
  }

  const allowed = new Set(Object.keys(feature.defaults))
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) warnings.push(`${feature.name}/config.toml: 未识别的配置项 ${key}（已忽略）`)
  }

  if (fs.existsSync(configFile)) files.push(relativePath(configDir, configFile))
  checkModuleEntries(feature, moduleDir, warnings)

  const featureConfig = mergeDefaults(pickKnownKeys(raw, allowed), feature.defaults)
  let pointCount = 0
  for (const [key, spec] of Object.entries(collections)) {
    const entries = loadCollection(configDir, feature.name, key, spec, files)
    if (entries.length > 0) featureConfig[key] = entries
    pointCount += entries.length
  }

  // 只放了点位、忘了写模块 config.toml 时模块仍是默认值（farm/treeFarm 默认关闭），
  // 这种“配了点位却不运行”的情况必须提示，否则很难发现。
  if (!fs.existsSync(configFile) && pointCount > 0 && !featureConfig.enabled) {
    warnings.push(
      `${feature.name}/ 下有点位文件，但没有 ${feature.name}/${BASIC_CONFIG_FILE}，` +
      `模块按默认值保持关闭；需要运行时请新建该文件并写 enabled = true`
    )
  }
  return featureConfig
}

function loadFeatures (configDir, warnings, files) {
  const features = {}
  for (const feature of listFeatures()) {
    features[feature.name] = loadFeature(feature, configDir, warnings, files)
  }
  return features
}

function loadAlert (configDir, warnings, files) {
  const alertDir = path.join(configDir, ALERT_DIR)
  const configFile = path.join(alertDir, ALERT_CONFIG_FILE)
  const emailFile = path.join(alertDir, ALERT_EMAIL_FILE)
  const raw = readTomlFile(configFile) || {}
  const emailRaw = readTomlFile(emailFile) || {}

  if (Object.prototype.hasOwnProperty.call(raw, 'email')) {
    throw userError(
      `alert/${ALERT_CONFIG_FILE} 里不能再写 [email]：SMTP 账号请放到 ` +
      `alert/${ALERT_EMAIL_FILE}（例如 host / port / user / password / to）`
    )
  }

  const allowed = new Set(Object.keys(DEFAULTS.alert).filter((key) => key !== 'email'))
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) warnings.push(`${ALERT_DIR}/${ALERT_CONFIG_FILE}: 未识别的配置项 ${key}（已忽略）`)
  }
  const emailAllowed = new Set(Object.keys(DEFAULTS.alert.email))
  for (const key of Object.keys(emailRaw)) {
    if (!emailAllowed.has(key)) warnings.push(`${ALERT_DIR}/${ALERT_EMAIL_FILE}: 未识别的配置项 ${key}（已忽略）`)
  }

  if (fs.existsSync(configFile)) files.push(relativePath(configDir, configFile))
  if (fs.existsSync(emailFile)) files.push(relativePath(configDir, emailFile))

  const alert = mergeDefaults(pickKnownKeys(raw, allowed), DEFAULTS.alert)
  alert.email = mergeDefaults(pickKnownKeys(emailRaw, emailAllowed), DEFAULTS.alert.email)
  return alert
}

/** 检查配置根目录里有没有放错位置的模块/文件（例如旧的单文件 features 表）。 */
function checkRootEntries (configDir, warnings) {
  const knownDirs = new Set([ALERT_DIR, ...listFeatures().map((feature) => feature.name)])
  for (const name of fs.readdirSync(configDir)) {
    if (name === BASIC_CONFIG_FILE) continue
    const full = path.join(configDir, name)
    if (isDirectory(full)) {
      if (!knownDirs.has(name)) {
        warnings.push(`未识别的配置目录 ${name}/（已忽略；模块名可用 node index.js --list-features 查看）`)
      }
      continue
    }
    if (isTomlName(name)) warnings.push(`未识别的配置文件 ${name}（已忽略；基础参数请写在 ${BASIC_CONFIG_FILE}）`)
  }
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
  if (!email.host) problems.push('alert.email.host 不能为空（alert/email.toml）')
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
 * 读取并校验整个配置目录。
 * @param {string} [dir] 配置目录，默认 <项目根>/data/config
 */
function loadConfig (dir) {
  const configDir = resolveConfigDir(dir)
  if (!isDirectory(configDir)) {
    const hint = exists(configDir)
      ? '\n提示：--config 需要指向配置目录（目录里放 config.toml 以及各模块的文件夹），不能指向单个文件'
      : firstMissingHint()
    throw userError(`配置目录不存在：${configDir}${hint}`)
  }

  const configFile = path.join(configDir, BASIC_CONFIG_FILE)
  if (!exists(configFile)) {
    throw userError(`找不到基础配置文件 ${configFile}${firstMissingHint()}`)
  }

  const warnings = []
  const files = []
  const raw = readTomlFile(configFile)
  files.push(BASIC_CONFIG_FILE)

  for (const key of Object.keys(raw)) {
    if (BASIC_KEYS.includes(key)) continue
    if (key === 'features') {
      warnings.push('config.toml 里的 [features] 已不再支持：模块开关放到 <模块名>/config.toml，点位放到 <模块名>/<点位目录>/*.toml')
    } else if (key === ALERT_DIR) {
      warnings.push('config.toml 里的 [alert] 已不再支持：请拆到 alert/config.toml（策略）和 alert/email.toml（SMTP）')
    } else {
      warnings.push(`config.toml: 未识别的配置段 [${key}]（已忽略）`)
    }
  }

  const config = mergeDefaults(pickKnownKeys(raw, new Set(BASIC_KEYS)), BASIC_DEFAULTS)
  config.features = loadFeatures(configDir, warnings, files)
  config.alert = loadAlert(configDir, warnings, files)
  checkRootEntries(configDir, warnings)

  normalizeAlert(config)
  const result = validateConfig(config)
  warnings.push(...result.warnings)
  if (result.problems.length) {
    throw userError('配置有误:\n  - ' + result.problems.join('\n  - '))
  }

  config.warnings = warnings
  config.dir = configDir
  config.files = files
  return config
}

module.exports = {
  DEFAULTS,
  BASIC_DEFAULTS,
  CONFIG_DIR_RELATIVE_PATH,
  BASIC_CONFIG_FILE,
  ALERT_DIR,
  ALERT_CONFIG_FILE,
  ALERT_EMAIL_FILE,
  loadConfig,
  validateConfig,
  resolveConfigDir,
  mergeDefaults,
  userError
}
