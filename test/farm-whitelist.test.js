'use strict'

// 种植模块 → 背包白名单 的接入测试。
//
// 背景：inventoryCleanup 按白名单模式清理背包，白名单由各模块自己注册。
// 种植模块必须把「作物表里的种子 + 收获物」都注册进去：
//   * 种子：补种要用，被清掉就种不回去；
//   * 收获物：小麦/地狱疣/甜菜根等不可食用，autoEat 不会注册它们，
//     如果 farm 也不注册，它们会被 inventoryCleanup 当垃圾倒掉。
//
// 这里用真实的 InventoryWhitelist 服务，而不是测试桩，保证接线是真的。

const test = require('node:test')
const assert = require('node:assert')

const farm = require('../lib/features/farm')
const { classifyItem } = require('../lib/features/inventory-cleanup')
const { createInventoryWhitelist } = require('../lib/inventory-whitelist')

const noop = () => {}
const logger = { debug: noop, info: noop, warn: noop, error: noop }

/**
 * 按连接层的真实方式创建一次 farm 模块，返回白名单快照。
 * 注意：连接层只会对 features.<name>.enabled=true 的模块调用 create()。
 */
function createFarmAndSnapshot (featureConfig = {}) {
  const whitelist = createInventoryWhitelist()
  const instance = farm.create({
    bot: {},
    logger,
    featureConfig: { ...farm.defaults, enabled: true, ...featureConfig },
    control: { isActive: () => true, onSpawn: noop, tasks: null },
    movement: { available: false, unavailableReason: '测试', movements: null, stop: noop },
    tasks: null,
    config: { features: { trash: { enabled: true, points: [] } } },
    whitelist
  })
  const snapshot = whitelist.snapshot()
  instance.stop()
  return snapshot
}

test('默认作物表：种子和收获物都注册进背包白名单', () => {
  const snapshot = createFarmAndSnapshot()

  assert.strictEqual(snapshot.sources.length, 1)
  assert.strictEqual(snapshot.sources[0].id, 'farm')
  assert.strictEqual(snapshot.sources[0].error, undefined)

  // 每种作物的种子和全部收获物都要在名单里
  for (const crop of farm.DEFAULT_CROPS) {
    assert.ok(snapshot.names.has(crop.seed), `缺少种子 ${crop.seed}`)
    for (const product of crop.products) {
      assert.ok(snapshot.names.has(product), `缺少收获物 ${product}`)
    }
  }
  // 毒马铃薯是副产物：默认不存箱、不进白名单，交给背包清理
  assert.ok(!snapshot.names.has('poisonous_potato'))
})

test('storeByproducts=false（默认）：副产物不进白名单，种子仍需保留', () => {
  const snapshot = createFarmAndSnapshot({ storeByproducts: false })
  for (const name of ['wheat_seeds', 'beetroot_seeds']) {
    assert.ok(snapshot.names.has(name), `种子 ${name} 必须保留（补种要用）`)
  }
  assert.ok(!snapshot.names.has('poisonous_potato'), '毒马铃薯默认交给背包清理')
})

test('storeByproducts=true：小麦种子/甜菜种子/毒马铃薯都进白名单', () => {
  const snapshot = createFarmAndSnapshot({ storeByproducts: true })
  for (const name of ['wheat_seeds', 'beetroot_seeds', 'poisonous_potato']) {
    assert.ok(snapshot.names.has(name), `${name} 应被种植模块保护`)
    assert.strictEqual(classifyItem({ name }, { names: snapshot.names }), 'whitelist', `${name} 不应被背包清理`)
  }
})

test('不可食用的收获物（小麦、地狱疣、甜菜根）也被注册', () => {
  const snapshot = createFarmAndSnapshot()
  // 这几样 autoEat 不会注册（不是可安全食用的食物），必须由 farm 兜住
  for (const name of ['wheat', 'nether_wart', 'beetroot']) {
    assert.ok(snapshot.names.has(name), `${name} 必须由种植模块注册`)
    assert.strictEqual(
      classifyItem({ name }, { names: snapshot.names }),
      'whitelist',
      `${name} 不应被背包清理判定为垃圾`
    )
  }
})

test('自定义作物表：只注册配置里的种子与收获物', () => {
  const snapshot = createFarmAndSnapshot({
    crops: [
      { name: 'wheat', block: 'wheat', seed: 'wheat_seeds', products: ['wheat'], matureAge: 7, soil: 'farmland' },
      {
        name: 'tomato',
        block: 'tomato_crop',
        seed: 'tomato_seeds',
        products: ['tomato', 'tomato_slice'],
        matureAge: 5,
        soil: 'farmland'
      }
    ]
  })

  for (const name of ['wheat', 'wheat_seeds', 'tomato', 'tomato_seeds', 'tomato_slice']) {
    assert.ok(snapshot.names.has(name), `缺少 ${name}`)
    assert.strictEqual(classifyItem({ name }, { names: snapshot.names }), 'whitelist')
  }

  // 被删掉的原版作物不再受保护（会被背包清理当垃圾，符合“不再种它”的预期）
  for (const name of ['carrot', 'potato', 'beetroot', 'nether_wart']) {
    assert.ok(!snapshot.names.has(name), `${name} 不在作物表里，不应注册`)
    assert.strictEqual(classifyItem({ name }, { names: snapshot.names }), 'trash')
  }
})

test('同一物品既是种子又是收获物时只注册一次，且仍受保护', () => {
  const snapshot = createFarmAndSnapshot({
    crops: [
      { name: 'carrots', block: 'carrots', seed: 'carrot', products: ['carrot'], matureAge: 7, soil: 'farmland' }
    ]
  })
  const carrotedSources = snapshot.sources[0]
  assert.strictEqual(carrotedSources.count, 1, 'carrot 既是种子又是收获物，去重后只算 1 种')
  assert.strictEqual(classifyItem({ name: 'carrot' }, { names: snapshot.names }), 'whitelist')
})

test('白名单描述里写明了来源是种植模块', () => {
  const snapshot = createFarmAndSnapshot()
  assert.match(snapshot.sources[0].description, /种植/)
  assert.match(snapshot.sources[0].description, /种子|收获物/)
})
