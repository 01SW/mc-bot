'use strict'

// 功能模块：自动进食（autoEat）。
//
// 设计要点：
//   * 只在 food <= eatThreshold 时进食（满饱食度时服务器本来也不允许进食）；
//   * 绝不动用金苹果/附魔金苹果（浪费）、紫颂果（会把角色随机传送）、
//     以及带有负面效果的食物；
//   * 进食只涉及“切换手持物品 + 使用物品”，不产生任何位移；
//   * 吃完后把原来手持的物品换回来。

const { withTimeout, delay } = require('../util/async')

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

/** 背包里所有“可安全食用”的食物，按优先级 + 饱食度恢复量排序。 */
function candidateFoods (bot, feature) {
  if (!bot || !bot.inventory || typeof bot.inventory.items !== 'function') return []
  const table = foodTable(bot)
  const priority = (feature && Array.isArray(feature.foodPriority) && feature.foodPriority.length)
    ? feature.foodPriority
    : DEFAULT_PRIORITY
  const rank = (name) => {
    const index = priority.indexOf(name)
    return index === -1 ? Number.MAX_SAFE_INTEGER : index
  }

  return bot.inventory.items()
    .filter((item) => isEdibleFood(bot, item, feature))
    .map((item) => ({
      item,
      points: Number(table[item.name].foodPoints) || 0
    }))
    .sort((a, b) => rank(a.item.name) - rank(b.item.name) ||
      b.points - a.points ||
      String(a.item.name).localeCompare(String(b.item.name)))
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
 * 尝试进食一次。
 * @param {object} feature features.autoEat 配置（eatThreshold / eatTimeoutMs / foodPriority / foodDenylist）
 * @returns {{ok:boolean, reason:string|null, item:string|null, foodBefore:number|null, foodAfter:number|null}}
 */
async function eatOnce (bot, feature, logger) {
  const result = {
    ok: false,
    reason: null,
    item: null,
    foodBefore: typeof bot.food === 'number' ? bot.food : null,
    foodAfter: typeof bot.food === 'number' ? bot.food : null
  }

  if (!bot.entity) { result.reason = 'not-spawned'; return result }
  if (typeof bot.food !== 'number') { result.reason = 'unknown-food'; return result }
  if (bot.food >= 20) { result.reason = 'full'; return result }

  // 意外打开的界面会挡住使用物品，先关掉
  if (bot.currentWindow) {
    try { await withTimeout(bot.closeWindow(bot.currentWindow), 3000, '关闭界面超时') } catch { /* 忽略 */ }
  }

  const candidates = candidateFoods(bot, feature)
  if (candidates.length === 0) {
    result.reason = 'no-food'
    return result
  }

  const chosen = candidates[0].item
  result.item = chosen.name
  const previous = bot.heldItem

  try {
    if (!previous || previous.slot !== chosen.slot) {
      await withTimeout(bot.equip(chosen, 'hand'), 5000, '切换手持食物超时')
    }

    try {
      await withTimeout(bot.consume(), feature.eatTimeoutMs, '进食超时（服务器未确认）')
      result.ok = true
    } catch (err) {
      // 兜底：有些服务端不回 entity_status(9)，但食物其实已经被吃掉。
      // 若饱食度确实上升，就按成功处理。
      if (/food is full/i.test(err.message)) throw err
      await delay(300)
      const foodNow = bot.food
      if (typeof foodNow === 'number' && typeof result.foodBefore === 'number' && foodNow > result.foodBefore) {
        result.ok = true
        logger.debug(`进食 ${chosen.name} 已生效（服务器未回确认包，按饱食度变化判定）`)
      } else {
        throw err
      }
    }
  } catch (err) {
    result.reason = err.message
    if (/food is full/i.test(err.message)) {
      result.reason = 'full'
    } else {
      logger.warn(`进食 ${chosen.name} 失败：${err.message}`)
    }
  } finally {
    try { bot.deactivateItem() } catch { /* 忽略 */ }
    await restoreHeldItem(bot, previous, logger)
  }

  result.foodAfter = typeof bot.food === 'number' ? bot.food : result.foodAfter
  if (result.ok) {
    logger.info(`进食完成：${chosen.name}，饱食度 ${result.foodBefore} -> ${result.foodAfter}`)
  }
  return result
}

/**
 * 饱食度监控：定时检查，低于阈值时调用 eatOnce。
 * 抽成独立函数是为了能单测“自动触发”这条线，而不是只测 eatOnce 本身。
 */
function createFoodMonitor (bot, feature, logger, options = {}) {
  const isActive = typeof options.isActive === 'function' ? options.isActive : () => true
  const isBusy = typeof options.isBusy === 'function' ? options.isBusy : () => false
  const tryAcquire = typeof options.tryAcquire === 'function' ? options.tryAcquire : null
  const eatThreshold = feature.eatThreshold
  const intervalMs = Number(feature.checkIntervalMs) > 0 ? feature.checkIntervalMs : 30000
  let eating = false
  let noFoodWarnedAt = 0
  let stopped = false

  const check = async () => {
    if (stopped || !isActive()) return
    if (eating) return
    if (typeof bot.food !== 'number') return
    if (bot.food > eatThreshold) {
      logger.debug(`饱食度检查：${bot.food} > ${eatThreshold}，暂时不需要进食`)
      return
    }

    // 砍树/开箱等任务正在操作角色时让路；它们会在关键动作之间释放锁。
    // 这里用 tryAcquire 而不是排队：进食晚一个周期没关系，不能卡住生产任务。
    if (isBusy()) {
      logger.debug('其他任务正在操作角色，跳过本轮进食检查')
      return
    }
    let release = null
    if (tryAcquire) {
      release = tryAcquire('autoEat')
      if (!release) {
        logger.debug('其他任务刚好占用角色，跳过本轮进食检查')
        return
      }
    }

    logger.info(`饱食度 ${bot.food} <= 阈值 ${eatThreshold}，开始自动进食`)
    eating = true
    try {
      const result = await eatOnce(bot, feature, logger)
      if (result.reason === 'no-food') {
        const now = Date.now()
        if (now - noFoodWarnedAt > 10 * 60 * 1000) {
          noFoodWarnedAt = now
          logger.error(`饱食度 ${bot.food} 偏低，但背包里没有可安全食用的食物，请尽快补充！`)
        }
      } else if (result.ok && result.foodAfter === result.foodBefore) {
        logger.warn('进食后饱食度没有变化，服务器可能未实际生效')
      }
    } catch (err) {
      logger.warn(`自动进食异常：${err.message}`)
    } finally {
      eating = false
      if (release) release()
    }
  }

  const timer = options.autoStart === false ? null : setInterval(check, intervalMs)
  logger.info(`饱食度监控已启动：每 ${Math.round(intervalMs / 1000)}s 检查一次，低于 ${eatThreshold} 时自动进食`)

  return {
    check,
    stop () {
      stopped = true
      if (timer) clearInterval(timer)
    }
  }
}

module.exports = {
  name: 'autoEat',
  scope: 'connection',
  description: '饱食度低于阈值时自动吃背包里的安全食物',

  defaults: {
    enabled: true,
    eatThreshold: 16,
    checkIntervalMs: 30000,
    eatTimeoutMs: 12000,
    foodPriority: null,
    foodDenylist: null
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
    return problems
  },

  create ({ bot, logger, featureConfig, control }) {
    let monitor = null

    return {
      start () {
        control.onSpawn(() => {
          monitor = createFoodMonitor(bot, featureConfig, logger, {
            isActive: control.isActive,
            isBusy: () => Boolean(control.tasks && control.tasks.isBusy()),
            tryAcquire: control.tasks
              ? (name) => control.tasks.tryAcquire(name)
              : null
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
  isEdibleFood,
  candidateFoods,
  pickFoodItem,
  eatOnce,
  createFoodMonitor
}
