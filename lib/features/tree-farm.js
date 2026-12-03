'use strict'

// 功能模块：自动砍树 / 补种 / 存箱（treeFarm）。
//
// 设计要点：
//   * 点位驱动：每个树点记录“泥土那一格”的 xyz，箱子和树苗数量都可配置；
//   * 周期执行：进服后先等区块加载，再按 intervalMs 跑一轮，永不重叠；
//   * 按点闭环：砍树 -> 等/捡掉落 -> 补种，全部点处理完再存木头；
//   * 空手优先：useTool="never" 时，手持工具会先收回背包，避免消耗耐久；
//   * 树苗保护：保留量至少覆盖树点数量；只有所有点都补种完才处理“多余树苗”；
//   * 稳妥优先：高处够不到的原木标记为 PARTIAL 跳过，不为了一个点卡死整轮；
//   * 安全优先：默认不挖/搭方块，不跑酷；dryRun 只扫描不动作。

const { Vec3 } = require('vec3')
const { depositItemsToContainers, depositToTrash } = require('./trash')
const { withTimeout, delay } = require('../util/async')
const { formatPosition, formatDuration } = require('../util/format')
const { PRIORITY } = require('../task-queue')

const UNREACHABLE_COOLDOWN_MS = 5 * 60 * 1000
const NO_LEAVES_COOLDOWN_MS = 2 * 60 * 1000
const LOOSE_LOG_COOLDOWN_MS = 2 * 60 * 1000
const DEFAULT_STEP_FALLBACKS = ['dirt', 'cobblestone', 'oak_planks', 'birch_planks']
const MAX_TREE_POINTS = 64
const MAX_CHESTS = 32
const MAX_SAPLING_POINTS = 16
// 服务器实际拾取距离比“看起来够近”更小；走到 0.6 格内再等服务器确认。
const DROP_PICKUP_DISTANCE = 0.8
const DROP_PATH_RANGE = 0.6
// 服务端允许的容器交互距离（眼到方块中心）；原版是 4.5，这个服实测 8 左右。
const CONTAINER_INTERACT_DISTANCE = 8
const DEFAULT_CHEST_TYPES = ['chest', 'trapped_chest', 'barrel', 'hopper']

const TREE_SPECIES = {
  oak: { log: 'oak_log', leaves: 'oak_leaves', sapling: 'oak_sapling' },
  birch: { log: 'birch_log', leaves: 'birch_leaves', sapling: 'birch_sapling' },
  spruce: { log: 'spruce_log', leaves: 'spruce_leaves', sapling: 'spruce_sapling' },
  jungle: { log: 'jungle_log', leaves: 'jungle_leaves', sapling: 'jungle_sapling' },
  acacia: { log: 'acacia_log', leaves: 'acacia_leaves', sapling: 'acacia_sapling' },
  cherry: { log: 'cherry_log', leaves: 'cherry_leaves', sapling: 'cherry_sapling' },
  pale_oak: { log: 'pale_oak_log', leaves: 'pale_oak_leaves', sapling: 'pale_oak_sapling' }
}

for (const info of Object.values(TREE_SPECIES)) DEFAULT_STEP_FALLBACKS.push(info.log)

// 兜底垫脚/垫高的护栏。
// 真实事故：机器人站在离目标原木 7 格的地方一路向上垫，把背包里的方块全垫完，
// 停在 17 格高的柱子上 —— 够不到任何树，pathfinder 也不会从这么高往下走，
// 于是整轮都在超时，看起来就是“卡着不动”。
// 规则：只有贴着目标树干时才允许垫，且一次最多垫 STEP_MAX_CLIMB 格。
const STEP_MAX_CLIMB = 4
const STEP_MAX_HORIZONTAL = 3
// 一轮里连续这么多次寻路超时，就判定角色被卡住（正常走路不会连续超时）。
const STUCK_TIMEOUT_LIMIT = 3

const LOG_TO_SPECIES = new Map()
const SAPLING_TO_SPECIES = new Map()
for (const [species, info] of Object.entries(TREE_SPECIES)) {
  LOG_TO_SPECIES.set(info.log, species)
  SAPLING_TO_SPECIES.set(info.sapling, species)
}

const BASE_BLOCKS = new Set([
  'dirt',
  'grass_block',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'moss_block'
])

const CHEST_BLOCKS = new Set(DEFAULT_CHEST_TYPES)
const AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air'])
const TOOL_NAME_PATTERN = /(_pickaxe|_axe|_shovel|_hoe|_sword|_rod)$/
const SPECIAL_TOOLS = new Set(['shears', 'flint_and_steel', 'brush'])

const NEIGHBOR_OFFSETS = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]
]

function positionKey (position) {
  return `${position.x},${position.y},${position.z}`
}

function pointLabel (point) {
  if (point.label) return point.label
  return `${point.x},${point.y},${point.z}`
}

function isLogItem (name) {
  return LOG_TO_SPECIES.has(name)
}

function isSaplingItem (name) {
  return SAPLING_TO_SPECIES.has(name)
}

function isToolItem (name) {
  if (!name) return false
  return TOOL_NAME_PATTERN.test(name) || SPECIAL_TOOLS.has(name)
}

/**
 * 砍树模块需要长期留在背包里的物品：各目标树种的原木/树苗，以及垫脚方块。
 * 供背包白名单（inventoryCleanup）使用，避免把补种用的树苗或垫脚用的泥土清掉。
 */
function whitelistedItems (feature) {
  const names = []
  const allowed = new Set(Array.isArray(feature && feature.treeTypes) ? feature.treeTypes : [])
  for (const species of allowed) {
    const info = TREE_SPECIES[species]
    if (!info) continue
    names.push(info.log, info.sapling)
  }
  if (typeof feature.stepBlock === 'string' && feature.stepBlock) names.push(feature.stepBlock)
  return [...new Set(names)]
}

/** 把砍树模块的白名单注册到连接级 whitelist（没有该服务时静默跳过）。 */
function registerWhitelist (whitelist, feature) {
  if (!whitelist || typeof whitelist.register !== 'function') return
  whitelist.register('treeFarm', {
    description: '砍树模块：目标树种的原木/树苗、垫脚方块',
    items: () => whitelistedItems(feature)
  })
}

function isAirName (name) {
  return AIR_BLOCKS.has(name)
}

function isSolidBlock (block) {
  return Boolean(block && block.boundingBox === 'block')
}

function durabilityLeft (item) {
  if (!item || !Number.isFinite(item.maxDurability) || !Number.isFinite(item.durabilityUsed)) return Infinity
  return item.maxDurability - item.durabilityUsed
}

function hasEmptySlot (bot) {
  if (!bot || !bot.inventory) return false
  for (let i = 0; i < 9; i++) {
    if (!bot.inventory.slots[36 + i]) return true
  }
  return typeof bot.inventory.emptySlotCount === 'function' && bot.inventory.emptySlotCount() > 0
}

function pickAxe (bot, minDurability = 20) {
  if (!bot || !bot.inventory || typeof bot.inventory.items !== 'function') return null
  const axes = bot.inventory.items().filter((item) => item.name && item.name.endsWith('_axe'))
    .filter((item) => durabilityLeft(item) > minDurability)
  if (!axes.length) return null
  const rank = (name) => ['netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'golden_axe', 'wooden_axe']
    .indexOf(name)
  axes.sort((a, b) => {
    const ra = rank(a.name)
    const rb = rank(b.name)
    return (ra === -1 ? 999 : ra) - (rb === -1 ? 999 : rb)
  })
  return axes[0]
}

function countItems (bot, predicate) {
  if (!bot || !bot.inventory || typeof bot.inventory.items !== 'function') return 0
  return bot.inventory.items().filter(predicate).reduce((sum, item) => sum + item.count, 0)
}

function countSaplings (bot, allowedSpecies) {
  return countItems(bot, (item) => {
    const species = SAPLING_TO_SPECIES.get(item.name)
    return Boolean(species && (!allowedSpecies || allowedSpecies.has(species)))
  })
}

function chooseSapling (bot, preferredSpecies, allowedSpecies, options = {}) {
  if (!bot || !bot.inventory || typeof bot.inventory.items !== 'function') return null
  const candidates = bot.inventory.items().filter((item) => {
    const species = SAPLING_TO_SPECIES.get(item.name)
    return Boolean(species && (!allowedSpecies || allowedSpecies.has(species)))
  })
  if (!candidates.length) return null
  if (preferredSpecies) {
    const exact = candidates.find((item) => SAPLING_TO_SPECIES.get(item.name) === preferredSpecies)
    if (exact) return exact
    // 点位显式配置了 sapling 时不允许换树种；否则允许用其他受支持的树苗先补上。
    if (options.strict) return null
  }
  return candidates[0]
}

function findStepItem (bot, preferred) {
  if (!bot || !bot.inventory || typeof bot.inventory.items !== 'function') return null
  const names = [preferred, ...DEFAULT_STEP_FALLBACKS].filter(Boolean)
  const items = bot.inventory.items()
  for (const name of names) {
    const item = items.find((entry) => entry.name === name)
    if (item) return item
  }
  return null
}

/**
 * 在树点旁边临时垫一格方块，让机器人站高 1 格，从而够到 7 格高白桦的
 * 最上面 1–2 个原木。只垫 1 格，不改 pathfinder 的 canDig，也不需要人工高台。
 * @returns {Promise<Vec3|null>} 成功时返回垫脚方块位置，失败返回 null
 */
async function buildStep (bot, basePosition, movement, feature, logger) {
  if (!feature.stepBlock) return null
  const item = findStepItem(bot, feature.stepBlock)
  if (!item) {
    logger.debug(`砍树模块：想垫脚但背包里没有 ${feature.stepBlock}，跳过`)
    return null
  }

  const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]
  for (const [dx, dz] of offsets) {
    const referencePosition = basePosition.offset(dx, 0, dz)
    const destination = basePosition.offset(dx, 1, dz)
    const reference = bot.blockAt(referencePosition)
    const destinationBlock = bot.blockAt(destination)
    if (!isSolidBlock(reference) || !destinationBlock || !isAirName(destinationBlock.name)) continue

    try {
      await movement.gotoNear(destination, 2, { timeoutMs: feature.pathTimeoutMs })
      await bot.equip(item, 'hand')
      await withTimeout(
        bot.placeBlock(reference, new Vec3(0, 1, 0)),
        feature.actionTimeoutMs,
        '放置垫脚方块超时'
      )
      const feet = destination.offset(0, 1, 0)
      await movement.gotoNear(feet, 0.5, { timeoutMs: feature.pathTimeoutMs })
      const after = bot.blockAt(destination)
      if (after && after.name === item.name) {
        logger.info(`砍树模块：已在 ${formatPosition(destination)} 垫高 1 格`)
        return destination
      }
    } catch (err) {
      logger.debug(`砍树模块：垫脚失败（${formatPosition(destination)}）：${err.message}`)
    }
  }
  return null
}

/**
 * 原地向上垫一格：跳起后在脚下放一块方块。只要背包里有 stepBlock
 * （泥土/圆石/木板，或就地取材的原木）就可以一直重复，不限制高度。
 * @returns {Promise<Vec3|null>} 放置的方块位置
 */
async function pillarUpOne (bot, feature, logger, state = null) {
  const fail = (reason, detail) => {
    if (state && !state.reason) state.reason = reason
    logger.debug(detail || `垫高失败：${reason}`)
    return null
  }
  const item = findStepItem(bot, feature.stepBlock)
  if (!item) return fail('no-item', '垫高：没有可用方块（dirt/cobblestone/planks/原木都缺）')
  if (!bot.entity || !bot.entity.position) return fail('no-entity')
  // 上一格放完后可能还在空中；等落地再起跳，否则会一直返回“不在落地状态”。
  for (let wait = 0; wait < 20 && !bot.entity.onGround; wait++) await delay(100)
  if (!bot.entity.onGround) return fail('not-on-ground', '垫高：等待落地超时')

  const position = bot.entity.position
  const below = bot.blockAt(position.offset(0, -1, 0))
  const feet = bot.blockAt(position)
  if (!isSolidBlock(below) || !feet || !isAirName(feet.name)) {
    return fail('feet-blocked', `垫高：脚下不满足 below=${below && below.name} feet=${feet && feet.name} pos=${formatPosition(position)}`)
  }

  try {
    await bot.equip(item, 'hand')
    bot.setControlState('jump', true)
    await delay(280)
    const reference = bot.blockAt(position.offset(0, -1, 0))
    if (!isSolidBlock(reference)) return fail('reference-gone', '垫高：起跳后参照方块消失')
    await withTimeout(
      bot.placeBlock(reference, new Vec3(0, 1, 0)),
      feature.actionTimeoutMs,
      '垫高时放置方块超时'
    )
    // 放下方块后必须松开跳跃并等落地，否则下一轮会一直处于空中，
    // 无法再次起跳/放置，表现为只垫了 1 格就停住。
    try { bot.setControlState('jump', false) } catch { /* 连接可能已关闭 */ }
    for (let wait = 0; wait < 20 && !bot.entity.onGround; wait++) await delay(100)
    await delay(150)
    const placed = bot.blockAt(position)
    if (!placed || placed.name !== item.name) return fail('place-rejected', '垫高：服务器没有确认放置的方块')
    logger.info(`砍树模块：垫高到 ${formatPosition(placed.position.offset(0, 1, 0))}`)
    // 返回“方块位置”（Vec3），不是 Block 对象：
    // 后续 bot.blockAt(steps[i])、vecKey() 都按坐标用，传 Block 会取不到坐标，
    // 表现为垫脚方块永远拆不掉、在树旁越积越多。
    return placed.position.clone()
  } catch (err) {
    return fail('place-error', `砍树模块：垫高失败：${err.message}`)
  } finally {
    try { bot.setControlState('jump', false) } catch { /* 连接可能已关闭 */ }
  }
}

