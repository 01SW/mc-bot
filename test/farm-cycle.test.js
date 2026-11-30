'use strict'

// farm 模块的端到端周期测试：用假 bot / 假移动 / 假容器跑一轮完整流程，
// 覆盖“收获 -> 补种自己收的 -> 补种空地 -> 存箱 -> 丢多余种子”和“空地不改种”两条路径。
//
// 首轮扫描在进服 5 秒后触发（和 treeFarm 一致），所以这两条用例各要等几秒。

const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')

const farm = require('../lib/features/farm')

const CROP_ITEM = {
  wheat_seeds: 'wheat',
  carrot: 'carrots',
  potato: 'potatoes',
  beetroot_seeds: 'beetroots',
  nether_wart: 'nether_wart'
}

const MATURE_AGE = { wheat: 7, carrots: 7, potatoes: 7, beetroots: 3, nether_wart: 3 }
const CROP_BLOCKS = new Set(Object.values(CROP_ITEM))

/**
 * 搭一个 2x2 的田（作物层 y=64、耕地 y=63，z=-1 是走道）。
 * 机器人站在走道上，田里的格子都在 4.4 格内，所以正常流程不需要寻路。
 *
 * @param {object} options
 * @param {Array<{position:Vec3,crop?:string}>} options.mature 成熟的作物格
 * @param {Array<Vec3>} options.empty 空地
 * @param {Record<string,number>} options.seeds 初始种子
 * @param {string} options.crop 农田配置的推荐作物
 * @param {{from:object,to:object}} [options.region] 农田区域（默认作物层 2x2）
 * @param {Array<[number,number]>} [options.soulSandCells] 这些 x,z 的底块改成灵魂沙
 */
