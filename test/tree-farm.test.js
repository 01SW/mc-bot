'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const toml = require('@iarna/toml')
const { Vec3 } = require('vec3')

const treeFarm = require('../lib/features/tree-farm')
const { loadConfig } = require('../lib/config')

const {
  isLogItem,
  isSaplingItem,
  isToolItem,
  canChopAllFromGround,
  countSaplings,
  chooseSapling,
  findTreeLogs,
  findNearbyLogs,
  findLooseLogs,
  scanPoint,
  dedupeChestBlocks,
  horizontalDistance,
  pillarStepAllowed,
  STEP_MAX_CLIMB,
  STEP_MAX_HORIZONTAL,
  STUCK_TIMEOUT_LIMIT
} = treeFarm

function block (name, x, y, z, extra = {}) {
  return {
    name,
    position: new Vec3(x, y, z),
    diggable: name !== 'air',
    boundingBox: name === 'air' ? 'empty' : 'block',
    ...extra
  }
}

/** 用字符串坐标表构造一个只支持 blockAt 的假 bot。 */
function fakeBot (blocks) {
  const map = new Map()
  for (const [key, value] of Object.entries(blocks)) {
    const [x, y, z] = key.split(',').map(Number)
    map.set(key, block(value, x, y, z))
  }
  return {
    blockAt (position) {
      return map.get(`${position.x},${position.y},${position.z}`) || null
    }
  }
}

function treeBlocks ({ leaves = true, logs = [[0, 65, 0], [0, 66, 0], [0, 67, 0]] } = {}) {
  const blocks = {
    '0,64,0': 'dirt',
    '0,64,1': 'dirt'
  }
  for (const [x, y, z] of logs) blocks[`${x},${y},${z}`] = 'oak_log'
  if (leaves) {
    blocks['1,67,0'] = 'oak_leaves'
    blocks['0,68,0'] = 'oak_leaves'
  }
  return blocks
}

