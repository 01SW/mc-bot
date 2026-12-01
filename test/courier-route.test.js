'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const {
  parseRoute,
  loadRouteFile,
  subdividePath,
  routeDistance,
  pointToSegmentDistance,
  normalizeDimension,
  formatPoint,
  DEFAULT_MAX_SEGMENT
} = require('../lib/courier/route')

const VALID = `
name = "农场A → 基地"
item = "ominous_bottle"
count = 2
maxSegment = 48
segmentTimeoutMs = 60000
chunkTimeoutMs = 15000
retries = 1

[source]
x = 100
y = 64
z = 100
stand = { x = 101, y = 64, z = 100 }

[destination]
x = 0
y = 64
z = 0

[[waypoints]]
x = 50
y = 64
z = 50
`

function parseValid (overrides = '') {
  return parseRoute(VALID + overrides)
}

test('parseRoute 解析合法路线', () => {
  const { route, problems } = parseValid()
  assert.deepStrictEqual(problems, [])
  assert.strictEqual(route.name, '农场A → 基地')
  assert.strictEqual(route.item, 'ominous_bottle')
  assert.strictEqual(route.count, 2)
  assert.strictEqual(route.maxSegment, 48)
  assert.strictEqual(route.retries, 1)
  assert.strictEqual(route.travelMode, 'path')
  assert.strictEqual(route.maxDeviation, 8)
  assert.strictEqual(route.tunnelSprint, true)
  assert.deepStrictEqual(route.source, { x: 100, y: 64, z: 100, stand: { x: 101, y: 64, z: 100 } })
  assert.deepStrictEqual(route.destination, { x: 0, y: 64, z: 0 })
  assert.deepStrictEqual(route.waypoints, [{ x: 50, y: 64, z: 50 }])
})

test('parseRoute 缺 source / destination 报错', () => {
  const { problems } = parseRoute('item = "stone"')
  assert.ok(problems.some((problem) => problem.includes('缺少 [source]')))
  assert.ok(problems.some((problem) => problem.includes('缺少 [destination]')))
})

test('parseRoute 拒绝非整数坐标和越界高度', () => {
  const { problems } = parseRoute(`
[source]
x = 1.5
y = 400
z = 0
[destination]
x = 0
y = 64
z = 0
`)
  assert.ok(problems.some((problem) => problem.includes('source.x 必须是整数')))
  assert.ok(problems.some((problem) => problem.includes('source.y 超出世界高度')))
})

test('parseRoute 拒绝非法 count / maxSegment / retries', () => {
  const { problems } = parseRoute(`
count = 0
maxSegment = 4
retries = 9
[source]
x = 0
y = 64
z = 0
[destination]
x = 10
y = 64
z = 0
`)
  assert.ok(problems.some((problem) => problem.includes('count 必须是')))
  assert.ok(problems.some((problem) => problem.includes('maxSegment 必须是')))
  assert.ok(problems.some((problem) => problem.includes('retries 必须是')))
})

test('parseRoute 拒绝未知字段和写错的 waypoints', () => {
  const { problems } = parseRoute(`
foo = 1
[source]
x = 0
y = 64
z = 0
[destination]
x = 10
y = 64
z = 0
[waypoints]
x = 5
y = 64
z = 0
`)
  assert.ok(problems.some((problem) => problem.includes('未知字段 foo')))
  assert.ok(problems.some((problem) => problem.includes('waypoints 必须是 [[waypoints]]')))
})

test('parseRoute 拒绝 source 与 destination 相同', () => {
  const { problems } = parseRoute(`
[source]
x = 0
y = 64
z = 0
[destination]
x = 0
y = 64
z = 0
`)
  assert.ok(problems.some((problem) => problem.includes('不能是同一个位置')))
})

test('parseRoute 对非法 TOML 返回问题而不是抛错', () => {
  const { route, problems } = parseRoute('item = [')
  assert.strictEqual(route, null)
  assert.ok(problems[0].includes('不是合法 TOML'))
})

test('parseRoute 解析 travelMode / maxDeviation / tunnelSprint', () => {
  const { route, problems } = parseRoute(`
travelMode = "tunnel"
maxDeviation = 0
tunnelSprint = false
[source]
x = 0
y = 64
z = 0
[destination]
x = 10
y = 64
z = 0
`)
  assert.deepStrictEqual(problems, [])
  assert.strictEqual(route.travelMode, 'tunnel')
  assert.strictEqual(route.maxDeviation, 0)
  assert.strictEqual(route.tunnelSprint, false)
})

