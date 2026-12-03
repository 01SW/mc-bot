'use strict'

// 功能模块：背包白名单清理（inventoryCleanup）。
//
// 解决的问题：生产模块（treeFarm）只会清理自己关心的物品，其他杂物
// （木棍、泥土、捡到的杂物……）会长期占满背包，最后连木头都存不进去。
// 本模块统一兜底：定期扫描快捷栏和主背包里的所有物品（穿戴中的盔甲/副手
// 始终保留），把不在白名单里的东西存进通用垃圾箱点位（features.trash.points）。
//
// 白名单不写死在本模块，而是由其他模块通过连接层的 whitelist 服务注册：
//   autoEat  -> 所有可安全食用的食物（foodDenylist 里的除外）
//   treeFarm -> treeTypes 对应的原木/树苗，以及 stepBlock 垫脚方块
// 本模块自己的 alwaysKeep 作为手动补充。
//
// 安全约束（默认都开启）：
//   * 白名单为空时不对背包动手（allowEmptyWhitelist=false），避免其他模块
//     都没启用时把背包清空；
//   * 穿戴中的盔甲/副手物品始终保留（mineflayer 的存入接口也只覆盖快捷栏/主背包）；
//   * 工具/武器/盾/打火石/不死图腾不丢（keepTools），避免把砍树斧子当垃圾；
//   * 只往箱子/木桶/漏斗里存，绝不在脚下 toss（会被立刻捡回来）；
//   * 垃圾箱没点位/没空间时把物品留在背包，下一轮再试并定期告警。

const { depositItemsToContainers } = require('./trash')
const { PRIORITY } = require('../task-queue')
const { formatDuration } = require('../util/format')

const MIN_INTERVAL_MS = 60000
// 队列里的任务标识（taskQueue 启用时使用）。
const TASK_KEY = 'inventoryCleanup'
const BUSY_RETRY_MS = 60000
const WARN_INTERVAL_MS = 10 * 60 * 1000
const DEFAULT_PATH_TIMEOUT_MS = 30000
const DEFAULT_ACTION_TIMEOUT_MS = 15000

// 玩家窗口槽位：5-8 头盔/胸甲/护腿/靴子，45 副手。见 lib/inventory-view.js。
const EQUIPMENT_SLOTS = new Set([5, 6, 7, 8, 45])

const TOOL_NAME_PATTERN = /(_pickaxe|_axe|_shovel|_hoe|_sword|_rod)$/
const SPECIAL_TOOL_NAMES = new Set([
  'shears',
  'flint_and_steel',
  'brush',
  'shield',
  'totem_of_undying'
])

function normalizeNameList (value) {
  if (!Array.isArray(value)) return []
  return value.filter((name) => typeof name === 'string' && name)
}

/**
 * 汇总当前白名单：其他模块注册的物品 + 本模块 alwaysKeep。
 * @returns {{names:Set<string>, sources:Array<object>}}
 */
function resolveAllowedNames (feature, whitelist) {
  const names = new Set(normalizeNameList(feature && feature.alwaysKeep))
  let sources = []
  if (whitelist && typeof whitelist.snapshot === 'function') {
    const snapshot = whitelist.snapshot()
    sources = Array.isArray(snapshot.sources) ? snapshot.sources : []
    for (const name of snapshot.names || []) names.add(name)
  }
  return { names, sources }
}

function isKeepableTool (name) {
  if (!name) return false
  return TOOL_NAME_PATTERN.test(name) || SPECIAL_TOOL_NAMES.has(name)
}

/**
 * 单个物品的去向。
 * @returns {'whitelist'|'equipped'|'tool'|'trash'|'unknown'}
 */
function classifyItem (item, options = {}) {
  const names = options.names instanceof Set ? options.names : new Set(options.names || [])
  const keepTools = options.keepTools !== false
  if (!item || !item.name) return 'unknown'
  if (names.has(item.name)) return 'whitelist'
  if (Number.isInteger(item.slot) && EQUIPMENT_SLOTS.has(item.slot)) return 'equipped'
  if (keepTools && isKeepableTool(item.name)) return 'tool'
  return 'trash'
}

