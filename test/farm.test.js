'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')

const farm = require('../lib/features/farm')

const {
  DEFAULT_CROPS,
  DEFAULT_CROP_REGISTRY,
  HAZARD_BLOCK_NAMES,
  isPassableBlock,
  isStandableBase,
  buildCropRegistry,
  applyByproducts,
  BYPRODUCTS,
  cropAge,
  isMatureCrop,
  classifyPlot,
  scanFarm,
  normalizeFarm,
  normalizeChest,
  farmVolume,
  farmLabel,
  regionsOverlap,
  planEmptyFill,
  shouldRetryPlant,
  planInventoryDisposition,
  whitelistedItems,
  findApproachPositions,
  boundingArea,
  isSeedItem,
  isProductItem,
  isToolItem,
  validate
} = farm

const registry = DEFAULT_CROP_REGISTRY

// 和真实 prismarine-block 对齐：作物、液体、草/雪这类都是 bbox=empty。
const EMPTY_BBOX_NAMES = new Set([
  'air', 'cave_air', 'void_air',
  'water', 'flowing_water', 'lava', 'flowing_lava', 'bubble_column',
  'short_grass', 'tall_grass', 'fern', 'snow', 'vine', 'torch',
  'sweet_berry_bush', 'cobweb', 'powder_snow'
])
const CROP_BLOCK_NAMES = new Set(['wheat', 'carrots', 'potatoes', 'beetroots', 'nether_wart'])

/** 构造一个只带 age 属性的假方块（bbox 尽量贴近真实数据）。 */
function block (name, x, y, z, extra = {}) {
  const { age, ...rest } = extra
  const empty = EMPTY_BBOX_NAMES.has(name) || CROP_BLOCK_NAMES.has(name)
  const result = {
    name,
    position: new Vec3(x, y, z),
    diggable: name !== 'air',
    boundingBox: empty ? 'empty' : 'block',
    ...rest
  }
  if (age != null) result.getProperties = () => ({ age: String(age) })
  return result
}

/** 用字符串坐标表构造一个只支持 blockAt 的假 bot。 */
function fakeBot (blocks, position = null) {
  const map = new Map()
  for (const [key, value] of Object.entries(blocks)) {
    const [x, y, z] = key.split(',').map(Number)
    map.set(key, typeof value === 'string' ? block(value, x, y, z) : value)
  }
  const bot = {
    blockAt (pos) {
      return map.get(`${pos.x},${pos.y},${pos.z}`) || null
    }
  }
  if (position) bot.entity = { position }
  return bot
}

/** 把一块田按格子填进 blocks 表。 */
function field (blocks, { from, to, soil = 'farmland', crop = null, age = null, air = 'air' }) {
  for (let x = from.x; x <= to.x; x++) {
    for (let z = from.z; z <= to.z; z++) {
      blocks[`${x},${from.y - 1},${z}`] = soil
      blocks[`${x},${from.y},${z}`] = crop ? block(crop, x, from.y, z, { age }) : air
    }
  }
  return blocks
}

function singleFarm (overrides = {}) {
  return normalizeFarm({
    from: { x: 0, y: 64, z: 0 },
    to: { x: 0, y: 64, z: 0 },
    ...overrides
  })
}

// ---------------------------------------------------------------- 作物表 / 注册表

test('默认作物表包含原版需要补种的五种作物', () => {
  const names = DEFAULT_CROPS.map((crop) => crop.name)
  assert.deepStrictEqual(names, ['wheat', 'carrots', 'potatoes', 'beetroots', 'nether_wart'])
  const wheat = DEFAULT_CROPS.find((crop) => crop.name === 'wheat')
  assert.strictEqual(wheat.block, 'wheat')
  assert.strictEqual(wheat.seed, 'wheat_seeds')
  assert.deepStrictEqual(wheat.products, ['wheat'])
  assert.strictEqual(wheat.matureAge, 7)
  assert.strictEqual(wheat.soil, 'farmland')
  const potato = DEFAULT_CROPS.find((crop) => crop.name === 'potatoes')
  // 毒马铃薯是副产物，默认不在 products 里（storeByproducts=true 时并入）
  assert.deepStrictEqual(potato.products, ['potato'])
  const wart = DEFAULT_CROPS.find((crop) => crop.name === 'nether_wart')
  assert.strictEqual(wart.soil, 'soul_sand')
})

test('buildCropRegistry 把作物表编译成方块/种子/产物/土壤查询表', () => {
  const custom = buildCropRegistry([
    { name: 'tomato', block: 'tomato_crop', seed: 'tomato_seeds', products: ['tomato'], matureAge: 5, soil: 'farmland' },
    { name: 'rice', block: 'rice_crop', seed: 'rice_seeds', products: ['rice'], matureAge: 3, soil: 'clay', ageProperty: 'growth' }
  ])
  assert.deepStrictEqual(custom.names, ['tomato', 'rice'])
  assert.strictEqual(custom.byBlock.get('tomato_crop'), 'tomato')
  assert.strictEqual(custom.seedToCrop.get('tomato_seeds'), 'tomato')
  assert.strictEqual(custom.productToCrop.get('tomato'), 'tomato')
  assert.deepStrictEqual([...custom.soilBlocks].sort(), ['clay', 'farmland'])
  assert.strictEqual(custom.definitions.get('rice').ageProperty, 'growth')
  // 默认 ageProperty
  assert.strictEqual(custom.definitions.get('tomato').ageProperty, 'age')
})

