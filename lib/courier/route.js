'use strict'

// 物资运输路线的解析、校验与航点细分。
//
// 纯函数：不依赖 mineflayer，也不读全局配置，方便单测，也方便
// tools/courier-live-test.js 和以后的 courier 功能模块共用。
//
// 路线文件结构见 tools/courier-route.example.toml：
//   item / count / maxSegment / segmentTimeoutMs / chunkTimeoutMs / retries / dimension
//   [source] / [destination]   容器坐标，可选 stand 站位
//   [[waypoints]]              拐点；按 maxSegment 自动细分

const fs = require('fs')
const toml = require('@iarna/toml')

const WORLD_MIN_XZ = -30000000
const WORLD_MAX_XZ = 30000000
// 1.21.4 的世界高度范围；跨版本时按需要调整。
const WORLD_MIN_Y = -64
const WORLD_MAX_Y = 320

const DEFAULT_MAX_SEGMENT = 48
const DEFAULT_SEGMENT_TIMEOUT_MS = 60000
const DEFAULT_CHUNK_TIMEOUT_MS = 15000
const DEFAULT_RETRIES = 2

const MIN_MAX_SEGMENT = 8
const MAX_MAX_SEGMENT = 256
const MIN_SEGMENT_TIMEOUT_MS = 5000
const MAX_SEGMENT_TIMEOUT_MS = 600000
const MIN_CHUNK_TIMEOUT_MS = 1000
const MAX_CHUNK_TIMEOUT_MS = 120000
const MAX_RETRIES = 5
const MAX_WAYPOINTS = 1024
const MAX_PATH_POINTS = 20000
const MAX_COUNT = 2304
const DEFAULT_MAX_DEVIATION = 8
const MAX_DEVIATION = 64

const TRAVEL_MODES = new Set(['path', 'tunnel'])

const KNOWN_KEYS = new Set([
  'name',
  'description',
  'item',
  'count',
  'maxSegment',
  'segmentTimeoutMs',
  'chunkTimeoutMs',
  'retries',
  'travelMode',
  'maxDeviation',
  'tunnelSprint',
  'dimension',
  'source',
  'destination',
  'waypoints'
])

function isInteger (value) {
  return typeof value === 'number' && Number.isInteger(value)
}

/**
 * 校验一个坐标表；不合法时把原因写进 problems。
 * @param {object} point
 * @param {string} label
 * @param {string[]} problems
 * @returns {boolean} 是否合法
 */
function coordinateProblems (point, label, problems) {
  if (!point || typeof point !== 'object' || Array.isArray(point)) {
    problems.push(`${label} 必须是 { x, y, z } 表`)
    return false
  }
  let ok = true
  for (const axis of ['x', 'y', 'z']) {
    if (!isInteger(point[axis])) {
      problems.push(`${label}.${axis} 必须是整数，收到 ${JSON.stringify(point[axis])}`)
      ok = false
    }
  }
  // 即使某个轴不是整数也把范围问题一并报出来，避免改一个跑一次。
  if (typeof point.x === 'number' && typeof point.z === 'number' &&
      (point.x < WORLD_MIN_XZ || point.x > WORLD_MAX_XZ ||
       point.z < WORLD_MIN_XZ || point.z > WORLD_MAX_XZ)) {
    problems.push(`${label} 的 x/z 超出世界范围（${WORLD_MIN_XZ}~${WORLD_MAX_XZ}）`)
    ok = false
  }
  if (typeof point.y === 'number' && (point.y < WORLD_MIN_Y || point.y > WORLD_MAX_Y)) {
    problems.push(`${label}.y 超出世界高度（${WORLD_MIN_Y}~${WORLD_MAX_Y}）`)
    ok = false
  }
  return ok
}

function normalizePoint (point) {
  return { x: point.x, y: point.y, z: point.z }
}

function normalizeContainer (point) {
  const out = normalizePoint(point)
  if (point.stand && typeof point.stand === 'object' && !Array.isArray(point.stand)) {
    out.stand = normalizePoint(point.stand)
  }
  return out
}

function normalizeDimension (value) {
  if (value == null) return null
  const text = String(value).trim()
  if (!text) return null
  return text.includes(':') ? text : `minecraft:${text}`
}

function formatPoint (point) {
  if (!point) return '(未知)'
  return `${point.x}, ${point.y}, ${point.z}`
}

/**
 * 解析路线文本。返回 { route, problems }；有问题时 route 仍然返回，
 * 但调用方应先检查 problems（loadRouteFile 会直接抛错）。
 * @param {string} text
 * @param {string} [source] 错误信息里的来源（通常是文件名）
 */
