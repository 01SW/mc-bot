'use strict'

// 物资运输走测（v0）：验证长距离航点行走、区块加载、开箱取货/放货。
//
//   node tools/courier-live-test.js --route=tools/courier-route.example.toml
//   node tools/courier-live-test.js --route=data/courier-route.toml --dry-run
//   node tools/courier-live-test.js --route=... --config=data/config --max-segment=32
//
// 路线 = 进服点 → 拐点 → 源容器；取货后原路返回 → 目标容器。
// 会真实移动、开箱、取放 1 件物品（--dry-run 只开箱查看，不取放）。
//
// 只适合在测试服或你自己搭好的安全通道里运行；不要在危险地形/玩家附近测试。

const fs = require('fs')
const path = require('path')
const mineflayer = require('mineflayer')
const { Vec3 } = require('vec3')
const { loadConfig } = require('../lib/config')
const { createAuthProvider } = require('../lib/auth')
const { Logger } = require('../lib/logger')
const { buildBotOptions } = require('../lib/connection')
const { installTickEndFix } = require('../lib/protocol/movement')
const { createMovement } = require('../lib/movement')
const { formatPosition, formatDuration, describeReason } = require('../lib/util/format')
const { delay, withTimeout } = require('../lib/util/async')
const {
  loadRouteFile,
  subdividePath,
  pointToSegmentDistance,
  normalizeDimension,
  formatPoint
} = require('../lib/courier/route')

const ROOT = path.join(__dirname, '..')
const ARRIVE_TOLERANCE = 3
const REACH_DISTANCE = 4.5
const OPEN_TIMEOUT_MS = 10000

function usageError (message) {
  const err = new Error(message)
  err.userFacing = true
  return err
}

function parseInteger (value, flag, min, max) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) {
    throw usageError(`${flag} 需要 ${min}~${max} 的整数，收到 ${value}`)
  }
  return number
}

function parseSeconds (value, flag, min, max) {
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds < min || seconds > max) {
    throw usageError(`${flag} 需要 ${min}~${max} 秒，收到 ${value}`)
  }
  return Math.round(seconds * 1000)
}

function parseArgs (argv) {
  const args = {
    config: null,
    route: null,
    dryRun: false,
    verbose: false,
    version: null,
    maxSegment: null,
    travelMode: null,
    maxDeviation: null,
    segmentTimeoutMs: null,
    chunkTimeoutMs: null,
    retries: null,
    timeoutMs: 30 * 60 * 1000,
    help: false
  }
  for (const arg of argv.slice(2)) {
    if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--dry-run') args.dryRun = true
    else if (arg === '--verbose' || arg === '-v') args.verbose = true
    else if (arg.startsWith('--config=')) args.config = arg.slice('--config='.length)
    else if (arg.startsWith('--route=')) args.route = arg.slice('--route='.length)
    else if (arg.startsWith('--version=')) args.version = arg.slice('--version='.length)
    else if (arg.startsWith('--max-segment=')) {
      args.maxSegment = parseInteger(arg.slice('--max-segment='.length), '--max-segment', 8, 256)
    } else if (arg.startsWith('--travel-mode=')) {
      const mode = arg.slice('--travel-mode='.length)
      if (mode !== 'path' && mode !== 'tunnel') throw usageError('--travel-mode 只能是 path 或 tunnel')
      args.travelMode = mode
    } else if (arg.startsWith('--max-deviation=')) {
      args.maxDeviation = parseInteger(arg.slice('--max-deviation='.length), '--max-deviation', 0, 64)
    } else if (arg.startsWith('--segment-timeout=')) {
      args.segmentTimeoutMs = parseSeconds(arg.slice('--segment-timeout='.length), '--segment-timeout', 5, 600)
    } else if (arg.startsWith('--chunk-timeout=')) {
      args.chunkTimeoutMs = parseSeconds(arg.slice('--chunk-timeout='.length), '--chunk-timeout', 1, 120)
    } else if (arg.startsWith('--retries=')) {
      args.retries = parseInteger(arg.slice('--retries='.length), '--retries', 0, 5)
    } else if (arg.startsWith('--timeout=')) {
      args.timeoutMs = parseSeconds(arg.slice('--timeout='.length), '--timeout', 10, 24 * 3600)
    } else {
      throw usageError(`未知参数: ${arg}（用 --help 查看用法）`)
    }
  }
  return args
}