test('buildCropRegistry 支持同一物品既是种子又是收获物', () => {
  const custom = buildCropRegistry([
    { name: 'carrots', block: 'carrots', seed: 'carrot', products: ['carrot'], matureAge: 7, soil: 'farmland' }
  ])
  assert.strictEqual(custom.seedToCrop.get('carrot'), 'carrots')
  assert.strictEqual(custom.productToCrop.get('carrot'), 'carrots')
})

// ---------------------------------------------------------------- 成熟度

test('cropAge 支持默认 age、自定义属性和 metadata 回退', () => {
  assert.strictEqual(cropAge(block('wheat', 0, 0, 0, { age: 7 })), 7)
  assert.strictEqual(cropAge(block('wheat', 0, 0, 0, { metadata: 3 })), 3)
  assert.strictEqual(cropAge(block('wheat', 0, 0, 0)), null)
  assert.strictEqual(cropAge(null), null)

  const growthBlock = {
    name: 'rice_crop',
    getProperties: () => ({ growth: '3' })
  }
  assert.strictEqual(cropAge(growthBlock, 'growth'), 3)
  assert.strictEqual(cropAge(growthBlock, 'age'), null, '属性名不对时不应该误读')
})

test('isMatureCrop 按作物表里的成熟 age 判断', () => {
  assert.strictEqual(isMatureCrop(registry, block('wheat', 0, 0, 0, { age: 7 })), true)
  assert.strictEqual(isMatureCrop(registry, block('wheat', 0, 0, 0, { age: 6 })), false)
  assert.strictEqual(isMatureCrop(registry, block('beetroots', 0, 0, 0, { age: 3 })), true)
  assert.strictEqual(isMatureCrop(registry, block('beetroots', 0, 0, 0, { age: 2 })), false)
  assert.strictEqual(isMatureCrop(registry, block('nether_wart', 0, 0, 0, { age: 3 })), true)
  assert.strictEqual(isMatureCrop(registry, block('oak_log', 0, 0, 0, { age: 7 })), false)

  // 自定义属性的作物
  const custom = buildCropRegistry([
    { name: 'rice', block: 'rice_crop', seed: 'rice_seeds', products: ['rice'], matureAge: 3, soil: 'clay', ageProperty: 'growth' }
  ])
  const rice = { name: 'rice_crop', getProperties: () => ({ growth: '3' }), position: new Vec3(0, 64, 0) }
  assert.strictEqual(isMatureCrop(custom, rice), true)
})

// ---------------------------------------------------------------- 单格判定

test('classifyPlot 区分成熟/生长中/空地/被占用/非农田/未加载', () => {
  const mature = classifyPlot(fakeBot(field({}, { from: { x: 0, y: 64, z: 0 }, to: { x: 0, y: 64, z: 0 }, crop: 'wheat', age: 7 })), registry, new Vec3(0, 64, 0))
  assert.strictEqual(mature.status, 'mature')
  assert.strictEqual(mature.crop, 'wheat')

  const growing = classifyPlot(fakeBot(field({}, { from: { x: 0, y: 64, z: 0 }, to: { x: 0, y: 64, z: 0 }, crop: 'wheat', age: 2 })), registry, new Vec3(0, 64, 0))
  assert.strictEqual(growing.status, 'growing')

  const empty = classifyPlot(fakeBot(field({}, { from: { x: 0, y: 64, z: 0 }, to: { x: 0, y: 64, z: 0 } })), registry, new Vec3(0, 64, 0))
  assert.strictEqual(empty.status, 'empty')
  assert.strictEqual(empty.soil.name, 'farmland')

  const soulSand = classifyPlot(fakeBot(field({}, { from: { x: 0, y: 64, z: 0 }, to: { x: 0, y: 64, z: 0 }, soil: 'soul_sand' })), registry, new Vec3(0, 64, 0))
  assert.strictEqual(soulSand.status, 'empty')

  const obstructed = classifyPlot(fakeBot({ '0,63,0': 'farmland', '0,64,0': 'water' }), registry, new Vec3(0, 64, 0))
  assert.strictEqual(obstructed.status, 'obstructed')

  const notPlot = classifyPlot(fakeBot({ '0,63,0': 'stone', '0,64,0': 'air' }), registry, new Vec3(0, 64, 0))
  assert.strictEqual(notPlot.status, 'not-plot')

  const unloaded = classifyPlot(fakeBot({}), registry, new Vec3(0, 64, 0))
  assert.strictEqual(unloaded.status, 'unloaded')
})

test('classifyPlot：成熟度属性读不出来时标记 ageUnknown，并当作生长中', () => {
  const blocks = { '0,63,0': 'farmland', '0,64,0': block('wheat', 0, 64, 0) }
  const state = classifyPlot(fakeBot(blocks), registry, new Vec3(0, 64, 0))
  assert.strictEqual(state.status, 'growing', '读不出 age 时不能误判成熟')
  assert.strictEqual(state.ageUnknown, true)

  // 属性名配错（模组换了属性名）也是同一路径
  const custom = buildCropRegistry([
    { name: 'rice', block: 'rice_crop', seed: 'rice_seeds', products: ['rice'], matureAge: 3, soil: 'clay', ageProperty: 'growth' }
  ])
  const misconfigured = classifyPlot(
    fakeBot({ '0,63,0': 'clay', '0,64,0': { name: 'rice_crop', position: new Vec3(0, 64, 0), boundingBox: 'empty', getProperties: () => ({ age: '3' }) } }),
    custom,
    new Vec3(0, 64, 0)
  )
  assert.strictEqual(misconfigured.ageUnknown, true, '属性名不匹配应该报 ageUnknown')
})