/**
 * 从树点开始，找原木。
 * 只沿 6 邻接扩展，限制高度/半径/数量，避免把旁边用原木搭的建筑一起砍了。
 */
function findTreeLogs (bot, basePosition, species, options = {}) {
  const info = TREE_SPECIES[species]
  if (!info) return { logs: [], reason: 'unknown-species' }

  const maxLogs = Math.max(1, Number(options.maxLogsPerTree) || 64)
  const maxHeight = Math.max(1, Number(options.maxTreeHeight) || 24)
  const start = bot.blockAt(basePosition.offset(0, 1, 0))
  if (!start || start.name !== info.log) return { logs: [], reason: 'no-tree' }

  // 只沿“树点正上方”的垂直树干取原木，不向四周 BFS。
  // 这样即使旁边紧挨着白桦原木建筑，也不会把建筑墙体当成树的一部分。
  // 2x2 树干/紧贴的相邻原木直接判定为不支持，交给 structureGuard 跳过。
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
    const neighbor = bot.blockAt(start.position.offset(dx, 0, dz))
    if (neighbor && neighbor.name === info.log) {
      return { logs: [start], reason: 'unsupported-footprint' }
    }
  }

  const logs = []
  for (let dy = 1; dy <= maxHeight && logs.length < maxLogs; dy++) {
    const block = bot.blockAt(basePosition.offset(0, dy, 0))
    if (!block || block.name !== info.log) break
    logs.push(block)
  }

  if (!logs.length) return { logs: [], reason: 'no-tree' }

  if (options.requireLeaves !== false) {
    const hasLeaves = logs.some((block) => hasNearbyLeaves(bot, block.position, info.leaves, 2))
    if (!hasLeaves) return { logs, reason: 'no-leaves' }
  }

  return { logs, reason: null }
}

/**
 * 扫描树点附近、不属于目标树干的原木。用于防止把旁边的原木建筑/其他树
 * 误当成目标树的一部分。默认只查 1 格范围：树点旁边紧贴的建筑会被保守跳过。
 */
function findNearbyLogs (bot, basePosition, allowedSpecies, options = {}) {
  const radius = Number.isInteger(options.structureGuardRadius) ? options.structureGuardRadius : 1
  if (radius <= 0) return []
  const maxHeight = Math.max(1, Number(options.maxTreeHeight) || 24)
  // 树场里经常会有掉落的树苗自己长成的小树：如果只看“旁边有原木”就跳过，
  // 半棵树点会长期空转。开启后，附近原木如果自带树叶（很像树，不像建筑）就忽略。
  const ignoreTrees = options.structureGuardIgnoreTrees === true
  const found = []
  const seen = new Set()
  for (let dy = 1; dy <= maxHeight; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (dx === 0 && dz === 0) continue // 目标树干本身
        const position = basePosition.offset(dx, dy, dz)
        const block = bot.blockAt(position)
        if (!block) continue
        const species = LOG_TO_SPECIES.get(block.name)
        if (!species || (allowedSpecies && !allowedSpecies.has(species))) continue
        if (ignoreTrees) {
          const info = TREE_SPECIES[species]
          if (info && hasNearbyLeaves(bot, block.position, info.leaves, 3)) continue
        }
        const key = positionKey(block.position)
        if (seen.has(key)) continue
        seen.add(key)
        found.push(block)
      }
    }
  }
  return found
}

function hasNearbyLeaves (bot, position, leafName, radius = 2) {
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const block = bot.blockAt(position.offset(dx, dy, dz))
        if (block && block.name === leafName) return true
      }
    }
  }
  return false
}


/**
 * 找出树点附近“悬空”的目标原木。
 *
 * 正常砍伐会从下往上把整棵树砍完；但如果树太高够不到、或者单轮 maxLogsPerTree
 * 截断，树干底部可能已经空了、上面还挂着原木。这时如果只看“树点上方是不是空气”
 * 就会误判为空点并在悬空树下面补种。这个扫描用于在补种前发现残留原木。
 */
function findLooseLogs (bot, basePosition, allowedSpecies, options = {}) {
  const maxHeight = Math.max(1, Number(options.maxTreeHeight) || 24)
  const maxRadius = Math.max(0, Number(options.maxLooseRadius) || 0)
  const found = []
  const seen = new Set()
  for (let dy = 1; dy <= maxHeight; dy++) {
    for (let dx = -maxRadius; dx <= maxRadius; dx++) {
      for (let dz = -maxRadius; dz <= maxRadius; dz++) {
        const position = basePosition.offset(dx, dy, dz)
        const block = bot.blockAt(position)
        if (!block) continue
        const species = LOG_TO_SPECIES.get(block.name)
        if (!species || (allowedSpecies && !allowedSpecies.has(species))) continue
        const key = positionKey(block.position)
        if (seen.has(key)) continue
        seen.add(key)
        found.push(block)
      }
    }
  }
  return found
}

/**
 * 扫描一个树点。纯函数（除了 bot.blockAt），方便单测。
 * @returns {{status:string, species?:string, logs?:object[], base?:object, above?:object}}
 */
function scanPoint (bot, point, options = {}) {
  const basePosition = new Vec3(point.x, point.y, point.z)
  const base = bot.blockAt(basePosition)
  if (!base) return { status: 'unloaded' }
  if (!BASE_BLOCKS.has(base.name)) return { status: 'invalid-base', base }

  const above = bot.blockAt(basePosition.offset(0, 1, 0))
  if (!above) return { status: 'unloaded', base }

  const nearby = findNearbyLogs(bot, basePosition, options.allowedSpecies, {
    structureGuardRadius: options.structureGuardRadius,
    maxTreeHeight: options.maxTreeHeight,
    structureGuardIgnoreTrees: options.structureGuardIgnoreTrees
  })
  if (nearby.length > 0) {
    return { status: 'nearby-logs', logs: nearby, base, above }
  }

  if (isAirName(above.name)) return { status: 'empty', base, above }

  const saplingSpecies = SAPLING_TO_SPECIES.get(above.name)
  if (saplingSpecies) return { status: 'planted', species: saplingSpecies, base, above }

  const treeSpecies = LOG_TO_SPECIES.get(above.name)
  if (treeSpecies) {
    if (options.allowedSpecies && !options.allowedSpecies.has(treeSpecies)) {
      return { status: 'foreign-tree', species: treeSpecies, base, above }
    }
    const tree = findTreeLogs(bot, basePosition, treeSpecies, options)
    if (tree.reason) {
      return { status: tree.reason, species: treeSpecies, logs: tree.logs || [], base, above }
    }
    return { status: 'tree', species: treeSpecies, logs: tree.logs, base, above }
  }

  return { status: 'obstructed', base, above }
}

function normalizePoint (point) {
  return {
    x: point.x,
    y: point.y,
    z: point.z,
    label: typeof point.label === 'string' ? point.label : '',
    saplingSpecies: point.sapling ? SAPLING_TO_SPECIES.get(point.sapling) : null,
    stand: point.stand
      ? { x: point.stand.x, y: point.stand.y, z: point.stand.z }
      : null
  }
}

function normalizeChest (chest) {
  return {
    x: chest.x,
    y: chest.y,
    z: chest.z,
    stand: chest.stand
      ? { x: chest.stand.x, y: chest.stand.y, z: chest.stand.z }
      : null
  }
}

function canChopAllFromGround (point, logs, reach = 4.4) {
  const base = new Vec3(point.x, point.y, point.z)
  const eye = base.offset(1, 2.62, 0) // 地面站立：脚在泥土上方 1 格，眼高 1.62
  return logs.every((log) => eye.distanceTo(log.position.offset(0.5, 0.5, 0.5)) <= reach)
}

const MIN_WORLD_Y = -64
const MAX_WORLD_Y = 320
const MAX_HORIZONTAL_COORDINATE = 30000000

function isCoordinate (axis, value) {
  if (!Number.isInteger(value)) return false
  // 只有 y 受世界高度限制；x/z 是水平坐标，基地可能在几万格外。
  if (axis === 'y') return value >= MIN_WORLD_Y && value <= MAX_WORLD_Y
  return value >= -MAX_HORIZONTAL_COORDINATE && value <= MAX_HORIZONTAL_COORDINATE
}

function coordinateRangeText (axis) {
  return axis === 'y' ? `${MIN_WORLD_Y}..${MAX_WORLD_Y}` : `${-MAX_HORIZONTAL_COORDINATE}..${MAX_HORIZONTAL_COORDINATE}`
}