/**
 * 计算本轮要丢哪些物品。
 * @param {object[]} items mineflayer 背包物品（含 stack 数）
 * @returns {{entries:Array<{item:object,count:number}>, summary:Array<{name:string,count:number}>, itemCount:number}}
 */
function planCleanup (items, options = {}) {
  const names = options.names instanceof Set ? options.names : new Set(options.names || [])
  const entries = []
  const counts = new Map()
  let itemCount = 0
  for (const item of items || []) {
    if (!item) continue
    const reason = classifyItem(item, {
      names,
      keepTools: options.keepTools
    })
    if (reason !== 'trash') continue
    const count = Math.max(1, Number(item.count) || 1)
    entries.push({ item, count })
    counts.set(item.name, (counts.get(item.name) || 0) + count)
    itemCount += count
  }
  const summary = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  return { entries, summary, itemCount }
}

/** 把 [{name,count}] 压成一行日志；名目过多时只展示前 limit 种。 */
function summarizeItems (summary, limit = 8) {
  if (!Array.isArray(summary) || summary.length === 0) return ''
  const shown = summary.slice(0, limit).map((entry) => `${entry.name}×${entry.count}`).join('、')
  return summary.length > limit ? `${shown} 等 ${summary.length} 种` : shown
}

function describeSources (sources) {
  return (sources || [])
    .map((source) => `${source.id}(${source.error ? '读取失败' : `${source.count} 种`})`)
    .join(' + ')
}

function isTrashUsable (trashFeature) {
  return Boolean(
    trashFeature &&
    trashFeature.enabled !== false &&
    Array.isArray(trashFeature.points) &&
    trashFeature.points.length > 0
  )
}

function listInventoryItems (bot) {
  if (!bot || !bot.inventory || typeof bot.inventory.items !== 'function') return null
  try {
    const items = bot.inventory.items()
    return Array.isArray(items) ? items : null
  } catch {
    return null
  }
}

/**
 * 执行一轮清理（不含定时器，方便单测）。
 * @returns {Promise<object>} 结果对象；skipped 为 null 表示这一轮真的执行了存放
 */