test('classifyPlot 用配置的土壤/作物：模组作物也能识别', () => {
  const custom = buildCropRegistry([
    { name: 'tomato', block: 'tomato_crop', seed: 'tomato_seeds', products: ['tomato'], matureAge: 5, soil: 'rich_soil' }
  ])
  const blocks = { '0,63,0': 'rich_soil', '0,64,0': block('tomato_crop', 0, 64, 0, { age: 5 }) }
  const state = classifyPlot(fakeBot(blocks), custom, new Vec3(0, 64, 0))
  assert.strictEqual(state.status, 'mature')
  assert.strictEqual(state.crop, 'tomato')

  // 没配置的作物方块只会被当成“被占用”
  const unknown = classifyPlot(fakeBot({ '0,63,0': 'farmland', '0,64,0': 'pumpkin_stem' }), registry, new Vec3(0, 64, 0))
  assert.strictEqual(unknown.status, 'obstructed')
})

// ---------------------------------------------------------------- 区域扫描

test('scanFarm 只统计区域内的格子，并排除水沟和区域外格子', () => {
  const blocks = {}
  field(blocks, { from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 1 }, crop: 'wheat', age: 7 })
  blocks['1,64,0'] = block('wheat', 1, 64, 0, { age: 1 })
  blocks['0,64,1'] = 'air'
  blocks['1,64,1'] = 'water'
  // 区域外的一格成熟作物不应该被扫到
  field(blocks, { from: { x: 5, y: 64, z: 5 }, to: { x: 5, y: 64, z: 5 }, crop: 'wheat', age: 7 })

  const scan = scanFarm(fakeBot(blocks), registry, normalizeFarm({
    from: { x: 0, y: 64, z: 0 },
    to: { x: 1, y: 64, z: 1 }
  }))

  assert.strictEqual(scan.counts.mature, 1)
  assert.strictEqual(scan.counts.growing, 1)
  assert.strictEqual(scan.counts.empty, 1)
  assert.strictEqual(scan.counts.obstructed, 1)
  assert.strictEqual(scan.counts.blocked, 0, '水沟不算“田里种了别的东西”')
  assert.deepStrictEqual([...scan.observedCrops], ['wheat'])
  assert.strictEqual(scan.plots.length, 3, '被占用的格子不算作物点位')
})

test('scanFarm 把非水的占用格计入 blocked', () => {
  const blocks = {}
  field(blocks, { from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 } })
  blocks['0,64,0'] = 'pumpkin_stem'
  const scan = scanFarm(fakeBot(blocks), registry, normalizeFarm({
    from: { x: 0, y: 64, z: 0 },
    to: { x: 1, y: 64, z: 0 }
  }))
  assert.strictEqual(scan.counts.obstructed, 1)
  assert.strictEqual(scan.counts.blocked, 1)
  assert.strictEqual(scan.counts.empty, 1)
})

test('normalizeFarm 允许 from/to 顺序颠倒，farmVolume/farmLabel 正确', () => {
  const normalized = normalizeFarm({
    name: ' 西田 ',
    from: { x: 10, y: 64, z: 10 },
    to: { x: 8, y: 64, z: 12 }
  })
  assert.deepStrictEqual(normalized.from, { x: 8, y: 64, z: 10 })
  assert.deepStrictEqual(normalized.to, { x: 10, y: 64, z: 12 })
  assert.strictEqual(normalized.name, '西田')
  assert.strictEqual(farmVolume(normalized), 3 * 1 * 3)
  assert.strictEqual(farmLabel(normalized), '西田')
  assert.strictEqual(farmLabel(normalizeFarm({ from: { x: 0, y: 0, z: 0 }, to: { x: 0, y: 0, z: 0 } })), '0,0,0..0,0,0')
})

test('normalizeChest 保留 stand，regionsOverlap 判定三维相交', () => {
  assert.deepStrictEqual(normalizeChest({ x: 1, y: 2, z: 3, stand: { x: 1, y: 3, z: 3 } }).stand, { x: 1, y: 3, z: 3 })
  const a = normalizeFarm({ from: { x: 0, y: 64, z: 0 }, to: { x: 2, y: 64, z: 2 } })
  const b = normalizeFarm({ from: { x: 2, y: 64, z: 2 }, to: { x: 4, y: 64, z: 4 } })
  const c = normalizeFarm({ from: { x: 3, y: 64, z: 0 }, to: { x: 4, y: 64, z: 2 } })
  const above = normalizeFarm({ from: { x: 0, y: 65, z: 0 }, to: { x: 2, y: 65, z: 2 } })
  assert.strictEqual(regionsOverlap(a, b), true, '共用一个角也算重叠')
  assert.strictEqual(regionsOverlap(a, c), false)
  assert.strictEqual(regionsOverlap(a, above), false, '不同 y 层不算重叠')
})

// ---------------------------------------------------------------- 空地补种

test('planEmptyFill 按“推荐作物优先、田里种别的就不动”处理', () => {
  const wheatFarm = normalizeFarm({ crop: 'wheat', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 1 } })

  const ok = planEmptyFill(wheatFarm, new Set(['wheat']), { registry })
  assert.strictEqual(ok.crop, 'wheat')
  assert.strictEqual(ok.reason, null)

  // 整块田空着：按推荐作物补种
  assert.strictEqual(planEmptyFill(wheatFarm, new Set(), { registry }).crop, 'wheat')

  // 田里种的是别的作物：不补种
  const mismatch = planEmptyFill(wheatFarm, new Set(['carrots']), { registry })
  assert.strictEqual(mismatch.crop, null)
  assert.strictEqual(mismatch.reason, 'crop-mismatch')

  // 田里有推荐作物（即使混着别的）就允许补种
  assert.strictEqual(planEmptyFill(wheatFarm, new Set(['carrots', 'wheat']), { registry }).crop, 'wheat')

  // 没配置 crop / 关闭 fillEmpty
  const noCrop = normalizeFarm({ from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 1 } })
  assert.strictEqual(planEmptyFill(noCrop, new Set(), { registry }).reason, 'no-crop')
  assert.strictEqual(planEmptyFill(wheatFarm, new Set(['wheat']), { registry, fillEmpty: false }).reason, 'disabled')

  // 作物名不在作物表里
  assert.strictEqual(planEmptyFill(wheatFarm, new Set(), { registry: buildCropRegistry([]) }).reason, 'unknown-crop')
})

