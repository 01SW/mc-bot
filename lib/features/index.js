'use strict'

// 功能模块注册表。
//
// 新增一个功能模块的步骤：
//   1. 在 lib/features/ 下新建文件，导出：
//        name        模块名（也是 <配置目录>/<模块名>/ 的文件夹名）
//        scope       'connection'（随每次连接创建/销毁）或 'session'（进程级策略）
//        description 一句话说明
//        defaults    默认配置（enabled 等；会被自动并入 DEFAULT_CONFIG）
//        collections 可选：{ 配置键: { dir: '点位目录', labelKey: '文件名→标签字段' } }
//                    声明“每文件一个点位”的配置，例如 { foodPoints: { dir: 'food-points' } }
//        validate(featureConfig)  返回问题列表（只在 enabled 时调用）
//        create(ctx) 连接级：返回 { start(), stop() }；会话级模块可导出自己的工厂
//   2. 在下面的 FEATURES 数组里注册。
//
// 配置目录（默认 data/config）里的 features.<name> 由 <模块名>/config.toml 提供，
// 点位放在 <模块名>/<collections 声明的目录>/*.toml，默认值来自模块自身的 defaults。

const movementGuard = require('./movement-guard')
const taskQueue = require('./task-queue')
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
const { sourceOf } = require('../util/source')

// 注册顺序 = 模块创建顺序（也是日志/列表的展示顺序）。
// movementGuard 必须最先安装，保证后续模块不会在协议补丁之前发出移动包。
// taskQueue 必须在 treeFarm / farm / autoEat 之前创建：这些模块在 create() 里
// 通过 control.services.queue 注册自己的任务，队列必须已经在共享服务里。
const FEATURES = [
  movementGuard,
  taskQueue,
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
 * 把校验信息里的 `farms[2].from.x`、`points[0].y` 这类下标，
 * 替换成实际点位文件（farm/farms/西边小麦田.toml 的 from.x）。
 * 点位来自“每文件一个”的目录时，用户才能一眼看出改哪个文件；
 * 内置默认值/单测直接传数组时没有来源标记，保持原样。
 */
function localizeProblem (feature, featureConfig, problem) {
  const collections = feature.collections || {}
  if (Object.keys(collections).length === 0) return problem
  return problem.replace(/\b([A-Za-z_]\w*)\[(\d+)\](?:\.([A-Za-z0-9_.]+))?/g,
    (match, key, index, field) => {
      if (!Object.prototype.hasOwnProperty.call(collections, key)) return match
      const list = featureConfig[key]
      if (!Array.isArray(list)) return match
      const source = sourceOf(list[Number(index)])
      if (!source) return match
      return field ? `${source} 的 ${field}` : source
    })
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
        problems.push(`features.${feature.name}: ${localizeProblem(feature, featureConfig, problem)}`)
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