function printHelp () {
  console.log(`物资运输走测（v0）——验证长距离航点行走 + 开箱取放

用法: node tools/courier-live-test.js --route=路线文件.toml [选项]

  --route=文件          路线 TOML（必填，示例见 tools/courier-route.example.toml）
  --config=目录         配置目录（默认 data/config）
  --dry-run             只走路线、开箱查看，不真正取货/放货
  --max-segment=格      覆盖路线里的 maxSegment（8~256）
  --travel-mode=模式    覆盖路线里的 travelMode：path（A* 寻路）/ tunnel（沿拐点直走）
  --max-deviation=格    覆盖 path 模式的偏离上限（0 = 关闭）
  --segment-timeout=秒  单段寻路超时（覆盖路线配置）
  --chunk-timeout=秒    等待目标区块加载超时
  --retries=次数        单段失败重试次数（0~5）
  --timeout=秒          整趟总超时（默认 1800）
  --version=版本        临时覆盖协议版本
  -v, --verbose         调试日志
  -h, --help            显示帮助

路线 = 进服点 → 拐点 → 源容器；取货后原路返回 → 目标容器。
[[waypoints]] 只填拐点，脚本按 maxSegment 自动细分。
只适合在测试服或你自己搭好的安全通道里运行。`)
}

function applyOverrides (route, args) {
  if (args.maxSegment != null) route.maxSegment = args.maxSegment
  if (args.travelMode != null) route.travelMode = args.travelMode
  if (args.maxDeviation != null) route.maxDeviation = args.maxDeviation
  if (args.segmentTimeoutMs != null) route.segmentTimeoutMs = args.segmentTimeoutMs
  if (args.chunkTimeoutMs != null) route.chunkTimeoutMs = args.chunkTimeoutMs
  if (args.retries != null) route.retries = args.retries
}