test('planEmptyFill：田里没有作物但有别的植物/方块时不擅自补种（水沟除外）', () => {
  const wheatFarm = normalizeFarm({ crop: 'wheat', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 1 } })

  const blocked = planEmptyFill(wheatFarm, new Set(), { registry, obstructed: 3 })
  assert.strictEqual(blocked.crop, null)
  assert.strictEqual(blocked.reason, 'blocked', '有非水占用格时不应该补种')
  assert.strictEqual(blocked.obstructed, 3)

  assert.strictEqual(planEmptyFill(wheatFarm, new Set(), { registry, obstructed: 0 }).crop, 'wheat')
})

test('planEmptyFill：区块没加载全且没看到作物时不补种（未见 ≠ 空）', () => {
  const wheatFarm = normalizeFarm({ crop: 'wheat', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 1 } })
  const partial = planEmptyFill(wheatFarm, new Set(), { registry, unloaded: 2 })
  assert.strictEqual(partial.crop, null)
  assert.strictEqual(partial.reason, 'partial-load')
})

test('planEmptyFill：守住“上次看到的作物”，收空后不会被推荐作物整片改种', () => {
  const wheatFarm = normalizeFarm({ crop: 'wheat', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 1 } })

  // 这块田上次看到的是胡萝卜：本轮被收空后不能再按 wheat 补种
  const mismatch = planEmptyFill(wheatFarm, new Set(), { registry, previousCrops: ['carrots'] })
  assert.strictEqual(mismatch.crop, null)
  assert.strictEqual(mismatch.reason, 'crop-mismatch')
  assert.deepStrictEqual(mismatch.previous, ['carrots'])

  // 上次看到的就是推荐作物：收空后照常补种
  assert.strictEqual(planEmptyFill(wheatFarm, new Set(), { registry, previousCrops: ['wheat'] }).crop, 'wheat')

  // 上次看到推荐作物、田里还有别的方块：仍然补种（不能因为一块石头整田不补）
  assert.strictEqual(
    planEmptyFill(wheatFarm, new Set(), { registry, previousCrops: ['wheat'], obstructed: 2 }).crop,
    'wheat'
  )

  // 本轮实际看到推荐作物时，也照常补种
  assert.strictEqual(planEmptyFill(wheatFarm, new Set(['wheat']), { registry, obstructed: 2 }).crop, 'wheat')
})

// ---------------------------------------------------------------- 物品分流

test('planInventoryDisposition：种子留够一组，超出部分按“是不是收获物”分流', () => {
  const items = [
    { name: 'wheat', count: 20 },
    { name: 'wheat_seeds', count: 64 },
    { name: 'wheat_seeds', count: 10 }
  ]
  const plan = planInventoryDisposition(items, registry, 64)

  assert.deepStrictEqual(plan.deposit.map((entry) => [entry.item.name, entry.count]), [['wheat', 20]])
  // 两堆种子合并 74 个，留 64 个，多余 10 个进垃圾桶
  assert.strictEqual(plan.surplusSeeds.reduce((sum, entry) => sum + entry.count, 0), 10)
})

test('planInventoryDisposition：种子就是收获物时只留一组，其余存箱', () => {
  const items = [
    { name: 'carrot', count: 100 },
    { name: 'potato', count: 70 },
    { name: 'poisonous_potato', count: 2 }
  ]
  // 毒马铃薯是副产物：默认不算收获物（留给背包清理），开启 storeByproducts 后才存箱。
  const withByproducts = buildCropRegistry(applyByproducts(DEFAULT_CROPS, true))
  const plan = planInventoryDisposition(items, withByproducts, 64)

  const deposit = new Map(plan.deposit.map((entry) => [entry.item.name, entry.count]))
  assert.strictEqual(deposit.get('carrot'), 36)
  assert.strictEqual(deposit.get('potato'), 6)
  assert.strictEqual(deposit.get('poisonous_potato'), 2)
  assert.strictEqual(plan.surplusSeeds.length, 0, '种子=收获物时没有“多余种子”')

  const plain = planInventoryDisposition(items, registry, 64)
  assert.ok(!plain.deposit.some((entry) => entry.item.name === 'poisonous_potato'),
    '默认情况下毒马铃薯不应进收获箱')
  assert.ok(!plain.surplusSeeds.some((entry) => entry.item.name === 'poisonous_potato'),
    '默认情况下毒马铃薯也不应由种植模块丢弃（交给背包清理）')
})

test('planInventoryDisposition：甜菜种子走垃圾桶，地狱疣既是种子又是收获物', () => {
  const plan = planInventoryDisposition([
    { name: 'beetroot_seeds', count: 70 },
    { name: 'beetroot', count: 4 },
    { name: 'nether_wart', count: 80 }
  ], registry, 64)

  assert.strictEqual(plan.surplusSeeds.reduce((sum, entry) => sum + entry.count, 0), 6)
  const deposit = new Map(plan.deposit.map((entry) => [entry.item.name, entry.count]))
  assert.strictEqual(deposit.get('beetroot'), 4)
  assert.strictEqual(deposit.get('nether_wart'), 16)
  assert.strictEqual(deposit.has('beetroot_seeds'), false, '种子不是收获物，不存箱')
})

