'use strict'

// 通用容器存取工具 + 通用垃圾箱功能。
//
// 其他模块可以直接 import：
//   const { depositItemsToContainers, depositToTrash } = require('../features/trash')
//
// trash 本身是一个“目标容器列表”配置；treeFarm 的树苗箱满了以后会把
// 多余树苗存到这里，其他模块以后也可以复用同一套点位。

const { Vec3 } = require('vec3')
const { withTimeout } = require('../util/async')

const DEFAULT_CONTAINER_TYPES = ['chest', 'trapped_chest', 'barrel', 'hopper']
const DEFAULT_LOCK_NAME = 'trash.deposit'
const DEFAULT_LOCK_TIMEOUT_MS = 15000
const MAX_TRASH_POINTS = 32
const MIN_WORLD_Y = -64
const MAX_WORLD_Y = 320
const MAX_HORIZONTAL_COORDINATE = 30000000

function isCoordinate (axis, value) {
  if (!Number.isInteger(value)) return false
  if (axis === 'y') return value >= MIN_WORLD_Y && value <= MAX_WORLD_Y
  return value >= -MAX_HORIZONTAL_COORDINATE && value <= MAX_HORIZONTAL_COORDINATE
}

function coordinateRangeText (axis) {
  return axis === 'y' ? `${MIN_WORLD_Y}..${MAX_WORLD_Y}` : `${-MAX_HORIZONTAL_COORDINATE}..${MAX_HORIZONTAL_COORDINATE}`
}

function normalizePoint (point) {
  return {
    x: point.x,
    y: point.y,
    z: point.z,
    stand: point.stand
      ? { x: point.stand.x, y: point.stand.y, z: point.stand.z }
      : null
  }
}

function pointKey (point) {
  return `${point.x},${point.y},${point.z}`
}

function containerTypeSet (types) {
  if (types instanceof Set) return types
  if (Array.isArray(types) && types.length) return new Set(types)
  return new Set(DEFAULT_CONTAINER_TYPES)
}

/**
 * 按“每个容器”获取任务锁。
 * 走路不持锁：寻路本身已经由 movement 的串行队列排他，把 30s 的寻路时间
 * 借给别的模块只会让生产任务（砍树存箱）等锁超时。
 * @returns {{release:Function|null, busy:boolean}}
 */
async function acquireContainerLock (tasks, { name, timeoutMs, mode }) {
  if (!tasks) return { release: null, busy: false }
  if (mode === 'try') {
    if (typeof tasks.tryAcquire !== 'function') return { release: null, busy: false }
    const release = tasks.tryAcquire(name)
    return { release: release || null, busy: !release }
  }
  if (typeof tasks.acquire !== 'function') return { release: null, busy: false }
  return { release: await tasks.acquire(name, timeoutMs), busy: false }
}

/**
 * 把 entries 里的物品依次存入 points 里的容器。
 * entries: [{ item: mineflayer Item, count: number }]
 * 传了 options.tasks 时，锁只覆盖“开箱 -> 存入 -> 关箱”，走路阶段不持锁。
 * @returns {{deposited:number, remaining:Array<{item:object,count:number}>, busySkips:number}}
 */