function parseRoute (text, source = '(route)') {
  const problems = []
  let raw
  try {
    raw = toml.parse(text)
  } catch (err) {
    return { route: null, problems: [`${source} 不是合法 TOML：${err.message}`] }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { route: null, problems: [`${source} 顶层必须是表`] }
  }

  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) {
      problems.push(`未知字段 ${key}（可用：${[...KNOWN_KEYS].join(', ')}）`)
    }
  }

  const sourceOk = raw.source ? coordinateProblems(raw.source, 'source', problems) : false
  if (!raw.source) problems.push('缺少 [source]（取货容器坐标）')
  const destinationOk = raw.destination ? coordinateProblems(raw.destination, 'destination', problems) : false
  if (!raw.destination) problems.push('缺少 [destination]（放货容器坐标）')

  for (const key of ['source', 'destination']) {
    const point = raw[key]
    if (point && point.stand != null) {
      coordinateProblems(point.stand, `${key}.stand`, problems)
    }
  }

  if (sourceOk && destinationOk &&
      raw.source.x === raw.destination.x &&
      raw.source.y === raw.destination.y &&
      raw.source.z === raw.destination.z) {
    problems.push('source 与 destination 不能是同一个位置')
  }

  let item = null
  if (raw.item != null) {
    if (typeof raw.item !== 'string' || !raw.item.trim()) {
      problems.push('item 必须是非空字符串（留空表示取源容器第一个非空格子）')
    } else if (/\s/.test(raw.item.trim())) {
      problems.push(`item 不能包含空白：${JSON.stringify(raw.item)}`)
    } else {
      item = raw.item.trim()
    }
  }

  const count = raw.count == null ? 1 : raw.count
  if (!isInteger(count) || count < 1 || count > MAX_COUNT) {
    problems.push(`count 必须是 1~${MAX_COUNT} 的整数`)
  }

  const maxSegment = raw.maxSegment == null ? DEFAULT_MAX_SEGMENT : raw.maxSegment
  if (!isInteger(maxSegment) || maxSegment < MIN_MAX_SEGMENT || maxSegment > MAX_MAX_SEGMENT) {
    problems.push(`maxSegment 必须是 ${MIN_MAX_SEGMENT}~${MAX_MAX_SEGMENT} 的整数`)
  }

  const segmentTimeoutMs = raw.segmentTimeoutMs == null ? DEFAULT_SEGMENT_TIMEOUT_MS : raw.segmentTimeoutMs
  if (!isInteger(segmentTimeoutMs) ||
      segmentTimeoutMs < MIN_SEGMENT_TIMEOUT_MS ||
      segmentTimeoutMs > MAX_SEGMENT_TIMEOUT_MS) {
    problems.push(`segmentTimeoutMs 必须是 ${MIN_SEGMENT_TIMEOUT_MS}~${MAX_SEGMENT_TIMEOUT_MS} 的整数`)
  }

  const chunkTimeoutMs = raw.chunkTimeoutMs == null ? DEFAULT_CHUNK_TIMEOUT_MS : raw.chunkTimeoutMs
  if (!isInteger(chunkTimeoutMs) ||
      chunkTimeoutMs < MIN_CHUNK_TIMEOUT_MS ||
      chunkTimeoutMs > MAX_CHUNK_TIMEOUT_MS) {
    problems.push(`chunkTimeoutMs 必须是 ${MIN_CHUNK_TIMEOUT_MS}~${MAX_CHUNK_TIMEOUT_MS} 的整数`)
  }

  const retries = raw.retries == null ? DEFAULT_RETRIES : raw.retries
  if (!isInteger(retries) || retries < 0 || retries > MAX_RETRIES) {
    problems.push(`retries 必须是 0~${MAX_RETRIES} 的整数`)
  }

  const travelMode = raw.travelMode == null ? 'path' : String(raw.travelMode).trim()
  if (!TRAVEL_MODES.has(travelMode)) {
    problems.push('travelMode 只能是 "path"（A* 寻路）或 "tunnel"（沿拐点直走）')
  }

  const maxDeviation = raw.maxDeviation == null ? DEFAULT_MAX_DEVIATION : raw.maxDeviation
  if (!isInteger(maxDeviation) || maxDeviation < 0 || maxDeviation > MAX_DEVIATION) {
    problems.push(`maxDeviation 必须是 0~${MAX_DEVIATION} 的整数（0 = 关闭偏离检查）`)
  }

  const tunnelSprint = raw.tunnelSprint == null ? true : raw.tunnelSprint
  if (typeof tunnelSprint !== 'boolean') {
    problems.push('tunnelSprint 必须是 true / false')
  }

  const waypoints = []
  if (raw.waypoints != null) {
    if (!Array.isArray(raw.waypoints)) {
      problems.push('waypoints 必须是 [[waypoints]] 数组（每个拐点一个 [[waypoints]] 表）')
    } else if (raw.waypoints.length > MAX_WAYPOINTS) {
      problems.push(`waypoints 最多 ${MAX_WAYPOINTS} 个，收到 ${raw.waypoints.length}`)
    } else {
      raw.waypoints.forEach((point, index) => {
        if (coordinateProblems(point, `waypoints[${index}]`, problems)) {
          waypoints.push(normalizePoint(point))
        }
      })
    }
  }

  const route = {
    name: typeof raw.name === 'string' ? raw.name : null,
    description: typeof raw.description === 'string' ? raw.description : null,
    item,
    count,
    maxSegment,
    segmentTimeoutMs,
    chunkTimeoutMs,
    retries,
    travelMode,
    maxDeviation,
    tunnelSprint,
    dimension: normalizeDimension(raw.dimension),
    source: sourceOk ? normalizeContainer(raw.source) : null,
    destination: destinationOk ? normalizeContainer(raw.destination) : null,
    waypoints
  }
  return { route, problems }
}