async function cleanupOnce ({ bot, feature, logger, movement, tasks, whitelist, trashFeature, shouldAbort }) {
  const featureConfig = feature || {}
  const result = {
    skipped: null,
    sources: [],
    sourceErrors: [],
    whitelistSize: 0,
    summary: [],
    itemCount: 0,
    scanned: 0,
    deposited: 0,
    remaining: 0,
    dryRun: Boolean(featureConfig.dryRun)
  }

  const items = listInventoryItems(bot)
  if (!items) {
    result.skipped = 'no-inventory'
    return result
  }
  result.scanned = items.length

  const { names, sources } = resolveAllowedNames(featureConfig, whitelist)
  result.sources = sources
  result.whitelistSize = names.size
  result.sourceErrors = sources
    .filter((source) => source.error)
    .map((source) => ({ id: source.id, message: source.error }))
  // 某个来源读取失败时名单不完整，继续清理可能把该模块的物品当垃圾丢掉，
  // 所以宁可这一轮不清理。
  if (result.sourceErrors.length > 0) {
    result.skipped = 'whitelist-error'
    return result
  }
  if (names.size === 0 && !featureConfig.allowEmptyWhitelist) {
    result.skipped = 'empty-whitelist'
    return result
  }

  const plan = planCleanup(items, {
    names,
    keepTools: featureConfig.keepTools !== false
  })
  result.summary = plan.summary
  result.itemCount = plan.itemCount
  if (plan.entries.length === 0) {
    result.skipped = 'nothing'
    return result
  }
  if (featureConfig.dryRun) {
    result.skipped = 'dry-run'
    return result
  }
  if (!isTrashUsable(trashFeature)) {
    result.skipped = 'no-trash'
    return result
  }
  if (!movement || !movement.available) {
    result.skipped = 'no-movement'
    return result
  }

  // 只在“开箱 -> 存入 -> 关箱”期间持锁，走路阶段不持锁：寻路本身由
  // movement 的串行队列排他，而垃圾箱往往在几十格外，持锁走过去会把
  // 15~30 秒的寻路时间借走，导致 treeFarm 存箱等锁超时（实测 25 次/5 天）。
  // 拿不到锁就跳过本轮（后台任务不排队），60 秒后再试。
  if (tasks && typeof tasks.isBusy === 'function' && tasks.isBusy()) {
    result.skipped = 'busy'
    return result
  }
  if (typeof shouldAbort === 'function' && shouldAbort()) {
    result.skipped = 'aborted'
    return result
  }

  const deposit = await depositItemsToContainers(bot, trashFeature.points, plan.entries, {
    logger,
    movement,
    tasks,
    shouldAbort,
    lockName: 'inventoryCleanup',
    lockMode: 'try',
    containerTypes: trashFeature.containerTypes,
    pathTimeoutMs: Number(featureConfig.pathTimeoutMs) || DEFAULT_PATH_TIMEOUT_MS,
    actionTimeoutMs: Number(featureConfig.actionTimeoutMs) || DEFAULT_ACTION_TIMEOUT_MS,
    label: '白名单外物品'
  })
  result.deposited = Number(deposit.deposited) || 0
  result.remaining = (deposit.remaining || []).reduce((sum, entry) => sum + entry.count, 0)
  // 一个都没存进去且是因为角色被占用：交给下一轮（60 秒）重试，不刷告警。
  if (result.deposited === 0 && deposit.busySkips > 0) result.skipped = 'busy'

  return result
}

function validate (feature) {
  const problems = []
  if (!(Number.isFinite(feature.intervalMs) && feature.intervalMs >= MIN_INTERVAL_MS)) {
    problems.push(`intervalMs 必须 >= ${MIN_INTERVAL_MS}（至少 1 分钟）`)
  }
  if (!(Number.isFinite(feature.initialDelayMs) && feature.initialDelayMs >= 0)) {
    problems.push('initialDelayMs 必须是 >= 0 的数字')
  }
  for (const key of ['dryRun', 'keepTools', 'allowEmptyWhitelist']) {
    if (typeof feature[key] !== 'boolean') problems.push(`${key} 必须是 true/false`)
  }
  if (!Array.isArray(feature.alwaysKeep) ||
      feature.alwaysKeep.some((name) => typeof name !== 'string' || !name)) {
    problems.push('alwaysKeep 必须是非空字符串数组（可以是空数组）')
  }
  if (!(Number.isFinite(feature.pathTimeoutMs) && feature.pathTimeoutMs > 0)) {
    problems.push('pathTimeoutMs 必须大于 0')
  }
  if (!(Number.isFinite(feature.actionTimeoutMs) && feature.actionTimeoutMs > 0)) {
    problems.push('actionTimeoutMs 必须大于 0')
  }
  return problems
}