async function depositItemsToContainers (bot, points, entries, options = {}) {
  const logger = options.logger || null
  const movement = options.movement || null
  const tasks = options.tasks || null
  const lockName = options.lockName || DEFAULT_LOCK_NAME
  const lockTimeoutMs = Number(options.lockTimeoutMs) || DEFAULT_LOCK_TIMEOUT_MS
  const lockMode = options.lockMode === 'try' ? 'try' : 'wait'
  const allowedTypes = containerTypeSet(options.containerTypes)
  const pathTimeoutMs = Number(options.pathTimeoutMs) || 30000
  const actionTimeoutMs = Number(options.actionTimeoutMs) || 15000
  const label = options.label || '物品'
  let busySkips = 0

  const remaining = (entries || [])
    .map((entry) => ({ item: entry.item, count: Math.max(0, Number(entry.count) || 0) }))
    .filter((entry) => entry.count > 0)
  if (remaining.length === 0) return { deposited: 0, remaining: [], busySkips: 0 }
  if (!bot || !bot.entity || !movement || !movement.available) {
    return { deposited: 0, remaining, busySkips: 0 }
  }

  const sorted = (points || []).map(normalizePoint)
    .sort((a, b) => bot.entity.position.distanceTo(new Vec3(a.x, a.y, a.z)) -
      bot.entity.position.distanceTo(new Vec3(b.x, b.y, b.z)))

  let deposited = 0
  // 可选的“让出检查”：任务被插队时要尽快在安全点停手，不要继续走去下一个容器。
  const aborted = () => typeof options.shouldAbort === 'function' && options.shouldAbort()
  for (const point of sorted) {
    if (remaining.every((entry) => entry.count <= 0)) break
    if (aborted()) break
    const position = new Vec3(point.x, point.y, point.z)
    let block = bot.blockAt(position)
    if (!block && point.stand) {
      try {
        await movement.gotoNear(new Vec3(point.stand.x, point.stand.y, point.stand.z), 1, { timeoutMs: pathTimeoutMs })
        block = bot.blockAt(position)
      } catch { /* 下面会跳过 */ }
    }
    if (!block || !allowedTypes.has(block.name)) {
      if (logger) logger.debug(`存入${label}：点位 ${pointKey(point)} 不是可用容器（${block ? block.name : '未加载'}）`)
      continue
    }
    if (aborted()) break

    try {
      if (point.stand) {
        await movement.gotoNear(new Vec3(point.stand.x, point.stand.y, point.stand.z), 1, { timeoutMs: pathTimeoutMs })
      } else {
        await movement.gotoNear(position, 2, { timeoutMs: pathTimeoutMs })
      }
    } catch (err) {
      if (logger) logger.debug(`存入${label}：前往 ${pointKey(point)} 失败：${err.message}`)
      continue
    }

    let container = null
    let lock = null
    try {
      lock = await acquireContainerLock(tasks, { name: lockName, timeoutMs: lockTimeoutMs, mode: lockMode })
      if (lock.busy) {
        busySkips++
        if (logger) logger.debug(`存入${label}：角色正被其他任务占用，本轮跳过后续容器`)
        break
      }
      if (bot.currentWindow) {
        try { await bot.closeWindow(bot.currentWindow) } catch { /* 忽略 */ }
      }
      container = await withTimeout(
        bot.openContainer(block),
        15000,
        `打开${label}容器超时（${pointKey(point)}）`
      )
      invokeContainerOpen(options, container, block, point)
      for (const entry of remaining) {
        if (entry.count <= 0) continue
        const before = countInventoryItem(bot, entry.item)
        try {
          await withTimeout(
            container.deposit(entry.item.type, entry.item.metadata, entry.count, entry.item.nbt),
            actionTimeoutMs,
            `存入${label}超时（${pointKey(point)}）`
          )
          deposited += entry.count
          entry.count = 0
        } catch (err) {
          // deposit() 失败也可能已经搬了一部分（例如容器只剩几格）：按背包实际减少量记账，
          // 否则日志里的“存箱 N”会比箱子里的真实数量少，运维对不上账。
          const moved = Math.max(0, before - countInventoryItem(bot, entry.item))
          if (moved > 0) {
            const credited = Math.min(moved, entry.count)
            deposited += credited
            entry.count -= credited
          }
          if (logger) logger.debug(`存入${label}失败（${pointKey(point)}）：${err.message}`)
          break
        }
      }
    } catch (err) {
      const message = String((err && err.message) || err)
      if (/等待任务锁超时/.test(message)) {
        // 角色一直被别的任务占着：换下一个容器只会再等满一个超时，留给下一轮。
        busySkips++
        if (logger) logger.debug(`存入${label}：${message}`)
        break
      }
      if (logger) logger.debug(`使用${label}容器 ${pointKey(point)} 失败：${message}`)
    } finally {
      if (container) {
        try { await container.close() } catch { /* 窗口可能已关闭 */ }
      }
      if (lock && lock.release) lock.release()
    }
  }

  return { deposited, remaining: remaining.filter((entry) => entry.count > 0), busySkips }
}

