'use strict'

// 功能模块：自动进食（autoEat）。
//
// 设计要点：
//   * 只在 food <= eatThreshold 时进食（满饱食度时服务器本来也不允许进食）；
//   * 绝不动用金苹果/附魔金苹果（浪费）、紫颂果（会把角色随机传送）、
//     以及带有负面效果的食物；
//   * 进食只涉及“切换手持物品 + 使用物品”，不产生任何位移；
//   * 吃完后把原来手持的物品换回来。

const { Vec3 } = require('vec3')
const { withTimeout, delay } = require('../util/async')
const { PRIORITY } = require('../task-queue')

const DEFAULT_DENYLIST = [
  'golden_apple',            // 珍贵，且满饱食度也能吃，绝不能自动消耗
  'enchanted_golden_apple',  // 同上
  'chorus_fruit',            // 会随机传送角色，可能被传离基地或传到危险位置
  'suspicious_stew',         // 随机负面效果
  'pufferfish',              // 中毒/反胃
  'spider_eye',              // 中毒
  'poisonous_potato',        // 中毒
  'rotten_flesh',            // 饥饿
  'ominous_bottle'           // 不祥之兆
]

const DEFAULT_FOOD_CONTAINER_TYPES = ['chest', 'trapped_chest', 'barrel', 'hopper']
const FOOD_CONTAINER_BLOCKS = new Set(DEFAULT_FOOD_CONTAINER_TYPES)
const MAX_FOOD_POINTS = 32
const FOOD_PATH_TIMEOUT_MS = 30000
// 单次进食的最多尝试次数：bot.consume() 只等服务器的 set_cooldown 包，
// 并不保证饱食度真的上升（实测约 8% 的情况“吃了没效果”），没涨就再吃一口。
// 单个食物“吃了没效果”时的最多尝试次数（不是一次进食的总口数）。
const EAT_MAX_ATTEMPTS = 2
// 一次进食任务会一直吃到饱（food=20）：最多吃几个食物 + 总时长上限。
// 饱食度 12 时用 1 点/个的食物也只需要 8 个；25s 足够吃满且不会卡死。
const EAT_FILL_MAX_ITEMS = 20
const EAT_FILL_BUDGET_MS = 25000
// 等 health 包确认饱食度上升的时长（正常 1~2 tick，弱网下放宽到 1.2s）。
const FOOD_CONFIRM_MS = 1200
// 队列模式下进食任务排队等任务锁的最长时间（锁只覆盖毫秒级的动作，15s 足够）。
const EAT_LOCK_TIMEOUT_MS = 15000
// 背包里没有安全食物时，10 分钟内不再请求进食插队，避免每 30s 打断一次生产任务。
const NO_FOOD_RETRY_MS = 10 * 60 * 1000
const MIN_WORLD_Y = -64
const MAX_WORLD_Y = 320
const MAX_HORIZONTAL_COORDINATE = 30000000

function isFoodCoordinate (axis, value) {
  if (!Number.isInteger(value)) return false
  if (axis === 'y') return value >= MIN_WORLD_Y && value <= MAX_WORLD_Y
  return value >= -MAX_HORIZONTAL_COORDINATE && value <= MAX_HORIZONTAL_COORDINATE
}

function foodCoordinateRangeText (axis) {
  return axis === 'y' ? `${MIN_WORLD_Y}..${MAX_WORLD_Y}` : `${-MAX_HORIZONTAL_COORDINATE}..${MAX_HORIZONTAL_COORDINATE}`
}

const DEFAULT_PRIORITY = [
  'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'cooked_rabbit',
  'cooked_cod', 'cooked_salmon', 'bread', 'baked_potato', 'pumpkin_pie',
  'golden_carrot', 'rabbit_stew', 'beetroot_soup', 'mushroom_stew',
  'apple', 'carrot', 'melon_slice', 'cookie', 'sweet_berries', 'glow_berries',
  'dried_kelp', 'beef', 'porkchop', 'chicken', 'mutton', 'rabbit', 'cod', 'salmon',
  'potato', 'beetroot'
]

function foodTable (bot) {
  return (bot && bot.registry && bot.registry.foodsByName) || {}
}