test('planInventoryDisposition：支持自定义作物（种子≠产物）', () => {
  const custom = buildCropRegistry([
    { name: 'tomato', block: 'tomato_crop', seed: 'tomato_seeds', products: ['tomato'], matureAge: 5, soil: 'farmland' }
  ])
  const plan = planInventoryDisposition([
    { name: 'tomato_seeds', count: 70 },
    { name: 'tomato', count: 12 }
  ], custom, 64)

  assert.deepStrictEqual(plan.deposit.map((entry) => [entry.item.name, entry.count]), [['tomato', 12]])
  assert.strictEqual(plan.surplusSeeds.reduce((sum, entry) => sum + entry.count, 0), 6)
})

test('planInventoryDisposition：作物表里没有的物品既不存也不丢', () => {
  const plan = planInventoryDisposition([
    { name: 'dirt', count: 64 },
    { name: 'stick', count: 3 },
    { name: 'pumpkin_seeds', count: 64 }
  ], registry, 64)
  assert.strictEqual(plan.deposit.length, 0)
  assert.strictEqual(plan.surplusSeeds.length, 0)
})

test('planInventoryDisposition：keepSeedCount=0 时种子全部视为多余', () => {
  const plan = planInventoryDisposition([{ name: 'wheat_seeds', count: 10 }], registry, 0)
  assert.strictEqual(plan.surplusSeeds.reduce((sum, entry) => sum + entry.count, 0), 10)
})

test('whitelistedItems 覆盖作物表里的种子与收获物', () => {
  const names = whitelistedItems(registry)
  for (const expected of ['wheat', 'wheat_seeds', 'carrot', 'potato', 'beetroot_seeds', 'beetroot', 'nether_wart']) {
    assert.ok(names.includes(expected), `白名单应包含 ${expected}`)
  }
  assert.ok(!names.includes('poisonous_potato'), '毒马铃薯默认不进白名单（交给背包清理）')
  assert.strictEqual(whitelistedItems(buildCropRegistry([])).length, 0)
})

test('applyByproducts：true 时把副产物并入对应作物，false 时移除', () => {
  const on = buildCropRegistry(applyByproducts(DEFAULT_CROPS, true))
  assert.deepStrictEqual(on.definitions.get('wheat').products, ['wheat', 'wheat_seeds'])
  assert.deepStrictEqual(on.definitions.get('beetroots').products, ['beetroot', 'beetroot_seeds'])
  assert.deepStrictEqual(on.definitions.get('potatoes').products, ['potato', 'poisonous_potato'])
  assert.strictEqual(on.productToCrop.get('poisonous_potato'), 'potatoes')

  const off = buildCropRegistry(applyByproducts(DEFAULT_CROPS, false))
  assert.deepStrictEqual(off.definitions.get('wheat').products, ['wheat'])
  assert.deepStrictEqual(off.definitions.get('beetroots').products, ['beetroot'])
  assert.deepStrictEqual(off.definitions.get('potatoes').products, ['potato'])

  // 自定义作物表里如果已经写了副产物，false 也会移除；不存在的作物直接跳过
  const custom = applyByproducts([
    { name: 'potatoes', block: 'potatoes', seed: 'potato', products: ['potato', 'poisonous_potato'], matureAge: 7, soil: 'farmland' }
  ], false)
  assert.deepStrictEqual(custom[0].products, ['potato'])
  assert.strictEqual(BYPRODUCTS.length, 3)
})

test('isSeedItem / isProductItem / isToolItem', () => {
  assert.strictEqual(isSeedItem(registry, 'wheat_seeds'), true)
  assert.strictEqual(isSeedItem(registry, 'wheat'), false)
  assert.strictEqual(isProductItem(registry, 'wheat'), true)
  assert.strictEqual(isProductItem(registry, 'poisonous_potato'), false)
  assert.strictEqual(isProductItem(buildCropRegistry(applyByproducts(DEFAULT_CROPS, true)), 'poisonous_potato'), true)
  assert.strictEqual(isProductItem(registry, 'wheat_seeds'), false)
  assert.strictEqual(isToolItem('iron_axe'), true)
  assert.strictEqual(isToolItem('shears'), true)
  assert.strictEqual(isToolItem('wheat'), false)
  assert.strictEqual(isToolItem(null), false)
})

// ---------------------------------------------------------------- 站位

test('findApproachPositions 只给出能站、够得到、且不踩作物/耕地的格子', () => {
  const blocks = {}
  // 3x3 的田，西边 x=0 是走道
  field(blocks, { from: { x: 1, y: 64, z: 1 }, to: { x: 3, y: 64, z: 3 }, crop: 'wheat', age: 7 })
  for (let z = 1; z <= 3; z++) {
    blocks[`0,63,${z}`] = 'grass_block'
    blocks[`0,64,${z}`] = 'air'
    blocks[`0,65,${z}`] = 'air'
  }

  const bot = fakeBot(blocks, new Vec3(0.5, 64, 2.5))
  const positions = findApproachPositions(bot, new Vec3(1, 64, 2), { radius: 3 })
  const keys = positions.map((pos) => `${pos.x},${pos.y},${pos.z}`)

  assert.ok(keys.includes('0,64,2'), '走道上应该能找到站位')
  assert.ok(!keys.includes('1,64,2'), '不能建议站在作物格上')
  assert.ok(!keys.includes('2,64,2'), '田中间的作物格不能站')
  assert.ok(!keys.includes('1,65,2'), '作物格上方不是落脚点（脚下是作物）')

  // 按离机器人由近到远排序
  for (let i = 1; i < positions.length; i++) {
    assert.ok(bot.entity.position.distanceTo(positions[i - 1]) <= bot.entity.position.distanceTo(positions[i]))
  }

  assert.deepStrictEqual(findApproachPositions(bot, new Vec3(40, 64, 40), { radius: 1 }), [])
})

