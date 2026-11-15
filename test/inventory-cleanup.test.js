'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const toml = require('@iarna/toml')
const { Vec3 } = require('vec3')

const { InventoryWhitelist } = require('../lib/inventory-whitelist')
const cleanup = require('../lib/features/inventory-cleanup')
const autoEat = require('../lib/features/auto-eat')
const treeFarm = require('../lib/features/tree-farm')
const { loadConfig } = require('../lib/config')
const { getFeature, connectionFeatures } = require('../lib/features')

const {
  planCleanup,
  classifyItem,
  resolveAllowedNames,
  summarizeItems,
  isTrashUsable,
  cleanupOnce,
  EQUIPMENT_SLOTS
} = cleanup

const silentLogger = {
  debug () {},
  info () {},
  warn () {},
  error () {}
}

function item (name, count = 1, slot = 9, extra = {}) {
  return { name, count, slot, type: name, metadata: 0, nbt: null, ...extra }
}

function baseFeature (overrides = {}) {
  return { ...cleanup.defaults, ...overrides }
}

function trashFeature (overrides = {}) {
  return {
    enabled: true,
    points: [{ x: 1, y: 64, z: 0 }],
    containerTypes: ['chest'],
    ...overrides
  }
}

function makeBot (items, deposits) {
  const block = { name: 'chest', position: new Vec3(1, 64, 0) }
  return {
    entity: { position: new Vec3(0, 64, 0) },
    inventory: { items: () => items },
    currentWindow: null,
    blockAt: () => block,
    async openContainer () {
      return {
        async deposit (type, metadata, count, nbt) { deposits.push({ type, metadata, count, nbt }) },
        async close () {}
      }
    }
  }
}

const movement = { available: true, async gotoNear () {} }

function baseConfig (overrides = {}) {
  return {
    auth: {
      authServer: 'http://127.0.0.1/auth',
      sessionServer: 'http://127.0.0.1/session',
      username: 'tester',
      password: 'secret'
    },
    ...overrides
  }
}