function denylistOf (feature) {
  const list = feature && feature.foodDenylist
  return new Set(Array.isArray(list) && list.length ? list : DEFAULT_DENYLIST)
}

function isEdibleFood (bot, item, feature) {
  if (!item || !item.name) return false
  if (!foodTable(bot)[item.name]) return false
  return !denylistOf(feature).has(item.name)
}

function foodPriority (feature) {
  return (feature && Array.isArray(feature.foodPriority) && feature.foodPriority.length)
    ? feature.foodPriority
    : DEFAULT_PRIORITY
}

/** 过滤出可安全食用的食物，按优先级 + 饱食度恢复量排序。 */
function sortFoodItems (bot, feature, items) {
  const table = foodTable(bot)
  const priority = foodPriority(feature)
  const rank = (name) => {
    const index = priority.indexOf(name)
    return index === -1 ? Number.MAX_SAFE_INTEGER : index
  }

  return (items || [])
    .filter((item) => isEdibleFood(bot, item, feature))
    .map((item) => ({
      item,
      points: Number(table[item.name].foodPoints) || 0
    }))
    .sort((a, b) => rank(a.item.name) - rank(b.item.name) ||
      b.points - a.points ||
      String(a.item.name).localeCompare(String(b.item.name)))
}

/** 背包里所有“可安全食用”的食物，按优先级 + 饱食度恢复量排序。 */
function candidateFoods (bot, feature) {
  if (!bot || !bot.inventory || typeof bot.inventory.items !== 'function') return []
  return sortFoodItems(bot, feature, bot.inventory.items())
}

/** 某个已打开容器里的可食用食物。 */
function containerFoods (bot, container, feature) {
  if (!container || typeof container.containerItems !== 'function') return []
  return sortFoodItems(bot, feature, container.containerItems())
}

/**
 * 所有“可安全食用”的食物名。
 * 供背包白名单注册使用：autoEat 启用时，食物不会被 inventoryCleanup 丢掉。
 */
function edibleFoodNames (bot, feature) {
  return Object.keys(foodTable(bot)).filter((name) => isEdibleFood(bot, { name }, feature))
}

/** 把食物白名单注册到连接级 whitelist（没有该服务时静默跳过）。 */
function registerFoodWhitelist (whitelist, bot, feature) {
  if (!whitelist || typeof whitelist.register !== 'function') return
  whitelist.register('autoEat', {
    description: '自动进食：所有可安全食用的食物',
    items: () => edibleFoodNames(bot, feature)
  })
}

/** 背包里可安全食用食物的总数量（按堆叠数量累加）。 */
function countFood (bot, feature) {
  if (!bot || !bot.inventory || typeof bot.inventory.items !== 'function') return 0
  return bot.inventory.items()
    .filter((item) => isEdibleFood(bot, item, feature))
    .reduce((sum, item) => sum + (Number(item.count) || 0), 0)
}

function pickFoodItem (bot, feature) {
  const candidates = candidateFoods(bot, feature)
  return candidates.length ? candidates[0].item : null
}

async function restoreHeldItem (bot, previous, logger) {
  if (!previous || !previous.name) return
  const current = bot.heldItem
  if (current && current.name === previous.name) return
  const stillThere = bot.inventory.items().find((item) => item.name === previous.name)
  if (!stillThere) return
  try {
    await withTimeout(bot.equip(stillThere, 'hand'), 5000, '恢复手持物品超时')
  } catch (err) {
    logger.debug(`恢复手持物品失败：${err.message}`)
  }
}

/**
 * 等服务器把饱食度改上去。
 * bot.consume() 只等服务器的 set_cooldown 包，只代表“服务器收到了使用物品”，
 * 并不保证这一口真的吃到（线上约 8% 的进食会 16 -> 16、15 -> 15）。
 * @returns {Promise<boolean>} before 之后饱食度是否真的上升
 */