test('findApproachPositions 不会建议站在耕地这类种植格上（土壤集合可配置）', () => {
  const blocks = {}
  field(blocks, { from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 1 }, crop: 'wheat', age: 7 })
  blocks['2,63,0'] = 'farmland'
  blocks['2,64,0'] = 'air'
  blocks['2,65,0'] = 'air'

  const bot = fakeBot(blocks, new Vec3(0.5, 64, 0.5))
  const keys = findApproachPositions(bot, new Vec3(1, 64, 0), { radius: 3 })
    .map((pos) => `${pos.x},${pos.y},${pos.z}`)
  assert.ok(!keys.includes('2,64,0'), '站在耕地上会把耕地踩成泥土，不能作为站位')

  // 自定义土壤：rich_soil 上的格子也不该被当站位
  const blocks2 = {}
  blocks2['0,63,0'] = 'rich_soil'
  blocks2['0,64,0'] = 'air'
  blocks2['0,65,0'] = 'air'
  blocks2['0,63,1'] = 'farmland'
  blocks2['0,64,1'] = 'air'
  blocks2['0,65,1'] = 'air'
  const bot2 = fakeBot(blocks2, new Vec3(0.5, 64, 2.5))
  const keys2 = findApproachPositions(bot2, new Vec3(0, 64, 0.6), {
    radius: 2,
    soilBlocks: new Set(['farmland'])
  }).map((pos) => `${pos.x},${pos.y},${pos.z}`)
  assert.ok(!keys2.includes('0,64,1'), 'farmland 上的格子要排除')
})

test('findApproachPositions 不会把伤害方块（仙人掌/岩浆块/营火）当落脚点', () => {
  const blocks = {}
  field(blocks, { from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 }, crop: 'wheat', age: 7 })
  // 东边一格：脚下分别是仙人掌 / 岩浆块 / 营火，都是 bbox=block
  for (const [i, name] of ['cactus', 'magma_block', 'campfire'].entries()) {
    blocks[`${i},63,3`] = name
    blocks[`${i},64,3`] = 'air'
    blocks[`${i},65,3`] = 'air'
  }
  const bot = fakeBot(blocks, new Vec3(0.5, 64, 0.5))
  const keys = findApproachPositions(bot, new Vec3(1, 64, 0), { radius: 4 })
    .map((pos) => `${pos.x},${pos.y},${pos.z}`)
  for (const i of [0, 1, 2]) {
    assert.ok(!keys.includes(`${i},64,3`), `不能站到危险方块上：${i},64,3`)
  }
})

test('findApproachPositions 不会把栅栏/墙/铁栏杆当落脚点', () => {
  const blocks = {}
  field(blocks, { from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 }, crop: 'wheat', age: 7 })
  for (const [i, name] of ['oak_fence', 'cobblestone_wall', 'iron_bars'].entries()) {
    blocks[`${i},63,3`] = name
    blocks[`${i},64,3`] = 'air'
    blocks[`${i},65,3`] = 'air'
  }
  const bot = fakeBot(blocks, new Vec3(0.5, 64, 0.5))
  const keys = findApproachPositions(bot, new Vec3(1, 64, 0), { radius: 4 })
    .map((pos) => `${pos.x},${pos.y},${pos.z}`)
  for (const i of [0, 1, 2]) {
    assert.ok(!keys.includes(`${i},64,3`), `不能站到 ${i},64,3`)
  }
})

test('findApproachPositions 允许落在长草/积雪的田埂上，但绝不落在作物格里', () => {
  const blocks = {}
  field(blocks, { from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 }, crop: 'wheat', age: 7 })
  // 走道：脚下实心，脚格是草/雪层（bbox=empty 但名字不是 air）
  blocks['0,63,3'] = 'dirt_path'
  blocks['0,64,3'] = 'short_grass'
  blocks['0,65,3'] = 'air'
  blocks['1,63,3'] = 'dirt_path'
  blocks['1,64,3'] = 'snow'
  blocks['1,65,3'] = 'air'

  const bot = fakeBot(blocks, new Vec3(0.5, 64, 0.5))
  const keys = findApproachPositions(bot, new Vec3(1, 64, 0), { radius: 4 })
    .map((pos) => `${pos.x},${pos.y},${pos.z}`)
  assert.ok(keys.includes('0,64,3'), '长草的走道应该能站')
  assert.ok(keys.includes('1,64,3'), '积雪的走道应该能站')

  // 即使作物方块 bbox=empty，也不能当落脚点/站位
  const cropBlocks = new Set(['wheat'])
  const at = { name: 'wheat', boundingBox: 'empty' }
  assert.strictEqual(isPassableBlock(at, cropBlocks), false, '作物格不能占')
  assert.strictEqual(isPassableBlock({ name: 'air', boundingBox: 'empty' }, cropBlocks), true)
  assert.strictEqual(isPassableBlock({ name: 'short_grass', boundingBox: 'empty' }, cropBlocks), true)
  assert.strictEqual(isPassableBlock({ name: 'water', boundingBox: 'empty' }, cropBlocks), false)
  assert.strictEqual(isPassableBlock({ name: 'lava', boundingBox: 'empty' }, cropBlocks), false)
})