function createHarness ({
  mature = [],
  empty = [],
  seeds = {},
  crop = 'wheat',
  drops = false,
  region = null,
  soulSandCells = [],
  dryRun = false,
  intervalMs = 300000,
  // 传入假任务队列时，周期到点只入队（不直接执行）
  queue = null,
  dropWaitMs = drops ? 10 : 0,
  collectDrops = drops,
  // 收获产物是直接进背包（模拟自动拾取）还是只在 drops=true 时变成掉落物实体
  harvestPicks = true,
  trashPoints = [{ x: 12, y: 64, z: 10 }],
  // 第二块田（测“按田闭环”顺序）：region 为作物层区域，mature 为该田成熟作物
  secondFarm = null,
  // 这些坐标第一次放置时抛“服务端拒绝”，第二次成功（测补种重试）
  placeBlockFailOnce = [],
  // 假容器剩余空格数（测“容器将满告警”）
  containerFreeSlots = 20,
  // 角色初始位置（测“掉进田里的水沟后自己走回走道”）
  startPosition = null,
  // 这些 [x,z] 的作物层格改成水（1 格深水沟）
  waterCells = [],
  // 第一次 openContainer 抛错（测“存箱失败重试一次”）
  openContainerFailOnce = false,
  // 第一次 deposit 只搬 1 件就抛“容器满”（测部分存入的记账）
  depositPartialFailOnce = false
} = {}) {
  const logs = []
  const ops = []
  const failOnce = new Set(placeBlockFailOnce.map(([x, y, z]) => `${x},${y},${z}`))
  const logger = {
    debug: (message) => { if (process.env.FARM_DEBUG) logs.push({ level: 'debug', message }) },
    info: (message) => logs.push({ level: 'info', message }),
    warn: (message) => logs.push({ level: 'warn', message }),
    error: (message) => logs.push({ level: 'error', message })
  }

  const world = new Map()
  function setBlock (x, y, z, name, age = 0) {
    world.set(`${x},${y},${z}`, {
      name,
      position: new Vec3(x, y, z),
      diggable: name !== 'air',
      boundingBox: name === 'air' || CROP_BLOCKS.has(name) ? 'empty' : 'block',
      getProperties: () => ({ age: String(age) })
    })
  }

  const soulSand = new Set(soulSandCells.map(([x, z]) => `${x},${z}`))
  const farmRegion = region || { from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 1 } }
  // 注意：世界地形固定搭在 y=63（耕地）/y=64（作物层），与 region 配置无关——
  // 这样“region 填错层”的用例才能真的框到耕地层。
  for (let x = 0; x <= 1; x++) {
    for (let z = 0; z <= 1; z++) {
      setBlock(x, 63, z, soulSand.has(`${x},${z}`) ? 'soul_sand' : 'farmland')
      setBlock(x, 64, z, 'air')
    }
    setBlock(x, 63, -1, 'grass_block')
    setBlock(x, 64, -1, 'air')
    setBlock(x, 65, -1, 'air')
  }
  // 第二块田（测按田闭环顺序）：固定搭在 x=3..4、z=0..1，作物层 y=64
  if (secondFarm) {
    for (let x = 3; x <= 4; x++) {
      for (let z = 0; z <= 1; z++) {
        setBlock(x, 63, z, 'farmland')
        setBlock(x, 64, z, 'air')
      }
      setBlock(x, 63, -1, 'grass_block')
      setBlock(x, 64, -1, 'air')
      setBlock(x, 65, -1, 'air')
    }
  }
  for (const entry of mature) {
    setBlock(entry.position.x, entry.position.y, entry.position.z, entry.crop || 'wheat', MATURE_AGE[entry.crop || 'wheat'])
  }
  // 1 格深水沟：作物层放水（模拟浇水的田里掉进去）
  for (const [x, z] of waterCells) {
    setBlock(x, 63, z, 'water')
    setBlock(x, 64, z, 'air')
  }
  for (const entry of (secondFarm ? secondFarm.mature : [])) {
    setBlock(entry.position.x, entry.position.y, entry.position.z, entry.crop || 'wheat', MATURE_AGE[entry.crop || 'wheat'])
  }
  for (const position of empty) setBlock(position.x, position.y, position.z, 'air')
  setBlock(10, 64, 10, 'chest') // 收获物箱
  setBlock(12, 64, 10, 'chest') // 垃圾箱

  // ---- 背包 ----
  const typeOf = new Map()
  let nextType = 1
  const inventory = []
  function addItem (name, count) {
    const stack = inventory.find((entry) => entry.name === name && entry.count + count <= 64)
    if (stack) {
      stack.count += count
      return
    }
    if (!typeOf.has(name)) typeOf.set(name, nextType++)
    inventory.push({ name, type: typeOf.get(name), metadata: 0, nbt: null, count })
  }
  function removeByType (type, count) {
    const stack = inventory.find((entry) => entry.type === type)
    if (!stack) return
    stack.count -= count
    if (stack.count <= 0) inventory.splice(inventory.indexOf(stack), 1)
  }
  for (const [name, count] of Object.entries(seeds)) addItem(name, count)

  let nextEntityId = 1
  const pendingDrops = []
  function dropItem (name, position) {
    const entity = {
      id: nextEntityId++,
      name: 'item',
      position: position.offset(0.5, 0.5, 0.5),
      getDroppedItem: () => ({ name })
    }
    pendingDrops.push(entity)
    bot.entities[entity.id] = entity
  }

  const bot = {
    registry: {
      blocksByName: {
        wheat: { id: 100 },
        carrots: { id: 101 },
        potatoes: { id: 102 },
        beetroots: { id: 103 },
        nether_wart: { id: 104 }
      }
    },
    entity: { position: startPosition ? new Vec3(startPosition.x, startPosition.y, startPosition.z) : new Vec3(0.5, 64, -0.5), eyeHeight: 1.62, onGround: true },
    health: 20,
    food: 20,
    heldItem: null,
    entities: {},
    currentWindow: null,
    _listeners: {},
    blockAt: (position) => world.get(`${position.x},${position.y},${position.z}`) || null,
    digTime: () => 100,
    stopDigging () {},
    on (event, fn) { (bot._listeners[event] = bot._listeners[event] || []).push(fn) },
    once (event, fn) { bot.on(event, fn) },
    removeListener (event, fn) {
      const list = bot._listeners[event] || []
      const index = list.indexOf(fn)
      if (index >= 0) list.splice(index, 1)
    },
    async dig (block) {
      const name = block.name
      const { x, y, z } = block.position
      ops.push({ op: 'dig', x, y, z })
      setBlock(x, y, z, 'air')
      const products = {
        wheat: ['wheat', 'wheat_seeds'],
        carrots: ['carrot', 'carrot'],
        potatoes: ['potato', 'potato'],
        beetroots: ['beetroot', 'beetroot_seeds'],
        nether_wart: ['nether_wart', 'nether_wart']
      }[name] || []
      for (const product of products) {
        if (drops) dropItem(product, block.position)
        else if (harvestPicks) addItem(product, 1)
      }
    },
    async equip (item) { bot.heldItem = item },
    async unequip () { bot.heldItem = null },
    async placeBlock (reference, face) {
      const destination = reference.position.plus(face)
      ops.push({ op: 'place', x: destination.x, y: destination.y, z: destination.z })
      const key = `${destination.x},${destination.y},${destination.z}`
      if (failOnce.has(key)) {
        failOnce.delete(key)
        throw new Error(`Server refused to place block at (${key}): the block is still air`)
      }
      const planted = CROP_ITEM[bot.heldItem && bot.heldItem.name]
      if (!planted) throw new Error(`无法放置 ${bot.heldItem && bot.heldItem.name}`)
      setBlock(destination.x, destination.y, destination.z, planted)
      removeByType(bot.heldItem.type, 1)
    },
    async openContainer () {
      ops.push({ op: 'open' })
      if (openContainerFailOnce) {
        openContainerFailOnce = false
        throw new Error('模拟开箱失败（服务端窗口未打开）')
      }
      // 模拟真实 mineflayer 窗口：slots 前 27 格是箱子，后面 36 格是玩家背包。
      // 只数 [0, inventoryStart) 的空格，才是“容器还剩几格”。
      const containerSlots = new Array(27 + 36).fill(null)
      for (let index = 0; index < 27 - containerFreeSlots; index++) containerSlots[index] = { name: 'filler', count: 64 }
      for (const item of inventory) containerSlots[27 + inventory.indexOf(item)] = item
      return {
        slots: containerSlots,
        inventoryStart: 27,
        inventoryEnd: 27,
        emptySlotCount: () => containerFreeSlots + 36 - inventory.length,
        containerItems: () => inventory.slice(),
        deposit (type, metadata, count) {
          if (depositPartialFailOnce) {
            depositPartialFailOnce = false
            removeByType(type, Math.min(1, count))
            throw new Error('Destination full')
          }
          removeByType(type, count)
        },
        async withdraw () {},
        async close () {}
      }
    }
  }
  bot.inventory = {
    slots: new Array(46).fill(null),
    items: () => inventory.filter((entry) => entry.count > 0),
    emptySlotCount: () => 20
  }

  const movement = {
    available: true,
    movements: { blocksToAvoid: new Set(), liquidCost: 1 },
    moved: 0,
    destinations: [],
    async gotoNear (position) {
      movement.moved++
      ops.push({ op: 'goto', x: Math.round(position.x), y: Math.round(position.y), z: Math.round(position.z) })
      movement.destinations.push(position)
      // 真实玩家站在方块中心（脚在方块 y 上），不是站在方块角坐标上。
      bot.entity.position = new Vec3(position.x + 0.5, position.y, position.z + 0.5)
      // 走到掉落物旁边就当作吸进背包
      for (const entity of pendingDrops.slice()) {
        if (!bot.entities[entity.id]) continue
        // 原版拾取判定是“玩家 bbox 外扩 1 格”，站在相邻走道格就能吸到；
        // 这里用 1.6 近似，避免把真实会拾取的掉落物判成吸不到。
        if (bot.entity.position.distanceTo(entity.position) > 1.6) continue
        const item = entity.getDroppedItem()
        addItem(item.name, 1)
        delete bot.entities[entity.id]
        pendingDrops.splice(pendingDrops.indexOf(entity), 1)
      }
    },
    async waitForChunks () {},
    canReach (block) {
      if (!block || !block.position) return false
      return bot.entity.position.distanceTo(block.position) <= 4.4
    },
    stop () {},
    async descendFromCanopy () { return false }
  }

  let spawnCallback = null
  const control = {
    isActive: () => true,
    onSpawn (fn) { spawnCallback = fn },
    tasks: null,
    services: queue ? { queue } : {}
  }

  const featureConfig = {
    ...farm.defaults,
    enabled: true,
    dryRun,
    intervalMs,
    collectDrops,
    dropWaitMs,
    farms: [
      {
        name: '测试田',
        crop,
        from: farmRegion.from,
        to: farmRegion.to
      },
      ...(secondFarm
        ? [{
            name: '第二块田',
            crop: secondFarm.crop || crop,
            from: secondFarm.region.from,
            to: secondFarm.region.to
          }]
        : [])
    ],
    chests: [{ x: 10, y: 64, z: 10 }]
  }

  const whitelistCalls = []
  const whitelist = {
    register (id, source) { whitelistCalls.push({ id, items: source.items() }) }
  }

  const instance = farm.create({
    bot,
    logger,
    featureConfig,
    control,
    movement,
    tasks: null,
    config: {
      features: {
        trash: { enabled: true, points: trashPoints, containerTypes: ['chest'] }
      }
    },
    whitelist
  })

  return {
    instance,
    bot,
    logs,
    ops,
    inventory,
    movement,
    whitelistCalls,
    blockAt: (x, y, z) => (world.get(`${x},${y},${z}`) || {}).name,
    start () {
      instance.start()
      spawnCallback()
    },
    summary () {
      return logs.map((entry) => entry.message)
        .find((message) => /^(\[dryRun\] )?种植周期完成/.test(message)) || null
    },
    errorMessages () {
      return logs.filter((entry) => entry.level === 'error').map((entry) => entry.message)
    }
  }
}

