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
 * 把 entries 里的物品依次存入 points 里的容器。
 * entries: [{ item: mineflayer Item, count: number }]
 * 不负责获取任务锁；调用方需要自己保证不会和其他操作角色/窗口的任务并发。
 * @returns {{deposited:number, remaining:Array<{item:object,count:number}>}}
 */
async function depositItemsToContainers (bot, points, entries, options = {}) {
  const logger = options.logger || null
  const movement = options.movement || null
  const allowedTypes = containerTypeSet(options.containerTypes)
  const pathTimeoutMs = Number(options.pathTimeoutMs) || 30000
  const actionTimeoutMs = Number(options.actionTimeoutMs) || 15000
  const label = options.label || '物品'

  const remaining = (entries || [])
    .map((entry) => ({ item: entry.item, count: Math.max(0, Number(entry.count) || 0) }))
    .filter((entry) => entry.count > 0)
  if (remaining.length === 0) return { deposited: 0, remaining: [] }
  if (!bot || !bot.entity || !movement || !movement.available) {
    return { deposited: 0, remaining }
  }

  const sorted = (points || []).map(normalizePoint)
    .sort((a, b) => bot.entity.position.distanceTo(new Vec3(a.x, a.y, a.z)) -
      bot.entity.position.distanceTo(new Vec3(b.x, b.y, b.z)))

  let deposited = 0
  for (const point of sorted) {
    if (remaining.every((entry) => entry.count <= 0)) break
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
    try {
      if (bot.currentWindow) {
        try { await bot.closeWindow(bot.currentWindow) } catch { /* 忽略 */ }
      }
      container = await withTimeout(
        bot.openContainer(block),
        15000,
        `打开${label}容器超时（${pointKey(point)}）`
      )
      for (const entry of remaining) {
        if (entry.count <= 0) continue
        try {
          await withTimeout(
            container.deposit(entry.item.type, entry.item.metadata, entry.count, entry.item.nbt),
            actionTimeoutMs,
            `存入${label}超时（${pointKey(point)}）`
          )
          deposited += entry.count
          entry.count = 0
        } catch (err) {
          if (logger) logger.debug(`存入${label}失败（${pointKey(point)}）：${err.message}`)
          break
        }
      }
    } catch (err) {
      if (logger) logger.debug(`使用${label}容器 ${pointKey(point)} 失败：${err.message}`)
    } finally {
      if (container) {
        try { await container.close() } catch { /* 窗口可能已关闭 */ }
      }
    }
  }

  return { deposited, remaining: remaining.filter((entry) => entry.count > 0) }
}

/** 存入通用垃圾箱；读 features.trash 配置，自动获取任务锁。 */
async function depositToTrash (bot, trashFeature, entries, options = {}) {
  if (!trashFeature || trashFeature.enabled === false) {
    return { deposited: 0, remaining: entries || [] }
  }
  const points = Array.isArray(trashFeature.points) ? trashFeature.points : []
  if (points.length === 0) return { deposited: 0, remaining: entries || [] }

  let release = null
  const tasks = options.tasks || null
  try {
    if (tasks) release = await tasks.acquire('trash', 15000)
    return await depositItemsToContainers(bot, points, entries, {
      logger: options.logger,
      movement: options.movement,
      containerTypes: trashFeature.containerTypes,
      pathTimeoutMs: options.pathTimeoutMs,
      actionTimeoutMs: options.actionTimeoutMs,
      label: '垃圾'
    })
  } finally {
    if (release) release()
  }
}

module.exports = {
  name: 'trash',
  scope: 'connection',
  description: '通用垃圾箱：把多余物品按点位存入配置的容器',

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