function create ({ bot, logger, featureConfig, control, movement, tasks, config, whitelist }) {
  const feature = featureConfig
  const trashFeature = config && config.features ? config.features.trash : null
  // taskQueue 启用时，背包清理和其它周期任务一样走队列：
  //   * 不会在种植/砍树跑一半时插进去走去垃圾箱（同级别任务必须排队）；
  //   * 用 BACKGROUND 优先级，队列里还有砍树/种植时它永远排在后面；
  //   * 进食（URGENT）仍可以打断它，和用户约定的一致。
  const queue = control && control.services && control.services.queue
    ? control.services.queue
    : null

  let timer = null
  let stopped = false
  let running = false
  let abortRequested = false
  const warnedAt = new Map()

  if (queue && typeof queue.register === 'function') {
    queue.register(TASK_KEY, {
      label: '背包清理',
      priority: PRIORITY.BACKGROUND,
      run: () => runCycle(),
      interrupt: () => {
        abortRequested = true
        if (movement && typeof movement.stop === 'function') {
          try { movement.stop() } catch { /* 连接可能已关闭 */ }
        }
      }
    })
  }

  function throttled (level, key, message) {
    const now = Date.now()
    const last = warnedAt.get(key) || 0
    if (now - last < WARN_INTERVAL_MS) return
    warnedAt.set(key, now)
    logger[level](message)
  }

  function scheduleNext (delayMs) {
    if (stopped || !control.isActive()) return
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    timer = setTimeout(() => {
      timer = null
      if (queue) {
        // 只入队，不直接跑：种植/砍树在跑时它会一直排在后面，轮不到就不会动角色。
        queue.enqueue(TASK_KEY, { reason: '背包清理周期' })
        return
      }
      runCycle().catch((err) => {
        if (!stopped && control.isActive()) {
          logger.error(`背包清理周期未捕获异常：${err.stack || err.message}`)
        }
      })
    }, Math.max(0, delayMs))
    if (typeof timer.unref === 'function') timer.unref()
  }

  function report (result, elapsed) {
    if (!result) return
    const sourceText = describeSources(result.sources)

    switch (result.skipped) {
      case 'nothing':
        logger.debug(`背包清理：没有非白名单物品（白名单 ${result.whitelistSize} 种，来源 ${sourceText || '无'}）`)
        return
      case 'dry-run':
        logger.info(`[dryRun] 背包清理：会丢弃 ${result.summary.length} 种 / ${result.itemCount} 个非白名单物品：` +
          summarizeItems(result.summary))
        return
      case 'busy':
        logger.debug('背包清理：其他任务正在操作角色，稍后重试')
        return
      case 'aborted':
        logger.debug('背包清理：本轮被插队打断，交给队列稍后继续')
        return
      case 'whitelist-error':
        throttled('error', 'whitelist-error', `背包清理：白名单来源异常，为避免误丢本轮跳过：` +
          result.sourceErrors.map((entry) => `${entry.id}（${entry.message}）`).join('、'))
        return
      case 'empty-whitelist':
        throttled('error', 'empty-whitelist', '背包清理：白名单为空（没有其他模块提供白名单，alwaysKeep 也是空的），已跳过；' +
          '请启用 autoEat/treeFarm、配置 alwaysKeep，或把 allowEmptyWhitelist 设为 true')
        return
      case 'no-trash':
        throttled('error', 'no-trash', `背包清理：发现 ${result.itemCount} 个非白名单物品` +
          `（${summarizeItems(result.summary)}），但 features.trash 没有可用点位，无法丢弃；` +
          '请在 trash/points/ 里配置垃圾箱点位，或关闭本模块')
        return
      case 'no-movement':
        throttled('warn', 'no-movement', `背包清理：发现 ${result.itemCount} 个非白名单物品，但移动能力不可用` +
          `（${movement && movement.unavailableReason ? movement.unavailableReason : '未注入'}），无法前往垃圾点位丢弃`)
        return
      case 'no-inventory':
        logger.debug('背包清理：读不到背包内容，跳过本轮')
        return
      default:
        break
    }

    if (result.deposited > 0) {
      logger.info(`背包清理：本轮发现 ${result.itemCount} 个非白名单物品，已存入垃圾箱 ${result.deposited} 个` +
        `（${summarizeItems(result.summary)}），耗时 ${formatDuration(elapsed)}`)
    }
    if (result.remaining > 0) {
      if (result.interrupted) {
        // 进食插队时队列会主动中止本轮，没存完是预期行为，恢复后会继续，不告警。
        logger.debug(`背包清理：本轮被插队打断，还有 ${result.remaining} 个物品留到恢复后继续`)
      } else {
        throttled('warn', 'remaining', `背包清理：还有 ${result.remaining} 个非白名单物品没能存入垃圾箱` +
          `（${summarizeItems(result.summary)}；容器满/不可用）；稍后重试`)
      }
    }
  }

  async function runCycle () {
    if (stopped || running || !control.isActive()) return
    if (!bot.entity || (typeof bot.health === 'number' && bot.health <= 0)) {
      scheduleNext(30000)
      return
    }

    running = true
    abortRequested = false
    const startedAt = Date.now()
    let result = null
    try {
      result = await cleanupOnce({
        bot,
        feature,
        logger,
        movement,
        tasks,
        whitelist,
        trashFeature,
        shouldAbort: () => abortRequested
      })
      if (result && abortRequested) result.interrupted = true
      report(result, Date.now() - startedAt)
    } catch (err) {
      if (!stopped && control.isActive()) logger.error(`背包清理失败：${err.message}`)
    } finally {
      running = false
      const preempted = abortRequested
      abortRequested = false
      // 被插队（进食）打断时不能在这里再排一次：队列会把这个任务放回队首，
      // 进食结束后立刻继续；这里再排会让队列多出一轮。
      if (!preempted && !stopped && control.isActive()) {
        // 锁被占用、或者一个都没存进去（很可能是寻路/容器临时不可用）时，
        // 60 秒后再试，不白等一个完整间隔；其他情况按配置间隔。
        const retrySoon = Boolean(result) && (
          result.skipped === 'busy' ||
          (result.skipped === null && result.deposited === 0 && result.remaining > 0)
        )
        scheduleNext(retrySoon ? BUSY_RETRY_MS : feature.intervalMs)
      }
    }
  }

  return {
    start () {
      if (stopped) return
      control.onSpawn(() => {
        if (stopped) return
        const { names, sources } = resolveAllowedNames(feature, whitelist)
        const points = isTrashUsable(trashFeature) ? trashFeature.points.length : 0
        logger.info(`背包清理已启用：每 ${Math.round(feature.intervalMs / 1000)}s 检查一次，` +
          `白名单 ${names.size} 种${sources.length ? `（来源 ${describeSources(sources)}）` : ''}，` +
          `${points} 个垃圾点位` +
          `${queue ? '，走任务队列（排在砍树/种植之后，进食可插队）' : ''}` +
          `${feature.dryRun ? '，dryRun 演练模式（只打印不动作）' : ''}`)
        if (!movement || !movement.available) {
          logger.error('背包清理：移动能力不可用，发现非白名单物品时无法前往垃圾点位')
        }
        if (points === 0) {
          logger.warn('背包清理：features.trash 没有可用点位，发现非白名单物品时无法丢弃；' +
            '请在 trash/points/ 里配置垃圾箱点位')
        }
        if (names.size === 0 && !feature.allowEmptyWhitelist) {
          logger.warn('背包清理：当前白名单为空（没有其他模块提供白名单，alwaysKeep 也是空的），' +
            '清理时会跳过；请启用 autoEat/treeFarm 或配置 alwaysKeep')
        }
        scheduleNext(feature.initialDelayMs)
      })
    },

    stop () {
      stopped = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }
  }
}

module.exports = {
  name: 'inventoryCleanup',
  scope: 'connection',
  description: '背包白名单清理：非白名单物品定期存入垃圾箱点位',

  defaults: {
    enabled: false,
    intervalMs: 300000,
    initialDelayMs: 15000,
    dryRun: false,
    keepTools: true,
    alwaysKeep: [],
    allowEmptyWhitelist: false,
    pathTimeoutMs: DEFAULT_PATH_TIMEOUT_MS,
    actionTimeoutMs: DEFAULT_ACTION_TIMEOUT_MS
  },

  validate,

  create,

  // 纯函数/常量导出：单测与工具脚本复用
  MIN_INTERVAL_MS,
  BUSY_RETRY_MS,
  EQUIPMENT_SLOTS,
  isKeepableTool,
  classifyItem,
  planCleanup,
  summarizeItems,
  resolveAllowedNames,
  isTrashUsable,
  cleanupOnce
}
