'use strict'

// 功能模块注册表。
//
// 新增一个功能模块的步骤：
//   1. 在 lib/features/ 下新建文件，导出：
//        name        模块名（也是 features.<name> 的配置键）
//        scope       'connection'（随每次连接创建/销毁）或 'session'（进程级策略）
//        description 一句话说明
//        defaults    默认配置（enabled 等；会被自动并入 DEFAULT_CONFIG）
//        validate(featureConfig)  返回问题列表（只在 enabled 时调用）
//        create(ctx) 连接级：返回 { start(), stop() }；会话级模块可导出自己的工厂
//   2. 在下面的 FEATURES 数组里注册。
//
// 配置文件里的 features.<name>.enabled 控制启用/关闭，默认值来自模块自身的 defaults。

const movementGuard = require('./movement-guard')
const idleWatchdog = require('./idle-watchdog')
const autoEat = require('./auto-eat')
const deathRespawn = require('./death-respawn')
const treeFarm = require('./tree-farm')
const farm = require('./farm')
const trash = require('./trash')
const inventoryCleanup = require('./inventory-cleanup')
const healthAlert = require('./health-alert')
const chatLog = require('./chat-log')
const autoReconnect = require('./auto-reconnect')

// 注册顺序 = 模块创建顺序（也是日志/列表的展示顺序）。
// movementGuard 必须最先安装，保证后续模块不会在协议补丁之前发出移动包。
const FEATURES = [
  movementGuard,
  idleWatchdog,
  autoEat,
  deathRespawn,
  treeFarm,
  farm,
  trash,
  inventoryCleanup,
  healthAlert,
  chatLog,
  autoReconnect
]

const BY_NAME = new Map(FEATURES.map((feature) => [feature.name, feature]))

/** 所有已注册模块。 */
function listFeatures () {
  return FEATURES.slice()
}

function getFeature (name) {
  return BY_NAME.get(name) || null
}

function isKnownFeature (name) {
  return BY_NAME.has(name)
}

/** 由各模块 defaults 生成 features 配置块，供 config.js 合并默认值。 */
function featureDefaults () {
  const defaults = {}
  for (const feature of FEATURES) {
    defaults[feature.name] = Object.assign({}, feature.defaults)
  }
  return defaults
}

/** 本次配置下启用、且随连接创建的功能模块（保持注册顺序）。 */
function connectionFeatures (config) {
  return FEATURES
    .filter((feature) => feature.scope === 'connection')
    .filter((feature) => {
      const featureConfig = config.features && config.features[feature.name]
      return Boolean(featureConfig && featureConfig.enabled)
    })
    .map((feature) => ({ module: feature, config: config.features[feature.name] }))
}

/** 已启用的模块名（用于启动日志）。 */
function enabledFeatureNames (config) {
  return FEATURES
    .filter((feature) => {
      const featureConfig = config.features && config.features[feature.name]
      return Boolean(featureConfig && featureConfig.enabled)
    })
    .map((feature) => feature.name)
}

/**
 * 校验 features 配置：只校验启用的模块，关闭的模块不要求参数合法。
 * @returns {string[]} 问题列表（已带 features.<name>. 前缀）
 */
function validateFeatures (config) {
  const problems = []
  const features = config.features || {}

  for (const feature of FEATURES) {
    const featureConfig = features[feature.name]
    if (!featureConfig) {
      problems.push(`features.${feature.name} 缺失（默认配置应已补齐）`)
      continue
    }
    if (typeof featureConfig.enabled !== 'boolean') {
      problems.push(`features.${feature.name}.enabled 必须是 true/false`)
      continue
    }
    if (!featureConfig.enabled) continue
    if (typeof feature.validate === 'function') {
      for (const problem of feature.validate(featureConfig)) {
        problems.push(`features.${feature.name}: ${problem}`)
      }
    }
  }

  return problems
}

module.exports = {
  listFeatures,
  getFeature,
  isKnownFeature,
  featureDefaults,
  connectionFeatures,
  enabledFeatureNames,
  validateFeatures
}