function waitFoodIncrease (bot, before, timeoutMs = FOOD_CONFIRM_MS) {
  if (typeof before !== 'number') return Promise.resolve(false)
  const currentFood = () => (typeof bot.food === 'number' ? bot.food : null)
  const now = currentFood()
  if (now !== null && now > before) return Promise.resolve(true)

  const wait = Math.max(0, Number(timeoutMs) || 0)
  // 测试桩/极简 bot 没有事件接口：退化成轮询，行为一致只是不够及时。
  if (typeof bot.on !== 'function' || typeof bot.removeListener !== 'function') {
    return delay(wait).then(() => {
      const value = currentFood()
      return value !== null && value > before
    })
  }

  return new Promise((resolve) => {
    let settled = false
    let timer = null
    const finish = (ok) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try { bot.removeListener('health', onHealth) } catch { /* 连接已关闭 */ }
      resolve(ok)
    }
    const onHealth = () => {
      const value = currentFood()
      if (value !== null && value > before) finish(true)
    }
    timer = setTimeout(() => finish(false), wait)
    if (typeof timer.unref === 'function') timer.unref()
    bot.on('health', onHealth)
    // 注册监听之前 health 包可能已经到了，补一次同步检查。
    onHealth()
  })
}

/**
 * 尝试进食一次（吃到饱食度真的上升为止，最多 EAT_MAX_ATTEMPTS 次）。
 * @param {object} feature features.autoEat 配置（eatThreshold / eatTimeoutMs / foodPriority / foodDenylist）
 * @returns {{ok:boolean, reason:string|null, item:string|null, foodBefore:number|null,
 *   foodAfter:number|null, ineffective:boolean, attempts:number}}
 */
async function eatOnce (bot, feature, logger) {
  const result = {
    ok: false,
    reason: null,
    item: null,
    items: [],
    foodBefore: typeof bot.food === 'number' ? bot.food : null,
    foodAfter: typeof bot.food === 'number' ? bot.food : null,
    ineffective: false,
    attempts: 0
  }

  if (!bot.entity) { result.reason = 'not-spawned'; return result }
  if (typeof bot.food !== 'number') { result.reason = 'unknown-food'; return result }
  if (bot.food >= 20) { result.reason = 'full'; return result }

  // 意外打开的界面会挡住使用物品，先关掉
  if (bot.currentWindow) {
    try { await withTimeout(bot.closeWindow(bot.currentWindow), 3000, '关闭界面超时') } catch { /* 忽略 */ }
  }

  const startedAt = Date.now()
  // 一直吃到饱：饥饿值 20 时服务器会拒绝继续进食，循环自然结束。
  while (bot.food < 20 &&
         result.items.length < EAT_FILL_MAX_ITEMS &&
         Date.now() - startedAt < EAT_FILL_BUDGET_MS) {
    const candidates = candidateFoods(bot, feature)
    if (candidates.length === 0) {
      if (result.items.length === 0) result.reason = 'no-food'
      break
    }

    const chosen = candidates[0].item
    const foodBeforeThisItem = bot.food
    result.item = chosen.name
    let increasedThisItem = false
    let stopped = false

    // 同一个食物最多试两次：线上约 8% 的“吃了没效果”，重试一次通常就生效。
    for (let attempt = 1; attempt <= EAT_MAX_ATTEMPTS && !increasedThisItem && !stopped; attempt++) {
      result.attempts++
      const previous = bot.heldItem
      try {
        if (!previous || previous.slot !== chosen.slot) {
          await withTimeout(bot.equip(chosen, 'hand'), 5000, '切换手持食物超时')
        }

        try {
          await withTimeout(bot.consume(), feature.eatTimeoutMs, '进食超时（服务器未确认）')
        } catch (err) {
          // 兜底：有些服务端不回 entity_status(9)，但食物其实已经被吃掉。
          if (/food is full/i.test(err.message)) throw err
          if (!(await waitFoodIncrease(bot, foodBeforeThisItem, 400))) throw err
          logger.debug(`进食 ${chosen.name} 已生效（服务器未回确认包，按饱食度变化判定）`)
        }

        // 必须等 health 包确认，否则会把“没吃到”当成成功（约 8%）。
        const increased = await waitFoodIncrease(bot, foodBeforeThisItem)
        if (increased) {
          increasedThisItem = true
          result.items.push(chosen.name)
          if (typeof bot.food === 'number') result.foodAfter = bot.food
          logger.debug(`进食一口：${chosen.name}，饱食度 ${foodBeforeThisItem} -> ${result.foodAfter}`)
        } else if (attempt < EAT_MAX_ATTEMPTS) {
          logger.debug(`进食 ${chosen.name} 后饱食度没有上升（${foodBeforeThisItem}），立即重试一次`)
        }
      } catch (err) {
        result.reason = err.message
        if (/food is full/i.test(err.message)) {
          result.reason = 'full'
          stopped = true
          break
        }
        logger.warn(`进食 ${chosen.name} 失败：${err.message}`)
        stopped = true
      } finally {
        try { bot.deactivateItem() } catch { /* 忽略 */ }
        await restoreHeldItem(bot, previous, logger)
      }
    }

    if (!increasedThisItem) {
      // 这一口怎么都吃不到：如果之前已经吃进去一些，保留成果；否则如实标记 ineffective。
      result.ineffective = result.items.length === 0
      if (result.items.length > 0) logger.debug(`进食 ${chosen.name} 未生效，已吃进 ${result.items.length} 个，停止本次进食`)
      break
    }
  }

  if (typeof bot.food === 'number') result.foodAfter = bot.food
  result.ok = result.items.length > 0
  if (result.ok) {
    const names = result.items.length > 1
      ? `${result.items[0]}×${result.items.length}`
      : result.items[0]
    logger.info(`进食完成：${names}，饱食度 ${result.foodBefore} -> ${result.foodAfter}`)
    if (result.foodAfter < 20) {
      logger.warn(`进食后仍未吃饱（${result.foodAfter}/20）：可能是食物不足或服务器未生效`)
    }
  }
  return result
}