function summaries (harness) {
  return harness.logs.map((entry) => entry.message)
    .filter((message) => /^(\[dryRun\] )?(\[中止\] )?种植周期(完成|中止)/.test(message))
}

function waitFor (predicate, timeoutMs = 8000, intervalMs = 50) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resolve()
      } else if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer)
        reject(new Error('等待条件超时'))
      }
    }, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

function waitForSummary (harness, timeoutMs = 9000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const timer = setInterval(() => {
      const summary = harness.summary()
      if (summary) {
        clearInterval(timer)
        resolve(summary)
      } else if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer)
        reject(new Error('等待种植周期超时：没有出现“种植周期完成”日志；日志=' +
          harness.logs.slice(-20).map((entry) => `[${entry.level}] ${entry.message}`).join(' | ')))
      }
    }, 100)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

test('farm 周期：收获成熟作物、补种同类、补种空地、存箱并丢弃多余种子', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }, { position: new Vec3(1, 64, 0) }],
    seeds: { wheat_seeds: 100 }
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)

    assert.match(summary, /收获 2/)
    assert.match(summary, /补种 2/)
    assert.match(summary, /补空地 2/)
    assert.match(summary, /存箱 2/)
    // 100 + 2(收获) - 4(补种) = 98 个种子；每种留一组 64 个，多余 34 个进垃圾箱
    assert.match(summary, /丢多余种子 34/)

    for (let x = 0; x <= 1; x++) {
      for (let z = 0; z <= 1; z++) {
        assert.strictEqual(harness.blockAt(x, 64, z), 'wheat', `(${x},64,${z}) 应该已经补种`)
      }
    }

    const seedsLeft = harness.inventory.reduce((sum, entry) => sum + (entry.name === 'wheat_seeds' ? entry.count : 0), 0)
    assert.strictEqual(seedsLeft, 64, '种子应该留够一组')

    // 只在去箱子/垃圾箱时寻路；不应为了够到田里的格子而移动
    for (const destination of harness.movement.destinations) {
      assert.ok(
        destination.z < 0 || destination.x >= 10,
        `不应该走到田里：${destination.x},${destination.y},${destination.z}`
      )
    }

    for (const id of [100, 101, 102, 103, 104]) {
      assert.ok(harness.movement.movements.blocksToAvoid.has(id), `${id} 应该被加入 blocksToAvoid`)
    }

    assert.strictEqual(harness.whitelistCalls.length, 1)
    assert.strictEqual(harness.whitelistCalls[0].id, 'farm')
    assert.ok(harness.whitelistCalls[0].items.includes('wheat_seeds'))
    assert.ok(harness.whitelistCalls[0].items.includes('wheat'))
    assert.strictEqual(harness.errorMessages().length, 0, '正常周期不应有 error 日志')
  } finally {
    harness.instance.stop()
    // stop() 必须把监听器和共享 pathfinder 配置都还原，避免连接关闭/模块重载后泄漏
    assert.strictEqual((harness.bot._listeners.death || []).length, 0, 'stop 后不应残留 death 监听')
    assert.strictEqual((harness.bot._listeners.respawn || []).length, 0, 'stop 后不应残留 respawn 监听')
    assert.strictEqual(harness.movement.movements.blocksToAvoid.size, 0, 'stop 后应移除自己加的避让方块')
  }
})