function loadWith (overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bot-cleanup-'))
  const file = path.join(dir, 'config.toml')
  fs.writeFileSync(file, toml.stringify(baseConfig(overrides)))
  try {
    return loadConfig(file)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('白名单注册表：延迟求值、覆盖注册、注销与错误隔离', () => {
  const whitelist = new InventoryWhitelist()
  const calls = []
  whitelist.register('autoEat', {
    description: '食物',
    items: () => { calls.push('autoEat'); return ['bread', 'apple'] }
  })
  whitelist.register('treeFarm', {
    description: '树苗',
    items: () => ['oak_sapling', 'oak_log']
  })
  whitelist.register('broken', { items: () => { throw new Error('物品表未加载') } })

  assert.strictEqual(calls.length, 0, '注册时不应调用 items()')
  const snapshot = whitelist.snapshot()
  assert.deepStrictEqual([...snapshot.names].sort(), ['apple', 'bread', 'oak_log', 'oak_sapling'])
  assert.strictEqual(snapshot.sources.find((s) => s.id === 'autoEat').count, 2)
  assert.strictEqual(snapshot.errors.length, 1)
  assert.match(snapshot.errors[0].message, /未加载/)

  const unregister = whitelist.register('autoEat', { items: () => ['cooked_beef'] })
  assert.deepStrictEqual([...whitelist.snapshot().names].sort(), ['cooked_beef', 'oak_log', 'oak_sapling'])
  unregister()
  assert.ok(!whitelist.list().some((source) => source.id === 'autoEat'))

  assert.throws(() => whitelist.register('', { items: () => [] }), /id/)
  assert.throws(() => whitelist.register('x', {}), /items/)
})

test('planCleanup：只丢非白名单物品，保护穿戴装备和工具', () => {
  const items = [
    item('oak_log', 12, 9),
    item('bread', 5, 10),
    item('stick', 30, 11),
    item('dirt', 8, 12),
    item('diamond_axe', 1, 13),
    item('shield', 1, 14),
    item('diamond_helmet', 1, 5),
    item('totem_of_undying', 1, 45)
  ]
  const plan = planCleanup(items, { names: new Set(['oak_log', 'bread']) })

  assert.deepStrictEqual(plan.summary, [
    { name: 'stick', count: 30 },
    { name: 'dirt', count: 8 }
  ])
  assert.strictEqual(plan.itemCount, 38)
  assert.deepStrictEqual(plan.entries.map((entry) => entry.item.name), ['stick', 'dirt'])

  // 关掉 keepTools 后斧子也会被清理，但穿戴中的装备/副手始终保留
  const noTool = planCleanup(items, { names: new Set(['oak_log', 'bread']), keepTools: false })
  assert.ok(noTool.entries.some((entry) => entry.item.name === 'diamond_axe'))
  assert.ok(!noTool.entries.some((entry) => entry.item.name === 'diamond_helmet'))
  assert.ok(!noTool.entries.some((entry) => entry.item.name === 'totem_of_undying'))

  assert.ok(EQUIPMENT_SLOTS.has(45), '副手槽位应算在装备槽里')
  assert.strictEqual(classifyItem(item('diamond_helmet', 1, 5), { names: new Set() }), 'equipped')
  assert.strictEqual(classifyItem(item('totem_of_undying', 1, 45), { names: new Set() }), 'equipped')
  assert.strictEqual(classifyItem(item('bread'), { names: new Set(['bread']) }), 'whitelist')
  assert.strictEqual(classifyItem(item('stick'), { names: new Set() }), 'trash')
  assert.strictEqual(classifyItem(null, { names: new Set() }), 'unknown')
})

test('resolveAllowedNames：合并其他模块白名单和 alwaysKeep', () => {
  const whitelist = new InventoryWhitelist()
  whitelist.register('autoEat', { items: () => ['bread'] })
  const { names, sources } = resolveAllowedNames(baseFeature({ alwaysKeep: ['torch'] }), whitelist)
  assert.deepStrictEqual([...names].sort(), ['bread', 'torch'])
  assert.strictEqual(sources.length, 1)

  const empty = resolveAllowedNames(baseFeature(), null)
  assert.strictEqual(empty.names.size, 0)
  assert.deepStrictEqual(empty.sources, [])
})

test('summarizeItems / isTrashUsable 基础行为', () => {
  assert.strictEqual(summarizeItems([]), '')
  assert.strictEqual(summarizeItems([{ name: 'stick', count: 3 }]), 'stick×3')
  assert.match(summarizeItems([{ name: 'a', count: 1 }, { name: 'b', count: 2 }], 1), /^a×1 等 2 种$/)

  assert.strictEqual(isTrashUsable(null), false)
  assert.strictEqual(isTrashUsable({ enabled: false, points: [{ x: 0, y: 64, z: 0 }] }), false)
  assert.strictEqual(isTrashUsable({ enabled: true, points: [] }), false)
  assert.strictEqual(isTrashUsable(trashFeature()), true)
})

test('cleanupOnce：白名单为空时跳过，不动背包', async () => {
  const deposits = []
  const result = await cleanupOnce({
    bot: makeBot([item('stick', 3)], deposits),
    feature: baseFeature(),
    logger: silentLogger,
    movement,
    whitelist: new InventoryWhitelist(),
    trashFeature: trashFeature()
  })
  assert.strictEqual(result.skipped, 'empty-whitelist')
  assert.strictEqual(deposits.length, 0)
})

test('cleanupOnce：白名单来源异常时跳过，避免误丢', async () => {
  const deposits = []
  const whitelist = new InventoryWhitelist()
  whitelist.register('broken', { items: () => { throw new Error('物品表读取失败') } })
  const result = await cleanupOnce({
    bot: makeBot([item('stick', 3)], deposits),
    feature: baseFeature(),
    logger: silentLogger,
    movement,
    whitelist,
    trashFeature: trashFeature()
  })
  assert.strictEqual(result.skipped, 'whitelist-error')
  assert.strictEqual(result.sourceErrors[0].id, 'broken')
  assert.strictEqual(deposits.length, 0)
})

test('cleanupOnce：dryRun 只报告不存取', async () => {
  const deposits = []
  const whitelist = new InventoryWhitelist()
  whitelist.register('autoEat', { items: () => ['bread'] })
  const result = await cleanupOnce({
    bot: makeBot([item('stick', 3), item('bread', 2)], deposits),
    feature: baseFeature({ dryRun: true }),
    logger: silentLogger,
    movement,
    whitelist,
    trashFeature: trashFeature()
  })
  assert.strictEqual(result.skipped, 'dry-run')
  assert.strictEqual(result.itemCount, 3)
  assert.deepStrictEqual(result.summary, [{ name: 'stick', count: 3 }])
  assert.strictEqual(deposits.length, 0)
})

test('cleanupOnce：把非白名单物品存进垃圾箱，白名单和工具保留', async () => {
  const deposits = []
  const whitelist = new InventoryWhitelist()
  whitelist.register('autoEat', { items: () => ['bread'] })
  whitelist.register('treeFarm', { items: () => ['oak_sapling', 'oak_log'] })

  const items = [
    item('oak_log', 12, 9),
    item('oak_sapling', 4, 10),
    item('bread', 5, 11),
    item('stick', 30, 12),
    item('dirt', 8, 13),
    item('diamond_axe', 1, 14)
  ]
  const result = await cleanupOnce({
    bot: makeBot(items, deposits),
    feature: baseFeature(),
    logger: silentLogger,
    movement,
    tasks: null,
    whitelist,
    trashFeature: trashFeature()
  })

  assert.strictEqual(result.skipped, null)
  assert.strictEqual(result.deposited, 38)
  assert.strictEqual(result.remaining, 0)
  assert.deepStrictEqual(deposits.map((call) => [call.type, call.count]), [
    ['stick', 30],
    ['dirt', 8]
  ])
})

test('cleanupOnce：其他任务占用角色时跳过；没有垃圾点位时不动作', async () => {
  const whitelist = new InventoryWhitelist()
  whitelist.register('autoEat', { items: () => ['bread'] })
  const items = [item('stick', 3), item('bread', 1)]

  const busy = await cleanupOnce({
    bot: makeBot(items, []),
    feature: baseFeature(),
    logger: silentLogger,
    movement,
    tasks: { tryAcquire: () => null },
    whitelist,
    trashFeature: trashFeature()
  })
  assert.strictEqual(busy.skipped, 'busy')

  const noTrash = await cleanupOnce({
    bot: makeBot(items, []),
    feature: baseFeature(),
    logger: silentLogger,
    movement,
    whitelist,
    trashFeature: { enabled: true, points: [] }
  })
  assert.strictEqual(noTrash.skipped, 'no-trash')

  const noMovement = await cleanupOnce({
    bot: makeBot(items, []),
    feature: baseFeature(),
    logger: silentLogger,
    movement: { available: false, unavailableReason: 'tests' },
    whitelist,
    trashFeature: trashFeature()
  })
  assert.strictEqual(noMovement.skipped, 'no-movement')
})

test('inventoryCleanup：默认关闭，配置校验拒绝非法参数', () => {
  assert.strictEqual(cleanup.defaults.enabled, false)
  assert.strictEqual(loadWith({}).features.inventoryCleanup.enabled, false)

  assert.throws(
    () => loadWith({ features: { inventoryCleanup: { enabled: true, intervalMs: 1000 } } }),
    /intervalMs/
  )
  assert.throws(
    () => loadWith({ features: { inventoryCleanup: { enabled: true, alwaysKeep: 'torch' } } }),
    /alwaysKeep/
  )
  assert.throws(
    () => loadWith({ features: { inventoryCleanup: { enabled: true, keepTools: 'yes' } } }),
    /keepTools/
  )
  assert.throws(
    () => loadWith({ features: { inventoryCleanup: { enabled: true, allowEmptyWhitelist: 1 } } }),
    /allowEmptyWhitelist/
  )

  const config = loadWith({
    features: {
      inventoryCleanup: {
        enabled: true,
        intervalMs: 60000,
        alwaysKeep: ['torch']
      }
    }
  })
  assert.strictEqual(config.features.inventoryCleanup.enabled, true)
  assert.deepStrictEqual(config.features.inventoryCleanup.alwaysKeep, ['torch'])
})

test('inventoryCleanup 已注册为连接级模块，可随配置启用', () => {
  const feature = getFeature('inventoryCleanup')
  assert.ok(feature, '模块应已注册')
  assert.strictEqual(feature.scope, 'connection')
  const config = loadWith({ features: { inventoryCleanup: { enabled: true } } })
  assert.ok(connectionFeatures(config).some((entry) => entry.module.name === 'inventoryCleanup'))
})

test('autoEat 提供可安全食用的食物白名单', () => {
  const bot = {
    registry: {
      foodsByName: {
        bread: { foodPoints: 5 },
        cooked_beef: { foodPoints: 8 },
        golden_apple: { foodPoints: 4 },
        rotten_flesh: { foodPoints: 4 }
      }
    }
  }
  const names = autoEat.edibleFoodNames(bot, autoEat.defaults)
  assert.deepStrictEqual(names.sort(), ['bread', 'cooked_beef'])

  const whitelist = new InventoryWhitelist()
  autoEat.registerFoodWhitelist(whitelist, bot, autoEat.defaults)
  assert.ok(whitelist.snapshot().names.has('cooked_beef'))
  assert.ok(!whitelist.snapshot().names.has('golden_apple'))
})

test('treeFarm 把目标树种的原木/树苗和垫脚方块加入白名单', () => {
  const names = treeFarm.whitelistedItems({
    treeTypes: ['oak', 'birch'],
    stepBlock: 'dirt'
  })
  assert.deepStrictEqual(names.sort(), [
    'birch_log',
    'birch_sapling',
    'dirt',
    'oak_log',
    'oak_sapling'
  ])

  const whitelist = new InventoryWhitelist()
  treeFarm.registerWhitelist(whitelist, { treeTypes: ['oak'], stepBlock: false })
  const snapshot = whitelist.snapshot()
  assert.deepStrictEqual([...snapshot.names].sort(), ['oak_log', 'oak_sapling'])
})

test('模块 create() 会把各自的白名单注册进连接级注册表', () => {
  const whitelist = new InventoryWhitelist()
  const bot = {
    registry: { foodsByName: { bread: { foodPoints: 5 }, golden_apple: { foodPoints: 4 } } },
    inventory: { items: () => [] }
  }
  const control = {
    onSpawn () {},
    later () { return () => {} },
    addCleanup () {},
    isActive: () => true
  }

  // 没有 whitelist 服务时也不能抛错（兼容单测/旧调用方）
  assert.doesNotThrow(() => {
    autoEat.create({ bot, logger: silentLogger, featureConfig: autoEat.defaults, control, movement: null })
    treeFarm.create({
      bot,
      logger: silentLogger,
      featureConfig: {
        ...treeFarm.defaults,
        trees: [{ x: 0, y: 64, z: 0 }],
        chests: [{ x: 1, y: 64, z: 0 }]
      },
      control,
      movement: null,
      tasks: null,
      config: {}
    })
  })

  autoEat.create({ bot, logger: silentLogger, featureConfig: autoEat.defaults, control, movement: null, whitelist })
  treeFarm.create({
    bot,
    logger: silentLogger,
    featureConfig: {
      ...treeFarm.defaults,
      treeTypes: ['birch'],
      stepBlock: 'cobblestone',
      trees: [{ x: 0, y: 64, z: 0 }],
      chests: [{ x: 1, y: 64, z: 0 }]
    },
    control,
    movement: null,
    tasks: null,
    config: {},
    whitelist
  })

  const names = whitelist.snapshot().names
  assert.ok(names.has('bread'), 'autoEat 应注册食物')
  assert.ok(!names.has('golden_apple'), '禁食列表里的食物不应注册')
  assert.ok(names.has('birch_log'))
  assert.ok(names.has('birch_sapling'))
  assert.ok(names.has('cobblestone'))
})