/**
 * 从已打开的食物容器中取出食物，直到背包食物达到 targetCount。
 * 只取安全食物，按 foodPriority 顺序取。
 */
async function withdrawFood (bot, container, feature, targetCount, logger) {
  const foods = containerFoods(bot, container, feature)
  let current = countFood(bot, feature)
  let withdrawn = 0

  for (const entry of foods) {
    if (current >= targetCount) break
    const item = entry.item
    const take = Math.min(Number(item.count) || 0, targetCount - current)
    if (take <= 0) continue
    try {
      await withTimeout(
        container.withdraw(item.type, item.metadata, take, item.nbt),
        10000,
        `取出 ${item.name} 超时`
      )
      current += take
      withdrawn += take
    } catch (err) {
      logger.warn(`从食物点位取出 ${item.name} 失败：${err.message}`)
      break
    }
  }

  return { withdrawn, foodAfter: current }
}

/**
 * 去配置的食物点位补货。
 * 容器可以是箱子/陷阱箱/木桶/漏斗；高处容器用 point.stand 指定站位。
 * 本函数不负责任务锁，调用方（autoEat 监控）需要在外面持锁。
 */
async function restockFood (bot, feature, logger, movement) {
  const points = Array.isArray(feature.foodPoints) ? feature.foodPoints : []
  const minFood = Number(feature.minFoodCount) || 0
  const target = Math.max(Number(feature.restockFoodCount) || 0, minFood)
  const before = countFood(bot, feature)

  if (minFood <= 0) return { ok: false, reason: 'disabled', withdrawn: 0, foodBefore: before, foodAfter: before }
  if (before >= minFood) return { ok: true, reason: 'enough', withdrawn: 0, foodBefore: before, foodAfter: before }
  if (points.length === 0) return { ok: false, reason: 'no-points', withdrawn: 0, foodBefore: before, foodAfter: before }
  if (!movement || !movement.available) {
    return { ok: false, reason: 'no-movement', withdrawn: 0, foodBefore: before, foodAfter: before }
  }

  const sorted = points.slice().sort((a, b) => {
    const pa = new Vec3(a.x, a.y, a.z)
    const pb = new Vec3(b.x, b.y, b.z)
    return bot.entity.position.distanceTo(pa) - bot.entity.position.distanceTo(pb)
  })

  for (const point of sorted) {
    const pos = new Vec3(point.x, point.y, point.z)
    const stand = point.stand ? new Vec3(point.stand.x, point.stand.y, point.stand.z) : null
    let block = bot.blockAt(pos)

    if (!block) {
      // 区块还没加载时，先走到站位/点位附近，让服务端把区块发过来。
      try {
        await movement.gotoNear(stand || pos, stand ? 1 : 2, { timeoutMs: FOOD_PATH_TIMEOUT_MS })
        block = bot.blockAt(pos)
      } catch { /* 下面会跳过 */ }
    }
    if (!block || !FOOD_CONTAINER_BLOCKS.has(block.name)) {
      logger.debug(`食物点位 (${point.x},${point.y},${point.z}) 不可用（${block ? block.name : '未加载'}）`)
      continue
    }

    try {
      if (stand) {
        await movement.gotoNear(stand, 1, { timeoutMs: FOOD_PATH_TIMEOUT_MS })
      } else {
        await movement.gotoNear(pos, 2, { timeoutMs: FOOD_PATH_TIMEOUT_MS })
      }
    } catch (err) {
      logger.debug(`前往食物点位 (${point.x},${point.y},${point.z}) 失败：${err.message}`)
      continue
    }

    let container = null
    try {
      if (bot.currentWindow) {
        try { await bot.closeWindow(bot.currentWindow) } catch { /* 忽略 */ }
      }
      container = await withTimeout(
        bot.openContainer(block),
        15000,
        `打开食物点位超时（${point.x},${point.y},${point.z}）`
      )
      const foods = containerFoods(bot, container, feature)
      if (foods.length === 0) {
        logger.debug(`食物点位 (${point.x},${point.y},${point.z}) 里没有可安全食用的食物`)
        continue
      }
      const result = await withdrawFood(bot, container, feature, target, logger)
      if (result.withdrawn > 0) {
        logger.info(`食物补货：从 (${point.x},${point.y},${point.z}) 取出 ${result.withdrawn} 个食物，背包食物 ${before} -> ${result.foodAfter}`)
        return {
          ok: true,
          reason: 'withdrawn',
          withdrawn: result.withdrawn,
          foodBefore: before,
          foodAfter: result.foodAfter,
          point: { x: point.x, y: point.y, z: point.z }
        }
      }
    } catch (err) {
      logger.debug(`使用食物点位 (${point.x},${point.y},${point.z}) 失败：${err.message}`)
    } finally {
      if (container) {
        try { await container.close() } catch { /* 窗口可能已关闭 */ }
      }
    }
  }

  return { ok: false, reason: 'no-food', withdrawn: 0, foodBefore: before, foodAfter: before }
}