function validate (feature) {
  const problems = []
  const trees = feature.trees
  const chests = feature.chests
  const treeTypes = feature.treeTypes
  const allowed = new Set(Array.isArray(treeTypes) ? treeTypes.filter((name) => TREE_SPECIES[name]) : [])

  if (!Array.isArray(trees) || trees.length === 0) {
    problems.push('trees 至少配置一个树木点位（泥土那一格的 xyz）')
  } else if (trees.length > MAX_TREE_POINTS) {
    problems.push(`trees 最多 ${MAX_TREE_POINTS} 个，收到 ${trees.length}`)
  }

  if (!Array.isArray(chests) || chests.length === 0) {
    problems.push('chests 至少配置一个容器点位')
  } else if (chests.length > MAX_CHESTS) {
    problems.push(`chests 最多 ${MAX_CHESTS} 个，收到 ${chests.length}`)
  }

  if (!Array.isArray(treeTypes) || treeTypes.length === 0) {
    problems.push('treeTypes 至少配置一种树')
  } else {
    for (const name of treeTypes) {
      if (!TREE_SPECIES[name]) {
        problems.push(`treeTypes 不支持 "${name}"（可用：${Object.keys(TREE_SPECIES).join(', ')}；v1 不支持深色橡木/红树）`)
      }
    }
  }

  const treeKeys = new Set()
  if (Array.isArray(trees)) {
    trees.forEach((point, index) => {
      if (!point || typeof point !== 'object' || Array.isArray(point)) {
        problems.push(`trees[${index}] 必须是 { x, y, z } 表`)
        return
      }
      for (const axis of ['x', 'y', 'z']) {
        if (!isCoordinate(axis, point[axis])) {
          problems.push(`trees[${index}].${axis} 必须是 ${coordinateRangeText(axis)} 的整数，收到 ${JSON.stringify(point[axis])}`)
        }
      }
      const key = `${point.x},${point.y},${point.z}`
      if (treeKeys.has(key)) problems.push(`trees 点位重复：${key}`)
      treeKeys.add(key)
      if (point.sapling != null) {
        if (typeof point.sapling !== 'string' || !SAPLING_TO_SPECIES.has(point.sapling)) {
          problems.push(`trees[${index}].sapling 不是受支持的树苗：${JSON.stringify(point.sapling)}`)
        } else {
          const species = SAPLING_TO_SPECIES.get(point.sapling)
          if (!allowed.has(species)) {
            problems.push(`trees[${index}].sapling=${point.sapling} 对应的树种 ${species} 不在 treeTypes 中`)
          }
        }
      }
      if (point.stand != null) {
        if (!point.stand || typeof point.stand !== 'object' || Array.isArray(point.stand)) {
          problems.push(`trees[${index}].stand 必须是 { x, y, z } 表`)
        } else {
          for (const axis of ['x', 'y', 'z']) {
            if (!isCoordinate(axis, point.stand[axis])) {
              problems.push(`trees[${index}].stand.${axis} 必须是 ${coordinateRangeText(axis)} 的整数`)
            }
          }
        }
      }
    })
  }

  const chestKeys = new Set()
  if (Array.isArray(chests)) {
    chests.forEach((chest, index) => {
      if (!chest || typeof chest !== 'object' || Array.isArray(chest)) {
        problems.push(`chests[${index}] 必须是 { x, y, z } 表`)
        return
      }
      for (const axis of ['x', 'y', 'z']) {
        if (!isCoordinate(axis, chest[axis])) {
          problems.push(`chests[${index}].${axis} 必须是 ${coordinateRangeText(axis)} 的整数，收到 ${JSON.stringify(chest[axis])}`)
        }
      }
      const key = `${chest.x},${chest.y},${chest.z}`
      if (chestKeys.has(key)) problems.push(`chests 点位重复：${key}`)
      chestKeys.add(key)
      if (chest.stand != null) {
        if (!chest.stand || typeof chest.stand !== 'object' || Array.isArray(chest.stand)) {
          problems.push(`chests[${index}].stand 必须是 { x, y, z } 表`)
        } else {
          for (const axis of ['x', 'y', 'z']) {
            if (!isCoordinate(axis, chest.stand[axis])) {
              problems.push(`chests[${index}].stand.${axis} 必须是 ${coordinateRangeText(axis)} 的整数`)
            }
          }
        }
      }
    })
  }

  const saplingPoints = feature.saplingPoints
  if (!Array.isArray(saplingPoints)) {
    problems.push('saplingPoints 必须是 { x, y, z } 表数组')
  } else {
    if (saplingPoints.length > MAX_SAPLING_POINTS) {
      problems.push(`saplingPoints 最多 ${MAX_SAPLING_POINTS} 个，收到 ${saplingPoints.length}`)
    }
    const keys = new Set()
    saplingPoints.forEach((point, index) => {
      if (!point || typeof point !== 'object' || Array.isArray(point)) {
        problems.push(`saplingPoints[${index}] 必须是 { x, y, z } 表`)
        return
      }
      for (const axis of ['x', 'y', 'z']) {
        if (!isCoordinate(axis, point[axis])) {
          problems.push(`saplingPoints[${index}].${axis} 必须是 ${coordinateRangeText(axis)} 的整数，收到 ${JSON.stringify(point[axis])}`)
        }
      }
      const key = `${point.x},${point.y},${point.z}`
      if (keys.has(key)) problems.push(`saplingPoints 点位重复：${key}`)
      keys.add(key)
      if (point.stand != null) {
        if (!point.stand || typeof point.stand !== 'object' || Array.isArray(point.stand)) {
          problems.push(`saplingPoints[${index}].stand 必须是 { x, y, z } 表`)
        } else {
          for (const axis of ['x', 'y', 'z']) {
            if (!isCoordinate(axis, point.stand[axis])) {
              problems.push(`saplingPoints[${index}].stand.${axis} 必须是 ${coordinateRangeText(axis)} 的整数`)
            }
          }
        }
      }
    })
  }

  if (!(Number.isFinite(feature.intervalMs) && feature.intervalMs >= 60000)) {
    problems.push('intervalMs 必须 >= 60000（至少 1 分钟）')
  }
  if (!(Number.isFinite(feature.maxCycleMs) && feature.maxCycleMs >= 10000)) {
    problems.push('maxCycleMs 必须 >= 10000（至少 10 秒）')
  }
  if (!(Number.isFinite(feature.pathTimeoutMs) && feature.pathTimeoutMs > 0)) {
    problems.push('pathTimeoutMs 必须大于 0')
  }
  if (!(Number.isFinite(feature.actionTimeoutMs) && feature.actionTimeoutMs > 0)) {
    problems.push('actionTimeoutMs 必须大于 0')
  }
  if (!Number.isInteger(feature.keepSaplings) || feature.keepSaplings < 0) {
    problems.push('keepSaplings 必须是 >= 0 的整数')
  }
  if (!Number.isInteger(feature.maxSaplings) || feature.maxSaplings < 0) {
    problems.push('maxSaplings 必须是 >= 0 的整数（0 表示不限制）')
  }
  if (Number.isInteger(feature.maxSaplings) && feature.maxSaplings > 0) {
    const required = Array.isArray(trees) ? trees.length : 0
    if (feature.maxSaplings < required) {
      problems.push(`maxSaplings 不能小于树点数量 ${required}，否则会丢掉需要补种的树苗`)
    }
    if (Number.isInteger(feature.keepSaplings) && feature.maxSaplings < feature.keepSaplings) {
      problems.push('maxSaplings 不能小于 keepSaplings')
    }
  }
  if (feature.useTool !== 'never' && feature.useTool !== 'auto') {
    problems.push('useTool 必须是 "never" 或 "auto"')
  }
  if (!(Number.isFinite(feature.minToolDurability) && feature.minToolDurability >= 0)) {
    problems.push('minToolDurability 必须是 >= 0 的数字')
  }
  if (typeof feature.requireLeaves !== 'boolean') problems.push('requireLeaves 必须是 true/false')
  if (typeof feature.collectDrops !== 'boolean') problems.push('collectDrops 必须是 true/false')
  if (typeof feature.dryRun !== 'boolean') problems.push('dryRun 必须是 true/false')
  if (!Number.isInteger(feature.maxLogsPerTree) || feature.maxLogsPerTree < 1 || feature.maxLogsPerTree > 256) {
    problems.push('maxLogsPerTree 必须是 1..256 的整数')
  }
  if (!Number.isInteger(feature.maxTreeHeight) || feature.maxTreeHeight < 1 || feature.maxTreeHeight > 64) {
    problems.push('maxTreeHeight 必须是 1..64 的整数')
  }
  if (!Number.isInteger(feature.structureGuardRadius) || feature.structureGuardRadius < 0 || feature.structureGuardRadius > 4) {
    problems.push('structureGuardRadius 必须是 0..4 的整数')
  }
  if (typeof feature.structureGuardIgnoreTrees !== 'boolean') {
    problems.push('structureGuardIgnoreTrees 必须是 true/false')
  }
  if (feature.stepBlock !== false && (typeof feature.stepBlock !== 'string' || !feature.stepBlock)) {
    problems.push('stepBlock 必须是物品名字符串，或 false 关闭')
  }
  if (!Number.isInteger(feature.maxTreesPerCycle) || feature.maxTreesPerCycle < 0) {
    problems.push('maxTreesPerCycle 必须是 >= 0 的整数（0 表示不限制）')
  }
  if (!(Number.isFinite(feature.dropRadius) && feature.dropRadius > 0 && feature.dropRadius <= 32)) {
    problems.push('dropRadius 必须是 1..32 的数字')
  }
  if (!(Number.isFinite(feature.dropWaitMs) && feature.dropWaitMs >= 0 && feature.dropWaitMs <= 60000)) {
    problems.push('dropWaitMs 必须是 0..60000 的数字')
  }
  if (Array.isArray(feature.chestTypes)) {
    for (const name of feature.chestTypes) {
      if (!CHEST_BLOCKS.has(name)) {
        problems.push(`chestTypes 不支持 "${name}"（可用：${[...CHEST_BLOCKS].join(', ')}）`)
      }
    }
  } else if (feature.chestTypes != null) {
    problems.push('chestTypes 必须是字符串数组（或 null）')
  }
  return problems
}

function dedupeChestBlocks (blocks) {
  const result = []
  for (const block of blocks) {
    const duplicate = result.some((other) => {
      // 只有同层、水平紧邻的两个同种箱子才是同一个大箱子；
      // 上下叠放/斜对角都是独立容器，不能合并，否则会漏用上层箱子。
      const isDoubleType = (other.name === 'chest' || other.name === 'trapped_chest') &&
        other.name === block.name
      if (!isDoubleType || other.position.y !== block.position.y) return false
      return Math.abs(other.position.x - block.position.x) + Math.abs(other.position.z - block.position.z) === 1
    })
    if (!duplicate) result.push(block)
  }
  return result
}

/** 把所有砍过的树点合成一个扫描区域，用于砍完后只扫描一次掉落物。 */
function boundingDropArea (points, extraRadius = 0) {
  if (!Array.isArray(points) || points.length === 0) return null
  let minX = Infinity; let maxX = -Infinity
  let minY = Infinity; let maxY = -Infinity
  let minZ = Infinity; let maxZ = -Infinity
  for (const point of points) {
    minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x)
    minY = Math.min(minY, point.y); maxY = Math.max(maxY, point.y)
    minZ = Math.min(minZ, point.z); maxZ = Math.max(maxZ, point.z)
  }
  const center = new Vec3((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2)
  let maxDistance = 0
  for (const point of points) {
    maxDistance = Math.max(maxDistance, Math.hypot(point.x - center.x, point.y - center.y, point.z - center.z))
  }
  return { center, radius: maxDistance + Math.max(0, Number(extraRadius) || 0) }
}

/** 两个坐标之间的水平距离（忽略高度）；任一坐标无效时返回 Infinity。 */
function horizontalDistance (a, b) {
  if (!a || !b) return Infinity
  if (!Number.isFinite(a.x) || !Number.isFinite(a.z) || !Number.isFinite(b.x) || !Number.isFinite(b.z)) return Infinity
  return Math.hypot(a.x - b.x, a.z - b.z)
}

/**
 * 是否允许为了够到某个方块再往上垫一格。
 *
 * 只有“水平方向还贴着目标”且“本次垫高次数没超上限”时才允许。
 * 远处原地垫高既不会让原木变近，还会把方块耗光并把人困在柱子上，必须拦住。
 *
 * @param {number} horizontal 与目标的水平距离（格）
 * @param {number} climbed 本次已经垫了几格
 * @param {number} [maxClimb=STEP_MAX_CLIMB] 单次最多垫几格
 * @param {number} [maxHorizontal=STEP_MAX_HORIZONTAL] 允许垫高的最大水平距离
 * @returns {boolean}
 */
function pillarStepAllowed (horizontal, climbed, maxClimb = STEP_MAX_CLIMB, maxHorizontal = STEP_MAX_HORIZONTAL) {
  if (!Number.isFinite(horizontal)) return false
  const limitHorizontal = Math.max(0, Number(maxHorizontal) || 0)
  const limitClimb = Math.max(1, Number(maxClimb) || 1)
  if (horizontal > limitHorizontal) return false
  return Number(climbed) < limitClimb
}