/** 读取并校验路线文件；有问题时抛出带 userFacing 标记的错误。 */
function loadRouteFile (file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    const error = new Error(`读不到路线文件 ${file}：${err.message}`)
    error.userFacing = true
    throw error
  }
  const { route, problems } = parseRoute(text, file)
  if (problems.length) {
    const error = new Error(`路线文件 ${file} 有 ${problems.length} 个问题：\n  - ${problems.join('\n  - ')}`)
    error.userFacing = true
    throw error
  }
  return route
}

/**
 * 把“拐点”按 maxSegment 细分成长度受限的航点链。
 * 相邻两个点之间按直线插值，所以相邻拐点之间必须是能直着走的路段
 * （隧道里的直段、直楼梯）；拐弯/台阶变化处要放一个拐点。
 *
 * @param {Array<{x:number,y:number,z:number}>} points
 * @param {number} [maxSegment]
 * @returns {Array<{x:number,y:number,z:number}>}
 */
function subdividePath (points, maxSegment = DEFAULT_MAX_SEGMENT) {
  if (!Array.isArray(points) || points.length === 0) return []
  const limit = Math.max(1, Number(maxSegment) || DEFAULT_MAX_SEGMENT)
  const out = [normalizePoint(points[0])]
  for (let i = 1; i < points.length; i++) {
    const from = normalizePoint(points[i - 1])
    const to = normalizePoint(points[i])
    const dx = to.x - from.x
    const dy = to.y - from.y
    const dz = to.z - from.z
    const horizontal = Math.hypot(dx, dz)
    const steps = Math.max(1, Math.ceil(horizontal / limit))
    for (let step = 1; step <= steps; step++) {
      const t = step / steps
      const point = {
        x: Math.round(from.x + dx * t),
        y: Math.round(from.y + dy * t),
        z: Math.round(from.z + dz * t)
      }
      const last = out[out.length - 1]
      if (last.x === point.x && last.y === point.y && last.z === point.z) continue
      out.push(point)
      if (out.length > MAX_PATH_POINTS) {
        throw new Error(`航点细分后超过 ${MAX_PATH_POINTS} 个点，请调大 maxSegment 或减少拐点`)
      }
    }
  }
  return out
}

/**
 * 点到线段的最短距离（三维）。用于检查机器人有没有偏离航点连线
 * （例如本该走隧道却从地面/洞穴绕过去）。
 */
function pointToSegmentDistance (point, a, b) {
  const abx = b.x - a.x
  const aby = b.y - a.y
  const abz = b.z - a.z
  const apx = point.x - a.x
  const apy = point.y - a.y
  const apz = point.z - a.z
  const lengthSq = abx * abx + aby * aby + abz * abz
  if (lengthSq === 0) return Math.hypot(apx, apy, apz)
  let t = (apx * abx + apy * aby + apz * abz) / lengthSq
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(apx - abx * t, apy - aby * t, apz - abz * t)
}

/** 水平总长度（格）。 */
function routeDistance (points) {
  if (!Array.isArray(points) || points.length < 2) return 0
  let total = 0
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]
    const b = points[i]
    total += Math.hypot(b.x - a.x, b.z - a.z)
  }
  return total
}

module.exports = {
  WORLD_MIN_XZ,
  WORLD_MAX_XZ,
  WORLD_MIN_Y,
  WORLD_MAX_Y,
  DEFAULT_MAX_SEGMENT,
  DEFAULT_SEGMENT_TIMEOUT_MS,
  DEFAULT_CHUNK_TIMEOUT_MS,
  DEFAULT_RETRIES,
  DEFAULT_MAX_DEVIATION,
  MAX_DEVIATION,
  MAX_WAYPOINTS,
  MAX_COUNT,
  parseRoute,
  loadRouteFile,
  subdividePath,
  routeDistance,
  pointToSegmentDistance,
  normalizeDimension,
  formatPoint
}