function waitForSpawn (bot, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${timeoutMs}ms 内没有进入服务器`)), timeoutMs)
    bot.once('spawn', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

function horizontalDistance (a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z)
}

function countItem (bot, name) {
  return bot.inventory.items()
    .filter((item) => item.name === name)
    .reduce((sum, item) => sum + item.count, 0)
}

function findContainerItem (container, itemName) {
  for (let slot = 0; slot < container.inventoryStart; slot++) {
    const item = container.slots[slot]
    if (!item) continue
    if (!itemName || item.name === itemName) return { slot, item }
  }
  return null
}

function checkDimension (bot, route) {
  if (!route.dimension) return null
  const current = normalizeDimension(bot.game && bot.game.dimension)
  if (!current) return null
  return current === route.dimension ? null : `维度不符：路线要求 ${route.dimension}，当前 ${current}`
}

function checkItemName (bot, route) {
  if (!route.item) return null
  const table = bot.registry && bot.registry.itemsByName
  if (table && table[route.item]) return null
  return `未知物品名：${route.item}（用 minecraft 的物品 id，例如 ominous_bottle）`
}

async function waitForBlockLoaded (bot, point, timeoutMs, state) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (state.fatal || state.aborted) throw new Error(state.fatal || '已中止')
    const block = bot.blockAt(new Vec3(point.x, point.y, point.z))
    if (block) return Date.now() - startedAt
    await delay(250)
  }
  throw new Error(`等待区块加载超时：${formatPoint(point)}`)
}

async function waitForCount (bot, name, minimum) {
  let count = countItem(bot, name)
  for (let i = 0; i < 10 && count < minimum; i++) {
    await delay(200)
    count = countItem(bot, name)
  }
  return count
}

async function waitForCountBelow (bot, name, maximum) {
  let count = countItem(bot, name)
  for (let i = 0; i < 10 && count >= maximum; i++) {
    await delay(200)
    count = countItem(bot, name)
  }
  return count
}

function printSegment (segment) {
  const status = segment.ok ? 'ok' : `失败：${segment.error}`
  console.log(`  [${String(segment.index).padStart(3)}] ${segment.from} -> ${segment.to}  ` +
    `${segment.distance.toFixed(1).padStart(6)} 格  ` +
    `等区块 ${String(segment.chunkWaitMs).padStart(5)}ms  ` +
    `段耗时 ${formatDuration(segment.segmentMs).padStart(6)}  ` +
    `${segment.attempts > 1 ? `尝试 ${segment.attempts} 次  ` : ''}${status}`)
}

function startDeviationGuard (bot, movement, from, to, maxDeviation, state) {
  if (!maxDeviation || maxDeviation <= 0) return () => {}
  const timer = setInterval(() => {
    if (!bot.entity) return
    const distance = pointToSegmentDistance(bot.entity.position, from, to)
    if (distance > maxDeviation) {
      state.deviation = `偏离航点连线 ${distance.toFixed(1)} 格（上限 ${maxDeviation}）`
      try { movement.stop() } catch { /* 连接可能已关闭 */ }
    }
  }, 500)
  return () => clearInterval(timer)
}

/**
 * 走一条航点链。path 模式用 A* 寻路，tunnel 模式直接朝拐点走。
 * 失败不跳过，直接中止整条链。
 */
async function walkPath (bot, movement, points, route, state, logger, label) {
  if (route.travelMode === 'tunnel') {
    return walkTunnel(bot, movement, points, route, state, logger, label)
  }
  return walkWithPathfinder(bot, movement, points, route, state, logger, label)
}

/**
 * A* 模式：每段先等目标区块加载，再 gotoNear。
 * 段内每 0.5 秒检查一次“离航点连线多远”，超过 maxDeviation 就中止——
 * 这一步专门用来抓“本该走隧道却从地面/洞穴绕过去”。
 */
async function walkWithPathfinder (bot, movement, points, route, state, logger, label) {
  const path = subdividePath(points, route.maxSegment)
  const segments = []
  logger.info(`${label}：${points.length} 个拐点，细分 ${path.length - 1} 段` +
    `（A* 寻路，偏离上限 ${route.maxDeviation || '关闭'} 格）`)
  for (let i = 1; i < path.length; i++) {
    if (state.fatal || state.aborted) {
      return { segments, ok: false, error: state.fatal || '已中止' }
    }
    const target = path[i]
    const from = bot.entity.position.clone()
    const segment = {
      index: segments.length + 1,
      leg: label,
      from: formatPoint(from),
      to: formatPoint(target),
      distance: horizontalDistance(from, target),
      chunkWaitMs: 0,
      segmentMs: 0,
      attempts: 0,
      ok: false,
      error: null
    }
    const startedAt = Date.now()
    try {
      const chunkStartedAt = Date.now()
      await waitForBlockLoaded(bot, target, route.chunkTimeoutMs, state)
      segment.chunkWaitMs = Date.now() - chunkStartedAt
      await movement.waitForChunks(route.chunkTimeoutMs)

      let lastError = null
      for (let attempt = 1; attempt <= route.retries + 1; attempt++) {
        segment.attempts = attempt
        if (state.fatal || state.aborted) throw new Error(state.fatal || '已中止')
        state.deviation = null
        const stopGuard = startDeviationGuard(bot, movement, from, target, route.maxDeviation, state)
        try {
          await movement.gotoNear(target, 1, { timeoutMs: route.segmentTimeoutMs })
          const remaining = horizontalDistance(bot.entity.position, target)
          if (remaining <= ARRIVE_TOLERANCE) {
            segment.ok = true
            lastError = null
            break
          }
          lastError = `到达偏差 ${remaining.toFixed(1)} 格`
        } catch (err) {
          lastError = state.deviation || err.message
        } finally {
          stopGuard()
        }
        if (attempt <= route.retries) {
          logger.debug(`${label} 第 ${segment.index} 段第 ${attempt} 次失败：${lastError}，重试`)
          await delay(500)
          await movement.waitForChunks(route.chunkTimeoutMs)
        }
      }
      if (!segment.ok) throw new Error(lastError || '寻路失败')
    } catch (err) {
      segment.error = err.message
    }
    segment.segmentMs = Math.max(0, Date.now() - startedAt - segment.chunkWaitMs)
    segments.push(segment)
    printSegment(segment)
    logger.info(`${label} 第 ${segment.index} 段 ${segment.from} -> ${segment.to}，` +
      `距离 ${segment.distance.toFixed(1)} 格，等区块 ${segment.chunkWaitMs}ms，` +
      `段耗时 ${segment.segmentMs}ms，尝试 ${segment.attempts} 次，` +
      `${segment.ok ? 'ok' : `失败：${segment.error}`}`)
    if (!segment.ok) {
      return { segments, ok: false, error: `${label}第 ${segment.index} 段失败：${segment.error}` }
    }
  }
  return { segments, ok: true, error: null }
}

/**
 * tunnel 模式：不做 A*，直接朝下一个拐点按住前进。第一段（进服点 → 隧道入口）
 * 仍用 A*，避免从出生点直线穿墙；之后卡住会跳一下，仍卡住就退回 A* 走这一段。
 */
async function walkTunnel (bot, movement, points, route, state, logger, label) {
  const targets = points.slice(1)
  const segments = []
  logger.info(`${label}：${targets.length} 个拐点（tunnel 模式，直走，不做 A*）`)
  for (let i = 0; i < targets.length; i++) {
    if (state.fatal || state.aborted) {
      return { segments, ok: false, error: state.fatal || '已中止' }
    }
    const target = targets[i]
    const from = bot.entity.position.clone()
    const segment = {
      index: segments.length + 1,
      leg: label,
      from: formatPoint(from),
      to: formatPoint(target),
      distance: horizontalDistance(from, target),
      chunkWaitMs: 0,
      segmentMs: 0,
      attempts: 1,
      ok: false,
      error: null
    }
    const startedAt = Date.now()
    try {
      if (i === 0) {
        // 第一段是“进服点 → 隧道入口”，仍用 A*；先等入口区块加载。
        await waitForBlockLoaded(bot, target, route.chunkTimeoutMs, state)
        await movement.waitForChunks(route.chunkTimeoutMs)
        await movement.gotoNear(target, 1, { timeoutMs: route.segmentTimeoutMs })
      } else {
        await walkStraightTo(bot, movement, target, route, state, logger)
      }
      segment.ok = true
    } catch (err) {
      segment.error = err.message
    }
    segment.segmentMs = Math.max(0, Date.now() - startedAt)
    segments.push(segment)
    printSegment(segment)
    logger.info(`${label} 第 ${segment.index} 段 ${segment.from} -> ${segment.to}，` +
      `距离 ${segment.distance.toFixed(1)} 格，段耗时 ${segment.segmentMs}ms，` +
      `${segment.ok ? 'ok' : `失败：${segment.error}`}`)
    if (!segment.ok) {
      return { segments, ok: false, error: `${label}第 ${segment.index} 段失败：${segment.error}` }
    }
  }
  return { segments, ok: true, error: null }
}

async function walkStraightTo (bot, movement, target, route, state, logger) {
  const startedAt = Date.now()
  const start = bot.entity.position.clone()
  const distance = horizontalDistance(start, target)
  const timeoutMs = Math.max(route.segmentTimeoutMs, Math.ceil(distance / 3) * 1000 + 15000)
  const targetEye = new Vec3(target.x + 0.5, target.y + 1.6, target.z + 0.5)
  let lastProgressAt = Date.now()
  let lastPosition = start
  let lookAtAt = 0
  let stuckTries = 0
  try {
    while (true) {
      if (state.fatal || state.aborted) throw new Error(state.fatal || '已中止')
      if (Date.now() - startedAt > timeoutMs) throw new Error(`直走超时（${formatPoint(target)}）`)
      const position = bot.entity.position
      const horizontal = Math.hypot(position.x - target.x, position.z - target.z)
      const vertical = Math.abs(position.y - target.y)
      if (horizontal <= 1.5 && vertical <= 1.5) break
      const now = Date.now()
      if (now - lookAtAt > 200) {
        lookAtAt = now
        try { await bot.lookAt(targetEye, true) } catch { /* 转向失败时继续走 */ }
      }
      bot.setControlState('forward', true)
      if (route.tunnelSprint) bot.setControlState('sprint', true)
      await delay(100)
      // delay 之后重新读位置：mineflayer 可能替换 position 对象，不能跨 await 持有引用。
      const after = bot.entity.position
      if (after.distanceTo(lastPosition) > 0.3) {
        lastPosition = after.clone()
        lastProgressAt = now
        stuckTries = 0
      } else if (now - lastProgressAt > 2000) {
        stuckTries += 1
        if (stuckTries <= 2) {
          logger.debug(`直走卡住，跳一下（第 ${stuckTries} 次）`)
          bot.setControlState('jump', true)
          await delay(250)
          bot.setControlState('jump', false)
          lastProgressAt = Date.now()
        } else {
          logger.warn('直走卡住，退回 A* 走这一段')
          await movement.gotoNear(target, 1, { timeoutMs: route.segmentTimeoutMs })
          return
        }
      }
    }
  } finally {
    bot.setControlState('forward', false)
    bot.setControlState('sprint', false)
    bot.setControlState('jump', false)
  }
}

async function openContainerAt (bot, point, label) {
  const position = new Vec3(point.x, point.y, point.z)
  const block = bot.blockAt(position)
  if (!block) throw new Error(`${label}位置没有加载：${formatPoint(point)}`)
  const distance = bot.entity.position.distanceTo(position.offset(0.5, 0.5, 0.5))
  if (distance > REACH_DISTANCE) {
    throw new Error(`离${label} ${distance.toFixed(1)} 格（>${REACH_DISTANCE}），检查 stand 或航点`)
  }
  try {
    return await withTimeout(bot.openContainer(block), OPEN_TIMEOUT_MS, `打开${label}超时`)
  } catch (err) {
    throw new Error(`打开${label}失败（${formatPoint(point)}）：${err.message}`)
  }
}

async function takeFromSource (bot, route, dryRun) {
  await delay(300)
  const container = await openContainerAt(bot, route.source, '源容器')
  try {
    const found = findContainerItem(container, route.item)
    if (!found) {
      throw new Error(route.item ? `源容器里没有 ${route.item}` : '源容器是空的')
    }
    const item = found.item
    const count = Math.min(route.count, item.count)
    const before = countItem(bot, item.name)
    if (dryRun) {
      console.log(`  演练：会从源容器取 ${item.name} x${count}（背包现有 ${before}）`)
      return { name: item.name, count, before, after: before, dryRun: true }
    }
    await container.withdraw(item.type, item.metadata, count, item.nbt)
    const after = await waitForCount(bot, item.name, before + 1)
    if (after <= before) throw new Error(`取货后背包里没有 ${item.name}（${before} -> ${after}）`)
    console.log(`  取货：${item.name} x${after - before}（背包 ${before} -> ${after}）`)
    return { name: item.name, count: after - before, before, after, dryRun: false }
  } finally {
    container.close()
    await delay(200)
  }
}

async function depositToDestination (bot, route, taken, dryRun) {
  await delay(300)
  const container = await openContainerAt(bot, route.destination, '目标容器')
  try {
    const item = bot.inventory.items().find((entry) => entry.name === taken.name)
    if (!item) throw new Error(`背包里找不到要存入的 ${taken.name}`)
    const count = Math.min(taken.count, item.count)
    const before = countItem(bot, item.name)
    if (dryRun) {
      console.log(`  演练：会向目标容器存入 ${item.name} x${count}（背包现有 ${before}）`)
      return { name: item.name, count, before, after: before, dryRun: true }
    }
    await container.deposit(item.type, item.metadata, count, item.nbt)
    const after = await waitForCountBelow(bot, item.name, before)
    if (after >= before) throw new Error(`存箱后背包里还有 ${item.name}（${before} -> ${after}）`)
    console.log(`  放货：${item.name} x${before - after}（背包 ${before} -> ${after}）`)
    return { name: item.name, count: before - after, before, after, dryRun: false }
  } finally {
    container.close()
    await delay(200)
  }
}

function finishReport (report) {
  report.finishedAt = Date.now()
  report.totals.segments = report.segments.length
  report.totals.distance = report.segments.reduce((sum, segment) => sum + segment.distance, 0)
  report.totals.segmentMs = report.segments.reduce((sum, segment) => sum + segment.segmentMs, 0)
  report.totals.chunkWaitMs = report.segments.reduce((sum, segment) => sum + segment.chunkWaitMs, 0)
  report.success = report.errors.length === 0 &&
    report.segments.length > 0 &&
    report.segments.every((segment) => segment.ok) &&
    Boolean(report.pickup) &&
    Boolean(report.deposit)
  return report
}

async function runRoute (bot, movement, route, args, state, logger) {
  const report = {
    routeFile: args.route,
    startedAt: Date.now(),
    finishedAt: null,
    dryRun: args.dryRun,
    travelMode: route.travelMode,
    maxDeviation: route.maxDeviation,
    tunnelSprint: route.tunnelSprint,
    dimension: route.dimension,
    source: route.source,
    destination: route.destination,
    item: route.item,
    count: route.count,
    segments: [],
    pickup: null,
    deposit: null,
    totals: { segments: 0, distance: 0, segmentMs: 0, chunkWaitMs: 0 },
    errors: [],
    success: false
  }

  const start = bot.entity.position.clone()
  const outboundPoints = [
    { x: start.x, y: start.y, z: start.z },
    ...route.waypoints,
    route.source.stand || route.source
  ]
  const outbound = await walkPath(bot, movement, outboundPoints, route, state, logger, '去程')
  report.segments.push(...outbound.segments)
  if (!outbound.ok) {
    report.errors.push(outbound.error)
    return finishReport(report)
  }

  try {
    report.pickup = await takeFromSource(bot, route, args.dryRun)
  } catch (err) {
    report.errors.push(`取货失败：${err.message}`)
    return finishReport(report)
  }

  const backStart = bot.entity.position.clone()
  const inboundPoints = [
    { x: backStart.x, y: backStart.y, z: backStart.z },
    ...route.waypoints.slice().reverse(),
    route.destination.stand || route.destination
  ]
  const inbound = await walkPath(bot, movement, inboundPoints, route, state, logger, '回程')
  report.segments.push(...inbound.segments)
  if (!inbound.ok) {
    report.errors.push(inbound.error)
    return finishReport(report)
  }

  try {
    report.deposit = await depositToDestination(bot, route, report.pickup, args.dryRun)
  } catch (err) {
    report.errors.push(`放货失败：${err.message}`)
  }
  return finishReport(report)
}

function printReport (report, args) {
  console.log('')
  console.log('========== 走测报告 ==========')
  console.log(`分段：${report.totals.segments} 段，水平总长 ${report.totals.distance.toFixed(1)} 格`)
  console.log(`段耗时：${formatDuration(report.totals.segmentMs)}，等区块：${formatDuration(report.totals.chunkWaitMs)}`)
  if (report.pickup) {
    const pickup = report.pickup
    console.log(`${pickup.dryRun ? '演练取货' : '取货'}：${pickup.name} x${pickup.count}（背包 ${pickup.before} -> ${pickup.after}）`)
  }
  if (report.deposit) {
    const deposit = report.deposit
    console.log(`${deposit.dryRun ? '演练放货' : '放货'}：${deposit.name} x${deposit.count}（背包 ${deposit.before} -> ${deposit.after}）`)
  }
  if (report.errors.length) {
    console.log('失败原因：')
    for (const error of report.errors) console.log(`  - ${error}`)
  }
  console.log(`总耗时：${formatDuration(report.finishedAt - report.startedAt)}`)
  console.log(`结果：${report.success ? '通过' : '失败'}${args.dryRun ? '（dry-run，未真正取放）' : ''}`)
  console.log('==============================')
}

function writeReport (report) {
  const dir = path.join(ROOT, 'data', 'logs')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'courier-live-report.json')
  fs.writeFileSync(file, JSON.stringify(report, null, 2))
  console.log(`报告已写入：${file}`)
}

async function main () {
  const args = parseArgs(process.argv)
  if (args.help) {
    printHelp()
    return 0
  }
  if (!args.route) {
    printHelp()
    console.error('\n[错误] 缺少 --route=路线文件.toml')
    return 1
  }

  const route = loadRouteFile(args.route)
  applyOverrides(route, args)
  const config = loadConfig(args.config || undefined)
  if (args.version) config.server.version = args.version

  const logger = new Logger({
    dir: path.join(ROOT, 'data', 'logs'),
    file: 'courier-live.log',
    level: args.verbose ? 'debug' : 'info'
  })

  console.log('========== 物资运输走测 ==========')
  console.log(`路线：${args.route}${route.name ? `（${route.name}）` : ''}`)
  console.log(`源容器：${formatPoint(route.source)}${route.source.stand ? `，站位 ${formatPoint(route.source.stand)}` : ''}`)
  console.log(`目标容器：${formatPoint(route.destination)}${route.destination.stand ? `，站位 ${formatPoint(route.destination.stand)}` : ''}`)
  console.log(`物品：${route.item || '(源容器第一个非空槽)'} x${route.count}${args.dryRun ? '  [dry-run]' : ''}`)
  console.log(`拐点：${route.waypoints.length} 个，细分上限 ${route.maxSegment} 格` +
    (route.waypoints.length === 0 ? '（没有拐点，按直线细分，可能穿地形）' : ''))
  console.log(`单段超时：${route.segmentTimeoutMs}ms，区块超时：${route.chunkTimeoutMs}ms，重试：${route.retries}`)
  console.log(`行走模式：${route.travelMode}${route.travelMode === 'path' ? `（偏离上限 ${route.maxDeviation} 格）` : `（冲刺 ${route.tunnelSprint ? '开' : '关'}）`}`)
  console.log('')

  const auth = createAuthProvider(config, logger, path.join(ROOT, 'data', 'session.json'))
  const session = await auth.ensureSession({})
  const bot = mineflayer.createBot(buildBotOptions(session, config))
  installTickEndFix(bot, logger)
  const movement = createMovement(bot, logger)

  const state = { fatal: null, aborted: false, finished: false }
  bot.on('kicked', (reason) => { state.fatal = state.fatal || `被踢出：${describeReason(reason)}` })
  bot.on('error', (err) => { state.fatal = state.fatal || `连接错误：${err.message}` })
  bot.on('end', (reason) => {
    if (!state.finished) state.fatal = state.fatal || `连接结束：${reason}`
  })
  bot.on('death', () => { state.fatal = state.fatal || '角色死亡' })

  const timer = setTimeout(() => {
    state.aborted = true
    state.fatal = state.fatal || `超过 ${formatDuration(args.timeoutMs)} 仍未完成，已中止`
    try { movement.stop() } catch { /* 连接可能已关闭 */ }
  }, args.timeoutMs)

  let code = 1
  try {
    await waitForSpawn(bot, 20000)
    await delay(1000)
    console.log(`进服位置：${formatPosition(bot.entity.position)}，维度 ${(bot.game && bot.game.dimension) || '(未知)'}`)
    if (!movement.available) throw new Error(`移动能力不可用：${movement.unavailableReason}`)
    const dimensionError = checkDimension(bot, route)
    if (dimensionError) throw new Error(dimensionError)
    const itemError = checkItemName(bot, route)
    if (itemError) throw new Error(itemError)

    const report = await runRoute(bot, movement, route, args, state, logger)
    printReport(report, args)
    writeReport(report)
    code = report.success ? 0 : 1
  } catch (err) {
    console.error(`\n[失败] ${err.message}`)
    if (!err.userFacing && err.stack) console.error(err.stack)
  } finally {
    clearTimeout(timer)
    state.finished = true
    try { movement.close() } catch { /* 已关闭 */ }
    try { bot.quit('done') } catch { /* 已断开 */ }
    await delay(1200)
  }
  return code
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`\n[失败] ${err.message}`)
    if (!err.userFacing && err.stack) console.error(err.stack)
    process.exit(1)
  })