function loadTreeFarmConfig (treeFarmOverrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bot-tree-'))
  const file = path.join(dir, 'config.toml')
  const raw = {
    server: { host: '127.0.0.1', port: 25565, version: '1.21.4' },
    auth: { mode: 'offline', username: 'TreeBot' },
    features: {
      treeFarm: {
        enabled: true,
        trees: [{ x: 0, y: 64, z: 0 }],
        chests: [{ x: 2, y: 64, z: 0 }],
        keepSaplings: 1,
        maxSaplings: 4,
        ...treeFarmOverrides
      }
    }
  }
  fs.writeFileSync(file, toml.stringify(raw))
  try {
    return loadConfig(file)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('treeFarm 默认关闭，启用时需要树点和箱子', () => {
  assert.strictEqual(treeFarm.defaults.enabled, false)
  assert.strictEqual(treeFarm.defaults.trees.length, 0)
  assert.throws(() => loadTreeFarmConfig({ trees: [], chests: [] }), /trees 至少配置/)
})

test('treeFarm 配置校验：空点位/重复/坐标非法/树苗上限不足都会报错', () => {
  assert.throws(() => loadTreeFarmConfig({ trees: [], chests: [{ x: 2, y: 64, z: 0 }] }), /trees 至少配置/)
  assert.throws(() => loadTreeFarmConfig({ trees: [{ x: 0, y: 64, z: 0 }, { x: 0, y: 64, z: 0 }] }), /点位重复/)
  assert.throws(() => loadTreeFarmConfig({ trees: [{ x: 0, y: -100, z: 0 }] }), /-64\.\.320/)
  assert.throws(() => loadTreeFarmConfig({ trees: [{ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }], maxSaplings: 1 }), /maxSaplings 不能小于树点数量/)
  assert.throws(() => loadTreeFarmConfig({ treeTypes: ['dark_oak'] }), /treeTypes 不支持/)
  assert.throws(() => loadTreeFarmConfig({ trees: [{ x: 0, y: 64, z: 0, sapling: 'dark_oak_sapling' }] }), /不是受支持的树苗|不在 treeTypes/)
})

test('treeFarm 配置校验：x/z 使用世界水平坐标，不受 y 的 -64..320 限制', () => {
  const config = loadTreeFarmConfig({
    trees: [{ x: -122030, y: 63, z: 82344 }],
    chests: [{ x: -122010, y: 64, z: 82344 }]
  })
  assert.strictEqual(config.features.treeFarm.trees[0].x, -122030)
  assert.strictEqual(config.features.treeFarm.chests[0].z, 82344)
  assert.throws(() => loadTreeFarmConfig({ trees: [{ x: 0, y: 400, z: 0 }] }), /-64\.\.320/)
  assert.throws(() => loadTreeFarmConfig({ trees: [{ x: 1.5, y: 64, z: 0 }] }), /必须是 .* 的整数/)
})

test('treeFarm 配置校验：stand 高台坐标合法/非法', () => {
  const config = loadTreeFarmConfig({
    trees: [{ x: 0, y: 64, z: 0, stand: { x: 2, y: 66, z: 0 } }]
  })
  assert.deepStrictEqual(config.features.treeFarm.trees[0].stand, { x: 2, y: 66, z: 0 })
  assert.throws(
    () => loadTreeFarmConfig({ trees: [{ x: 0, y: 64, z: 0, stand: { x: 2, y: -70, z: 0 } }] }),
    /stand\.y/
  )
})

test('boundingDropArea 覆盖所有砍过的树并加上掉落半径', () => {
  const area = treeFarm.boundingDropArea([new Vec3(0, 64, 0), new Vec3(10, 64, 0)], 8)
  assert.strictEqual(area.center.x, 5)
  assert.strictEqual(area.center.y, 64)
  assert.strictEqual(area.radius, 13)
  assert.strictEqual(treeFarm.boundingDropArea([], 8), null)
})

test('treeFarm：saplingPoints 支持 stand 并校验坐标', () => {
  const config = loadTreeFarmConfig({
    saplingPoints: [{ x: -121988, y: 67, z: 82383, stand: { x: -121987, y: 64, z: 82383 } }]
  })
  assert.deepStrictEqual(config.features.treeFarm.saplingPoints[0], {
    x: -121988,
    y: 67,
    z: 82383,
    stand: { x: -121987, y: 64, z: 82383 }
  })
  assert.throws(
    () => loadTreeFarmConfig({ saplingPoints: [{ x: 0, y: 400, z: 0 }] }),
    /saplingPoints\[0\]\.y/
  )
  assert.throws(
    () => loadTreeFarmConfig({ saplingPoints: [{ x: 0, y: 64, z: 0, stand: { x: 0, y: 400, z: 0 } }] }),
    /saplingPoints\[0\]\.stand\.y/
  )
  assert.throws(() => loadTreeFarmConfig({ saplingPoints: 'bad' }), /saplingPoints/)
})

test('treeFarm：支持 hopper 容器类型和 chest stand 站位', () => {
  assert.ok(treeFarm.CHEST_BLOCKS.has('hopper'))
  const config = loadTreeFarmConfig({
    chestTypes: ['chest', 'barrel', 'hopper'],
    chests: [{ x: -121987, y: 71, z: 82387, stand: { x: -121986, y: 64, z: 82387 } }]
  })
  assert.deepStrictEqual(config.features.treeFarm.chestTypes, ['chest', 'barrel', 'hopper'])
  assert.deepStrictEqual(config.features.treeFarm.chests[0].stand, { x: -121986, y: 64, z: 82387 })
  assert.throws(() => loadTreeFarmConfig({ chestTypes: ['furnace'] }), /不支持 "furnace"/)
  assert.throws(
    () => loadTreeFarmConfig({ chests: [{ x: 0, y: 64, z: 0, stand: { x: 0, y: 400, z: 0 } }] }),
    /stand\.y/
  )
})

test('treeFarm 配置校验：structureGuardRadius 必须是 0..4，stepBlock 必须是字符串或 null', () => {
  assert.throws(() => loadTreeFarmConfig({ structureGuardRadius: 8 }), /structureGuardRadius/)
  const config = loadTreeFarmConfig({ structureGuardRadius: 0 })
  assert.strictEqual(config.features.treeFarm.structureGuardRadius, 0)
  assert.throws(() => loadTreeFarmConfig({ stepBlock: 123 }), /stepBlock/)
  const noStep = loadTreeFarmConfig({ stepBlock: false })
  assert.strictEqual(noStep.features.treeFarm.stepBlock, false)
})

test('treeFarm 配置校验：合法配置可通过，keepSaplings 可低于树点数（运行时自动抬高）', () => {
  const config = loadTreeFarmConfig({ keepSaplings: 0 })
  assert.strictEqual(config.features.treeFarm.enabled, true)
  assert.strictEqual(config.features.treeFarm.keepSaplings, 0)
})

test('isLogItem / isSaplingItem / isToolItem 识别物品', () => {
  assert.strictEqual(isLogItem('oak_log'), true)
  assert.strictEqual(isLogItem('dark_oak_log'), false, 'v1 不支持深色橡木')
  assert.strictEqual(isLogItem('oak_planks'), false)
  assert.strictEqual(isSaplingItem('oak_sapling'), true)
  assert.strictEqual(isSaplingItem('mangrove_propagule'), false)
  assert.strictEqual(isToolItem('iron_axe'), true)
  assert.strictEqual(isToolItem('stone_pickaxe'), true)
  assert.strictEqual(isToolItem('shears'), true)
  assert.strictEqual(isToolItem('bread'), false)
})

test('findTreeLogs 找到 1x1 树干并拒绝没有树叶的柱子', () => {
  const bot = fakeBot(treeBlocks())
  const result = findTreeLogs(bot, new Vec3(0, 64, 0), 'oak', { requireLeaves: true })
  assert.strictEqual(result.reason, null)
  assert.strictEqual(result.logs.length, 3)
  assert.deepStrictEqual(result.logs.map((log) => log.position.y), [65, 66, 67])

  const noLeaves = fakeBot(treeBlocks({ leaves: false }))
  const rejected = findTreeLogs(noLeaves, new Vec3(0, 64, 0), 'oak', { requireLeaves: true })
  assert.strictEqual(rejected.reason, 'no-leaves')
})

test('findTreeLogs 限制单棵树的原木数量', () => {
  const bot = fakeBot(treeBlocks())
  const result = findTreeLogs(bot, new Vec3(0, 64, 0), 'oak', {
    requireLeaves: true,
    maxLogsPerTree: 2
  })
  assert.strictEqual(result.logs.length, 2)
})

test('canChopAllFromGround 区分 6 格可直接砍和 7 格需要垫脚', () => {
  const base = { x: 0, y: 63, z: 0 }
  const logs = (count) => Array.from({ length: count }, (_, i) => ({ position: new Vec3(0, 64 + i, 0) }))
  assert.strictEqual(canChopAllFromGround(base, logs(6)), true)
  assert.strictEqual(canChopAllFromGround(base, logs(7)), false)
})

test('findTreeLogs 只取垂直树干，不会把旁边连着的原木建筑算进去', () => {
  const blocks = treeBlocks({ leaves: false })
  // 树干旁边有一堵原木墙；与树干同高的一格留给 structureGuard 处理，
  // 这里验证 findTreeLogs 本身只沿垂直列走。
  blocks['0,66,1'] = 'oak_log'
  blocks['0,67,1'] = 'oak_log'
  const bot = fakeBot(blocks)
  const result = findTreeLogs(bot, new Vec3(0, 64, 0), 'oak', { requireLeaves: false })
  assert.deepStrictEqual(result.logs.map((log) => [log.position.x, log.position.y, log.position.z]), [
    [0, 65, 0], [0, 66, 0], [0, 67, 0]
  ])
})

test('findNearbyLogs / scanPoint 会识别紧贴树干的原木建筑并保守跳过', () => {
  const blocks = treeBlocks()
  blocks['1,65,0'] = 'oak_log'
  blocks['1,66,0'] = 'oak_log'
  const bot = fakeBot(blocks)
  const nearby = findNearbyLogs(bot, new Vec3(0, 64, 0), new Set(['oak']), {
    structureGuardRadius: 1,
    maxTreeHeight: 24
  })
  assert.ok(nearby.length >= 2)
  const state = scanPoint(bot, { x: 0, y: 64, z: 0 }, {
    allowedSpecies: new Set(['oak']),
    requireLeaves: true,
    structureGuardRadius: 1,
    maxTreeHeight: 24
  })
  assert.strictEqual(state.status, 'nearby-logs')
})

test('findLooseLogs 只看目标树点的垂直列，不扫旁边建筑', () => {
  const bot = fakeBot({
    '0,64,0': 'dirt',
    '0,65,0': 'air',
    '0,66,0': 'oak_log',
    '1,66,0': 'oak_log'
  })
  const found = findLooseLogs(bot, new Vec3(0, 64, 0), new Set(['oak']), { maxTreeHeight: 24 })
  assert.deepStrictEqual(found.map((log) => [log.position.x, log.position.y, log.position.z]), [[0, 66, 0]])
})

test('findTreeLogs 拒绝 2x2 树干（v1 不支持深色橡木布局）', () => {
  const blocks = treeBlocks({
    logs: [[0, 65, 0], [1, 65, 0], [0, 66, 0], [1, 66, 0]]
  })
  const bot = fakeBot(blocks)
  const result = findTreeLogs(bot, new Vec3(0, 64, 0), 'oak', { requireLeaves: true })
  assert.strictEqual(result.reason, 'unsupported-footprint')
})

test('findLooseLogs 能发现底部被砍空后悬在原木', () => {
  const bot = fakeBot({
    '0,64,0': 'dirt',
    '0,65,0': 'air',
    '0,66,0': 'oak_log',
    '0,67,0': 'oak_log'
  })
  const found = findLooseLogs(bot, new Vec3(0, 64, 0), new Set(['oak']), { maxTreeHeight: 24 })
  assert.strictEqual(found.length, 2)
  assert.strictEqual(findLooseLogs(bot, new Vec3(0, 64, 0), new Set(['birch']), { maxTreeHeight: 24 }).length, 0)
})

test('scanPoint 区分空点/树/树苗/非法底座/异物', () => {
  const emptyBot = fakeBot({ '0,64,0': 'dirt', '0,65,0': 'air' })
  assert.strictEqual(scanPoint(emptyBot, { x: 0, y: 64, z: 0 }).status, 'empty')

  const treeBot = fakeBot(treeBlocks())
  const tree = scanPoint(treeBot, { x: 0, y: 64, z: 0 }, { requireLeaves: true })
  assert.strictEqual(tree.status, 'tree')
  assert.strictEqual(tree.species, 'oak')

  const plantedBot = fakeBot({ '0,64,0': 'grass_block', '0,65,0': 'oak_sapling' })
  assert.strictEqual(scanPoint(plantedBot, { x: 0, y: 64, z: 0 }).status, 'planted')

  const stoneBot = fakeBot({ '0,64,0': 'stone' })
  assert.strictEqual(scanPoint(stoneBot, { x: 0, y: 64, z: 0 }).status, 'invalid-base')

  const blockedBot = fakeBot({ '0,64,0': 'dirt', '0,65,0': 'chest' })
  assert.strictEqual(scanPoint(blockedBot, { x: 0, y: 64, z: 0 }).status, 'obstructed')

  const foreignBot = fakeBot({ '0,64,0': 'dirt', '0,65,0': 'birch_log' })
  const foreign = scanPoint(foreignBot, { x: 0, y: 64, z: 0 }, {
    allowedSpecies: new Set(['oak']),
    requireLeaves: false
  })
  assert.strictEqual(foreign.status, 'foreign-tree')
})

test('countSaplings / chooseSapling 只统计允许的树种', () => {
  const bot = {
    inventory: {
      items: () => [
        { name: 'oak_sapling', count: 3, slot: 36 },
        { name: 'birch_sapling', count: 2, slot: 37 },
        { name: 'dark_oak_sapling', count: 1, slot: 38 },
        { name: 'oak_log', count: 5, slot: 39 }
      ]
    }
  }
  assert.strictEqual(countSaplings(bot, new Set(['oak'])), 3)
  assert.strictEqual(countSaplings(bot, new Set(['oak', 'birch'])), 5)
  assert.strictEqual(chooseSapling(bot, 'birch', new Set(['oak', 'birch'])).name, 'birch_sapling')
  assert.strictEqual(chooseSapling(bot, 'spruce', new Set(['oak'])).name, 'oak_sapling', '未显式指定时允许回退到其他受支持树种')
  assert.strictEqual(chooseSapling(bot, 'spruce', new Set(['oak']), { strict: true }), null, '显式指定 sapling 时不能换树种')
})

test('dedupeChestBlocks 合并水平双箱，不合并箱子+木桶/上下叠放/斜对角', () => {
  const a = { name: 'chest', position: new Vec3(0, 64, 0) }
  const b = { name: 'chest', position: new Vec3(1, 64, 0) }
  const c = { name: 'chest', position: new Vec3(5, 64, 0) }
  const barrel = { name: 'barrel', position: new Vec3(0, 64, 1) }
  const upper = { name: 'chest', position: new Vec3(0, 65, 0) }
  const diagonal = { name: 'chest', position: new Vec3(1, 64, 1) }
  assert.strictEqual(dedupeChestBlocks([a, b, c]).length, 2)
  assert.strictEqual(dedupeChestBlocks([a, barrel]).length, 2)
  assert.strictEqual(dedupeChestBlocks([a, upper]).length, 2)
  assert.strictEqual(dedupeChestBlocks([a, diagonal]).length, 2)
})

test('horizontalDistance 只算水平距离，坐标非法时返回 Infinity', () => {
  assert.strictEqual(horizontalDistance(new Vec3(0, 64, 0), new Vec3(3, 90, 4)), 5)
  assert.strictEqual(horizontalDistance(new Vec3(0, 64, 0), new Vec3(0, 64, 0)), 0)
  assert.strictEqual(horizontalDistance(null, new Vec3(0, 64, 0)), Infinity)
  assert.strictEqual(horizontalDistance({ x: NaN, y: 0, z: 0 }, new Vec3(0, 0, 0)), Infinity)
})

test('pillarStepAllowed：贴着树干才允许垫，且不能无限往上垒（对应 17 格高塔事故）', () => {
  // 贴着目标：前 STEP_MAX_CLIMB 格允许
  for (let climbed = 0; climbed < STEP_MAX_CLIMB; climbed++) {
    assert.strictEqual(pillarStepAllowed(1, climbed), true, `climbed=${climbed} 应该允许`)
  }
  // 垫够上限后不再允许（旧代码是 64 格，会把背包方块垫光）
  assert.strictEqual(pillarStepAllowed(1, STEP_MAX_CLIMB), false)
  assert.strictEqual(pillarStepAllowed(1, 16), false)
  // 水平距离超限：竖直方向再怎么垫也没用，直接不允许
  assert.strictEqual(pillarStepAllowed(STEP_MAX_HORIZONTAL + 0.01, 0), false)
  assert.strictEqual(pillarStepAllowed(7, 0), false)
  assert.strictEqual(pillarStepAllowed(Infinity, 0), false)
  // 参数可覆盖（按单个树高收紧）
  assert.strictEqual(pillarStepAllowed(2, 2, 2), false)
  assert.strictEqual(pillarStepAllowed(4, 0, 4, 5), true)
  // 常量本身要克制：一轮最多垫几格，不能回到“垫到没方块”的老路
  assert.ok(STEP_MAX_CLIMB >= 1 && STEP_MAX_CLIMB <= 6)
  assert.ok(STEP_MAX_HORIZONTAL >= 2 && STEP_MAX_HORIZONTAL <= 4)
  assert.ok(STUCK_TIMEOUT_LIMIT >= 2 && STUCK_TIMEOUT_LIMIT <= 5)
})