test('farm 周期：田里种的不是推荐作物时不动空地，并推送告警', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0), crop: 'carrots' }, { position: new Vec3(1, 64, 0), crop: 'carrots' }],
    empty: [new Vec3(0, 64, 1), new Vec3(1, 64, 1)],
    crop: 'wheat',
    seeds: { wheat_seeds: 8 }
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)

    // 两格胡萝卜照常收获、照常补种；两格空地保持原样
    assert.match(summary, /收获 2/)
    assert.match(summary, /补种 2/)
    assert.match(summary, /补空地 0/)

    // 收获 2 格各掉 2 个胡萝卜 = 4 个；补种用掉 2 个，剩下 2 个正好是“够补种的数量”，继续留着
    assert.match(summary, /存箱 0/)
    assert.match(summary, /丢多余种子 0/)
    assert.strictEqual(harness.blockAt(0, 64, 1), 'air', '空地不应该被改种')
    assert.strictEqual(harness.blockAt(1, 64, 1), 'air', '空地不应该被改种')
    assert.strictEqual(harness.blockAt(0, 64, 0), 'carrots', '收获后应补种同类作物')
    assert.strictEqual(harness.blockAt(1, 64, 0), 'carrots', '收获后应补种同类作物')

    const carrotsLeft = harness.inventory.reduce((sum, entry) => sum + (entry.name === 'carrot' ? entry.count : 0), 0)
    assert.strictEqual(carrotsLeft, 2, '应该保留够补种整块田的胡萝卜')
    const wheatSeedsLeft = harness.inventory.reduce((sum, entry) => sum + (entry.name === 'wheat_seeds' ? entry.count : 0), 0)
    assert.strictEqual(wheatSeedsLeft, 8, '没有在管小麦时，备着的种子不应该被倒掉')

    const errors = harness.errorMessages().join('\n')
    assert.match(errors, /不一致/, '应该推送“推荐作物与田间作物不一致”的告警')
    assert.match(errors, /carrots/, '告警里应写明田里实际种的是什么')
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：收完统一捡掉落物，掉落物进了背包才能补种', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }, { position: new Vec3(1, 64, 0) }],
    empty: [new Vec3(0, 64, 1), new Vec3(1, 64, 1)],
    seeds: { wheat_seeds: 2 },
    drops: true
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)

    // 2 格小麦各掉 1 小麦 + 1 种子 = 4 个掉落物，全部捡起
    assert.match(summary, /捡掉落 4/)
    assert.match(summary, /补种 2/)
    assert.match(summary, /补空地 2/)
    // 背包 2 个 + 捡到 2 个种子 = 4 个，正好够补种 4 格
    assert.match(summary, /存箱 2/)
    const seedsLeft = harness.inventory.reduce((sum, entry) => sum + (entry.name === 'wheat_seeds' ? entry.count : 0), 0)
    assert.strictEqual(seedsLeft, 0)

    for (let x = 0; x <= 1; x++) {
      for (let z = 0; z <= 1; z++) {
        assert.strictEqual(harness.blockAt(x, 64, z), 'wheat', `(${x},64,${z}) 应该已经补种`)
      }
    }
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：区域框在耕地层（填错 y）时明确报错，而不是静默空转', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }],
    seeds: { wheat_seeds: 10 },
    // 故意填成耕地那一层（作物在 y=64，耕地 y=63）
    region: { from: { x: 0, y: 63, z: 0 }, to: { x: 1, y: 63, z: 1 } }
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)

    // 一格作物都认不出来，必须是一条 error（默认会发邮件告警）
    const errors = harness.errorMessages().join('\n')
    assert.match(errors, /没有识别到任何作物格/, '应该明确提示区域里没有作物格')
    assert.match(errors, /作物所在的那一层/, '应该提示 y 要填作物那一层')

    // 也不会误报“可收获”
    assert.match(summary, /扫描 0 个作物点位/)
    assert.match(summary, /收获 0/)
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：一块田里混有耕地和灵魂沙时，只给土壤匹配的空地补种', async () => {
  const harness = createHarness({
    // 灵魂沙那两格是成熟地狱疣，耕地那两格是空地
    mature: [
      { position: new Vec3(1, 64, 0), crop: 'nether_wart' },
      { position: new Vec3(1, 64, 1), crop: 'nether_wart' }
    ],
    seeds: { nether_wart: 10 },
    crop: 'nether_wart',
    soulSandCells: [[1, 0], [1, 1]]
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)

    // 两格地狱疣照常收获并补种
    assert.match(summary, /收获 2/)
    assert.match(summary, /补种 2/)

    // 耕地那两格土壤不匹配，不应该去种地狱疣
    assert.match(summary, /补空地 0/)
    assert.strictEqual(harness.blockAt(0, 64, 0), 'air', '耕地上的空地不该被种成地狱疣')
    assert.strictEqual(harness.blockAt(0, 64, 1), 'air', '耕地上的空地不该被种成地狱疣')

    // 也不应该每轮刷“soil-mismatch”失败告警
    const warns = harness.logs.filter((entry) => entry.level === 'warn').map((entry) => entry.message).join('\n')
    assert.doesNotMatch(warns, /soil-mismatch/)

    // 灵魂沙格子应该重新种上地狱疣
    assert.strictEqual(harness.blockAt(1, 64, 0), 'nether_wart')
    assert.strictEqual(harness.blockAt(1, 64, 1), 'nether_wart')
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：dryRun 只扫描不移动/不破坏/不存放', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }, { position: new Vec3(1, 64, 0) }],
    empty: [new Vec3(0, 64, 1)],
    seeds: { wheat_seeds: 100 },
    dryRun: true
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)

    assert.match(summary, /^\[dryRun\] /, 'dryRun 的汇总行应带前缀')
    assert.match(summary, /成熟 2/)
    // 不收获、不补种、不存箱、不丢弃
    assert.match(summary, /收获 0/)
    assert.match(summary, /补种 0/)
    assert.match(summary, /存箱 0/)
    assert.match(summary, /丢多余种子 0/)

    // 世界和背包都没变
    assert.strictEqual(harness.blockAt(0, 64, 0), 'wheat', 'dryRun 不应该收获')
    assert.strictEqual(harness.blockAt(0, 64, 1), 'air', 'dryRun 不应该补种')
    const seeds = harness.inventory.reduce((sum, e) => sum + (e.name === 'wheat_seeds' ? e.count : 0), 0)
    assert.strictEqual(seeds, 100, 'dryRun 不应该动背包')

    // 也不应该为了扫描/收获移动
    assert.deepStrictEqual(harness.movement.destinations, [], 'dryRun 不应该寻路')

    // 计划日志里有可收获/补种信息
    const plan = harness.logs.filter((entry) => entry.message.startsWith('[dryRun] 农田')).map((e) => e.message).join('\n')
    assert.match(plan, /成熟 2/)
    assert.match(plan, /可收获/)
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：空地没种子时按 error 告警，且不会误报成功', async () => {
  const harness = createHarness({
    // 全是空地，背包也没有种子
    empty: [new Vec3(0, 64, 0), new Vec3(1, 64, 0)],
    seeds: {}
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)

    assert.match(summary, /补空地 0/)
    const errors = harness.errorMessages().join('\n')
    assert.match(errors, /无法补种/, '没有种子时应该按 error 告警')
    assert.match(errors, /没有对应种子/)
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：dropWaitMs=0 表示“不等待、立即扫一次”，不是关闭捡掉落', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }],
    drops: true,
    dropWaitMs: 0
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)
    assert.match(summary, /捡掉落 2/, '应该立即扫描并捡到 1 小麦 + 1 种子')
    assert.match(summary, /补种 1/)
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：没配垃圾箱时多余种子改存收获箱，不在背包里无限累积', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }],
    seeds: { wheat_seeds: 100 },
    trashPoints: []
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)

    // 100 + 1 - 1 = 100 个种子，留 64，多余 36：没有垃圾箱时应该存进箱子
    assert.match(summary, /丢多余种子 0/)
    assert.match(summary, /存箱 (3[0-9]|[4-9][0-9])/, '多余种子应该改存收获箱')

    const warns = harness.logs.filter((entry) => entry.level === 'warn').map((entry) => entry.message).join('\n')
    assert.match(warns, /没有垃圾箱可丢/, '应该告警说明改了兜底去处')
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：田里的作物被收空后，不会被推荐作物整片改种（记住上次作物）', async () => {
  // 田里全是成熟胡萝卜，但 collectDrops=false → 收完拿不到种子、补不上，
  // 整块田变空；下一轮不能按推荐作物 wheat 把它改种。
  const harness = createHarness({
    mature: [
      { position: new Vec3(0, 64, 0), crop: 'carrots' },
      { position: new Vec3(1, 64, 0), crop: 'carrots' },
      { position: new Vec3(0, 64, 1), crop: 'carrots' },
      { position: new Vec3(1, 64, 1), crop: 'carrots' }
    ],
    crop: 'wheat',
    drops: false,
    collectDrops: false,
    harvestPicks: false,
    intervalMs: 200
  })

  try {
    harness.start()
    // 等两轮：第一轮收空，第二轮应该拒绝改种
    const startedAt = Date.now()
    while (summaries(harness).length < 2) {
      if (Date.now() - startedAt > 15000) throw new Error('等待两轮周期超时：' + summaries(harness).join(' | '))
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    const errors = harness.errorMessages().join('\n')
    const dump = () => harness.logs.map((entry) => `[${entry.level}] ${entry.message}`).join(' | ')
    assert.match(errors, /与配置的推荐作物 wheat 不一致/, `应该告警并拒绝改种；日志=${dump()}`)
    assert.match(errors, /carrots/, '告警里应写明上次田里种的是胡萝卜')

    // 四格都还是空的，没有被种成小麦
    for (let x = 0; x <= 1; x++) {
      for (let z = 0; z <= 1; z++) {
        assert.strictEqual(harness.blockAt(x, 64, z), 'air', `(${x},64,${z}) 不应该被改种成 wheat`)
      }
    }
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：补种第一次被服务端拒绝时，本轮回退重试一次并成功', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }],
    seeds: { wheat_seeds: 100 },
    // (0,64,0) 的第一次放置抛“服务端拒绝”，重试时才成功
    placeBlockFailOnce: [[0, 64, 0]]
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)

    assert.match(summary, /补种 1/)
    assert.match(summary, /补种重试 1（成功 1）/, `汇总里应体现重试成功：${summary}`)
    assert.strictEqual(harness.blockAt(0, 64, 0), 'wheat', '重试后该格应已补种')

    // 重试成功就不应再报“补种失败”
    const plantFailWarns = harness.logs
      .filter((entry) => entry.level === 'warn' && /补种失败/.test(entry.message))
      .map((entry) => entry.message)
    assert.deepStrictEqual(plantFailWarns, [])

    // 重试确实重新放置了一次：同一个坐标出现两次 place 操作
    const placeCount = harness.ops.filter((op) => op.op === 'place' && op.x === 0 && op.y === 64 && op.z === 0).length
    assert.strictEqual(placeCount, 2, '应该先失败一次、再重放一次')
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：容器剩余空格 <=2 时提前告警（收获箱与垃圾箱）', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }, { position: new Vec3(1, 64, 0) }],
    seeds: { wheat_seeds: 100 },
    containerFreeSlots: 1
  })

  try {
    harness.start()
    await waitForSummary(harness)

    const warns = harness.logs.filter((entry) => entry.level === 'warn').map((entry) => entry.message)
    assert.ok(
      warns.some((message) => /收获物容器 .*只剩 1 格空格/.test(message)),
      `应提示收获物容器快满：${warns.join(' | ')}`
    )
    assert.ok(
      warns.some((message) => /垃圾箱容器 .*只剩 1 格空格/.test(message)),
      `应提示垃圾箱快满：${warns.join(' | ')}`
    )
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：按田闭环——第一块田收/捡/补完成后才处理第二块田', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }, { position: new Vec3(1, 64, 0) }],
    seeds: { wheat_seeds: 100 },
    secondFarm: {
      region: { from: { x: 3, y: 64, z: 0 }, to: { x: 4, y: 64, z: 1 } },
      mature: [{ position: new Vec3(3, 64, 0) }, { position: new Vec3(4, 64, 0) }]
    }
  })

  try {
    harness.start()
    await waitForSummary(harness)

    const farm1Ops = harness.ops.filter((op) => (op.op === 'dig' || op.op === 'place') && op.x <= 1)
    const farm2Ops = harness.ops.filter((op) => (op.op === 'dig' || op.op === 'place') && op.x >= 3)
    assert.ok(farm1Ops.length >= 4, `第一块田的收/补操作不足：${JSON.stringify(farm1Ops)}`)
    assert.ok(farm2Ops.length >= 4, `第二块田的收/补操作不足：${JSON.stringify(farm2Ops)}`)

    const lastFarm1 = harness.ops.indexOf(farm1Ops[farm1Ops.length - 1])
    const firstFarm2 = harness.ops.indexOf(farm2Ops[0])
    assert.ok(lastFarm1 < firstFarm2,
      '按田闭环要求第一块田的收/补全部完成后才开始第二块田；实际顺序=' + JSON.stringify(harness.ops))

    // 两块田最终都补种回去（含原本的空地）
    for (const [x, z] of [[0, 0], [1, 0], [0, 1], [1, 1], [3, 0], [4, 0], [3, 1], [4, 1]]) {
      assert.strictEqual(harness.blockAt(x, 64, z), 'wheat', `(${x},64,${z}) 应该已经补种`)
    }
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：角色掉进田里的水沟时，开轮自动走回走道再继续', async () => {
  const harness = createHarness({
    // 水沟占掉 (0,0)，另外两格是成熟作物
    mature: [{ position: new Vec3(1, 64, 0) }, { position: new Vec3(0, 64, 1) }],
    seeds: { wheat_seeds: 100 },
    waterCells: [[0, 0]],
    // 模拟“掉进 1 格深的水沟”：脚在水里（y=63.5 的水面格）
    startPosition: { x: 0.5, y: 63.5, z: 0.5 }
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)

    const warns = harness.logs.filter((entry) => entry.level === 'warn').map((entry) => entry.message)
    assert.ok(
      warns.some((message) => /掉进水里/.test(message) && /尝试走到最近的安全走道/.test(message)),
      `应该先尝试脱困：${warns.join(' | ')}`
    )
    assert.ok(
      warns.some((message) => /已从农田\/水中脱困/.test(message)),
      `应该成功脱困：${warns.join(' | ')}`
    )
    // 脱困后本轮照常收获补种（水里那格先被收掉，再补回）
    assert.match(summary, /收获 2/)
    assert.match(summary, /补种 2/)
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：作业期间临时提高液体寻路代价，停止后恢复原值', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }],
    seeds: { wheat_seeds: 10 }
  })

  const original = harness.movement.movements.liquidCost
  harness.start()
  try {
    assert.ok(harness.movement.movements.liquidCost >= 200,
      `作业期间应调高液体代价，实际 ${harness.movement.movements.liquidCost}`)
    await waitForSummary(harness)
  } finally {
    harness.instance.stop()
  }
  assert.strictEqual(harness.movement.movements.liquidCost, original, 'stop() 后应恢复原来的液体代价')
})