test('parseRoute 拒绝非法 travelMode / maxDeviation / tunnelSprint', () => {
  const { problems } = parseRoute(`
travelMode = "fly"
maxDeviation = 100
tunnelSprint = "yes"
[source]
x = 0
y = 64
z = 0
[destination]
x = 10
y = 64
z = 0
`)
  assert.ok(problems.some((problem) => problem.includes('travelMode 只能是')))
  assert.ok(problems.some((problem) => problem.includes('maxDeviation 必须是')))
  assert.ok(problems.some((problem) => problem.includes('tunnelSprint 必须是')))
})

test('pointToSegmentDistance 计算点到线段距离', () => {
  const a = { x: 0, y: 64, z: 0 }
  const b = { x: 10, y: 64, z: 0 }
  assert.strictEqual(pointToSegmentDistance({ x: 5, y: 64, z: 0 }, a, b), 0)
  assert.strictEqual(pointToSegmentDistance({ x: 5, y: 67, z: 0 }, a, b), 3)
  assert.strictEqual(pointToSegmentDistance({ x: 14, y: 64, z: 0 }, a, b), 4)
  assert.strictEqual(pointToSegmentDistance({ x: 0, y: 64, z: 5 }, { x: 0, y: 64, z: 0 }, { x: 0, y: 64, z: 0 }), 5)
})

test('subdividePath 按 maxSegment 细分并保留端点', () => {
  const points = [{ x: 0, y: 64, z: 0 }, { x: 100, y: 64, z: 0 }]
  const path = subdividePath(points, 48)
  assert.deepStrictEqual(path[0], { x: 0, y: 64, z: 0 })
  assert.deepStrictEqual(path[path.length - 1], { x: 100, y: 64, z: 0 })
  assert.ok(path.length >= 3)
  for (let i = 1; i < path.length; i++) {
    assert.ok(Math.abs(path[i].x - path[i - 1].x) <= 48)
  }
})

test('subdividePath 短距离不插点', () => {
  const points = [{ x: 0, y: 64, z: 0 }, { x: 10, y: 64, z: 0 }]
  assert.deepStrictEqual(subdividePath(points, 48), points)
})

test('subdividePath 对高度变化做插值', () => {
  const points = [{ x: 0, y: 64, z: 0 }, { x: 0, y: 74, z: 0 }]
  const path = subdividePath(points, 48)
  assert.deepStrictEqual(path, [{ x: 0, y: 64, z: 0 }, { x: 0, y: 74, z: 0 }])
})

test('subdividePath 跳过重复点', () => {
  const points = [
    { x: 0, y: 64, z: 0 },
    { x: 0, y: 64, z: 0 },
    { x: 10, y: 64, z: 0 }
  ]
  assert.deepStrictEqual(subdividePath(points, 48), [
    { x: 0, y: 64, z: 0 },
    { x: 10, y: 64, z: 0 }
  ])
})

test('subdividePath 使用默认段长', () => {
  const path = subdividePath([{ x: 0, y: 64, z: 0 }, { x: DEFAULT_MAX_SEGMENT * 2, y: 64, z: 0 }])
  assert.strictEqual(path.length, 3)
})

test('routeDistance 只算水平距离', () => {
  const points = [
    { x: 0, y: 64, z: 0 },
    { x: 3, y: 100, z: 4 }
  ]
  assert.strictEqual(routeDistance(points), 5)
})

test('normalizeDimension 补 minecraft: 前缀', () => {
  assert.strictEqual(normalizeDimension('overworld'), 'minecraft:overworld')
  assert.strictEqual(normalizeDimension('minecraft:the_nether'), 'minecraft:the_nether')
  assert.strictEqual(normalizeDimension(''), null)
  assert.strictEqual(normalizeDimension(null), null)
})

test('formatPoint 输出 x, y, z', () => {
  assert.strictEqual(formatPoint({ x: 1, y: 2, z: 3 }), '1, 2, 3')
})

test('loadRouteFile 读取合法文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bot-route-'))
  const file = path.join(dir, 'route.toml')
  fs.writeFileSync(file, VALID)
  try {
    const route = loadRouteFile(file)
    assert.strictEqual(route.item, 'ominous_bottle')
    assert.strictEqual(route.waypoints.length, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('loadRouteFile 对问题文件抛 userFacing 错误', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bot-route-'))
  const file = path.join(dir, 'route.toml')
  fs.writeFileSync(file, 'item = "stone"\n')
  try {
    assert.throws(() => loadRouteFile(file), (err) => {
      assert.strictEqual(err.userFacing, true)
      assert.ok(err.message.includes('缺少 [source]'))
      return true
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('loadRouteFile 对不存在的文件抛 userFacing 错误', () => {
  assert.throws(() => loadRouteFile('/nonexistent/route.toml'), (err) => {
    assert.strictEqual(err.userFacing, true)
    assert.ok(err.message.includes('读不到路线文件'))
    return true
  })
})