/** 背包里某物品的总数量（按 type + metadata 匹配）。 */
function countInventoryItem (bot, item) {
  if (!bot || !bot.inventory || typeof bot.inventory.items !== 'function') return 0
  let total = 0
  for (const entry of bot.inventory.items()) {
    if (!entry) continue
    if (entry.type !== item.type) continue
    if ((entry.metadata || 0) !== (item.metadata || 0)) continue
    total += entry.count || 0
  }
  return total
}

/**
 * 容器成功打开后的回调（可选）。
 * 用途：让调用方在“真正存东西之前”看到容器的剩余空间，提前告警。
 * 回调异常一律吞掉，不能影响正常存取。
 */
function invokeContainerOpen (options, container, block, point) {
  if (typeof options.onContainerOpen !== 'function') return
  try {
    options.onContainerOpen(container, block, point)
  } catch { /* 回调异常不影响存取 */ }
}

/** 存入通用垃圾箱；读 features.trash 配置，按容器获取任务锁。 */
async function depositToTrash (bot, trashFeature, entries, options = {}) {
  if (!trashFeature || trashFeature.enabled === false) {
    return { deposited: 0, remaining: entries || [], busySkips: 0 }
  }
  const points = Array.isArray(trashFeature.points) ? trashFeature.points : []
  if (points.length === 0) return { deposited: 0, remaining: entries || [], busySkips: 0 }

  return depositItemsToContainers(bot, points, entries, {
    logger: options.logger,
    movement: options.movement,
    tasks: options.tasks,
    lockName: 'trash.deposit',
    pathTimeoutMs: options.pathTimeoutMs,
    actionTimeoutMs: options.actionTimeoutMs,
    containerTypes: trashFeature.containerTypes,
    onContainerOpen: options.onContainerOpen,
    label: '垃圾'
  })
}

module.exports = {
  name: 'trash',
  scope: 'connection',
  description: '通用垃圾箱：把多余物品按点位存入配置的容器',

  // 垃圾箱点位：trash/points/*.toml，每个文件一个点位
  collections: {
    points: { dir: 'points' }
  },

  defaults: {
    enabled: true,
    points: [],
    containerTypes: DEFAULT_CONTAINER_TYPES
  },

  validate (feature) {
    const problems = []
    const points = feature.points
    if (!Array.isArray(points)) {
      problems.push('points 必须是 { x, y, z } 表数组')
    } else {
      if (points.length > MAX_TRASH_POINTS) {
        problems.push(`points 最多 ${MAX_TRASH_POINTS} 个，收到 ${points.length}`)
      }
      const keys = new Set()
      points.forEach((point, index) => {
        if (!point || typeof point !== 'object' || Array.isArray(point)) {
          problems.push(`points[${index}] 必须是 { x, y, z } 表`)
          return
        }
        for (const axis of ['x', 'y', 'z']) {
          if (!isCoordinate(axis, point[axis])) {
            problems.push(`points[${index}].${axis} 必须是 ${coordinateRangeText(axis)} 的整数，收到 ${JSON.stringify(point[axis])}`)
          }
        }
        const key = pointKey(point)
        if (keys.has(key)) problems.push(`points 点位重复：${key}`)
        keys.add(key)
        if (point.stand != null) {
          if (!point.stand || typeof point.stand !== 'object' || Array.isArray(point.stand)) {
            problems.push(`points[${index}].stand 必须是 { x, y, z } 表`)
          } else {
            for (const axis of ['x', 'y', 'z']) {
              if (!isCoordinate(axis, point.stand[axis])) {
                problems.push(`points[${index}].stand.${axis} 必须是 ${coordinateRangeText(axis)} 的整数`)
              }
            }
          }
        }
      })
    }
    if (!Array.isArray(feature.containerTypes) || feature.containerTypes.length === 0) {
      problems.push('containerTypes 必须是非空字符串数组')
    } else {
      const allowed = new Set(DEFAULT_CONTAINER_TYPES)
      for (const name of feature.containerTypes) {
        if (!allowed.has(name)) {
          problems.push(`containerTypes 不支持 "${name}"（可用：${DEFAULT_CONTAINER_TYPES.join(', ')}）`)
        }
      }
    }
    return problems
  },

  create () {
    return {
      start () {},
      stop () {}
    }
  },

  DEFAULT_CONTAINER_TYPES,
  depositItemsToContainers,
  depositToTrash
}