test('isStandableBase 排除伤害方块/栅栏/作物土壤', () => {
  const soil = new Set(['farmland'])
  assert.strictEqual(isStandableBase({ name: 'stone', boundingBox: 'block' }, soil), true)
  assert.strictEqual(isStandableBase({ name: 'dirt_path', boundingBox: 'block' }, soil), true)
  assert.strictEqual(isStandableBase({ name: 'farmland', boundingBox: 'block' }, soil), false)
  assert.strictEqual(isStandableBase({ name: 'cactus', boundingBox: 'block' }, soil), false)
  assert.strictEqual(isStandableBase({ name: 'magma_block', boundingBox: 'block' }, soil), false)
  assert.strictEqual(isStandableBase({ name: 'campfire', boundingBox: 'block' }, soil), false)
  assert.strictEqual(isStandableBase({ name: 'oak_fence', boundingBox: 'block' }, soil), false)
  assert.strictEqual(isStandableBase({ name: 'water', boundingBox: 'empty' }, soil), false)
  // 危险方块名单来自 movement 服务，这里确认核心项都在
  for (const name of ['lava', 'fire', 'cactus', 'magma_block', 'campfire', 'sweet_berry_bush', 'powder_snow', 'cobweb']) {
    assert.ok(HAZARD_BLOCK_NAMES.has(name), `危险方块名单缺少 ${name}`)
  }
})

test('boundingArea 给出一批点位的中心和覆盖半径', () => {
  const area = boundingArea([new Vec3(0, 64, 0), new Vec3(2, 64, 0)], 1)
  assert.deepStrictEqual(area.center, new Vec3(1.5, 64.5, 0.5))
  assert.strictEqual(area.radius, 2)
  assert.strictEqual(boundingArea([]), null)
})

// ---------------------------------------------------------------- 配置校验

function validFeature (overrides = {}) {
  return {
    ...farm.defaults,
    enabled: true,
    farms: [{ crop: 'wheat', from: { x: 0, y: 64, z: 0 }, to: { x: 2, y: 64, z: 2 } }],
    chests: [{ x: 5, y: 64, z: 5 }],
    ...overrides
  }
}

test('validate：合法的农田配置没有问题', () => {
  assert.deepStrictEqual(validate(validFeature()), [])
  assert.deepStrictEqual(validate(validFeature({
    farms: [
      { from: { x: 0, y: 64, z: 0 }, to: { x: 2, y: 64, z: 2 } },
      { crop: 'nether_wart', from: { x: 0, y: 64, z: 10 }, to: { x: 2, y: 64, z: 12 } }
    ]
  })), [])
})

test('validate：缺农田/缺箱子会报错', () => {
  const messages = (overrides) => validate(validFeature(overrides)).join('\n')
  assert.match(messages({ farms: [] }), /至少配置一块农田/)
  assert.match(messages({ chests: [] }), /至少配置一个容器/)
})

test('validate：作物表字段与唯一性校验', () => {
  const messages = (overrides) => validate(validFeature(overrides)).join('\n')
  assert.match(messages({ crops: [] }), /crops 至少配置一种作物/)
  assert.match(messages({ crops: [{ name: 'x' }] }), /block 必须是非空方块名/)
  assert.match(messages({
    crops: [{ name: 'a', block: 'a', seed: 'a_seed', products: [], matureAge: 7, soil: 'farmland' }]
  }), /products 必须是非空物品名数组/)
  assert.match(messages({
    crops: [{ name: 'a', block: 'a', seed: 'a_seed', products: ['a'], matureAge: 99, soil: 'farmland' }]
  }), /matureAge 必须是 0\.\.31 的整数/)
  assert.match(messages({
    crops: [{ name: 'a', block: 'a', seed: 'a_seed', products: ['a'], matureAge: 7, soil: '' }]
  }), /soil 必须是非空方块名/)
  assert.match(messages({
    crops: [{ name: 'a', block: 'a', seed: 's', products: ['a'], matureAge: 7, soil: 'farmland', ageProperty: 3 }]
  }), /ageProperty 必须是非空字符串/)
  assert.match(messages({
    crops: [
      { name: 'a', block: 'a', seed: 's', products: ['a'], matureAge: 7, soil: 'farmland' },
      { name: 'b', block: 'a', seed: 's2', products: ['b'], matureAge: 7, soil: 'farmland' }
    ]
  }), /block 重复/)
  assert.match(messages({
    crops: [
      { name: 'a', block: 'a', seed: 's', products: ['a'], matureAge: 7, soil: 'farmland' },
      { name: 'b', block: 'b', seed: 's', products: ['b'], matureAge: 7, soil: 'farmland' }
    ]
  }), /seed 重复/)
  assert.match(messages({
    crops: [
      { name: 'a', block: 'a', seed: 's', products: ['a'], matureAge: 7, soil: 'farmland' },
      { name: 'a', block: 'b', seed: 's2', products: ['b'], matureAge: 7, soil: 'farmland' }
    ]
  }), /name 重复/)
})

test('validate：种子不能同时是另一种作物的收获物', () => {
  const messages = validate(validFeature({
    crops: [
      { name: 'wheat', block: 'wheat', seed: 'wheat_seeds', products: ['wheat'], matureAge: 7, soil: 'farmland' },
      { name: 'mystery', block: 'mystery_crop', seed: 'mystery_seed', products: ['wheat_seeds'], matureAge: 7, soil: 'farmland' }
    ]
  })).join('\n')
  assert.match(messages, /既是 wheat 的种子，又是 mystery 的收获物/)
})