/**
 * 饱食度监控：定时检查，低于阈值时调用 eatOnce。
 * 抽成独立函数是为了能单测“自动触发”这条线，而不是只测 eatOnce 本身。
 */
function createFoodMonitor (bot, feature, logger, options = {}) {
  const isActive = typeof options.isActive === 'function' ? options.isActive : () => true
  const isBusy = typeof options.isBusy === 'function' ? options.isBusy : () => false
  const tryAcquire = typeof options.tryAcquire === 'function' ? options.tryAcquire : null
  // 队列模式：排队等锁（进食是最高优先级，值得等几秒），并由任务队列串行执行。
  const acquireLock = typeof options.acquireLock === 'function' ? options.acquireLock : null
  const queue = options.queue && typeof options.queue.enqueue === 'function' ? options.queue : null
  const restockFoodFn = typeof options.restockFood === 'function' ? options.restockFood : null
  const eatThreshold = feature.eatThreshold
  const minFoodCount = Number(feature.minFoodCount) || 0
  const intervalMs = Number(feature.checkIntervalMs) > 0 ? feature.checkIntervalMs : 30000
  let checking = false
  let noFoodWarnedAt = 0
  let restockWarnedAt = 0
  let ineffectiveWarnedAt = 0
  // 没有食物时不要每 30 秒就插队一次：失败后退避 10 分钟，避免反复打断生产任务。
  let nextEatAttemptAt = 0
  let stopped = false

  /**
   * 在任务锁保护下执行动作。
   * 队列模式用 acquire 排队（超时按跳过处理）；旧模式沿用 tryAcquire，拿不到就跳过本轮。
   * 返回 fn 的结果；没有拿到锁/排队超时返回 null。
   */
  async function withTaskLock (name, label, fn) {
    if (acquireLock) {
      let release = null
      try {
        release = await acquireLock(name, EAT_LOCK_TIMEOUT_MS)
      } catch (err) {
        logger.warn(`${label}：等待任务锁失败（${err.message}），本轮跳过`)
        return null
      }
      try {
        return await fn()
      } finally {
        if (release) release()
      }
    }

    // 砍树/开箱等任务正在操作角色时让路；它们会在关键动作之间释放锁。
    if (isBusy()) {
      logger.debug(`${label}：其他任务正在操作角色，跳过本轮`)
      return null
    }
    let release = null
    if (tryAcquire) {
      release = tryAcquire(name)
      if (!release) {
        logger.debug(`${label}：其他任务刚好占用角色，跳过本轮`)
        return null
      }
    }
    try {
      return await fn()
    } finally {
      if (release) release()
    }
  }

  /** 进食结果告警（同一种情况 10 分钟内只提醒一次）。 */
  function reportEatResult (result) {
    if (!result) return
    if (result.reason === 'no-food') {
      const now = Date.now()
      if (now - noFoodWarnedAt > 10 * 60 * 1000) {
        noFoodWarnedAt = now
        logger.error(`饱食度 ${bot.food} 偏低，但背包里没有可安全食用的食物，请尽快补充！`)
      }
      return
    }
    if (result.ineffective) {
      // 已经重试过一次仍然没涨，才认为服务器真的没生效；10 分钟内只提醒一次。
      const now = Date.now()
      if (now - ineffectiveWarnedAt > 10 * 60 * 1000) {
        ineffectiveWarnedAt = now
        logger.warn(`连续 ${result.attempts} 次进食后饱食度仍没有变化（${result.foodBefore}），` +
          '服务器可能未实际生效或食物被拒绝')
      }
    }
  }

  /**
   * 立即尝试进食。
   * 队列任务直接调用它；旧模式由 runCheck 直接调用。饱食度已经恢复时什么都不做。
   */
  async function eatNow () {
    if (stopped || !isActive()) return null
    if (typeof bot.food !== 'number') return null
    if (bot.food > eatThreshold) {
      logger.debug(`饱食度检查：${bot.food} > ${eatThreshold}，暂时不需要进食`)
      return null
    }
    if (Date.now() < nextEatAttemptAt) return null

    const result = await withTaskLock('autoEat', '进食', async () => {
      const foodBefore = bot.food
      logger.info(`饱食度 ${foodBefore} <= 阈值 ${eatThreshold}，开始自动进食`)
      try {
        return await eatOnce(bot, feature, logger)
      } catch (err) {
        logger.error(`自动进食异常：${err.message}`)
        return { ok: false, reason: 'error', foodBefore }
      }
    })
    reportEatResult(result)
    if (result && result.reason === 'no-food') nextEatAttemptAt = Date.now() + NO_FOOD_RETRY_MS
    return result
  }

  /** 背包食物低于 minFoodCount 时去食物点位补货（与饱食度无关）。 */
  async function restockNow () {
    if (stopped || !isActive()) return null
    if (!restockFoodFn || minFoodCount <= 0) return null
    const foodCount = countFood(bot, feature)
    if (foodCount >= minFoodCount) return { ok: true, reason: 'enough', withdrawn: 0 }

    return withTaskLock('autoEat.restock', '食物补货', async () => {
      logger.info(`背包食物 ${foodCount} < ${minFoodCount}，去食物点位补货`)
      try {
        const result = await restockFoodFn()
        if (result && result.ok && (result.reason === 'enough' || result.withdrawn > 0)) return result
        const now = Date.now()
        if (now - restockWarnedAt > 10 * 60 * 1000) {
          restockWarnedAt = now
          logger.error(`背包食物 ${foodCount} < ${minFoodCount}，但食物补货失败` +
            `（${result ? result.reason : 'unknown'}）；请检查食物点位`)
        }
        return result
      } catch (err) {
        logger.error(`食物补货异常：${err.message}`)
        return { ok: false, reason: 'error' }
      }
    })
  }

  async function runCheck () {
    if (typeof bot.food !== 'number') return

    // 1) 背包食物不足：队列模式只入队（后台优先级），旧模式直接去补货。
    if (queue) {
      if (restockFoodFn && minFoodCount > 0 && countFood(bot, feature) < minFoodCount) {
        queue.enqueue('restockFood', { reason: '食物不足' })
      }
    } else {
      await restockNow()
    }

    // 2) 饱食度低于阈值：队列模式下以最高优先级入队（可插队），旧模式直接吃。
    if (bot.food > eatThreshold) {
      logger.debug(`饱食度检查：${bot.food} > ${eatThreshold}，暂时不需要进食`)
      return
    }
    if (queue) {
      // 没有食物时 eatNow() 会退避 10 分钟；这里先看退避时间，避免每 30 秒都入队
      // 一次“必然吃不到”的插队任务，把生产任务反复打断。
      if (Date.now() >= nextEatAttemptAt) {
        queue.enqueue('eat', { reason: `饱食度 ${bot.food} <= ${eatThreshold}` })
      }
      return
    }
    await eatNow()
  }

  const check = async () => {
    if (stopped || !isActive() || checking) return
    checking = true
    try {
      await runCheck()
    } finally {
      checking = false
    }
  }

  const timer = options.autoStart === false ? null : setInterval(check, intervalMs)
  const foodPointCount = Array.isArray(feature.foodPoints) ? feature.foodPoints.length : 0
  logger.info(`饱食度监控已启动：每 ${Math.round(intervalMs / 1000)}s 检查一次，低于 ${eatThreshold} 时自动进食` +
    `${queue ? '（经任务队列插队）' : ''}` +
    `${minFoodCount > 0 ? `；食物 < ${minFoodCount} 时去 ${foodPointCount} 个食物点位补货` : ''}`)

  return {
    check,
    eatNow,
    restockNow,
    stop () {
      stopped = true
      if (timer) clearInterval(timer)
    }
  }
}