test('farm 周期：存箱第一次失败时重试一次，物品不会滞留在背包', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }, { position: new Vec3(1, 64, 0) }],
    seeds: { wheat_seeds: 100 },
    openContainerFailOnce: true
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)

    assert.match(summary, /存箱 2/, `重试后应把 2 个小麦存进去：${summary}`)
    // 重试成功就不应该报 error
    assert.deepStrictEqual(harness.errorMessages(), [])
    // 至少开过两次容器（第一次失败 + 重试）
    const opens = harness.ops.filter((op) => op.op === 'open').length
    assert.ok(opens >= 2, `应该重试开箱，实际开箱 ${opens} 次`)
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：容器只放进去一部分就满了时，按实际搬入数量记账并重试剩余', async () => {
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }, { position: new Vec3(1, 64, 0) }],
    seeds: { wheat_seeds: 100 },
    // 第一次 deposit 只搬 1 件就抛“容器满”
    depositPartialFailOnce: true
  })

  try {
    harness.start()
    const summary = await waitForSummary(harness)

    // 2 个小麦：第一次搬 1 个后失败，重试搬剩下 1 个 → 日志必须记 2（和箱子里的真实数量一致）
    assert.match(summary, /存箱 2/, `部分存入也要按实际数量记账：${summary}`)
    assert.deepStrictEqual(harness.errorMessages(), [])
  } finally {
    harness.instance.stop()
  }
})

test('farm 周期：接入任务队列后只入队，由队列调度执行', async () => {
  const registered = new Map()
  const enqueued = []
  const fakeQueue = {
    register (key, definition) {
      registered.set(key, definition)
      return () => registered.delete(key)
    },
    enqueue (key, options) {
      enqueued.push({ key, options })
      return true
    }
  }
  const harness = createHarness({
    mature: [{ position: new Vec3(0, 64, 0) }],
    seeds: { wheat_seeds: 100 },
    queue: fakeQueue
  })

  try {
    harness.start()
    // 首轮在进服 5 秒后入队；队列不执行时不应该自己跑周期
    await waitFor(() => enqueued.length > 0, 8000)
    assert.deepStrictEqual(enqueued.map((entry) => entry.key), ['farm'])
    assert.strictEqual(harness.summary(), null, '入队后不应绕过队列直接执行')

    const definition = registered.get('farm')
    assert.ok(definition, 'farm 应把周期任务注册到队列')
    assert.strictEqual(definition.preemptible, undefined)

    // 队列调用 run() 时才真正执行一轮
    await definition.run({ preempted: false, stopped: false })
    assert.match(harness.summary(), /种植周期完成/)
  } finally {
    harness.instance.stop()
  }
})