test('validate：自定义作物可以正常使用（增删作物场景）', () => {
  const custom = {
    name: 'tomato', block: 'tomato_crop', seed: 'tomato_seeds', products: ['tomato'], matureAge: 5, soil: 'farmland'
  }
  assert.deepStrictEqual(validate(validFeature({ crops: [custom], farms: [{ crop: 'tomato', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 1 } }] })), [])
  // 只保留一种原版作物、删掉其他，也应该合法
  assert.deepStrictEqual(validate(validFeature({ crops: [DEFAULT_CROPS[0]], farms: [{ from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 1 } }] })), [])
})

test('validate：农田的作物/范围/重叠/体积都会校验', () => {
  const messages = (overrides) => validate(validFeature(overrides)).join('\n')
  assert.match(messages({
    crops: [DEFAULT_CROPS[0]],
    farms: [{ crop: 'carrots', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 1 } }]
  }), /crop 必须是 crops 里配置的作物名/, 'carrots 不在只含 wheat 的作物表里时应报错')
  assert.match(messages({
    farms: [{ from: { x: 5, y: 64, z: 0 }, to: { x: 0, y: 64, z: 0 } }]
  }), /from\.x 不能大于 to\.x/)
  assert.match(messages({
    farms: [{ from: { x: 0, y: 64, z: 0 }, to: { x: 40, y: 80, z: 40 } }]
  }), /超过上限/)
  assert.match(messages({
    farms: [
      { from: { x: 0, y: 64, z: 0 }, to: { x: 2, y: 64, z: 2 } },
      { from: { x: 2, y: 64, z: 2 }, to: { x: 4, y: 64, z: 4 } }
    ]
  }), /区域重叠/)
  assert.match(messages({ farms: [{ from: { x: 0, y: 64.5, z: 0 }, to: { x: 1, y: 64, z: 1 } }] }),
    /from\.y 必须是/)
})

test('validate：重叠告警引用原始 farms 下标（前面有非法项时也不错位）', () => {
  const messages = validate(validFeature({
    farms: [
      // farms[0] 缺 to，应该被跳过；不能让它影响后面两项的下标
      { from: { x: 0, y: 64, z: 0 } },
      { from: { x: 10, y: 64, z: 10 }, to: { x: 12, y: 64, z: 12 } },
      { from: { x: 12, y: 64, z: 12 }, to: { x: 14, y: 64, z: 14 } }
    ]
  })).join('\n')
  assert.match(messages, /farms\[1\] 与 farms\[2\] 区域重叠/)
})

test('validate：数值参数与容器类型会校验', () => {
  const messages = (overrides) => validate(validFeature(overrides)).join('\n')
  assert.match(messages({ intervalMs: 1000 }), /intervalMs 必须 >= 60000/)
  assert.match(messages({ maxCycleMs: 1 }), /maxCycleMs 必须 >= 10000/)
  assert.match(messages({ keepSeedStacks: -1 }), /keepSeedStacks 必须是 0\.\.36 的整数/)
  assert.match(messages({ keepSeedStacks: 99 }), /keepSeedStacks 必须是 0\.\.36 的整数/)
  assert.match(messages({ keepSeedStacks: 8 }), /超过背包 36 格/, '5 种作物 × 8 组 = 40 组应该报错')
  assert.match(messages({ maxPlotsPerCycle: -1 }), /maxPlotsPerCycle 必须是 >= 0 的整数/)
  assert.match(messages({ dropRadius: 0 }), /dropRadius 必须是 1\.\.32/)
  assert.match(messages({ dropWaitMs: 999999 }), /dropWaitMs 必须是 0\.\.20000/)
  assert.match(messages({ avoidCrops: 'yes' }), /avoidCrops 必须是 true\/false/)
  assert.match(messages({ fillEmpty: 'yes' }), /fillEmpty 必须是 true\/false/)
  assert.match(messages({ chestTypes: ['furnace'] }), /chestTypes 不支持 "furnace"/)
  assert.match(messages({ chestTypes: 'chest' }), /chestTypes 必须是字符串数组/)
  assert.match(messages({ chestTypes: [] }), /chestTypes 必须是非空数组/)
  assert.match(messages({ chests: [{ x: 1, y: 64, z: 1 }, { x: 1, y: 64, z: 1 }] }), /chests 点位重复/)
})

test('默认配置：需要坐标，默认关闭；默认留一组种子', () => {
  assert.strictEqual(farm.defaults.enabled, false)
  assert.deepStrictEqual(farm.defaults.farms, [])
  assert.deepStrictEqual(farm.defaults.chests, [])
  assert.strictEqual(farm.defaults.keepSeedStacks, 1)
  assert.strictEqual(farm.defaults.crops, DEFAULT_CROPS)
  assert.strictEqual(farm.defaults.avoidCrops, true)
})

test('补种重试判定：只重试瞬时可恢复的失败原因', () => {
  // 瞬时问题：服务端拒绝/没确认、放置位临时被占、站位被挡、区块瞬时未加载 → 重试
  for (const reason of [
    'Server refused to place block at (1, 64, 1): the block is still air',
    '服务端未确认种植（当前 air）',
    'occupied:wheat',
    'occupied',
    'stand-blocked',
    'unloaded'
  ]) {
    assert.strictEqual(shouldRetryPlant(reason), true, `应重试：${reason}`)
  }
  // 重试也不会有不同结果的原因 → 不重试，留给下一轮
  for (const reason of [
    'no-seed',
    'unreachable',
    'movement-unavailable',
    'unknown-crop',
    'invalid-soil',
    'soil-mismatch:dirt',
    'lock-busy',
    'already-planted',
    ''
  ]) {
    assert.strictEqual(shouldRetryPlant(reason), false, `不应重试：${reason || '(空)'}`)
  }
  assert.strictEqual(shouldRetryPlant(undefined), false)
  assert.strictEqual(shouldRetryPlant(null), false)
})