function create ({ bot, logger, featureConfig, control, movement, tasks, config, whitelist }) {
  const feature = featureConfig
  // 任务队列由 taskQueue 模块通过共享服务提供；没启用时会退回“自己定时跑一轮”。
  const queue = control && control.services && control.services.queue
    ? control.services.queue
    : null
  const TASK_KEY = 'treeFarm'
  registerWhitelist(whitelist, feature)
  const treePoints = (feature.trees || []).map(normalizePoint)
  const chestPoints = (feature.chests || []).map(normalizeChest)
  const saplingPoints = (feature.saplingPoints || []).map(normalizeChest)
  const allowedSpecies = new Set(Array.isArray(feature.treeTypes) ? feature.treeTypes : [])
  const chestTypes = new Set(Array.isArray(feature.chestTypes) && feature.chestTypes.length
    ? feature.chestTypes
    : DEFAULT_CHEST_TYPES)
  const reserveSaplings = Math.max(Number(feature.keepSaplings) || 0, treePoints.length)
  const maxSaplings = Number(feature.maxSaplings) || 0
  const cooldowns = new Map()
  // 已经确认是树的点位：树被砍到一半、树叶先消失时，下一轮不再用 requireLeaves
  // 把它误判成“无法确认”，否则会锁 30 分钟，形成整场空转。
  const knownTrees = new Set()

  let timer = null
  let stopped = false
  let running = false
  let cycleAbort = false
  let currentJob = null
  let cycleStart = 0
  let cycleDeadline = 0
  let warnedReserve = false
  let respawnPending = false
  let lastSurplusLogAt = 0
  let lastChestFullWarnAt = 0
  let lastSaplingWarnAt = 0

  // 连续寻路超时 / 卡住自救的状态（每轮重置）。
  let consecutivePathTimeouts = 0
  let stuckRescued = false
  let stuckSkip = false
  // 本轮自己垫出去的方块（只记录自己放的，自救时也只拆这些，绝不碰天然地形）。
  const scaffold = new Set()
  // 被插队/够不到而没来得及拆掉的垫脚方块：key -> { position, name }，下一轮开头回收。
  const leftoverScaffold = new Map()

  const onDeath = () => {
    if (stopped) return
    cycleAbort = true
    respawnPending = false
    if (movement) movement.stop()
    logger.warn('砍树模块：角色死亡，当前周期中止，等待重生后重新开始')
  }

  const onRespawn = () => {
    if (stopped || !control.isActive()) return
    respawnPending = true
    if (running) {
      logger.info('砍树模块：角色已重生，等待当前周期收尾后 10 秒继续')
      return
    }
    logger.info('砍树模块：角色已重生，10 秒后继续')
    scheduleNext(10000)
  }

  // 注册到任务队列：周期到点只入队，由队列串行执行（和种植模块不重叠）。
  // interrupt 让插队任务（进食）不用等完整的一次寻路超时。
  if (queue && typeof queue.register === 'function') {
    queue.register(TASK_KEY, {
      label: '砍树',
      priority: PRIORITY.NORMAL,
      run: (job) => runCycle(job),
      interrupt: () => {
        cycleAbort = true
        if (movement) movement.stop()
      }
    })
  }

  /** 周期到点：有队列就入队，没有队列就直接跑（旧行为）。 */
  function scheduleNext (delayMs) {
    if (stopped || !control.isActive()) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (queue) {
        queue.enqueue(TASK_KEY, { reason: '砍树周期' })
        return
      }
      runCycle().catch((err) => {
        if (!stopped && control.isActive()) logger.error(`砍树周期未捕获异常：${err.stack || err.message}`)
      })
    }, Math.max(0, delayMs))
    if (typeof timer.unref === 'function') timer.unref()
  }

  function timeUp () {
    return cycleDeadline > 0 && Date.now() > cycleDeadline
  }

  function aborted () {
    return stopped || cycleAbort || !control.isActive() || !bot.entity || timeUp() ||
      // 任务队列请求插队（进食）或连接结束时，在下一个检查点让出。
      Boolean(currentJob && (currentJob.preempted || currentJob.stopped)) ||
      (typeof bot.health === 'number' && bot.health <= 0)
  }

  function cooldownKey (point) {
    return `${point.x},${point.y},${point.z}`
  }

  function vecKey (position) {
    return `${position.x},${position.y},${position.z}`
  }

  function isOnCooldown (point) {
    const until = cooldowns.get(cooldownKey(point))
    if (!until) return false
    if (Date.now() >= until) {
      cooldowns.delete(cooldownKey(point))
      return false
    }
    return true
  }

  function markUnreachable (point, reason, cooldownMs = UNREACHABLE_COOLDOWN_MS) {
    const until = Date.now() + cooldownMs
    cooldowns.set(cooldownKey(point), until)
    const minutes = Math.max(1, Math.round(cooldownMs / 60000))
    logger.warn(`砍树模块：点位 ${pointLabel(point)} 暂时不可达（${reason}），${minutes} 分钟内跳过`)
  }

  function clearCooldown (point) {
    cooldowns.delete(cooldownKey(point))
  }

  async function withLock (name, fn) {
    if (!tasks) return fn()
    const release = await tasks.acquire(name, 15000)
    try {
      return await fn()
    } finally {
      release()
    }
  }

  /**
   * 移动失败时先尝试从树冠下来，再重试一次。
   * 树场里最常见的“走不到箱子/下一个点”就是机器人站在树叶上，
   * 而 pathfinder 的 maxDropDown 下不来。
   */
  async function safeGoto (position, range, options = {}) {
    // 已经被插队/停止时不要再发起新的长寻路：否则进食要白等一个 pathTimeoutMs。
    if (aborted()) throw new Error('周期已中止，跳过寻路')
    try {
      const result = await movement.gotoNear(position, range, options)
      consecutivePathTimeouts = 0
      return result
    } catch (err) {
      // 被插队/停止时寻路会被主动中止：这时不能再“下树重试”，否则等于没让出。
      if (aborted()) throw err
      await handlePathFailure(err)
      const recovered = await movement.descendFromCanopy()
      if (!recovered) throw err
      return movement.gotoNear(position, range, options)
    }
  }

  /**
   * 连续寻路超时 → 判定“被卡住” → 自救 + 本轮剩余点位不再硬试。
   *
   * 事故背景：角色一旦被卡住（例如站在自己刚放的那格方块上、服务端又不纠正位置），
   * 之后每一次 goto 都要等满 pathTimeoutMs（默认 30s）才失败。一轮 9 个点能耗掉
   * 好几分钟，日志里只有零散的超时，看不出是被卡住；更糟的是后续的“垫高兜底”
   * 会把人垫到高塔上。这里主动止损，并给出明确日志。
   */
  async function handlePathFailure (err) {
    if (!/寻路超时/.test(String(err && err.message))) return
    consecutivePathTimeouts++
    if (consecutivePathTimeouts < STUCK_TIMEOUT_LIMIT || stuckRescued) return
    stuckRescued = true
    stuckSkip = true
    const where = bot.entity && bot.entity.position ? formatPosition(bot.entity.position) : '未知位置'
    logger.warn(`砍树模块：连续 ${consecutivePathTimeouts} 次寻路超时，角色可能被卡住（${where}），尝试自救并跳过本轮剩余点位`)
    try {
      await rescueFromStuck()
    } catch (e) {
      logger.debug(`砍树模块：自救失败：${e.message}`)
    }
  }

  /**
   * 自救：只动“自己垫出来的方块”。
   *   1. 站在自己垫的方块上 → 一格一格挖下来（不会摔伤，也不会把高塔留在场地里）；
   *   2. 站在树叶上 → 交给 descendFromCanopy。
   * 天然方块一个都不碰。
   */
  async function rescueFromStuck () {
    let dug = 0
    for (let step = 0; step < 32 && !aborted(); step++) {
      if (!bot.entity || !bot.entity.position) break
      const below = bot.blockAt(bot.entity.position.offset(0, -1, 0))
      if (!below || isAirName(below.name)) break
      if (!scaffold.has(vecKey(below.position))) break
      if (!movement.canReach(below)) break
      try {
        await withTimeout(bot.dig(below, true), feature.actionTimeoutMs, '自救时拆除自垫方块超时')
        scaffold.delete(vecKey(below.position))
        dug++
        await delay(250)
      } catch (err) {
        logger.debug(`砍树模块：自救拆除 ${formatPosition(below.position)} 失败：${err.message}`)
        break
      }
    }
    if (dug > 0) {
      logger.info(`砍树模块：自救完成，向下拆除 ${dug} 格自垫方块，回到 ${formatPosition(bot.entity.position)}`)
    }
    await movement.descendFromCanopy()
  }

  /** 垫高后仍够不到：把本轮垫出去的方块原路拆掉，别把角色留在柱子上。 */
  async function descendScaffold (steps) {
    if (!Array.isArray(steps) || steps.length === 0) return
    let dug = 0
    for (let i = steps.length - 1; i >= 0 && !aborted(); i--) {
      const position = steps[i]
      const block = bot.blockAt(position)
      if (!block || isAirName(block.name)) {
        scaffold.delete(vecKey(position))
        continue
      }
      if (!movement.canReach(block)) break
      try {
        await withTimeout(bot.dig(block, true), feature.actionTimeoutMs, '拆除垫脚方块超时')
        scaffold.delete(vecKey(position))
        dug++
        await delay(250)
      } catch (err) {
        logger.debug(`砍树模块：拆除垫脚方块 ${formatPosition(position)} 失败：${err.message}`)
        break
      }
    }
    if (dug > 0) logger.info(`砍树模块：垫高后仍够不到，已拆回 ${dug} 格自垫方块`)
  }

  /**
   * 拆掉本轮自己垫出去的方块（从上往下，边拆边落回地面）。
   * 拆不掉的（被插队/够不到）记进 leftoverScaffold，下一轮开头再回收，
   * 避免垫脚木永远留在树旁。
   */
  async function cleanupScaffoldSteps (steps) {
    let dug = 0
    for (const position of (steps || []).slice().reverse()) {
      if (aborted()) break
      const block = bot.blockAt(position)
      if (!block || isAirName(block.name)) { scaffold.delete(vecKey(position)); continue }
      if (!movement.canReach(block)) {
        try { await safeGoto(position, 2, { timeoutMs: Math.min(feature.pathTimeoutMs, 15000) }) } catch { /* 下一轮再拆 */ }
      }
      if (!movement.canReach(block)) continue
      try {
        await withLock('treeFarm.dig', () => digBlock(block))
        scaffold.delete(vecKey(position))
        dug++
      } catch (err) {
        logger.debug(`砍树模块：拆除垫脚方块 ${formatPosition(position)} 失败：${err.message}`)
      }
    }
    rememberLeftoverScaffold(steps)
    if (dug > 0) logger.info(`砍树模块：已拆除 ${dug} 个垫脚方块`)
    return dug
  }

  /** 把没拆掉的垫脚方块记下来（只记坐标+方块名，下一轮确认还是自己放的才拆）。 */
  function rememberLeftoverScaffold (steps) {
    for (const position of steps || []) {
      const block = bot.blockAt(position)
      if (block && !isAirName(block.name)) {
        leftoverScaffold.set(vecKey(position), { position: position.clone(), name: block.name })
      }
    }
  }

  /** 回收上一轮没来得及拆掉的垫脚方块（只拆自己放过的坐标）。 */
  async function cleanupLeftoverScaffold () {
    if (leftoverScaffold.size === 0 || !movement || !movement.available || feature.dryRun) return 0
    let dug = 0
    // 从上往下拆：角色很可能还站在上一轮垫的柱子上，先拆脚下那块最安全，
    // 也避免“最底下的方块够不到”导致整列拆不掉。
    const entries = [...leftoverScaffold.entries()].sort((a, b) => b[1].position.y - a[1].position.y)
    for (const [key, entry] of entries) {
      if (aborted()) break
      const block = bot.blockAt(entry.position)
      if (!block || isAirName(block.name) || block.name !== entry.name) {
        leftoverScaffold.delete(key)
        scaffold.delete(key)
        continue
      }
      if (!movement.canReach(block)) {
        try { await safeGoto(entry.position, 2, { timeoutMs: Math.min(feature.pathTimeoutMs, 15000) }) } catch { continue }
      }
      if (!movement.canReach(block)) continue
      try {
        await withLock('treeFarm.dig', () => digBlock(block))
        leftoverScaffold.delete(key)
        scaffold.delete(key)
        dug++
        await delay(200)
      } catch (err) {
        logger.debug(`砍树模块：回收垫脚方块 ${formatPosition(entry.position)} 失败：${err.message}`)
      }
    }
    if (dug > 0) logger.info(`砍树模块：已回收上轮遗留的 ${dug} 个垫脚方块`)
    return dug
  }

  async function loadBlock (position) {
    let block = bot.blockAt(position)
    if (block) return block
    if (!movement || !movement.available) return null
    try {
      await safeGoto(position, 2, { timeoutMs: feature.pathTimeoutMs })
    } catch {
      return null
    }
    block = bot.blockAt(position)
    return block || null
  }

  async function scanPointWithLoad (point) {
    let state = scanPoint(bot, point, {
      allowedSpecies,
      requireLeaves: feature.requireLeaves && !knownTrees.has(cooldownKey(point)),
      maxLogsPerTree: feature.maxLogsPerTree,
      maxTreeHeight: feature.maxTreeHeight,
      structureGuardRadius: feature.structureGuardRadius,
      structureGuardIgnoreTrees: feature.structureGuardIgnoreTrees
    })
    if (state.status === 'unloaded' && !feature.dryRun && movement && movement.available) {
      const block = await loadBlock(new Vec3(point.x, point.y + 1, point.z))
      if (block) {
        state = scanPoint(bot, point, {
          allowedSpecies,
          requireLeaves: feature.requireLeaves && !knownTrees.has(cooldownKey(point)),
          maxLogsPerTree: feature.maxLogsPerTree,
          maxTreeHeight: feature.maxTreeHeight,
          structureGuardRadius: feature.structureGuardRadius
        })
      }
    }
    return state
  }

  async function prepareDigging () {
    if (feature.useTool === 'auto') {
      const axe = pickAxe(bot, feature.minToolDurability)
      if (axe) {
        if (!bot.heldItem || bot.heldItem.slot !== axe.slot) {
          await bot.equip(axe, 'hand')
        }
        return
      }
    }
    if (bot.heldItem && isToolItem(bot.heldItem.name)) {
      if (!hasEmptySlot(bot)) throw new Error('背包已满，无法收起手持工具')
      await bot.unequip('hand')
    }
  }

  async function digBlock (block) {
    await prepareDigging()
    const current = bot.blockAt(block.position)
    if (!current || current.name !== block.name) return false
    const digMs = typeof bot.digTime === 'function' ? Number(bot.digTime(current)) : 5000
    const timeoutMs = Math.max(feature.actionTimeoutMs, (Number.isFinite(digMs) ? digMs : 5000) + 5000)
    await withTimeout(bot.dig(current, true), timeoutMs, `挖掘 ${block.name} 超时`)
    return true
  }



  async function digLogs (point, logs, options = {}) {
    const result = { logs: 0, failed: 0 }
    let stepTried = false
    for (const log of logs) {
      if (aborted()) break
      let block = bot.blockAt(log.position)
      if (!block || block.name !== log.name) continue

      if (movement.canReach(block)) {
        // 直接可及，走下面的挖掘流程
      } else if (!stepTried && options.allowStep !== false) {
        stepTried = true
        const steps = options.steps || []
        let reached = false

        // 优先“就地垫”：机器人如果正站在树干列上方（典型情况：保留的底部原木顶上），
        // 直接跳起在脚下放方块，垫脚木就落在树干列里 —— 砍完从上往下拆掉即可，
        // 不会像以前那样在树旁留一堆悬空原木。
        let inColumn = horizontalDistance(bot.entity.position, log.position) <= 0.9
        if (!inColumn) {
          // 不在树干列上：试着走到“目标原木正下方”那一格（树干列里已砍空的格子）。
          const feet = new Vec3(log.position.x, log.position.y - 1, log.position.z)
          const feetBlock = bot.blockAt(feet)
          const support = bot.blockAt(feet.offset(0, -1, 0))
          if (feetBlock && isAirName(feetBlock.name) && support && isSolidBlock(support)) {
            try {
              await safeGoto(feet, 0.5, { timeoutMs: feature.pathTimeoutMs })
              inColumn = horizontalDistance(bot.entity.position, log.position) <= 0.9
            } catch { /* 站不过去就退回旁边垫 */ }
          }
        }
        if (!inColumn) {
          // 老路：离开树干正上方，到旁边空地再向上垫（树干列被占/站不上去时）。
          try {
            await safeGoto(new Vec3(point.x + 1.5, point.y + 1, point.z + 0.5), 1, { timeoutMs: feature.pathTimeoutMs })
          } catch { /* 垫脚循环里会再尝试 */ }
        }
        // 护栏：站在离目标原木很远的水平位置时，往上垫再多也没用（竖直高度换不来
        // 水平距离），只会把方块垫光、把自己困在柱子上。这种情况直接放弃垫高。
        const target = bot.blockAt(log.position)
        const targetHorizontal = target ? horizontalDistance(bot.entity.position, target.position) : Infinity
        const climbLimit = Math.max(1, Math.min(STEP_MAX_CLIMB, Number(feature.maxTreeHeight) || STEP_MAX_CLIMB))
        if (targetHorizontal > STEP_MAX_HORIZONTAL) {
          logger.debug(`砍树模块：点位 ${pointLabel(point)} 距原木 ${targetHorizontal.toFixed(1)} 格，放弃垫高（超出 ${STEP_MAX_HORIZONTAL} 格）`)
        } else {
          await withLock('treeFarm.step', async () => {
            const stepState = { reason: null }
            let movedToSide = !inColumn
            for (let level = 0; level < climbLimit && !aborted();) {
              const current = bot.blockAt(log.position)
              if (!current || current.name !== log.name) { reached = true; break }
              if (movement.canReach(current)) { reached = true; break }
              // 每垫一格都重新确认姿势：水平没贴着、或者已经垫够高，就停手。
              const horizontal = horizontalDistance(bot.entity.position, current.position)
              if (!pillarStepAllowed(horizontal, level, climbLimit)) {
                stepState.reason = `horizontal-${horizontal.toFixed(1)}`
                break
              }
              const placed = await pillarUpOne(bot, feature, logger, stepState)
              if (!placed) {
                // 树干列里放不下（例如上方还有没砍掉的木头、脚下被占）：后退到旁边垫一次。
                if (!movedToSide && stepState.reason === 'feet-blocked') {
                  movedToSide = true
                  stepState.reason = null
                  try {
                    await safeGoto(new Vec3(point.x + 1.5, point.y + 1, point.z + 0.5), 1, { timeoutMs: feature.pathTimeoutMs })
                  } catch { /* 下面会失败退出 */ }
                  continue
                }
                break
              }
              steps.push(placed)
              scaffold.add(vecKey(placed))
              level++
              await delay(150)
            }
            // 垫了却没够到：原路拆掉自己垫的方块落回地面，别把人留在柱子上。
            if (!reached) {
              if (!aborted()) {
                const why = stepState.reason || (steps.length > 0 ? 'climb-limit' : 'unknown')
                logger.info(`砍树模块：点位 ${pointLabel(point)} 垫高未够到（${why}，已垫 ${steps.length} 格），回收垫脚方块`)
              }
              await descendScaffold(steps)
            }
          })
        }
        block = bot.blockAt(log.position)
        if (!block || block.name !== log.name) continue
      }

      if (!movement.canReach(block) && point.stand) {
        try {
          await safeGoto(point.stand, 0.5, { timeoutMs: feature.pathTimeoutMs })
        } catch (err) {
          if (!aborted()) logger.debug(`前往点位 ${pointLabel(point)} 的 stand 失败：${err.message}`)
        }
        block = bot.blockAt(log.position)
        if (!block || block.name !== log.name) continue
      }

      if (!movement.canReach(block)) {
        try {
          await safeGoto(block.position, 2, { timeoutMs: feature.pathTimeoutMs })
        } catch (err) {
          if (!aborted()) logger.debug(`前往原木 ${formatPosition(block.position)} 失败：${err.message}`)
          result.failed++
          continue
        }
        block = bot.blockAt(log.position)
        if (!block || block.name !== log.name) continue
      }

      if (!movement.canReach(block)) {
        if (!options.quietUnreachable) {
          logger.warn(`砍树模块：点位 ${pointLabel(point)} 的原木 ${formatPosition(block.position)} 超出可及范围，标记为未完成`)
        }
        result.failed++
        continue
      }

      try {
        const dug = await withLock('treeFarm.dig', () => digBlock(block))
        if (dug) result.logs++
      } catch (err) {
        if (!aborted()) logger.warn(`砍树模块：挖掘 ${formatPosition(block.position)} 失败：${err.message}`)
        result.failed++
        try { bot.stopDigging() } catch { /* 已停止 */ }
      }
    }
    return result
  }

  async function chopTree (point, state) {
    let logs = state.logs
    // 树干中间有缺口（之前某一轮没砍完）：上方还挂着原木时，把它们一起纳入目标，
    // 否则下一轮只看到最下面 1 节会先砍掉它，上面的原木就永远悬空了。
    if (logs.length > 0 && !aborted()) {
      const column = findLooseLogs(bot, new Vec3(point.x, point.y, point.z), allowedSpecies, {
        maxTreeHeight: feature.maxTreeHeight,
        maxLooseRadius: 0
      })
      const top = logs[logs.length - 1]
      const above = column
        .filter((block) => block.position.y > top.position.y)
        .sort((a, b) => a.position.y - b.position.y)
      if (above.length > 0) {
        logger.debug(`砍树模块：点位 ${pointLabel(point)} 树干有缺口，上方还有 ${above.length} 个悬空原木，一并处理`)
        logs = logs.concat(above)
      }
    }
    if (logs.length <= 1 || canChopAllFromGround(point, logs)) {
      return digLogs(point, logs, { allowStep: true, steps: [] })
    }

    // 不能从地面直接砍完：保留最下面一节作为“垫脚木”，先砍上面够得到的，
    // 再跳到最下面一节上继续砍。白桦通常这样就能全部砍完；橡树若还不够，
    // 下面的 digLogs 会用 stepBlock（优先就地取材的原木）继续垫高。
    logger.info(`砍树模块：点位 ${pointLabel(point)} 不能从地面直接砍完，保留底部 1 节作垫脚`)
    const reserved = logs[0]
    const upper = logs.slice(1)
    const steps = []
    const first = await digLogs(point, upper, { allowStep: false, quietUnreachable: true, steps })
    const result = { logs: first.logs, failed: 0 }

    const remainingUpper = upper.filter((log) => {
      const block = bot.blockAt(log.position)
      return Boolean(block && block.name === log.name)
    })

    if (remainingUpper.length > 0) {
      const feet = reserved.position.offset(0, 1, 0)
      let onBottom = false
      try {
        await safeGoto(feet, 0.5, { timeoutMs: feature.pathTimeoutMs })
        onBottom = bot.entity.position.y >= feet.y - 0.25
      } catch (err) {
        logger.debug(`砍树模块：跳到底部原木失败：${err.message}`)
      }
      if (!onBottom) {
        try {
          await safeGoto(reserved.position, 2, { timeoutMs: feature.pathTimeoutMs })
        } catch { /* 下面 digLogs 会走 step/stand 兜底 */ }
      }
      const second = await digLogs(point, remainingUpper, { allowStep: true, steps })
      result.logs += second.logs
      result.failed += second.failed
    }

    const stillUpper = upper.filter((log) => {
      const block = bot.blockAt(log.position)
      return Boolean(block && block.name === log.name)
    })

    if (stillUpper.length === 0) {
      // 上面都砍完了：先从上往下拆临时垫脚方块，最后拆保留的底部原木。
      await cleanupScaffoldSteps(steps)
      const bottomBlock = bot.blockAt(reserved.position)
      if (bottomBlock && bottomBlock.name === reserved.name) {
        if (!movement.canReach(bottomBlock)) {
          try { await safeGoto(bottomBlock.position, 2, { timeoutMs: feature.pathTimeoutMs }) } catch { /* 下面计数 */ }
        }
        if (movement.canReach(bottomBlock)) {
          try {
            const dug = await withLock('treeFarm.dig', () => digBlock(bottomBlock))
            if (dug) result.logs++
          } catch (err) {
            logger.warn(`砍树模块：拆除底部垫脚原木失败：${err.message}`)
            result.failed++
          }
        } else {
          result.failed++
        }
      }
    } else {
      // 上面还有够不到的：这次垫出去的方块也要拆掉（拆不掉的记到下一轮），
      // 只保留底部原木等下一轮继续，不能把垫脚木留在树旁。
      await cleanupScaffoldSteps(steps)
      result.failed += stillUpper.length
    }

    return result
  }

  function hasLooseLogs (point) {
    return findLooseLogs(bot, new Vec3(point.x, point.y, point.z), allowedSpecies, {
      maxTreeHeight: feature.maxTreeHeight,
      maxLooseRadius: 0
    })
  }

  /**
   * 回收“树干底部已空、上方还挂着”的悬空原木。
   * 成功返回 true（可以继续补种），失败返回 false（短冷却后重试）。
   */
  async function recoverLooseLogs (point, loose, summary) {
    const species = LOG_TO_SPECIES.get(loose[0].name)
    if (!species || !allowedSpecies.has(species)) return false
    const feet = bot.entity && bot.entity.position ? formatPosition(bot.entity.position) : '?'
    logger.info(`砍树模块：点位 ${pointLabel(point)} 有 ${loose.length} 个悬空原木，尝试回收`)
    logger.debug(`砍树模块：悬空原木 ${loose.map((block) => formatPosition(block.position)).join(', ')}，角色在 ${feet}`)
    const chop = await chopTree(point, { logs: loose })
    logger.debug(`砍树模块：点位 ${pointLabel(point)} 回收结果：砍掉 ${chop.logs} 个，失败 ${chop.failed} 个`)
    summary.logs += chop.logs
    summary.collected += await collectDrops(
      new Vec3(point.x + 0.5, point.y + 0.5, point.z + 0.5),
      feature.dropRadius,
      feature.dropWaitMs
    )
    const remaining = hasLooseLogs(point)
    if (remaining.length > 0) {
      summary.skipped++
      logger.warn(`砍树模块：点位 ${pointLabel(point)} 仍有 ${remaining.length} 个悬空原木，稍后重试`)
      markUnreachable(point, 'loose-logs', LOOSE_LOG_COOLDOWN_MS)
      return false
    }
    clearCooldown(point)
    return true
  }

  function isStandingOnPoint (position) {
    if (!bot.entity || !bot.entity.position) return false
    const dx = Math.abs(bot.entity.position.x - (position.x + 0.5))
    const dz = Math.abs(bot.entity.position.z - (position.z + 0.5))
    return dx < 0.9 && dz < 0.9 && bot.entity.position.y < position.y + 2.2
  }

  function findStandPositions (basePosition) {
    const offsets = [
      [2, 0], [-2, 0], [0, 2], [0, -2],
      [1, 1], [-1, 1], [1, -1], [-1, -1],
      [3, 0], [-3, 0], [0, 3], [0, -3]
    ]
    const result = []
    for (const [dx, dz] of offsets) {
      const feet = basePosition.offset(dx, 1, dz)
      const below = bot.blockAt(feet.offset(0, -1, 0))
      const at = bot.blockAt(feet)
      const head = bot.blockAt(feet.offset(0, 1, 0))
      if (isSolidBlock(below) && at && isAirName(at.name) && head && isAirName(head.name)) {
        result.push(feet)
        if (result.length >= 4) break
      }
    }
    return result
  }

  async function plantPoint (point, preferredSpecies) {
    const basePosition = new Vec3(point.x, point.y, point.z)
    let base = bot.blockAt(basePosition)
    if (!base) {
      if (feature.dryRun || !movement || !movement.available) return { planted: false, reason: 'unloaded' }
      base = await loadBlock(basePosition)
    }
    if (!base) return { planted: false, reason: 'unloaded' }
    if (!BASE_BLOCKS.has(base.name)) return { planted: false, reason: 'invalid-base' }

    let above = bot.blockAt(basePosition.offset(0, 1, 0))
    if (!above) return { planted: false, reason: 'unloaded' }
    if (SAPLING_TO_SPECIES.has(above.name)) return { planted: false, reason: 'already-planted' }
    if (!isAirName(above.name)) return { planted: false, reason: 'occupied' }

    const species = preferredSpecies || point.saplingSpecies || null
    const sapling = chooseSapling(bot, species, allowedSpecies, { strict: Boolean(point.saplingSpecies) })
    if (!sapling) return { planted: false, reason: 'no-sapling' }

    // 放置方块必须在可及范围内；刚进服/刚在别的树点干完活时可能离得很远，
    // 直接 placeBlock 服务端会静默忽略，表现为 blockUpdate 超时。
    if (!movement || !movement.available) return { planted: false, reason: 'movement-unavailable' }
    if (!movement.canReach(base)) {
      try {
        await safeGoto(basePosition, 2, { timeoutMs: feature.pathTimeoutMs })
      } catch (err) {
        return { planted: false, reason: `move-before-plant: ${err.message}` }
      }
      base = bot.blockAt(basePosition)
      if (!base || !BASE_BLOCKS.has(base.name)) return { planted: false, reason: 'invalid-base-after-move' }
      // 走到附近 ≠ 够得到：寻路被卡住时可能“假成功”，此时放置只会等满 5 秒
      // blockUpdate 超时。这里先判一次，失败就当“够不到”处理，不要硬放。
      if (!movement.canReach(base)) return { planted: false, reason: 'unreachable-after-move' }
    }

    if (isStandingOnPoint(basePosition)) {
      // 站在种植点上必须先让开。pathfinder 偶尔“报告到达但人没动”，
      // 这时再换一个候选站位试一次，别直接放弃这个点（实测约 1.5% 的补种会这样）。
      const stands = findStandPositions(basePosition)
      if (stands.length === 0) return { planted: false, reason: 'no-stand-position' }
      let movedAway = false
      let moveError = null
      for (const stand of stands.slice(0, 2)) {
        try {
          await safeGoto(stand, 1, { timeoutMs: feature.pathTimeoutMs })
        } catch (err) {
          moveError = moveError || err
          continue
        }
        const currentBase = bot.blockAt(basePosition)
        if (currentBase && movement.canReach(currentBase)) { movedAway = true; break }
      }
      if (!movedAway) {
        return { planted: false, reason: `move-away: ${moveError ? moveError.message : '候选站位都够不到种植点'}` }
      }
    }

    try {
      await withLock('treeFarm.plant', async () => {
        const currentBase = bot.blockAt(basePosition)
        if (!currentBase || !BASE_BLOCKS.has(currentBase.name)) {
          throw new Error(`种植点下方方块已变化：${currentBase ? currentBase.name : '未加载'}`)
        }
        const currentAbove = bot.blockAt(basePosition.offset(0, 1, 0))
        if (!currentAbove || !isAirName(currentAbove.name)) {
          throw new Error(`种植位置被占用：${currentAbove ? currentAbove.name : '未加载'}`)
        }
        if (!movement.canReach(currentBase)) {
          throw new Error('不在可及范围内（可能被卡住），跳过本次补种')
        }
        await bot.equip(sapling, 'hand')
        await withTimeout(
          bot.placeBlock(currentBase, new Vec3(0, 1, 0)),
          feature.actionTimeoutMs,
          `放置树苗超时（${pointLabel(point)}）`
        )
      })
    } catch (err) {
      return { planted: false, reason: err.message }
    }

    const after = bot.blockAt(basePosition.offset(0, 1, 0))
    if (after && after.name === sapling.name) {
      logger.info(`砍树模块：点位 ${pointLabel(point)} 已补种 ${sapling.name}`)
      return { planted: true, species: SAPLING_TO_SPECIES.get(sapling.name) }
    }
    return { planted: false, reason: `服务端未确认种植（当前 ${after ? after.name : '未知'}）` }
  }

  function findDroppedItems (center, radius) {
    const found = []
    for (const entity of Object.values(bot.entities || {})) {
      if (!entity || entity.name !== 'item' || !entity.position) continue
      if (entity.position.distanceTo(center) > radius) continue
      if (typeof entity.getDroppedItem !== 'function') continue
      let item = null
      try { item = entity.getDroppedItem() } catch { item = null }
      if (!item || (!isLogItem(item.name) && !isSaplingItem(item.name))) continue
      found.push({ entity, item })
    }
    return found
  }

  async function collectDrops (center, radius, waitMs) {
    if (!feature.collectDrops || waitMs <= 0) return 0
    if (!movement || !movement.available) return 0

    // 在全部树砍完后调用：先等一段时间让树叶把掉落物吐出来，然后只扫描一次、
    // 把这一片地面上的原木/树苗一次捡完。不在“扫描 -> 捡 -> 再扫描”的循环里
    // 追新掉落物，否则树苗持续掉落时会一直捡、一直不去补种/存箱。
    await delay(Math.min(waitMs, 20000))
    const drops = findDroppedItems(center, radius)
    let handled = 0

    for (const { entity } of drops) {
      if (aborted()) break
      if (!bot.entities[entity.id]) {
        handled++
        continue
      }

      // 不能只靠“看起来在 1.5 格内”就认为能吸到：服务器拾取距离更小，
      // 这里要走到比较近的位置，并等实体真正消失才算捡到。
      for (let attempt = 0; attempt < 3; attempt++) {
        if (aborted()) break
        const live = bot.entities[entity.id]
        if (!live) break
        const distance = bot.entity.position.distanceTo(live.position)
        if (distance <= DROP_PICKUP_DISTANCE) break
        try {
          await safeGoto(live.position, DROP_PATH_RANGE, {
            timeoutMs: Math.min(feature.pathTimeoutMs, 8000)
          })
        } catch (err) {
          logger.debug(`砍树模块：走向掉落物失败：${err.message}`)
        }
        await delay(250)
      }

      // 等待服务器确认拾取；最多 1.5 秒。
      for (let wait = 0; wait < 15 && bot.entities[entity.id]; wait++) {
        await delay(100)
      }
      if (!bot.entities[entity.id]) {
        handled++
      } else {
        logger.debug(`砍树模块：掉落物 ${entity.id} 还没吸到，可能被方块挡住或够不到`)
      }
    }

    return handled
  }

  function listSaplingStacks () {
    if (!bot.inventory || typeof bot.inventory.items !== 'function') return []
    return bot.inventory.items().filter((item) => {
      const species = SAPLING_TO_SPECIES.get(item.name)
      return Boolean(species && allowedSpecies.has(species))
    })
  }

  async function openChest (chestBlock, timeoutMs = feature.actionTimeoutMs) {
    if (bot.currentWindow) {
      try { await bot.closeWindow(bot.currentWindow) } catch { /* 忽略 */ }
    }
    const container = await withTimeout(
      bot.openContainer(chestBlock),
      timeoutMs,
      `打开容器超时（${formatPosition(chestBlock.position)}）`
    )
    return container
  }

  /** 是否还有需要补种/砍伐的点位；全部已种上树苗时不必去补树苗。 */
  function needsSaplingsForWork () {
    for (const point of treePoints) {
      const above = bot.blockAt(new Vec3(point.x, point.y + 1, point.z))
      if (!above) return true
      if (isAirName(above.name)) return true
      const species = LOG_TO_SPECIES.get(above.name)
      if (species && allowedSpecies.has(species)) return true
    }
    return false
  }

  /**
   * 背包树苗低于 reserveSaplings 时，去树苗点位取到 maxSaplings（或 reserveSaplings）。
   * 只取 allowedSpecies 里的树苗；返回实际取出数量。
   */
  async function restockSaplings () {
    if (feature.dryRun || saplingPoints.length === 0) return 0
    const before = countSaplings(bot, allowedSpecies)
    if (before >= reserveSaplings) return 0
    const target = maxSaplings > 0 ? maxSaplings : reserveSaplings
    if (before >= target) return 0

    const standByKey = new Map()
    for (const point of saplingPoints) {
      if (point.stand) {
        standByKey.set(
          `${point.x},${point.y},${point.z}`,
          new Vec3(point.stand.x, point.stand.y, point.stand.z)
        )
      }
    }

    const blocks = []
    for (const point of saplingPoints) {
      const position = new Vec3(point.x, point.y, point.z)
      let block = bot.blockAt(position)
      if (!block && point.stand) {
        try {
          await safeGoto(new Vec3(point.stand.x, point.stand.y, point.stand.z), 1, {
            timeoutMs: feature.pathTimeoutMs
          })
          block = bot.blockAt(position)
        } catch { /* 下面会跳过 */ }
      }
      if (!block) block = await loadBlock(position)
      if (!block || !chestTypes.has(block.name)) {
        logger.warn(`砍树模块：树苗点位 ${pointLabel(point)} 不是可用的容器（${block ? block.name : '未加载'}）`)
        continue
      }
      blocks.push(block)
    }

    const unique = dedupeChestBlocks(blocks)
      .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))

    for (const block of unique) {
      if (aborted()) break
      const key = `${block.position.x},${block.position.y},${block.position.z}`
      const stand = standByKey.get(key) || null
      try {
        if (stand) {
          await safeGoto(stand, 1, { timeoutMs: feature.pathTimeoutMs })
        } else {
          await safeGoto(block.position, 2, { timeoutMs: feature.pathTimeoutMs })
        }
      } catch (err) {
        logger.debug(`砍树模块：前往树苗点位 ${formatPosition(block.position)} 失败：${err.message}`)
        continue
      }

      let withdrawn = 0
      try {
        await withLock('treeFarm.sapling', async () => {
          const container = await openChest(block)
          try {
            const saplings = container.containerItems().filter((item) => {
              const species = SAPLING_TO_SPECIES.get(item.name)
              return Boolean(species && allowedSpecies.has(species))
            })
            let current = countSaplings(bot, allowedSpecies)
            for (const item of saplings) {
              if (current >= target) break
              const take = Math.min(Number(item.count) || 0, target - current)
              if (take <= 0) continue
              await withTimeout(
                container.withdraw(item.type, item.metadata, take, item.nbt),
                feature.actionTimeoutMs,
                `取出树苗超时（${formatPosition(block.position)}）`
              )
              current += take
              withdrawn += take
            }
          } finally {
            try { await container.close() } catch { /* 窗口可能已关闭 */ }
          }
        })
      } catch (err) {
        logger.warn(`砍树模块：使用树苗点位 ${formatPosition(block.position)} 失败：${err.message}`)
      }

      if (withdrawn > 0) {
        logger.info(`砍树模块：树苗补给：从 ${formatPosition(block.position)} 取出 ${withdrawn} 个树苗，背包树苗 ${before} -> ${before + withdrawn}`)
        return withdrawn
      }
    }

    const now = Date.now()
    if (now - lastSaplingWarnAt > 10 * 60 * 1000) {
      lastSaplingWarnAt = now
      logger.error('砍树模块：背包树苗不足，但树苗点位没有可用树苗；请补充白桦树苗')
    }
    return 0
  }

  // 存箱失败原因 → 日志文案。以前所有失败都写成“容器满/不可用”，
  // 于是寻路超时、被任务锁挡住也会提示“请清理容器”，排障方向是错的。
  const DEPOSIT_FAILURE_LABELS = {
    path: '前往容器超时/无路可走',
    lock: '角色被其他任务占用',
    open: '打开容器失败',
    full: '容器已满'
  }

  function describeDepositFailures (failures) {
    if (!failures || failures.size === 0) return '原因未知'
    return [...failures].map((key) => DEPOSIT_FAILURE_LABELS[key] || key).join('、')
  }

  function depositFailureHint (failures) {
    if (failures && failures.has('full')) return '请清理容器或增加容器点位'
    return '下一轮会自动重试；若持续出现，请检查容器点位/站位是否被挡住'
  }

  /**
   * 走到容器站位。寻路超时大多是瞬时卡住（站在树叶/方块边缘），
   * 日志里 40 秒后同一站位又能走到，所以这里等 1.2s 再试一次（用更短的超时兜底）。
   */
  async function gotoChestStand (stand) {
    const target = new Vec3(stand.x, stand.y, stand.z)
    try {
      return await safeGoto(target, 1, { timeoutMs: feature.pathTimeoutMs })
    } catch (err) {
      if (!/寻路超时/.test(String(err && err.message))) throw err
      await delay(1200)
      logger.info(`砍树模块：前往容器站位 ${formatPosition(target)} 超时，稍后重试一次`)
      return safeGoto(target, 1, { timeoutMs: Math.min(feature.pathTimeoutMs, 15000) })
    }
  }

  async function depositMatching (predicate, chests, label) {
    const before = countItems(bot, predicate)
    if (before <= 0) return { deposited: 0, allFull: false }

    const standByKey = new Map()
    for (const point of chests) {
      if (point && point.stand) {
        standByKey.set(
          `${point.x},${point.y},${point.z}`,
          new Vec3(point.stand.x, point.stand.y, point.stand.z)
        )
      }
    }

    const blocks = []
    for (const point of chests) {
      const block = await loadBlock(new Vec3(point.x, point.y, point.z))
      if (!block || !chestTypes.has(block.name)) {
        logger.warn(`砍树模块：容器点位 ${pointLabel(point)} 不是可用的容器（${block ? block.name : '未加载'}）`)
        continue
      }
      blocks.push(block)
    }

    const unique = dedupeChestBlocks(blocks)
      .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))

    if (unique.length === 0) {
      logger.warn(`砍树模块：没有找到可用容器，${label} 仍留在背包`)
      return { deposited: 0, allFull: true }
    }

    // 同一个 stand 上的多个容器（例如储物塔的漏斗 y=70 + 木桶 y=71）：
    // 走不到站位时后面那个只会原样再等满 30 秒，直接跳过。
    const failedStands = new Set()
    const failures = new Set()

    for (const chestBlock of unique) {
      if (aborted()) break
      const key = `${chestBlock.position.x},${chestBlock.position.y},${chestBlock.position.z}`
      const stand = standByKey.get(key) || null
      const standKey = stand ? `${stand.x},${stand.y},${stand.z}` : null
      if (standKey && failedStands.has(standKey)) continue

      const eye = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0)
      const center = chestBlock.position.offset(0.5, 0.5, 0.5)

      let container = null
      let release = null
      try {
        // 高处容器（木桶/漏斗塔）通常有能站的地面：先走到 stand，
        // 不要求“贴近容器 2 格”，只要在服务端交互距离内就能开。
        // 已经在交互距离内就不再寻路——站位被挡时硬寻路只会白等一个超时。
        if (eye.distanceTo(center) > CONTAINER_INTERACT_DISTANCE) {
          if (stand) {
            await gotoChestStand(stand)
          } else {
            await safeGoto(chestBlock.position, 2, { timeoutMs: feature.pathTimeoutMs })
          }
        }

        // 锁必须覆盖“开箱 -> 存入 -> 关箱”全过程，否则 autoEat 会关掉窗口。
        // 注意：走路阶段不持锁，锁只在这个窗口期内持有（毫秒级）。
        if (tasks) release = await tasks.acquire('treeFarm.deposit', 15000)
        try {
          // 先按当前站位试开；容器在交互距离内就不必为了 GoalNear(2) 硬寻路。
          container = await openChest(chestBlock, Math.min(feature.actionTimeoutMs, 5000))
        } catch (err) {
          if (release) { release(); release = null }
          logger.debug(`砍树模块：直接打开容器 ${formatPosition(chestBlock.position)} 失败，靠近重试：${err.message}`)
          try {
            if (stand) await gotoChestStand(stand)
            else await safeGoto(chestBlock.position, 2, { timeoutMs: feature.pathTimeoutMs })
          } catch (pathErr) {
            logger.debug(`砍树模块：靠近容器 ${formatPosition(chestBlock.position)} 失败：${pathErr.message}`)
            failures.add('path')
            if (standKey) failedStands.add(standKey)
            continue
          }
          if (tasks) release = await tasks.acquire('treeFarm.deposit', 15000)
          container = await openChest(chestBlock)
        }

        // 不按 emptySlotCount 提前跳过：容器没有空格但已有同类原木时仍可堆叠。
        const items = bot.inventory.items().filter(predicate)
        for (const item of items) {
          if (aborted()) break
          try {
            await withTimeout(
              container.deposit(item.type, item.metadata, item.count, item.nbt),
              feature.actionTimeoutMs,
              `存入 ${label} 超时`
            )
          } catch (err) {
            logger.warn(`砍树模块：存入 ${item.name} 失败：${err.message}`)
            failures.add('full')
            break
          }
        }

        // 已经存完了就别再开下一个容器（储物塔的两个点位共用站位，每次都开两遍）。
        if (countItems(bot, predicate) === 0) break
      } catch (err) {
        const message = String(err && err.message)
        if (/等待任务锁超时/.test(message)) {
          failures.add('lock')
        } else if (/寻路超时/.test(message)) {
          failures.add('path')
          if (standKey) failedStands.add(standKey)
        } else {
          failures.add('open')
        }
        // 进食插队/连接结束时 movement 会被主动停掉，寻路目标被取消是预期行为，
        // 不应该当成“容器使用失败”告警（被中断的周期稍后会继续）。
        if (aborted()) {
          logger.debug(`砍树模块：存箱被中断（${message}），等队列恢复后继续`)
        } else {
          logger.warn(`砍树模块：使用容器 ${formatPosition(chestBlock.position)} 失败：${message}`)
        }
        // 角色被别的任务占着，换下一个容器只会再等满一个超时：留给下一轮。
        if (/等待任务锁超时/.test(message)) break
      } finally {
        if (container) {
          try { await container.close() } catch { /* 窗口可能已关闭 */ }
        }
        if (release) release()
      }
    }

    const after = countItems(bot, predicate)
    const deposited = Math.max(0, before - after)
    const allFull = after > 0
    if (deposited > 0) {
      logger.info(`砍树模块：已存入 ${deposited} 个${label}`)
    }
    const interrupted = aborted()
    if (allFull) {
      if (interrupted) {
        // 被插队/死亡/超时中断时存箱会半路停下：不是故障，下一轮会继续存。
        logger.debug(`砍树模块：本轮被中断，还有 ${after} 个${label} 留到下一轮再存`)
      } else {
        const now = Date.now()
        if (now - lastChestFullWarnAt > 10 * 60 * 1000) {
          lastChestFullWarnAt = now
          logger.error(`砍树模块：还有 ${after} 个${label} 没能存入容器（${describeDepositFailures(failures)}）；` +
            `${depositFailureHint(failures)}`)
        }
      }
    }
    // 被中断不是“箱子满了”：不要把 chestFull 往上冒泡成“本轮有木头没能存进箱子”的告警。
    return { deposited, allFull: allFull && !interrupted }
  }

  async function handleSurplus () {
    if (maxSaplings <= 0 || aborted()) return
    const total = countSaplings(bot, allowedSpecies)
    if (total <= maxSaplings) return

    // 先把超出的部分存回树苗箱；树苗箱也满时再进通用垃圾箱。
    const excess = total - maxSaplings
    const entries = []
    let remaining = excess
    for (const item of listSaplingStacks()) {
      if (remaining <= 0) break
      const take = Math.min(remaining, item.count)
      if (take <= 0) continue
      entries.push({ item, count: take })
      remaining -= take
    }
    if (entries.length === 0) return

    const before = total
    let result = { deposited: 0, remaining: entries }

    if (saplingPoints.length > 0) {
      try {
        // 走路不持锁，锁只覆盖开箱/存入/关箱（见 depositItemsToContainers）。
        result = await depositItemsToContainers(bot, saplingPoints, entries, {
          logger,
          movement,
          tasks,
          lockName: 'treeFarm.surplus',
          containerTypes: chestTypes,
          pathTimeoutMs: feature.pathTimeoutMs,
          actionTimeoutMs: feature.actionTimeoutMs,
          label: '多余树苗'
        })
      } catch (err) {
        logger.warn(`砍树模块：存回树苗箱失败：${err.message}`)
      }
    }

    if (result.remaining.length > 0) {
      const trashFeature = config && config.features && config.features.trash
      if (trashFeature && trashFeature.enabled && Array.isArray(trashFeature.points) && trashFeature.points.length > 0) {
        try {
          const trashResult = await depositToTrash(bot, trashFeature, result.remaining, {
            logger,
            movement,
            tasks,
            pathTimeoutMs: feature.pathTimeoutMs,
            actionTimeoutMs: feature.actionTimeoutMs
          })
          result = {
            deposited: result.deposited + trashResult.deposited,
            remaining: trashResult.remaining
          }
        } catch (err) {
          logger.warn(`砍树模块：存入垃圾箱失败：${err.message}`)
        }
      }
    }

    const after = countSaplings(bot, allowedSpecies)
    if (before !== after) {
      logger.info(`砍树模块：树苗 ${before} 个超过上限 ${maxSaplings}，已存入 ${before - after} 个（先回树苗箱，满了再进垃圾箱）`)
    }
    if (result.remaining.length > 0) {
      const left = result.remaining.reduce((sum, entry) => sum + entry.count, 0)
      if (aborted()) {
        logger.debug(`砍树模块：本轮被中断，还有 ${left} 个多余树苗留到下一轮再存`)
      } else {
        const now = Date.now()
        if (now - lastSurplusLogAt > 30 * 60 * 1000) {
          lastSurplusLogAt = now
          logger.warn(`砍树模块：还有 ${left} 个多余树苗没能存入树苗箱/垃圾箱；请清理容器`)
        }
      }
    }
  }

  async function executeCycle () {
    const summary = {
      scanned: 0,
      trees: 0,
      choppedTrees: 0,
      logs: 0,
      planted: 0,
      deposited: 0,
      collected: 0,
      skipped: 0,
      emptyRemaining: 0,
      chestFull: false,
      timedOut: false,
      dryRun: feature.dryRun
    }
    const pendingPlants = []
    const plantCandidates = []
    const choppedCenters = []
    let treesProcessed = 0
    let warnedNoSaplings = false

    // 上一轮可能留下木头；背包快满时先存一次，避免砍到一半装不下。
    if (!feature.dryRun && bot.inventory.emptySlotCount() < 3 && countItems(bot, (item) => isLogItem(item.name)) > 0) {
      const result = await depositMatching((item) => isLogItem(item.name), chestPoints, '原木')
      summary.deposited += result.deposited
      summary.chestFull = summary.chestFull || result.allFull
    }

    // 树苗低于保留量且还有活要干时，先去树苗点位补货。
    if (!feature.dryRun && saplingPoints.length > 0 &&
        countSaplings(bot, allowedSpecies) < reserveSaplings && needsSaplingsForWork()) {
      await restockSaplings()
    }

    // 树苗超过上限时先存进溢出箱，避免长时间挂机占满背包；
    // 即使还有空点，maxSaplings 也保证足够补种全部树点。
    if (!feature.dryRun && maxSaplings > 0 && countSaplings(bot, allowedSpecies) > maxSaplings) {
      await handleSurplus()
    }

    // 箱子满 / 背包满时不要继续砍：砍下来的掉落物可能直接消失。
    if (!feature.dryRun && bot.inventory.emptySlotCount() < 2) {
      logger.error('砍树模块：背包已满且没有可用空间，本轮停止砍树；请清理箱子或背包')
      summary.chestFull = true
      return summary
    }

    // 上一轮因为插队/够不到没拆掉的垫脚方块，先回收掉，别让它们一直留在树场里。
    if (!feature.dryRun) await cleanupLeftoverScaffold()

    // 第一阶段：只扫描和砍树，不捡、不补种。
    // 全部砍完后再统一等一次、扫描一次掉落物，让先砍的树的树苗有时间掉出来。
    for (const point of treePoints) {
      if (aborted()) {
        summary.timedOut = timeUp()
        break
      }
      // 本轮已经判定被卡住并自救过：剩下的点位不再挨个等 30s 超时，留给下一轮。
      if (stuckSkip) break
      if (isOnCooldown(point)) {
        summary.skipped++
        continue
      }

      const state = await scanPointWithLoad(point)
      if (state.status === 'unloaded') {
        summary.skipped++
        logger.debug(`砍树模块：点位 ${pointLabel(point)} 所在区块未加载，跳过`)
        continue
      }
      summary.scanned++
      clearCooldown(point)

      // no-leaves 但确实有竖直原木：多半是砍到一半、树叶先消失的残树。
      // 不能直接锁 30 分钟；按残树继续砍/回收，否则重启后这些点会永久卡住。
      const isPartialTree = state.status === 'no-leaves' && Array.isArray(state.logs) && state.logs.length > 0
      if (state.status === 'tree' || isPartialTree) {
        knownTrees.add(cooldownKey(point))
        summary.trees++
        if (feature.maxTreesPerCycle > 0 && treesProcessed >= feature.maxTreesPerCycle) {
          summary.skipped++
          continue
        }
        treesProcessed++

        if (feature.dryRun) {
          logger.info(`[dryRun] 点位 ${pointLabel(point)}：${state.species} 树，${state.logs.length} 个原木`)
          continue
        }

        if (countSaplings(bot, allowedSpecies) === 0) {
          summary.skipped++
          if (!warnedNoSaplings) {
            warnedNoSaplings = true
            logger.error('砍树模块：背包没有可补种的树苗，本轮跳过砍伐，避免把树砍空；请补充树苗')
          }
          continue
        }

        const chop = await chopTree(point, state)
        summary.logs += chop.logs
        if (chop.logs > 0) {
          summary.choppedTrees++
          choppedCenters.push(new Vec3(point.x + 0.5, point.y + 0.5, point.z + 0.5))
          plantCandidates.push({ point, species: state.species })
        }
        if (chop.failed > 0) logger.warn(`砍树模块：点位 ${pointLabel(point)} 有 ${chop.failed} 个原木未完成`)
      } else if (state.status === 'empty') {
        knownTrees.delete(cooldownKey(point))
        if (feature.dryRun) {
          summary.emptyRemaining++
          logger.info(`[dryRun] 点位 ${pointLabel(point)}：空点，可补种`)
          continue
        }
        plantCandidates.push({ point, species: point.saplingSpecies })
      } else if (state.status === 'planted') {
        knownTrees.delete(cooldownKey(point))
        logger.debug(`砍树模块：点位 ${pointLabel(point)} 已有树苗（${state.species}）`)
      } else if (state.status === 'foreign-tree') {
        summary.skipped++
        logger.warn(`砍树模块：点位 ${pointLabel(point)} 是非目标树种（${state.species}），跳过`)
      } else if (state.status === 'unsupported-footprint' || (state.status === 'no-leaves' && (!state.logs || state.logs.length === 0))) {
        summary.skipped++
        logger.warn(`砍树模块：点位 ${pointLabel(point)} 的树无法确认/不支持（${state.status}），跳过`)
        markUnreachable(point, state.status, state.status === 'no-leaves' ? NO_LEAVES_COOLDOWN_MS : UNREACHABLE_COOLDOWN_MS)
      } else {
        summary.skipped++
        logger.warn(`砍树模块：点位 ${pointLabel(point)} 状态 ${state.status}，跳过`)
        if (state.status === 'invalid-base') markUnreachable(point, state.status)
      }
    }

    // 第二阶段：全部砍完后等一次，只扫描一次，把这一片地面上的原木/树苗一次捡完。
    if (!feature.dryRun && choppedCenters.length > 0) {
      const area = boundingDropArea(choppedCenters, feature.dropRadius)
      if (area) {
        summary.collected += await collectDrops(area.center, area.radius, feature.dropWaitMs)
      }
    }

    // 补种前如果树苗还不够覆盖待补种点，先去树苗点位补一次。
    if (!feature.dryRun && plantCandidates.length > 0) {
      const needed = Math.min(plantCandidates.length, reserveSaplings)
      if (countSaplings(bot, allowedSpecies) < needed && saplingPoints.length > 0) {
        await restockSaplings()
      }
    }

    // 第三阶段：统一补种（包含本轮砍掉的点和原本就空的点）。
    for (const item of plantCandidates) {
      if (aborted()) {
        summary.timedOut = summary.timedOut || timeUp()
        break
      }
      const point = item.point
      const state = await scanPointWithLoad(point)
      if (state.status === 'unloaded') {
        summary.skipped++
        logger.debug(`砍树模块：点位 ${pointLabel(point)} 补种前区块未加载，跳过`)
        continue
      }
      if (state.status === 'planted') {
        knownTrees.delete(cooldownKey(point))
        logger.debug(`砍树模块：点位 ${pointLabel(point)} 已有树苗（${state.species}）`)
        continue
      }
      if (state.status !== 'empty') {
        summary.skipped++
        if (state.status === 'tree' || (state.status === 'no-leaves' && Array.isArray(state.logs) && state.logs.length > 0)) {
          logger.warn(`砍树模块：点位 ${pointLabel(point)} 仍有原木未砍完，本轮不补种`)
        } else if (state.status === 'foreign-tree') {
          logger.warn(`砍树模块：点位 ${pointLabel(point)} 是非目标树种（${state.species}），跳过`)
        } else if (state.status === 'unsupported-footprint' || (state.status === 'no-leaves' && (!state.logs || state.logs.length === 0))) {
          logger.warn(`砍树模块：点位 ${pointLabel(point)} 的树无法确认/不支持（${state.status}），跳过`)
          markUnreachable(point, state.status, state.status === 'no-leaves' ? NO_LEAVES_COOLDOWN_MS : UNREACHABLE_COOLDOWN_MS)
        } else {
          logger.warn(`砍树模块：点位 ${pointLabel(point)} 状态 ${state.status}，跳过`)
          if (state.status === 'invalid-base') markUnreachable(point, state.status)
        }
        continue
      }

      knownTrees.delete(cooldownKey(point))
      summary.emptyRemaining++
      const loose = hasLooseLogs(point)
      if (loose.length > 0) {
        const recovered = await recoverLooseLogs(point, loose, summary)
        if (!recovered) continue
      }

      const plant = await plantPoint(point, item.species)
      if (plant.planted) {
        summary.planted++
        summary.emptyRemaining--
      } else if (plant.reason === 'already-planted') {
        summary.emptyRemaining--
      } else if (plant.reason === 'no-sapling') {
        pendingPlants.push({ point, species: item.species })
      } else {
        summary.skipped++
        logger.warn(`砍树模块：点位 ${pointLabel(point)} 补种失败：${plant.reason}`)
      }
    }

    // 补种时树苗用完了：先去树苗点位补一次，再补种待处理点。
    if (!feature.dryRun && pendingPlants.length > 0 && countSaplings(bot, allowedSpecies) === 0 &&
        saplingPoints.length > 0) {
      await restockSaplings()
    }

    if (!feature.dryRun && pendingPlants.length > 0 && countSaplings(bot, allowedSpecies) > 0) {
      for (const item of pendingPlants) {
        if (aborted()) break
        if (hasLooseLogs(item.point).length > 0) continue
        const plant = await plantPoint(item.point, item.species)
        if (plant.planted) {
          summary.planted++
          summary.emptyRemaining = Math.max(0, summary.emptyRemaining - 1)
        } else if (plant.reason === 'already-planted') {
          summary.emptyRemaining = Math.max(0, summary.emptyRemaining - 1)
        }
      }
    }

    // 没有树苗点位或补货后仍没有树苗：之前的逻辑会静默留下待补种点。
    // 这是“无法种树”的关键情况，必须按 error 记录，默认配置下也会发邮件。
    if (!feature.dryRun && pendingPlants.length > 0 && countSaplings(bot, allowedSpecies) === 0) {
      const now = Date.now()
      if (now - lastSaplingWarnAt > 10 * 60 * 1000) {
        lastSaplingWarnAt = now
        logger.error(`砍树模块：有 ${pendingPlants.length} 个点位无法补种，背包和树苗点位都没有可用树苗；请补充`)
      }
    }

    if (!feature.dryRun) {
      const result = await depositMatching((item) => isLogItem(item.name), chestPoints, '原木')
      summary.deposited += result.deposited
      summary.chestFull = summary.chestFull || result.allFull
      await handleSurplus()
    }

    return summary
  }

  async function runCycle (job = null) {
    if (stopped || running || !control.isActive()) return
    if (!bot.entity || (typeof bot.health === 'number' && bot.health <= 0)) {
      scheduleNext(30000)
      return
    }

    running = true
    currentJob = job
    cycleAbort = false
    respawnPending = false
    cycleStart = Date.now()
    cycleDeadline = cycleStart + feature.maxCycleMs
    consecutivePathTimeouts = 0
    stuckRescued = false
    stuckSkip = false
    let summary = null

    try {
      if (!feature.dryRun) await movement.waitForChunks(20000)
      summary = await executeCycle()
    } catch (err) {
      const yielded = Boolean(job && (job.preempted || job.stopped))
      if (!stopped && control.isActive() && !cycleAbort && !yielded) {
        logger.error(`砍树模块：周期异常：${err.stack || err.message}`)
      } else {
        logger.debug(`砍树模块：周期中止：${err.message}`)
      }
    } finally {
      running = false
      const preempted = Boolean(job && job.preempted)
      const yielded = Boolean(job && (job.preempted || job.stopped))
      currentJob = null
      const elapsed = Date.now() - cycleStart
      if (summary) {
        const prefix = summary.dryRun ? '[dryRun] ' : (preempted ? '[中断] ' : '')
        logger.info(`${prefix}${preempted ? '砍树周期中断（插队）' : '砍树周期完成'}：扫描 ${summary.scanned} 点，树 ${summary.trees} 棵，砍 ${summary.choppedTrees} 棵/${summary.logs} 原木，` +
          `补种 ${summary.planted}，存 ${summary.deposited}，处理掉落 ${summary.collected}，跳过 ${summary.skipped}，` +
          `未补种 ${summary.emptyRemaining}，耗时 ${formatDuration(elapsed)}`)
        if (summary.chestFull) logger.warn('砍树模块：本轮有木头没能存进箱子')
        if (summary.timedOut) logger.warn(`砍树模块：本轮达到 maxCycleMs=${feature.maxCycleMs}ms，剩余点位留给下一轮`)
      }
      // 被插队中断的周期由队列放回队首，进食结束后立刻继续；这里不能再排下一次，
      // 否则同一次中断会让队列里多出一轮。让出（含连接结束）时也不排。
      if (!yielded && !stopped && control.isActive()) {
        const nextDelay = respawnPending ? 10000 : feature.intervalMs
        respawnPending = false
        scheduleNext(nextDelay)
      }
    }
  }

  return {
    start () {
      if (stopped) return
      if (!warnedReserve && reserveSaplings > (Number(feature.keepSaplings) || 0)) {
        warnedReserve = true
        logger.info(`砍树模块：keepSaplings=${feature.keepSaplings} 小于树点数量 ${treePoints.length}，自动保留 ${reserveSaplings} 个树苗`)
      }

      control.onSpawn(() => {
        if (stopped) return
        // pathfinder 在 inject_allowed 之后才真正注入；start() 是创建期调用的，
        // 所以可用性检查必须放到进服之后，不能在这里提前判定失败。
        if (!movement || !movement.available) {
          logger.error(`砍树模块：移动能力不可用（${movement ? movement.unavailableReason : '未注入移动服务'}），模块不会执行`)
          return
        }
        bot.on('death', onDeath)
        bot.on('respawn', onRespawn)
        if (feature.dryRun) {
          logger.info(`砍树模块已启用：dryRun 演练模式，${treePoints.length} 个树点，不会移动/破坏/存放`)
        } else {
          logger.info(`砍树模块已启用：${treePoints.length} 个树点，${chestPoints.length} 个容器，` +
            (queue
              ? `每 ${Math.round(feature.intervalMs / 1000)}s 入队一次（任务队列调度），`
              : `每 ${Math.round(feature.intervalMs / 1000)}s 一轮，`) +
            `保留树苗 ${reserveSaplings}${maxSaplings > 0 ? `，上限 ${maxSaplings}` : ''}`)
        }
        scheduleNext(5000)
      })
    },

    stop () {
      if (stopped) return
      stopped = true
      cycleAbort = true
      if (timer) { clearTimeout(timer); timer = null }
      try { bot.removeListener('death', onDeath) } catch { /* 连接已关闭 */ }
      try { bot.removeListener('respawn', onRespawn) } catch { /* 连接已关闭 */ }
      if (movement) movement.stop()
    }
  }
}