module.exports = {
  name: 'autoEat',
  scope: 'connection',
  description: '饱食度低时自动进食；背包食物不足时去食物点位补货',

  // 食物点位：autoEat/food-points/*.toml，每个文件一个点位
  collections: {
    foodPoints: { dir: 'food-points' }
  },

  defaults: {
    enabled: true,
    eatThreshold: 16,
    checkIntervalMs: 30000,
    eatTimeoutMs: 12000,
    foodPriority: null,
    foodDenylist: null,
    minFoodCount: 0,
    restockFoodCount: 64,
    foodPoints: []
  },

  validate (feature) {
    const problems = []
    if (!Number.isInteger(feature.eatThreshold) || feature.eatThreshold < 1 || feature.eatThreshold > 20) {
      problems.push(`eatThreshold 应为 1-20 的整数，收到 ${feature.eatThreshold}`)
    }
    if (!(Number(feature.checkIntervalMs) > 0)) problems.push('checkIntervalMs 必须大于 0')
    if (!(Number(feature.eatTimeoutMs) > 0)) problems.push('eatTimeoutMs 必须大于 0')
    for (const key of ['foodPriority', 'foodDenylist']) {
      const list = feature[key]
      if (list != null && (!Array.isArray(list) || list.some((name) => typeof name !== 'string'))) {
        problems.push(`${key} 必须是字符串数组（或 null）`)
      }
    }
    if (!Number.isInteger(feature.minFoodCount) || feature.minFoodCount < 0) {
      problems.push('minFoodCount 必须是 >= 0 的整数（0 表示关闭食物补货）')
    }
    if (!Number.isInteger(feature.restockFoodCount) || feature.restockFoodCount <= 0) {
      problems.push('restockFoodCount 必须是 > 0 的整数')
    }
    if (Number.isInteger(feature.minFoodCount) && Number.isInteger(feature.restockFoodCount) &&
        feature.minFoodCount > 0 && feature.restockFoodCount < feature.minFoodCount) {
      problems.push('restockFoodCount 不能小于 minFoodCount')
    }

    const foodPoints = feature.foodPoints
    if (!Array.isArray(foodPoints)) {
      problems.push('foodPoints 必须是 { x, y, z } 表数组')
    } else {
      if (foodPoints.length > MAX_FOOD_POINTS) {
        problems.push(`foodPoints 最多 ${MAX_FOOD_POINTS} 个，收到 ${foodPoints.length}`)
      }
      if (Number.isInteger(feature.minFoodCount) && feature.minFoodCount > 0 && foodPoints.length === 0) {
        problems.push('minFoodCount > 0 时 foodPoints 至少配置一个食物点位（或把 minFoodCount 设为 0）')
      }
      const keys = new Set()
      foodPoints.forEach((point, index) => {
        if (!point || typeof point !== 'object' || Array.isArray(point)) {
          problems.push(`foodPoints[${index}] 必须是 { x, y, z } 表`)
          return
        }
        for (const axis of ['x', 'y', 'z']) {
          if (!isFoodCoordinate(axis, point[axis])) {
            problems.push(`foodPoints[${index}].${axis} 必须是 ${foodCoordinateRangeText(axis)} 的整数，收到 ${JSON.stringify(point[axis])}`)
          }
        }
        const key = `${point.x},${point.y},${point.z}`
        if (keys.has(key)) problems.push(`foodPoints 点位重复：${key}`)
        keys.add(key)
        if (point.stand != null) {
          if (!point.stand || typeof point.stand !== 'object' || Array.isArray(point.stand)) {
            problems.push(`foodPoints[${index}].stand 必须是 { x, y, z } 表`)
          } else {
            for (const axis of ['x', 'y', 'z']) {
              if (!isFoodCoordinate(axis, point.stand[axis])) {
                problems.push(`foodPoints[${index}].stand.${axis} 必须是 ${foodCoordinateRangeText(axis)} 的整数`)
              }
            }
          }
        }
      })
    }
    return problems
  },

  create ({ bot, logger, featureConfig, control, movement, whitelist }) {
    registerFoodWhitelist(whitelist, bot, featureConfig)
    let monitor = null
    const tasks = control && control.tasks ? control.tasks : null
    // 任务队列由 taskQueue 模块提供；没启用时退回旧的 tryAcquire 行为。
    const queue = control && control.services && control.services.queue
      ? control.services.queue
      : null

    if (queue && typeof queue.register === 'function') {
      // 进食：最高优先级，可以插队（正在砍树的周期会先暂停）。
      queue.register('eat', {
        label: '进食',
        priority: PRIORITY.URGENT,
        preemptible: false,
        run: () => (monitor ? monitor.eatNow() : null)
      })
      // 食物补货：后台任务，没人排队时才做；被进食插队时立刻停下寻路，别占着任务锁。
      queue.register('restockFood', {
        label: '食物补货',
        priority: PRIORITY.BACKGROUND,
        run: () => (monitor ? monitor.restockNow() : null),
        interrupt: () => { if (movement) movement.stop() }
      })
    }

    return {
      start () {
        control.onSpawn(() => {
          monitor = createFoodMonitor(bot, featureConfig, logger, {
            isActive: control.isActive,
            queue,
            isBusy: () => Boolean(tasks && tasks.isBusy()),
            tryAcquire: tasks
              ? (name) => tasks.tryAcquire(name)
              : null,
            acquireLock: tasks
              ? (name, timeoutMs) => tasks.acquire(name, timeoutMs)
              : null,
            restockFood: () => restockFood(bot, featureConfig, logger, movement)
          })
          control.addCleanup(() => { if (monitor) monitor.stop() })
          // 进服后立刻检查一次，不必等第一个周期
          control.later(1000, () => { if (control.isActive() && monitor) monitor.check() })
        })
      },
      stop () {
        if (monitor) { monitor.stop(); monitor = null }
      }
    }
  },

  // 纯函数导出：单测与工具脚本直接复用
  DEFAULT_DENYLIST,
  DEFAULT_PRIORITY,
  DEFAULT_FOOD_CONTAINER_TYPES,
  FOOD_CONTAINER_BLOCKS,
  MAX_FOOD_POINTS,
  isEdibleFood,
  candidateFoods,
  containerFoods,
  countFood,
  edibleFoodNames,
  registerFoodWhitelist,
  pickFoodItem,
  eatOnce,
  withdrawFood,
  restockFood,
  createFoodMonitor
}