module.exports = {
  name: 'treeFarm',
  scope: 'connection',
  description: '按点位自动砍树、补种、捡掉落并把原木存入容器',

  // 点位目录：treeFarm/{trees,chests,sapling-points}/*.toml，每个文件一个点位；
  // 文件名（去掉 .toml）会成为点位标签，方便日志里区分。
  collections: {
    trees: { dir: 'trees', labelKey: 'label' },
    chests: { dir: 'chests' },
    saplingPoints: { dir: 'sapling-points' }
  },

  defaults: {
    enabled: false,
    intervalMs: 300000,
    maxCycleMs: 600000,
    treeTypes: ['oak', 'birch', 'spruce'],
    useTool: 'never',
    minToolDurability: 20,
    keepSaplings: 0,
    maxSaplings: 0,
    requireLeaves: true,
    collectDrops: true,
    maxLogsPerTree: 64,
    maxTreeHeight: 24,
    structureGuardRadius: 1,
    structureGuardIgnoreTrees: false,
    stepBlock: 'dirt',
    maxTreesPerCycle: 0,
    dropRadius: 8,
    dropWaitMs: 4000,
    chestTypes: null,
    dryRun: false,
    pathTimeoutMs: 30000,
    actionTimeoutMs: 15000,
    trees: [],
    chests: [],
    saplingPoints: []
  },

  validate,

  create,

  // 纯函数/常量导出：单测与工具脚本复用
  TREE_SPECIES,
  BASE_BLOCKS,
  CHEST_BLOCKS,
  UNREACHABLE_COOLDOWN_MS,
  LOOSE_LOG_COOLDOWN_MS,
  STEP_MAX_CLIMB,
  STEP_MAX_HORIZONTAL,
  STUCK_TIMEOUT_LIMIT,
  horizontalDistance,
  pillarStepAllowed,
  // 测试用：验证垫高返回的是坐标而不是 Block（否则拆除时 bot.blockAt() 拿不到方块）
  pillarUpOne,
  isLogItem,
  isSaplingItem,
  isToolItem,
  whitelistedItems,
  registerWhitelist,
  countSaplings,
  chooseSapling,
  canChopAllFromGround,
  findTreeLogs,
  findNearbyLogs,
  findLooseLogs,
  scanPoint,
  dedupeChestBlocks,
  boundingDropArea,
  normalizePoint,
  normalizeChest
}
