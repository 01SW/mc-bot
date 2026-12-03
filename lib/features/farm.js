'use strict'

// 功能模块：自动收获 / 补种 / 存箱（farm）。
//
// 设计要点：
//   * 区域驱动：一块农田 = 一个长方体（from/to），扫描区域内“作物所在层”的每一格；
//     机器人只处理这些格子里的作物，区域外的一概不碰；
//   * 周期执行：进服后先等区块加载，再按 intervalMs 跑一轮，永不重叠；
//   * 按田闭环：扫描 -> 收获成熟作物 -> 等/捡掉落 -> 补种同类型作物 -> 存箱；
//   * 种子自给：作物收获后会掉落对应种子（小麦/甜菜根 0~3 个，通常够补种），
//     所以去收获时身上可以没有种子；补种用的种子就是本轮刚捡到的，
//     真的不够时只告警，不会去别的箱子找种子（本模块不实现取种）；
//   * 空地块后置：扫描到的空地先记下来，等本轮其他位置收获完（背包里有种子了）
//     再补种；补种用的作物类型取农田配置的 crop（推荐作物）；
//   * 不踩作物：把作物方块加进寻路障碍（avoidCrops），站位也只选“脚下不是
//     耕地/灵魂沙”的格子；够不到的作物跳过并汇总告警，绝不为了收割把作物撞碎。
//     （耕地是“脚下格”，pathfinder 不看它的避让，所以寻路途中仍可能经过空地或
//     从高处落到耕地上，README 里要求走道与田面齐平。）
//   * 种子保留：每种种子在背包里固定留 keepSeedStacks 组（默认 1 组 64 个），
//     这样偶发一次没掉够种子也不会空出地块；
//   * 种子分流：种子≠收获物的作物（小麦/甜菜根）超出一组的种子丢进 features.trash
//     点位；种子=收获物的作物（胡萝卜/马铃薯/地狱疣）超出一组的部分存箱；
//   * 作物表可配置：默认原版五种，farm/crops/ 里有点位文件时整表替换，
//     用来增删作物（例如同机制的模组作物），代码里不再硬编码作物名；
//   * 稳妥优先：够不到/没有种子/箱子满都只跳过当前点位并记录原因，不卡死整轮。

const { Vec3 } = require('vec3')
const { depositItemsToContainers, depositToTrash } = require('./trash')
const { HAZARD_BLOCKS } = require('../movement')
const { withTimeout, delay } = require('../util/async')
const { formatPosition, formatDuration } = require('../util/format')
const { PRIORITY } = require('../task-queue')

const MIN_INTERVAL_MS = 60000
const MIN_CYCLE_MS = 10000
const WARN_INTERVAL_MS = 10 * 60 * 1000
const UNREACHABLE_COOLDOWN_MS = 5 * 60 * 1000
// 服务端没确认（领地保护/反作弊/卡顿）时给该格的冷却：短一些，避免真有延迟时长期不收货。
const NOT_CONFIRMED_COOLDOWN_MS = 2 * 60 * 1000
const STUCK_TIMEOUT_LIMIT = 3
// 因为“连续寻路超时”提前结束的一轮：剩余成熟作物不要等满 intervalMs（默认 5 分钟），
// 早点重试，通常下一轮就能把剩下的收掉。
const STUCK_RETRY_MS = 90 * 1000
const MAX_FARMS = 16
const MAX_CHESTS = 32
// 一块田最多多少格（作物层体积）。9x9 的田 81 格，留足余量但不允许离谱配置。
const MAX_REGION_VOLUME = 4096
const MAX_HORIZONTAL_COORDINATE = 30000000
const MIN_WORLD_Y = -64
const MAX_WORLD_Y = 320
// 作物表最多几项（防止配置写错导致扫描/校验性能异常）。
const MAX_CROPS = 16

// 玩家眼高（站立时）。寻找站位时用它估算“站这里够不够得到”。
const EYE_HEIGHT = 1.62
const DEFAULT_REACH = 4.4
// 服务器实际拾取距离比“看起来够近”更小；走到 0.6 格内再等服务器确认。
const DROP_PICKUP_DISTANCE = 0.8
const DROP_PATH_RANGE = 0.6
const DEFAULT_CHEST_TYPES = ['chest', 'trapped_chest', 'barrel', 'hopper']
// 一组种子按多少个算（原版 64）；keepSeedStacks 以“组”为单位。
const SEED_STACK_SIZE = 64

// 默认作物表：原版里“收获后会拿回种子、需要补种”的作物。
// 配置里 farm/crops/ 出现文件时会整体替换这张表，用来增删作物
// （例如模组作物、或服务端改了种子/产物名）。
//
//   name        唯一标识，farms[].crop 用它
//   block       长在田里的方块名（扫描时用来识别“这里是作物”）
//   seed        补种时手持的物品名
//   products    收获物（存箱用）；可能是多个。毒马铃薯/多余种子默认不算收获物，
//               需要时用 storeByproducts = true 并入（见 BYPRODUCTS）
//   matureAge   成熟所需的 age 属性值
//   soil        必须长在什么方块上
//   ageProperty 可选，成熟度用的方块属性名（默认 "age"；部分模组用 "growth" 等）
//
// 注意：seed 不在 products 里 = 种子≠收获物（超出保留量的种子进垃圾桶）；
// seed 在 products 里 = 种子就是收获物（超出保留量的数量存箱）。
const DEFAULT_CROPS = [
  {
    name: 'wheat',
    block: 'wheat',
    seed: 'wheat_seeds',
    products: ['wheat'],
    matureAge: 7,
    soil: 'farmland'
  },
  {
    name: 'carrots',
    block: 'carrots',
    seed: 'carrot',
    products: ['carrot'],
    matureAge: 7,
    soil: 'farmland'
  },
  {
    name: 'potatoes',
    block: 'potatoes',
    seed: 'potato',
    products: ['potato'], // 毒马铃薯是副产物：storeByproducts=true 时由 applyByproducts 并入
    matureAge: 7,
    soil: 'farmland'
  },
  {
    name: 'beetroots',
    block: 'beetroots',
    seed: 'beetroot_seeds',
    products: ['beetroot'],
    matureAge: 3,
    soil: 'farmland'
  },
  {
    name: 'nether_wart',
    block: 'nether_wart',
    seed: 'nether_wart',
    products: ['nether_wart'],
    matureAge: 3,
    soil: 'soul_sand'
  }
]

/**
 * 把配置里的作物表编译成查询用的注册表。
 * 作物/种子/产物/土壤全部来自这里，模块其它地方不再出现硬编码的作物名。
 *
 * @param {Array<object>} definitions 配置里的 crops 数组
 * @returns {{
 *   definitions:Map<string,object>,
 *   names:string[],
 *   byBlock:Map<string,string>,
 *   seedToCrop:Map<string,string>,
 *   productToCrop:Map<string,string>,
 *   soilBlocks:Set<string>
 * }}
 */
function buildCropRegistry (definitions) {
  const byName = new Map()
  const byBlock = new Map()
  const seedToCrop = new Map()
  const productToCrop = new Map()
  const soilBlocks = new Set()

  for (const raw of definitions || []) {
    if (!raw || typeof raw !== 'object') continue
    const info = {
      name: raw.name,
      block: raw.block,
      seed: raw.seed,
      products: Array.isArray(raw.products) ? raw.products.slice() : [],
      matureAge: Number(raw.matureAge),
      soil: raw.soil,
      ageProperty: typeof raw.ageProperty === 'string' && raw.ageProperty ? raw.ageProperty : 'age'
    }
    byName.set(info.name, info)
    if (!byBlock.has(info.block)) byBlock.set(info.block, info.name)
    if (!seedToCrop.has(info.seed)) seedToCrop.set(info.seed, info.name)
    for (const product of info.products) {
      if (!productToCrop.has(product)) productToCrop.set(product, info.name)
    }
    soilBlocks.add(info.soil)
  }

  return {
    definitions: byName,
    names: [...byName.keys()],
    byBlock,
    seedToCrop,
    productToCrop,
    soilBlocks
  }
}

// 可选的“副产物”：默认不当成收获物（多余的小麦/甜菜种子按原有规则丢垃圾箱，
// 毒马铃薯不存箱、也不进白名单，交给 inventoryCleanup 清掉）。
// farm/config.toml 里 storeByproducts = true 时，把它们并入对应作物的 products：
//   * 收获时存进收获箱（分类机可以接）；
//   * 自动加入背包白名单，避免被 inventoryCleanup 当垃圾倒掉。
const BYPRODUCTS = [
  { item: 'wheat_seeds', crop: 'wheat' },
  { item: 'beetroot_seeds', crop: 'beetroots' },
  { item: 'poisonous_potato', crop: 'potatoes' }
]

/**
 * 按 storeByproducts 生成实际生效的作物表（不改动传入的配置对象）。
 * 只处理 BYPRODUCTS 里列出的物品，且对应作物必须存在。
 * @param {Array<object>} crops 配置里（或默认）的作物表
 * @param {boolean} store true=并入 products；false=从 products 移除
 */
function applyByproducts (crops, store) {
  const list = (Array.isArray(crops) ? crops : []).map((crop) => ({
    ...crop,
    products: Array.isArray(crop.products) ? crop.products.slice() : []
  }))
  for (const { item, crop } of BYPRODUCTS) {
    const definition = list.find((entry) => entry && entry.name === crop)
    if (!definition) continue
    const index = definition.products.indexOf(item)
    if (store && index === -1) definition.products.push(item)
    if (!store && index !== -1) definition.products.splice(index, 1)
  }
  return list
}

const DEFAULT_CROP_REGISTRY = buildCropRegistry(DEFAULT_CROPS)
const DEFAULT_SOIL_BLOCKS = DEFAULT_CROP_REGISTRY.soilBlocks
const DEFAULT_CROP_BLOCKS = new Set(DEFAULT_CROP_REGISTRY.byBlock.keys())

const CHEST_BLOCKS = new Set(DEFAULT_CHEST_TYPES)
const AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air'])
// 农田里常见的水沟/水源：这些格子被占用不代表“田里种了别的东西”。
const LIQUID_BLOCKS = new Set(['water', 'flowing_water', 'lava', 'flowing_lava', 'bubble_column'])
// 会造成伤害的方块：站位绝不能选在它们上面（仙人掌/岩浆块/营火…… boundingBox 都是 block，
// 光看“脚下是实心方块”会把它们当成好站位）。
const HAZARD_BLOCK_NAMES = new Set(HAZARD_BLOCKS)
// 看着是实心、但 pathfinder 站不上去的方块（栅栏/墙/铁栏杆/玻璃板/锁链/灯笼等）。
const NON_STANDABLE_SOLID = /(_fence|_fence_gate|_wall|_pane|_bars|_chain|_lantern)$/
const TOOL_NAME_PATTERN = /(_pickaxe|_axe|_shovel|_hoe|_sword|_rod)$/
const SPECIAL_TOOLS = new Set(['shears', 'flint_and_steel', 'brush'])

function isCoordinate (axis, value) {
  if (!Number.isInteger(value)) return false
  // 只有 y 受世界高度限制；x/z 是水平坐标，基地可能在几万格外。
  if (axis === 'y') return value >= MIN_WORLD_Y && value <= MAX_WORLD_Y
  return value >= -MAX_HORIZONTAL_COORDINATE && value <= MAX_HORIZONTAL_COORDINATE
}

function coordinateRangeText (axis) {
  return axis === 'y' ? `${MIN_WORLD_Y}..${MAX_WORLD_Y}` : `${-MAX_HORIZONTAL_COORDINATE}..${MAX_HORIZONTAL_COORDINATE}`
}

function positionKey (position) {
  return `${position.x},${position.y},${position.z}`
}

function isAirName (name) {
  return AIR_BLOCKS.has(name)
}

function isSolidBlock (block) {
  return Boolean(block && block.boundingBox === 'block')
}

/**
 * 脚/头所在的格子能不能占（可以站进去）。
 * 空气当然可以；草、蕨、雪层、藤这类“可穿过”的方块也可以（田埂长草很常见）。
 * 但作物方块必须排除：它 bbox 也是 empty，站进去会把它撞碎。
 * 液体/危险方块也排除。
 */
function isPassableBlock (block, cropBlocks) {
  if (!block || typeof block.name !== 'string') return false
  if (block.boundingBox !== 'empty') return false
  if (LIQUID_BLOCKS.has(block.name)) return false
  if (HAZARD_BLOCK_NAMES.has(block.name)) return false
  if (cropBlocks && cropBlocks.has(block.name)) return false
  return true
}

/**
 * 脚下这一格适不适合当落脚点（站上去不掉血、不踩坏耕地）。
 * @param {object} block 脚下方块
 * @param {Set<string>} [soilBlocks] 作物土壤（耕地/灵魂沙等），踩上去会挡补种/踩坏
 * @param {Set<string>} [cropBlocks] 作物方块（理论上不会是脚下格，防御性排除）
 */
function isStandableBase (block, soilBlocks, cropBlocks) {
  if (!isSolidBlock(block)) return false
  if (typeof block.name !== 'string') return false
  if (HAZARD_BLOCK_NAMES.has(block.name)) return false
  if (NON_STANDABLE_SOLID.test(block.name)) return false
  if (soilBlocks && soilBlocks.has(block.name)) return false
  if (cropBlocks && cropBlocks.has(block.name)) return false
  return true
}

function isSeedItem (registry, name) {
  return Boolean(registry && registry.seedToCrop.has(name))
}

function isProductItem (registry, name) {
  return Boolean(registry && registry.productToCrop.has(name))
}

function isToolItem (name) {
  if (!name) return false
  return TOOL_NAME_PATTERN.test(name) || SPECIAL_TOOLS.has(name)
}

/** 归一化农田配置：from/to 顺序无所谓，统一成 min/max。 */
function normalizeFarm (farm) {
  const from = {
    x: Math.min(farm.from.x, farm.to.x),
    y: Math.min(farm.from.y, farm.to.y),
    z: Math.min(farm.from.z, farm.to.z)
  }
  const to = {
    x: Math.max(farm.from.x, farm.to.x),
    y: Math.max(farm.from.y, farm.to.y),
    z: Math.max(farm.from.z, farm.to.z)
  }
  return {
    name: typeof farm.name === 'string' ? farm.name.trim() : '',
    crop: typeof farm.crop === 'string' && farm.crop ? farm.crop : null,
    from,
    to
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

function farmVolume (farm) {
  return (farm.to.x - farm.from.x + 1) * (farm.to.y - farm.from.y + 1) * (farm.to.z - farm.from.z + 1)
}

/** 日志里用的农田名字：优先 name，否则用区域范围。 */
function farmLabel (farm) {
  if (farm.name) return farm.name
  return `${farm.from.x},${farm.from.y},${farm.from.z}..${farm.to.x},${farm.to.y},${farm.to.z}`
}

function regionsOverlap (a, b) {
  return a.from.x <= b.to.x && b.from.x <= a.to.x &&
    a.from.y <= b.to.y && b.from.y <= a.to.y &&
    a.from.z <= b.to.z && b.from.z <= a.to.z
}

/**
 * 读方块的成熟度属性。
 * mineflayer 的 Block.getProperties() 返回值是字符串；老版本没有该方法时退回 metadata。
 * @param {object} block 方块
 * @param {string} [property="age"] 属性名（作物定义里的 ageProperty）
 * @returns {number|null}
 */
function cropAge (block, property = 'age') {
  if (!block) return null
  try {
    if (typeof block.getProperties === 'function') {
      const properties = block.getProperties()
      if (properties && properties[property] != null) {
        const value = Number(properties[property])
        if (Number.isFinite(value)) return value
      }
    }
  } catch { /* 有些测试桩没有状态表 */ }
  // metadata 只在“没有状态表”的老版本上可信：1.13+ 的 metadata 是打包状态索引，
  // 多属性方块（如可可 age+facing）用它会把 11 误当成 age=11 → 误判成熟。
  if (typeof block.getProperties === 'function') return null
  if (property === 'age' && Number.isFinite(block.metadata)) return block.metadata
  return null
}

/**
 * 作物方块是否成熟。
 * @param {object} registry buildCropRegistry 的结果
 * @param {object} block 方块
 * @param {string} [crop] 作物名；省略时按方块名推断
 */
function isMatureCrop (registry, block, crop) {
  if (!block || !registry) return false
  const type = crop || registry.byBlock.get(block.name)
  const info = registry.definitions.get(type)
  if (!info) return false
  const age = cropAge(block, info.ageProperty)
  return age != null && age >= info.matureAge
}

/**
 * 判定一格（作物所在的那一格）的状态。纯函数（只依赖 bot.blockAt）。
 *
 *   mature     成熟作物，可以收获
 *   growing    未成熟作物，等下轮
 *   empty      空地：上面是空气、下面是可种植的土壤
 *   obstructed 上面被其他方块占着（水/石头/没配置的作物等），不是可种植格
 *   not-plot   底下不是作物表里的土壤（耕地/灵魂沙/模组土壤）
 *   unloaded   区块没加载
 *
 * @param {object} registry buildCropRegistry 的结果
 * @returns {{status:string, crop?:string, block?:object, soil?:object, position:Vec3}}
 */
function classifyPlot (bot, registry, position) {
  const block = bot.blockAt(position)
  if (!block) return { status: 'unloaded', position }

  const crop = registry.byBlock.get(block.name)
  if (crop) {
    const info = registry.definitions.get(crop)
    const age = cropAge(block, info.ageProperty)
    if (age == null) {
      // 属性名写错/模组换了属性名时会读不出成熟度。按“生长中”处理（不会误收），
      // 但要标记出来，让上层能给出一条可排查的告警。
      return { status: 'growing', crop, block, position, ageUnknown: true }
    }
    return { status: age >= info.matureAge ? 'mature' : 'growing', crop, block, position }
  }

  if (!isAirName(block.name)) return { status: 'obstructed', block, position }

  const soil = bot.blockAt(position.offset(0, -1, 0))
  if (!soil) return { status: 'unloaded', position }
  if (!registry.soilBlocks.has(soil.name)) return { status: 'not-plot', soil, position }
  return { status: 'empty', soil, block, position }
}

/** 被占用的格子是不是“水/岩浆”这类正常农田设施（不算种了别的东西）。 */
function isLiquidBlock (block) {
  return Boolean(block && block.name && LIQUID_BLOCKS.has(block.name))
}

/**
 * 扫描一块农田。
 * @returns {{
 *   farm:object,
 *   plots:Array<object>,
 *   counts:{mature:number,growing:number,empty:number,obstructed:number,blocked:number,notPlot:number,unloaded:number},
 *   observedCrops:Set<string>
 * }}
 */
function scanFarm (bot, registry, farm) {
  const plots = []
  const counts = { mature: 0, growing: 0, empty: 0, obstructed: 0, blocked: 0, notPlot: 0, unloaded: 0, ageUnknown: 0 }
  const observedCrops = new Set()
  const ageUnknownCrops = new Set()
  // 被占用的格子记几个样例，告警里能直接看出“田里到底是什么东西”。
  const blockedSamples = []
  const maxSamples = 3

  for (let x = farm.from.x; x <= farm.to.x; x++) {
    for (let y = farm.from.y; y <= farm.to.y; y++) {
      for (let z = farm.from.z; z <= farm.to.z; z++) {
        const state = classifyPlot(bot, registry, new Vec3(x, y, z))
        if (state.status === 'not-plot') { counts.notPlot++; continue }
        if (state.status === 'unloaded') { counts.unloaded++; continue }
        if (state.status === 'obstructed') {
          counts.obstructed++
          // 水沟之类不算“田里种了别的东西”，只有实打实的方块/作物才影响补种判断。
          if (!isLiquidBlock(state.block)) {
            counts.blocked++
            if (blockedSamples.length < maxSamples) {
              blockedSamples.push({ name: state.block.name, position: state.position })
            }
          }
          continue
        }
        if (state.status === 'empty') {
          counts.empty++
          plots.push(state)
          continue
        }
        counts[state.status]++
        if (state.crop) observedCrops.add(state.crop)
        if (state.ageUnknown) {
          counts.ageUnknown++
          if (state.crop) ageUnknownCrops.add(state.crop)
        }
        plots.push(state)
      }
    }
  }

  return { farm, plots, counts, observedCrops, ageUnknownCrops, blockedSamples }
}

/**
 * 决定这块田的空地要不要补种、补种什么。
 *
 * 规则（用户约定）：
 *   * 空地优先用农田配置的 crop（推荐作物）；
 *   * 如果田里其他位置种的都**不是**这个推荐作物，说明这块田实际种的是别的东西，
 *     不要擅自改种，只推送告警；
 *   * 田里看不到作物，但有“被其他作物/方块占着的格子”时同样不补种：
 *     那些格子可能是没配置的作物或别人的东西；水/岩浆（水沟）不算；
 *   * 田里彻底空着（人工刚收完/刚开垦）时，按推荐作物补种；
 *   * 没配置 crop 或关闭 fillEmpty 时不动空地。
 *
 * @param {object} farm 归一化后的农田
 * @param {Set<string>} observedCrops 田里识别到的作物
 * @param {{fillEmpty?:boolean, obstructed?:number, unloaded?:number,
 *          registry?:object, previousCrops?:Iterable<string>}} [options]
 *   obstructed 传 scan.counts.blocked（非液体的占用格数）；unloaded 传未加载格数；
 *   registry 用来确认 crop 在作物表里；previousCrops 是这块田上一次看到的作物
 * @returns {{crop:string|null, reason:string|null, observed:string[], previous:string[],
 *            obstructed:number, unloaded:number}}
 *
 * reason 取值：
 *   disabled       fillEmpty=false
 *   no-crop        农田没配 crop
 *   unknown-crop   crop 不在作物表里
 *   crop-mismatch  田里种的是别的作物（含“上次看到的是别的作物”）
 *   blocked        田里没有作物，但有其他方块/没配置的植物占着
 *   partial-load   田里没看到作物，且区块没加载全（可能是没看到，不代表真的空）
 */
function planEmptyFill (farm, observedCrops, options = {}) {
  const observed = observedCrops ? [...observedCrops] : []
  const previous = options.previousCrops ? [...options.previousCrops] : []
  const obstructed = Math.max(0, Number(options.obstructed) || 0)
  const unloaded = Math.max(0, Number(options.unloaded) || 0)
  const base = { crop: null, reason: null, observed, previous, obstructed, unloaded }
  if (options.fillEmpty === false) return { ...base, reason: 'disabled' }
  const crop = farm && farm.crop
  if (!crop) return { ...base, reason: 'no-crop' }
  const registry = options.registry
  if (registry && !registry.definitions.has(crop)) return { ...base, reason: 'unknown-crop' }

  // 有实际观测：田里必须种着推荐作物才补种。
  if (observed.length > 0) {
    if (!observed.includes(crop)) return { ...base, reason: 'crop-mismatch' }
    return { ...base, crop }
  }

  // 这次一格作物都没看到：用“上次看到的作物”兜底，避免把别的田收空后
  // 下一轮按推荐作物整片改种（用户要求：推荐作物只是次优先级）。
  const seenBefore = previous.length > 0
  if (seenBefore && !previous.includes(crop)) return { ...base, reason: 'crop-mismatch' }
  if (seenBefore) return { ...base, crop }

  // 从来没有见过任何作物：有别的方块就不填（避免把别人种的东西盖掉）。
  if (obstructed > 0) return { ...base, reason: 'blocked' }
  // 区块没加载全时不敢下结论：没看到 ≠ 真的空。
  if (unloaded > 0) return { ...base, reason: 'partial-load' }
  return { ...base, crop }
}

/** 把若干物品堆里指定数量的物品摊成 [{item, count}]。 */
function takeEntries (stacks, count) {
  const entries = []
  let remaining = Math.max(0, Number(count) || 0)
  for (const item of stacks) {
    if (remaining <= 0) break
    const available = Number(item.count) || 0
    const take = Math.min(remaining, available)
    if (take <= 0) continue
    entries.push({ item, count: take })
    remaining -= take
  }
  return entries
}

/**
 * 规划背包里所有作物类物品的去向。只处理作物表里出现过的种子/收获物。
 *
 *   deposit      存入箱子：收获物。种子兼收获物（胡萝卜/马铃薯/地狱疣等）保留
 *                keepSeedCount 个再存。
 *   surplusSeeds 丢垃圾桶：只有“种子≠收获物”（小麦种子/甜菜种子等）才有多余种子，
 *                保留 keepSeedCount 个够补种，其余丢弃。
 *
 * 保留量按“每种种子总数量”算，不按单个物品堆算，否则 64+10 个种子会每堆各留一份。
 * 作物表里没有的物品一律不动（既不存也不丢），交给别的模块/背包清理处理。
 *
 * @param {Array<object>} items 背包物品（mineflayer Item）
 * @param {object} registry buildCropRegistry 的结果
 * @param {number} keepSeedCount 每种种子保留的数量（默认 keepSeedStacks * 64）
 * @param {Map<string,number>} [extraReserve] 额外保留：还有多少格待补种，避免把
 *        本轮还没补上的种子提前丢掉/存掉。为避免无限累积，额外保留量最多再放宽
 *        一个 keepSeedCount（即最多 2 组/作物）。
 * @returns {{deposit:Array<{item:object,count:number}>, surplusSeeds:Array<{item:object,count:number}>}}
 */
function planInventoryDisposition (items, registry, keepSeedCount, extraReserve) {
  const stacksByName = new Map()
  for (const item of items || []) {
    if (!item || !item.name) continue
    const list = stacksByName.get(item.name) || []
    list.push(item)
    stacksByName.set(item.name, list)
  }

  const keep = Math.max(0, Number(keepSeedCount) || 0)
  const extraOf = (crop) => {
    if (!extraReserve || !crop) return 0
    const value = extraReserve instanceof Map ? extraReserve.get(crop) : extraReserve[crop]
    return Math.max(0, Number(value) || 0)
  }
  const deposit = []
  const surplusSeeds = []

  for (const [name, stacks] of stacksByName) {
    const total = stacks.reduce((sum, item) => sum + (Number(item.count) || 0), 0)
    if (total <= 0) continue

    const seedCrop = registry.seedToCrop.get(name) || null
    const productCrop = registry.productToCrop.get(name) || null
    if (!seedCrop && !productCrop) continue

    // 种子每种都留够 keep 个（默认一组），再加上“本轮还没补上的格数”，
    // 避免因为中途超时/够不到把下一步要用的种子提前丢掉。
    const reserved = seedCrop ? keep + Math.min(extraOf(seedCrop), keep) : 0

    // 收获物：种子兼收获物时先扣掉要留着的种子数量，其余进收获箱。
    if (productCrop) {
      const amount = Math.max(0, total - reserved)
      deposit.push(...takeEntries(stacks, amount))
    }

    // 多余种子：只有“种子≠收获物”时才有“多余”这个概念（种子不是产物，留着没用）。
    if (seedCrop && !registry.definitions.get(seedCrop).products.includes(name)) {
      const amount = Math.max(0, total - reserved)
      surplusSeeds.push(...takeEntries(stacks, amount))
    }
  }

  return { deposit, surplusSeeds }
}

/** 农田模块需要长期留在背包里的物品：各作物的种子和收获物。 */
function whitelistedItems (registry) {
  const names = new Set()
  if (!registry) return []
  for (const info of registry.definitions.values()) {
    names.add(info.seed)
    for (const product of info.products) names.add(product)
  }
  return [...names]
}

/** 把种植模块的白名单注册到连接级 whitelist（没有该服务时静默跳过）。 */
function registerWhitelist (whitelist, registry) {
  if (!whitelist || typeof whitelist.register !== 'function') return
  whitelist.register('farm', {
    description: '种植模块：作物表里各作物的种子与收获物',
    items: () => whitelistedItems(registry)
  })
}

function hasEmptySlot (bot) {
  if (!bot || !bot.inventory) return false
  if (typeof bot.inventory.emptySlotCount === 'function' && bot.inventory.emptySlotCount() > 0) return true
  for (let i = 0; i < 9; i++) {
    if (!bot.inventory.slots[36 + i]) return true
  }
  return false
}

/** 背包里指定作物的种子（第一堆）。 */
function findSeedItem (bot, registry, crop) {
  const info = registry.definitions.get(crop)
  if (!info || !bot || !bot.inventory || typeof bot.inventory.items !== 'function') return null
  return bot.inventory.items().find((item) => item.name === info.seed) || null
}

/**
 * 从目标格周围找“可以站的格子”：脚下必须是实心方块，脚和头都是空气，
 * 并且站在这里眼睛能落在可达距离内。
 *
 * 可站条件（宁可少给候选，也不要给出危险的站位）：
 *   * 脚、头两格可穿过（空气/草/雪层/藤等），且不是作物（站进去会把作物撞碎）；
 *   * 脚下是 pathfinder 真能站的实心方块，且不是耕地/灵魂沙（会挡补种、跳落会踩坏）；
 *   * 脚下不是仙人掌/岩浆块/营火等伤害方块，也不是栅栏/墙/铁栏杆这类站不上去的方块。
 *
 * @param {object} [options]
 * @param {number} [options.reach] 眼睛到目标的距离上限
 * @param {number} [options.radius] 搜索半径
 * @param {Set<string>} [options.exclude] 需要排除的格子（positionKey）
 * @param {boolean} [options.avoidSoil] 是否排除站在作物土壤上的格子（默认 true）
 * @param {Set<string>} [options.soilBlocks] 作物土壤方块集合（默认原版耕地/灵魂沙）
 * @param {Set<string>} [options.cropBlocks] 作物方块集合（默认原版五种作物）
 * @returns {Vec3[]} 候选站位（按离机器人由近到远排序）
 */
function findApproachPositions (bot, center, options = {}) {
  const reach = Number(options.reach) || DEFAULT_REACH
  const radius = Number(options.radius) || 3
  const exclude = options.exclude instanceof Set ? options.exclude : null
  const avoidSoil = options.avoidSoil !== false
  const soilBlocks = options.soilBlocks instanceof Set ? options.soilBlocks : DEFAULT_SOIL_BLOCKS
  const cropBlocks = options.cropBlocks instanceof Set ? options.cropBlocks : DEFAULT_CROP_BLOCKS
  const target = new Vec3(center.x + 0.5, center.y + 0.5, center.z + 0.5)
  const found = []

  for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue
        const feet = center.offset(dx, dy, dz)
        if (exclude && exclude.has(positionKey(feet))) continue
        const eye = new Vec3(feet.x + 0.5, feet.y + EYE_HEIGHT, feet.z + 0.5)
        if (eye.distanceTo(target) > reach) continue
        const at = bot.blockAt(feet)
        const head = bot.blockAt(feet.offset(0, 1, 0))
        const below = bot.blockAt(feet.offset(0, -1, 0))
        if (!at || !head || !below) continue
        if (!isPassableBlock(at, cropBlocks) || !isPassableBlock(head, cropBlocks)) continue
        if (!isStandableBase(below, avoidSoil ? soilBlocks : null, cropBlocks)) continue
        found.push(feet)
      }
    }
  }

  const botPosition = bot.entity && bot.entity.position
  if (botPosition) {
    found.sort((a, b) => botPosition.distanceTo(a) - botPosition.distanceTo(b))
  }
  return found
}

/** 一批坐标的包围盒中心 + 半径（用于一次性扫描掉落物）。 */
function boundingArea (positions, extraRadius = 0) {
  if (!Array.isArray(positions) || positions.length === 0) return null
  let minX = Infinity; let maxX = -Infinity
  let minY = Infinity; let maxY = -Infinity
  let minZ = Infinity; let maxZ = -Infinity
  for (const position of positions) {
    minX = Math.min(minX, position.x); maxX = Math.max(maxX, position.x)
    minY = Math.min(minY, position.y); maxY = Math.max(maxY, position.y)
    minZ = Math.min(minZ, position.z); maxZ = Math.max(maxZ, position.z)
  }
  const center = new Vec3((minX + maxX) / 2 + 0.5, (minY + maxY) / 2 + 0.5, (minZ + maxZ) / 2 + 0.5)
  let maxDistance = 0
  for (const position of positions) {
    maxDistance = Math.max(maxDistance, Math.hypot(
      position.x + 0.5 - center.x,
      position.y + 0.5 - center.y,
      position.z + 0.5 - center.z
    ))
  }
  return { center, radius: maxDistance + Math.max(0, Number(extraRadius) || 0) }
}

function validateCrops (crops, problems) {
  if (!Array.isArray(crops) || crops.length === 0) {
    problems.push('crops 至少配置一种作物（默认配置应已补齐原版五种）')
    return
  }
  if (crops.length > MAX_CROPS) {
    problems.push(`crops 最多 ${MAX_CROPS} 种，收到 ${crops.length}`)
  }

  const names = new Set()
  const blocks = new Set()
  const seeds = new Set()
  crops.forEach((crop, index) => {
    const label = `crops[${index}]`
    if (!crop || typeof crop !== 'object' || Array.isArray(crop)) {
      problems.push(`${label} 必须是含 name/block/seed/products/matureAge/soil 的表`)
      return
    }
    if (typeof crop.name !== 'string' || !crop.name.trim()) {
      problems.push(`${label}.name 必须是非空字符串`)
    } else if (names.has(crop.name)) {
      problems.push(`${label}.name 重复：${crop.name}`)
    } else {
      names.add(crop.name)
    }
    if (typeof crop.block !== 'string' || !crop.block) {
      problems.push(`${label}.block 必须是非空方块名`)
    } else if (blocks.has(crop.block)) {
      problems.push(`${label}.block 重复：${crop.block}（一种方块只能对应一种作物）`)
    } else {
      blocks.add(crop.block)
    }
    if (typeof crop.seed !== 'string' || !crop.seed) {
      problems.push(`${label}.seed 必须是非空物品名`)
    } else if (seeds.has(crop.seed)) {
      problems.push(`${label}.seed 重复：${crop.seed}（一种种子只能对应一种作物）`)
    } else {
      seeds.add(crop.seed)
    }
    if (!Array.isArray(crop.products) || crop.products.length === 0) {
      problems.push(`${label}.products 必须是非空物品名数组`)
    } else {
      for (const product of crop.products) {
        if (typeof product !== 'string' || !product) problems.push(`${label}.products 里有非法物品名：${JSON.stringify(product)}`)
      }
    }
    if (!Number.isInteger(crop.matureAge) || crop.matureAge < 0 || crop.matureAge > 31) {
      problems.push(`${label}.matureAge 必须是 0..31 的整数`)
    }
    if (typeof crop.soil !== 'string' || !crop.soil) {
      problems.push(`${label}.soil 必须是非空方块名（例如 farmland / soul_sand）`)
    }
    if (crop.ageProperty != null && (typeof crop.ageProperty !== 'string' || !crop.ageProperty)) {
      problems.push(`${label}.ageProperty 必须是非空字符串（成熟度方块属性名）`)
    }
  })

  // 同一个物品既是 A 的种子又是 B 的收获物时，保留/存箱/丢弃会算不清，
  // 所以只允许“种子出现在自己作物的收获物里”（例如胡萝卜）。
  const valid = crops.filter((crop) => crop && typeof crop.name === 'string' &&
    typeof crop.seed === 'string' && Array.isArray(crop.products))
  for (const crop of valid) {
    for (const other of valid) {
      if (other.name === crop.name) continue
      if (other.products.includes(crop.seed)) {
        problems.push(`crops 里 ${crop.seed} 既是 ${crop.name} 的种子，又是 ${other.name} 的收获物；` +
          '同一个物品不能同时承担两种角色，请调整 seed/products')
      }
    }
  }
}

/**
 * 补种失败后是否值得本轮回退重试一次。
 * 只重试“瞬时可恢复”的原因：服务端没确认（放置被拒/回复丢失）、放置位被临时占用、
 * 站位被挡、区块瞬时未加载。像“没种子 / 土壤不对 / 够不到（已加冷却）/ 被别的模块占锁”
 * 重试也不会有不同结果，直接留给下一轮。
 * @param {string} reason plantPlot 返回的失败原因
 * @returns {boolean}
 */
function shouldRetryPlant (reason) {
  const text = String(reason || '')
  if (!text) return false
  if (text === 'no-seed' || text === 'unreachable' || text === 'movement-unavailable') return false
  if (text === 'unknown-crop' || text === 'invalid-soil' || text === 'lock-busy') return false
  if (text === 'already-planted') return false
  if (text.startsWith('soil-mismatch')) return false
  return true
}

function validate (feature) {
  const problems = []
  const farms = feature.farms
  const chests = feature.chests

  validateCrops(feature.crops, problems)
  const configuredCrops = new Set(
    Array.isArray(feature.crops)
      ? feature.crops.filter((crop) => crop && typeof crop.name === 'string').map((crop) => crop.name)
      : []
  )

  if (!Array.isArray(farms) || farms.length === 0) {
    problems.push('farms 至少配置一块农田（作物所在层的 from/to）')
  } else if (farms.length > MAX_FARMS) {
    problems.push(`farms 最多 ${MAX_FARMS} 块，收到 ${farms.length}`)
  }

  const normalized = []
  if (Array.isArray(farms)) {
    farms.forEach((farm, index) => {
      if (!farm || typeof farm !== 'object' || Array.isArray(farm)) {
        problems.push(`farms[${index}] 必须是含 from/to 的表`)
        return
      }
      let ok = true
      for (const edge of ['from', 'to']) {
        const point = farm[edge]
        if (!point || typeof point !== 'object' || Array.isArray(point)) {
          problems.push(`farms[${index}].${edge} 必须是 { x, y, z } 表`)
          ok = false
          continue
        }
        for (const axis of ['x', 'y', 'z']) {
          if (!isCoordinate(axis, point[axis])) {
            problems.push(`farms[${index}].${edge}.${axis} 必须是 ${coordinateRangeText(axis)} 的整数，收到 ${JSON.stringify(point[axis])}`)
            ok = false
          }
        }
      }
      if (farm.name != null && typeof farm.name !== 'string') {
        problems.push(`farms[${index}].name 必须是字符串`)
      }
      if (farm.crop != null) {
        if (typeof farm.crop !== 'string' || !configuredCrops.has(farm.crop)) {
          problems.push(`farms[${index}].crop 必须是 crops 里配置的作物名（${[...configuredCrops].join(', ')}），` +
            `收到 ${JSON.stringify(farm.crop)}`)
        }
      }
      if (!ok) return

      const axisNames = ['x', 'y', 'z']
      for (const axis of axisNames) {
        if (farm.from[axis] > farm.to[axis]) {
          problems.push(`farms[${index}] 的 from.${axis} 不能大于 to.${axis}`)
          ok = false
        }
      }
      if (!ok) return

      const farm2 = normalizeFarm(farm)
      const volume = farmVolume(farm2)
      if (volume > MAX_REGION_VOLUME) {
        problems.push(`farms[${index}] 区域有 ${volume} 格，超过上限 ${MAX_REGION_VOLUME}；` +
          '请只框住作物所在的那一层（y 范围尽量小）')
        return
      }
      normalized.push({ index, farm: farm2 })
    })

    for (let i = 0; i < normalized.length; i++) {
      for (let j = i + 1; j < normalized.length; j++) {
        if (regionsOverlap(normalized[i].farm, normalized[j].farm)) {
          problems.push(`farms[${normalized[i].index}] 与 farms[${normalized[j].index}] 区域重叠；` +
            '同一格会被两块田重复处理，请拆开')
        }
      }
    }
  }

  if (!Array.isArray(chests) || chests.length === 0) {
    problems.push('chests 至少配置一个容器点位')
  } else if (chests.length > MAX_CHESTS) {
    problems.push(`chests 最多 ${MAX_CHESTS} 个，收到 ${chests.length}`)
  } else {
    const keys = new Set()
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
      if (keys.has(key)) problems.push(`chests 点位重复：${key}`)
      keys.add(key)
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

  if (!(Number.isFinite(feature.intervalMs) && feature.intervalMs >= MIN_INTERVAL_MS)) {
    problems.push(`intervalMs 必须 >= ${MIN_INTERVAL_MS}（至少 1 分钟）`)
  }
  if (!(Number.isFinite(feature.maxCycleMs) && feature.maxCycleMs >= MIN_CYCLE_MS)) {
    problems.push(`maxCycleMs 必须 >= ${MIN_CYCLE_MS}（至少 10 秒）`)
  }
  if (!(Number.isFinite(feature.pathTimeoutMs) && feature.pathTimeoutMs > 0)) {
    problems.push('pathTimeoutMs 必须大于 0')
  }
  if (!(Number.isFinite(feature.actionTimeoutMs) && feature.actionTimeoutMs > 0)) {
    problems.push('actionTimeoutMs 必须大于 0')
  }
  if (!Number.isInteger(feature.keepSeedStacks) || feature.keepSeedStacks < 0 || feature.keepSeedStacks > 36) {
    problems.push('keepSeedStacks 必须是 0..36 的整数（背包 36 格；1 = 留一组 64 个）')
  } else if (feature.keepSeedStacks > 0 && Array.isArray(feature.crops)) {
    // 每种种子各占一组格子，作物种类 × 组数不能超过背包格子数。
    const seedSlots = feature.crops.length * feature.keepSeedStacks
    if (seedSlots > 36) {
      problems.push(`crops 数量 × keepSeedStacks = ${seedSlots} 组，超过背包 36 格；` +
        '种子会占满背包，请减少作物种类或 keepSeedStacks')
    }
  }
  if (typeof feature.collectDrops !== 'boolean') problems.push('collectDrops 必须是 true/false')
  if (typeof feature.avoidCrops !== 'boolean') problems.push('avoidCrops 必须是 true/false')
  if (typeof feature.fillEmpty !== 'boolean') problems.push('fillEmpty 必须是 true/false')
  if (typeof feature.dryRun !== 'boolean') problems.push('dryRun 必须是 true/false')
  if (typeof feature.storeByproducts !== 'boolean') problems.push('storeByproducts 必须是 true/false')
  if (!Number.isInteger(feature.maxPlotsPerCycle) || feature.maxPlotsPerCycle < 0) {
    problems.push('maxPlotsPerCycle 必须是 >= 0 的整数（0 表示不限制）')
  }
  if (!(Number.isFinite(feature.dropRadius) && feature.dropRadius > 0 && feature.dropRadius <= 32)) {
    problems.push('dropRadius 必须是 1..32 的数字')
  }
  if (!(Number.isFinite(feature.dropWaitMs) && feature.dropWaitMs >= 0 && feature.dropWaitMs <= 20000)) {
    problems.push('dropWaitMs 必须是 0..20000 的数字')
  }
  if (Array.isArray(feature.chestTypes)) {
    if (feature.chestTypes.length === 0) {
      problems.push('chestTypes 必须是非空数组（想用默认容器请填 null）')
    }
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

function create ({ bot, logger, featureConfig, control, movement, tasks, config, whitelist }) {
  const feature = featureConfig
  // 任务队列由 taskQueue 模块通过共享服务提供；没启用时会退回“自己定时跑一轮”。
  const queue = control && control.services && control.services.queue
    ? control.services.queue
    : null
  const TASK_KEY = 'farm'
  // 作物表来自配置（默认原版五种）；模块内部一切作物/种子/产物/土壤判断都走注册表。
  // 副产物是否算收获物由 storeByproducts 决定（默认 false）：
  // true 时小麦种子/甜菜种子/毒马铃薯会存进收获箱并加入白名单。
  const baseCrops = Array.isArray(feature.crops) && feature.crops.length ? feature.crops : DEFAULT_CROPS
  const registry = buildCropRegistry(applyByproducts(baseCrops, feature.storeByproducts === true))
  // 每种种子在背包里保留多少（默认一组 64 个），保证随时有种子补种。
  const keepSeedCount = Math.max(0, Number(feature.keepSeedStacks) || 0) * SEED_STACK_SIZE
  registerWhitelist(whitelist, registry)
  const farms = (feature.farms || []).map(normalizeFarm)
  const chestPoints = (feature.chests || []).map(normalizeChest)
  const chestTypes = new Set(Array.isArray(feature.chestTypes) && feature.chestTypes.length
    ? feature.chestTypes
    : DEFAULT_CHEST_TYPES)
  const cropBlocks = new Set(registry.byBlock.keys())
  const trashFeature = config && config.features ? config.features.trash : null
  const trashPoints = trashFeature && Array.isArray(trashFeature.points) ? trashFeature.points : []

  const cooldowns = new Map()
  const lastWarnAt = new Map()
  // 每块田上一次看到的作物：田被收空后用它判断“是不是同一种田”，
  // 避免按推荐作物把别人种的另一种作物整片改掉。key 是 farms 数组下标。
  const lastObservedByFarm = new Map()
  // 自己往 movements.blocksToAvoid 里加的作物方块 id，stop() 时只移除这些。
  const avoidedIds = new Set()
  // 农田作业期间临时调高 liquidCost 前的原值（stop()/任务结束时恢复）。
  let avoidedLiquidCost = null
  // 正在脱困时不要再触发“卡住”判定，避免递归。
  let recovering = false

  let timer = null
  let stopped = false
  let started = false
  let running = false
  let cycleAbort = false
  let currentJob = null
  let cycleStart = 0
  let cycleDeadline = 0
  let respawnPending = false

  // 连续寻路超时 / 卡住的状态（每轮重置）。
  let consecutivePathTimeouts = 0
  let stuckSkip = false
  let startupLogged = false
  let movementRecoveredLogged = false

  const onDeath = () => {
    if (stopped) return
    cycleAbort = true
    respawnPending = false
    if (movement) movement.stop()
    logger.warn('种植模块：角色死亡，当前周期中止，等待重生后重新开始')
  }

  const onRespawn = () => {
    if (stopped || !control.isActive()) return
    respawnPending = true
    if (running) {
      logger.info('种植模块：角色已重生，等待当前周期收尾后 10 秒继续')
      return
    }
    logger.info('种植模块：角色已重生，10 秒后继续')
    scheduleNext(10000)
  }

  // 注册到任务队列：周期到点只入队，由队列串行执行（和砍树模块不重叠）。
  if (queue && typeof queue.register === 'function') {
    queue.register(TASK_KEY, {
      label: '种植',
      priority: PRIORITY.NORMAL,
      run: (job) => runCycle(job),
      interrupt: () => {
        cycleAbort = true
        if (movement) movement.stop()
      }
    })
  }

  function scheduleNext (delayMs) {
    if (stopped || !control.isActive()) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (queue) {
        queue.enqueue(TASK_KEY, { reason: '种植周期' })
        return
      }
      runCycle().catch((err) => {
        if (!stopped && control.isActive()) logger.error(`种植周期未捕获异常：${err.stack || err.message}`)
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

  /** 角色脚下/身边是不是农田区域（用于卡住时的诊断提示）。 */
  function isInsideFarm (position) {
    if (!position) return false
    for (const farm of farms) {
      if (position.x >= farm.from.x - 0.5 && position.x <= farm.to.x + 1.5 &&
          position.z >= farm.from.z - 0.5 && position.z <= farm.to.z + 1.5 &&
          position.y >= farm.from.y - 1.5 && position.y <= farm.to.y + 1.5) return true
    }
    return false
  }

  function isOnCooldown (position) {
    const key = positionKey(position)
    const until = cooldowns.get(key)
    if (!until) return false
    if (Date.now() >= until) {
      cooldowns.delete(key)
      return false
    }
    return true
  }

  function markUnreachable (position, reason, cooldownMs = UNREACHABLE_COOLDOWN_MS) {
    cooldowns.set(positionKey(position), Date.now() + cooldownMs)
    logger.debug(`种植模块：格子 ${formatPosition(position)} 暂时跳过（${reason}），` +
      `${Math.max(1, Math.round(cooldownMs / 60000))} 分钟内不再尝试`)
  }

  function clearCooldown (position) {
    cooldowns.delete(positionKey(position))
  }

  /**
   * 限流日志：同一种情况（同一块田/同一类问题）最多每 WARN_INTERVAL_MS 记一条，
   * level=error 的记录会走邮件告警通道（alert/config.toml 里的 minLevel）。
   */
  function warnThrottled (key, message, level = 'warn') {
    const now = Date.now()
    const last = lastWarnAt.get(key) || 0
    if (now - last < WARN_INTERVAL_MS) return
    lastWarnAt.set(key, now)
    if (level === 'error') logger.error(message)
    else logger.warn(message)
  }

  async function withLock (name, fn) {
    if (!tasks) return fn()
    // 等锁上限不要写死 15s：别的模块可能正按配置里的 actionTimeoutMs 做着长动作。
    const lockTimeoutMs = Math.max(15000, Number(feature.actionTimeoutMs) || 0)
    const release = await tasks.acquire(name, lockTimeoutMs)
    try {
      return await fn()
    } finally {
      release()
    }
  }

  /**
   * 把作物方块加进 pathfinder 的 blocksToAvoid。
   *
   * MC 里实体穿过作物方块会直接把它撞碎（而且不掉落），所以机器人绝对不能走进
   * 长着作物的格子。作物方块占的是“脚所在的那一格”，把它加进 blocksToAvoid 后
   * pathfinder 会把它当成不能站的障碍，从而绕开作物。
   *
   * 注意：耕地/灵魂沙是“脚下那一格”（floor）。pathfinder 的 getMoveForward /
   * getMoveJumpUp 只对脚、头两格查 blocksToAvoid，floor 只判断是否实心，
   * 所以把土壤加进去对寻路没有任何效果，这里不加。
   * 真正“不踩种植格”靠的是 findApproachPositions：站位候选一律排除脚下是
   * 耕地/灵魂沙的格子。寻路“途中”仍可能经过没有作物的空地，从高处落下也可能
   * 落到耕地上（原版会把耕地踩成泥土），所以农田要留与田面齐平的走道。
   */
  function applyCropAvoidance () {
    if (feature.avoidCrops === false) return
    const movements = movement && movement.movements
    if (!movements || !movements.blocksToAvoid) return
    const blockRegistry = bot.registry && bot.registry.blocksByName
    if (!blockRegistry) return
    // 只把“作物方块”当障碍：它占据的正是玩家脚所在的那一格。
    const names = []
    for (const info of registry.definitions.values()) names.push(info.block)
    for (const name of names) {
      const def = blockRegistry[name]
      if (!def) continue
      if (movements.blocksToAvoid.has(def.id)) continue
      movements.blocksToAvoid.add(def.id)
      avoidedIds.add(def.id)
    }

    // 农田常有 1 格深的水渠/水沟：pathfinder 默认把踩水当成便宜的近路，
    // 一旦为了抄近路走进水沟，两侧是作物/耕地，1 格深的水里爬不出来（卡死）。
    // 作业期间临时把液体寻路代价调高，让它宁可多走两格走道也不进水。
    if (typeof movements.liquidCost === 'number') {
      if (avoidedLiquidCost === null) avoidedLiquidCost = movements.liquidCost
      movements.liquidCost = Math.max(movements.liquidCost, 200)
    }
  }

  function clearCropAvoidance () {
    const movements = movement && movement.movements
    if (!movements) return
    if (movements.blocksToAvoid) {
      for (const id of avoidedIds) movements.blocksToAvoid.delete(id)
      avoidedIds.clear()
    }
    if (avoidedLiquidCost !== null) {
      movements.liquidCost = avoidedLiquidCost
      avoidedLiquidCost = null
    }
  }

  async function safeGoto (position, range, options = {}) {
    // 已经被插队/停止时不要再发起新的长寻路：否则进食要白等一个 pathTimeoutMs。
    if (aborted()) throw new Error('周期已中止，跳过寻路')
    try {
      const result = await movement.gotoNear(position, range, options)
      consecutivePathTimeouts = 0
      return result
    } catch (err) {
      const wasStuck = stuckSkip
      handlePathFailure(err)
      if (!wasStuck && stuckSkip) {
        const recovered = await recoverFromUnsafePosition('连续寻路超时')
        if (!recovered && !isInWaterAt() && !isStandingInsideFarm(bot.entity.position)) {
          const where = bot.entity ? formatPosition(bot.entity.position) : '未知位置'
          logger.warn(`种植模块：连续 ${consecutivePathTimeouts} 次寻路超时，角色可能被卡住（${where}），本轮跳过剩余点位`)
        }
      }
      throw err
    }
  }

  /**
   * 连续寻路超时 → 判定角色被卡住 → 本轮剩余点位不再挨个等满超时。
   * 正常走路不会连续超时；一旦卡住，每格都要等 30 秒，一轮能耗掉几分钟。
   */
  function handlePathFailure (err) {
    if (!/寻路超时/.test(String(err && err.message))) return
    if (recovering) return
    consecutivePathTimeouts++
    if (consecutivePathTimeouts < STUCK_TIMEOUT_LIMIT || stuckSkip) return
    stuckSkip = true
    const position = bot.entity && bot.entity.position ? bot.entity.position : null
    logger.debug(`种植模块：连续 ${consecutivePathTimeouts} 次寻路超时，本轮跳过剩余点位` +
      `${position ? `（${formatPosition(position)}）` : ''}`)
  }

  async function scanFarmWithLoad (farm) {
    let scan = scanFarm(bot, registry, farm)
    if (scan.counts.unloaded === 0 || !movement || !movement.available) return scan
    if (aborted()) return scan

    // 只走一次：走到区域中心附近让区块加载，再扫一遍。
    // 站位优先选“中心附近、脚下不是耕地/灵魂沙”的格子；找不到这样的走道
    // 就不主动走过去（宁可这轮按未加载处理，也不为了加载区块踩进田里）。
    const center = new Vec3(
      Math.floor((farm.from.x + farm.to.x) / 2),
      Math.floor((farm.from.y + farm.to.y) / 2),
      Math.floor((farm.from.z + farm.to.z) / 2)
    )
    const candidates = findApproachPositions(bot, center, {
      radius: 3,
      soilBlocks: registry.soilBlocks,
      cropBlocks
    })
    if (candidates.length === 0) {
      logger.debug(`种植模块：农田 ${farmLabel(farm)} 附近没有可站立的走道，跳过主动加载区块`)
      return scan
    }
    try {
      await safeGoto(candidates[0], 0.6, { timeoutMs: feature.pathTimeoutMs })
    } catch { /* 扫不到就按未加载处理 */ }
    if (aborted()) return scan
    return scanFarm(bot, registry, farm)
  }

  /**
   * 走到某个方块的可及范围内。
   * @returns {Promise<boolean>} 是否真的走到了够得到的位置
   */
  async function approachBlock (position, options = {}) {
    const reach = Math.min(Number(options.reach) || DEFAULT_REACH, 4.4)
    // 半径 4 已经覆盖“站在 4.4 格内”的所有合法站位：中间够不到的格子，
    // 只要田边有一个能站人的位置就一定能被找到。以前只搜半径 3、只试前 5 个候选，
    // 会把“第 6 个能走到的走道”漏掉，表现为作物明明够得到却一直跳过。
    const candidates = findApproachPositions(bot, position, {
      reach,
      radius: Math.max(3, Number(options.radius) || 4),
      exclude: options.exclude,
      soilBlocks: registry.soilBlocks,
      cropBlocks: cropBlocks
    })
    if (candidates.length === 0) return false

    for (const candidate of candidates.slice(0, 12)) {
      if (aborted()) return false
      try {
        // 单次寻路不要等满 30s：候选站位大多只有几格远，10s 够走；
        // 走不到的候选快速失败，才有时间试后面的走道（“够不到就多走几步”）。
        await safeGoto(candidate, 0.6, { timeoutMs: Math.min(feature.pathTimeoutMs, 10000) })
      } catch (err) {
        logger.debug(`种植模块：前往站位 ${formatPosition(candidate)} 失败：${err.message}`)
        continue
      }
      const fresh = bot.blockAt(position)
      if (fresh && movement.canReach(fresh)) return true
    }
    return false
  }

  /** 这一格本身能不能作为落脚点（用于判断掉落物是否捡得到）。 */
  function canStandAt (position) {
    const at = bot.blockAt(position)
    const head = bot.blockAt(position.offset(0, 1, 0))
    const below = bot.blockAt(position.offset(0, -1, 0))
    if (!at || !head || !below) return false
    if (!isPassableBlock(at, cropBlocks) || !isPassableBlock(head, cropBlocks)) return false
    return isStandableBase(below, registry.soilBlocks, cropBlocks)
  }

  function isStandingAt (position) {
    if (!bot.entity || !bot.entity.position) return false
    const dx = Math.abs(bot.entity.position.x - (position.x + 0.5))
    const dz = Math.abs(bot.entity.position.z - (position.z + 0.5))
    const dy = Math.abs(bot.entity.position.y - position.y)
    return dx < 0.9 && dz < 0.9 && dy < 0.5
  }

  /** 角色是否站在某块农田的格子范围内（不含外侧走道）。 */
  function isStandingInsideFarm (position) {
    if (!position) return false
    for (const farm of farms) {
      if (position.x >= farm.from.x && position.x < farm.to.x + 1 &&
          position.z >= farm.from.z && position.z < farm.to.z + 1 &&
          position.y >= farm.from.y - 1.5 && position.y <= farm.to.y + 1.5) return true
    }
    return false
  }

  /** 角色脚下是否是水（含气泡柱）。 */
  function isInWaterAt (position) {
    const p = position || (bot.entity && bot.entity.position)
    if (!p) return false
    const feet = bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y + 0.2), Math.floor(p.z)))
    return !!(feet && (feet.name === 'water' || feet.name === 'bubble_column'))
  }

  /** 最近的可站立、且不在农田格子里的走道格。 */
  function nearestSafeWalkCell (position) {
    // 角色位置可能是小数（泡在水里时 y=63.5），findApproachPositions 要整数格坐标。
    const center = new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z))
    const candidates = findApproachPositions(bot, center, {
      radius: 6,
      soilBlocks: registry.soilBlocks,
      cropBlocks
    })
    const outside = candidates.filter((candidate) =>
      !isStandingInsideFarm(new Vec3(candidate.x + 0.5, candidate.y, candidate.z + 0.5)))
    if (outside.length === 0) return null
    // 掉在 1 格宽的水沟里时，正对面的田埂可能被作物/耕地挡住，要走水沟两端才能爬出来。
    // 优先选“和角色同一行（z 相近）的格子”，也就是水沟同一头的走道，避免目标在障碍物后面。
    const sameRow = outside.filter((candidate) =>
      Math.abs(candidate.z + 0.5 - position.z) <= 0.9)
    return sameRow[0] || outside[0]
  }

  /**
   * 卡住兜底：掉进田里的水沟 / 站在农田格子里时，走到最近的走道。
   * 关键是“临时把液体代价调回默认”：卡在水里时如果还禁止走水路，寻路找不到出来的路。
   */
  async function recoverFromUnsafePosition (reason) {
    if (recovering) return false
    if (!bot.entity || !bot.entity.position) return false
    if (!movement || !movement.available) return false
    const position = bot.entity.position
    const inWater = isInWaterAt()
    const inFarm = isStandingInsideFarm(position)
    if (!inWater && !inFarm) return false
    const target = nearestSafeWalkCell(position)
    if (!target) {
      logger.warn(`种植模块：角色${inWater ? '掉进水里' : '位于农田里'}（${formatPosition(position)}，` +
        `${reason || '寻路超时'}）且附近找不到能走出去的走道；请手动把它移回田埂`)
      return false
    }

    recovering = true
    const movements = movement.movements
    try {
      if (movements && avoidedLiquidCost !== null) movements.liquidCost = 1
      logger.warn(`种植模块：角色${inWater ? '掉进水里' : '位于农田里'}（${formatPosition(position)}，` +
        `${reason || '寻路超时'}），尝试走到最近的安全走道 ${formatPosition(target)}`)
      try {
        await movement.gotoNear(target, 0.6, { timeoutMs: 8000 })
      } catch { /* 下面用跳跃兜底 */ }
      if (isInWaterAt() || isStandingInsideFarm(bot.entity.position)) {
        // 手动按键前必须先停掉 pathfinder：它每个 tick 都会重设控制状态，
        // 不停的话我们按下的前进/跳跃会被立刻覆盖掉（表现就是“跳了但没动”）。
        try { movement.stop() } catch { /* 没在寻路就算了 */ }
        await jumpOutOfWater(target)
      }
      // 跳跃兜底后再给寻路一次机会（站在水里时寻路常常第一次规划失败、第二次就通了）。
      if (isInWaterAt() || isStandingInsideFarm(bot.entity.position)) {
        try {
          await movement.gotoNear(target, 0.6, { timeoutMs: 6000 })
        } catch { /* 仍然失败就报告 */ }
      }
      const escaped = !isInWaterAt() && !isStandingInsideFarm(bot.entity.position)
      if (escaped) logger.warn('种植模块：已从农田/水中脱困，回到走道')
      else logger.warn('种植模块：仍未脱困，请手动把角色移回田埂')
      return escaped
    } finally {
      if (movements && avoidedLiquidCost !== null) movements.liquidCost = Math.max(avoidedLiquidCost, 200)
      recovering = false
      consecutivePathTimeouts = 0
    }
  }

  /**
   * 从水里手动跳出来的兜底（面向目标方向按住前进+跳跃）。
   * 1 格深的水沟里 pathfinder 常常规划不出“爬上来”的路径，这时物理按键比寻路可靠；
   * 多试几次，每次跳完都重新判断是否已离开水面/农田。
   */
  async function jumpOutOfWater (target) {
    if (!target || !bot.entity || !bot.entity.position) return false
    for (let attempt = 0; attempt < 6; attempt++) {
      const position = bot.entity.position
      const dx = target.x + 0.5 - position.x
      const dz = target.z + 0.5 - position.z
      try {
        // 用 lookAt 而不是手算 yaw：yaw 的符号约定很容易搞反（实测反了会朝反方向游）。
        const lookTarget = new Vec3(target.x + 0.5, position.y + 1.6, target.z + 0.5)
        if (typeof bot.lookAt === 'function') await bot.lookAt(lookTarget, true)
        else if (typeof bot.look === 'function') await bot.look(Math.atan2(-dx, -dz), 0, true)
        if (typeof bot.setControlState === 'function') {
          bot.setControlState('forward', true)
          bot.setControlState('jump', true)
          await delay(800)
          bot.setControlState('jump', false)
          await delay(100)
          bot.setControlState('forward', false)
        }
      } catch { /* 兜底失败就多试一次 */ }
      await delay(150)
      if (!isInWaterAt() && !isStandingInsideFarm(bot.entity.position)) return true
    }
    return !isInWaterAt() && !isStandingInsideFarm(bot.entity.position)
  }

  /**
   * 关掉意外残留的容器窗口。
   * trash 用 withTimeout 包 openContainer：万一超时后窗口才真正打开，
   * 后面的 equip/unequip 点在错误窗口的槽位上（多数是空操作，但没必要冒险）。
   */
  async function closeStrayWindow () {
    if (!bot.currentWindow) return
    try {
      await bot.closeWindow(bot.currentWindow)
    } catch { /* 窗口可能已经关闭 */ }
  }

  /**
   * 尽量空手收获，避免拿工具砍作物（作物硬度为 0，本来也不掉耐久）。
   * 背包满或者卸下失败都只是“继续用当前手持物收获”，不能让整次收获失败。
   */
  async function prepareHarvest () {
    if (!bot.heldItem || !isToolItem(bot.heldItem.name)) return
    if (!hasEmptySlot(bot)) return
    try {
      await closeStrayWindow()
      await bot.unequip('hand')
    } catch (err) {
      logger.debug(`种植模块：收起手持工具失败，直接用当前手持物收获：${err.message}`)
    }
  }

  /**
   * 收获一格成熟作物。
   * @returns {{harvested:boolean, crop?:string, reason?:string}}
   */
  async function harvestPlot (plot) {
    const position = plot.position
    let block = bot.blockAt(position)
    if (!block) return { harvested: false, reason: 'unloaded' }

    const crop = registry.byBlock.get(block.name)
    if (!crop) return { harvested: false, reason: 'not-crop' }
    if (!isMatureCrop(registry, block, crop)) return { harvested: false, reason: 'not-mature' }
    if (!movement || !movement.available) return { harvested: false, reason: 'movement-unavailable' }

    if (!movement.canReach(block)) {
      const moved = await approachBlock(position)
      if (!moved) {
        markUnreachable(position, 'unreachable')
        return { harvested: false, reason: 'unreachable' }
      }
      block = bot.blockAt(position)
      if (!block) return { harvested: false, reason: 'unloaded' }
      if (!movement.canReach(block)) {
        markUnreachable(position, 'unreachable')
        return { harvested: false, reason: 'unreachable' }
      }
    }

    try {
      await withLock('farm.harvest', async () => {
        // 等锁期间可能已经死亡/超时/被 stop：拿到锁后必须重新确认，避免“中止之后还在挖”。
        if (aborted()) throw new Error('本轮已中止，跳过收获')
        await prepareHarvest()
        // prepareHarvest 里有 await（卸下工具），这期间也可能被 stop/死亡。
        if (aborted()) throw new Error('本轮已中止，跳过收获')
        const current = bot.blockAt(position)
        if (!current || registry.byBlock.get(current.name) !== crop) {
          throw new Error(`作物在收获前发生变化：${current ? current.name : '未加载'}`)
        }
        const digMs = typeof bot.digTime === 'function' ? Number(bot.digTime(current)) : 500
        const timeoutMs = Math.max(feature.actionTimeoutMs, (Number.isFinite(digMs) ? digMs : 500) + 5000)
        await withTimeout(bot.dig(current, true), timeoutMs, `收获 ${current.name} 超时`)
      })
    } catch (err) {
      try { bot.stopDigging() } catch { /* 可能已经停下 */ }
      const message = String((err && err.message) || err)
      // 角色被别的模块占着不是“这格收不了”，单独归类，别每格刷一条失败。
      if (/等待任务锁超时/.test(message)) return { harvested: false, reason: 'lock-busy' }
      return { harvested: false, reason: message }
    }

    const after = bot.blockAt(position)
    if (after && isAirName(after.name)) {
      clearCooldown(position)
      return { harvested: true, crop }
    }
    return { harvested: false, reason: `服务端未确认收获（当前 ${after ? after.name : '未知'}）` }
  }

  /**
   * 补种一格。
   *
   * 只能在“作物格是空气 + 底下是对的底块 + 背包里有对应种子 + 够得到底块”时进行；
   * 站在作物格上会挡住放置，所以先让开再种。
   *
   * @returns {{planted:boolean, reason?:string}}
   */
  /**
   * @param {object} [options]
   * @param {boolean} [options.forceApproach] 重试时强制重新走到可及位置：
   *   首次失败可能是“客户端以为够得到、服务端判定不够”或站位刚被挡住，
   *   只重放一次而不重新靠近通常还会失败。
   */
  async function plantPlot (position, crop, options = {}) {
    const info = registry.definitions.get(crop)
    if (!info) return { planted: false, reason: 'unknown-crop' }
    const soilPosition = position.offset(0, -1, 0)

    let soil = bot.blockAt(soilPosition)
    if (!soil) return { planted: false, reason: 'unloaded' }
    if (soil.name !== info.soil) return { planted: false, reason: `soil-mismatch:${soil.name}` }

    let above = bot.blockAt(position)
    if (!above) return { planted: false, reason: 'unloaded' }
    if (registry.byBlock.has(above.name)) return { planted: false, reason: 'already-planted' }
    if (!isAirName(above.name)) return { planted: false, reason: `occupied:${above.name}` }

    const seed = findSeedItem(bot, registry, crop)
    if (!seed) return { planted: false, reason: 'no-seed' }
    if (!movement || !movement.available) return { planted: false, reason: 'movement-unavailable' }

    if (options.forceApproach || !movement.canReach(soil)) {
      const moved = await approachBlock(soilPosition, {
        // 不许站在作物格上：站在那儿会挡住放置，还会踩坏周围的作物。
        exclude: new Set([positionKey(position)])
      })
      if (!moved) {
        markUnreachable(position, 'unreachable-plant')
        return { planted: false, reason: 'unreachable' }
      }
      soil = bot.blockAt(soilPosition)
      if (!soil || soil.name !== info.soil) return { planted: false, reason: 'invalid-soil' }
      above = bot.blockAt(position)
      if (above && !isAirName(above.name)) return { planted: false, reason: 'occupied' }
      if (!movement.canReach(soil)) return { planted: false, reason: 'unreachable' }
    }

    if (isStandingAt(position)) {
      const moved = await approachBlock(soilPosition, {
        exclude: new Set([positionKey(position)])
      })
      if (!moved) return { planted: false, reason: 'stand-blocked' }
      soil = bot.blockAt(soilPosition)
      if (!soil || soil.name !== info.soil) return { planted: false, reason: 'invalid-soil' }
      if (!movement.canReach(soil)) return { planted: false, reason: 'unreachable' }
    }

    try {
      await withLock('farm.plant', async () => {
        // 等锁期间可能已经死亡/超时/被 stop：拿到锁后必须重新确认，避免“中止之后还在放种子”。
        if (aborted()) throw new Error('本轮已中止，跳过补种')
        const currentSoil = bot.blockAt(soilPosition)
        if (!currentSoil || !registry.soilBlocks.has(currentSoil.name)) {
          throw new Error(`种植点下方方块已变化：${currentSoil ? currentSoil.name : '未加载'}`)
        }
        if (currentSoil.name !== info.soil) {
          throw new Error(`${crop} 只能种在 ${info.soil} 上，当前是 ${currentSoil.name}`)
        }
        const currentAbove = bot.blockAt(position)
        if (!currentAbove || !isAirName(currentAbove.name)) {
          throw new Error(`种植位置被占用：${currentAbove ? currentAbove.name : '未加载'}`)
        }
        if (!movement.canReach(currentSoil)) {
          throw new Error('不在可及范围内（可能被卡住），跳过本次补种')
        }
        await closeStrayWindow()
        await bot.equip(seed, 'hand')
        // equip 也有 await，期间可能被 stop/死亡。
        if (aborted()) throw new Error('本轮已中止，跳过补种')
        await withTimeout(
          bot.placeBlock(currentSoil, new Vec3(0, 1, 0)),
          feature.actionTimeoutMs,
          `放置 ${seed.name} 超时`
        )
      })
    } catch (err) {
      const message = String((err && err.message) || err)
      if (/等待任务锁超时/.test(message)) return { planted: false, reason: 'lock-busy' }
      return { planted: false, reason: message }
    }

    const after = bot.blockAt(position)
    if (after && after.name === info.block) {
      clearCooldown(position)
      return { planted: true }
    }
    return { planted: false, reason: `服务端未确认种植（当前 ${after ? after.name : '未知'}）` }
  }

  function findDroppedItems (center, radius) {
    const found = []
    for (const entity of Object.values(bot.entities || {})) {
      if (!entity || !entity.position) continue
      if (entity.position.distanceTo(center) > radius) continue
      if (typeof entity.getDroppedItem !== 'function') continue
      // 不按 entity.name 预筛：老版本可能是 'Item' / 'item_stack'，
      // getDroppedItem() 自己会在非掉落物上返回 null。
      let item = null
      try { item = entity.getDroppedItem() } catch { item = null }
      if (!item || !item.name) continue
      if (!isSeedItem(registry, item.name) && !isProductItem(registry, item.name)) continue
      found.push({ entity, item })
    }
    return found
  }

  /**
   * 收完一片作物后统一捡一次掉落物。
   * 先等一会儿让服务端把掉落物刷出来，然后只扫一遍（不追新掉落），
   * 必须等实体真的从客户端消失才算捡到。
   */
  /**
   * 掉在田里（踩不到作物）时的兜底：走到掉落物旁边能站的非种植格上，
   * 靠玩家自身的自动拾取范围把东西吸过来。只试最近的 1 个站位，避免为了一颗种子
   * 在田边反复寻路把一轮时间耗光。
   * @returns {Promise<boolean>} 是否成功站到了附近的走道上
   */
  async function moveNearForPickup (position, entityId) {
    const center = typeof position.floored === 'function' ? position.floored() : position
    const dropCenter = center.offset(0.5, 0.5, 0.5)
    // 拾取判定看的是“玩家到掉落物”的水平距离（原版约 1 格，玩家 bbox 外扩 1），
    // 所以要比较“格子中心”而不是方块角坐标，否则相邻走道格会被算成 1.66 格而漏掉。
    const horizontal = (candidate) => Math.hypot(
      candidate.x + 0.5 - dropCenter.x,
      candidate.z + 0.5 - dropCenter.z
    )
    const candidates = findApproachPositions(bot, center, {
      radius: 3,
      soilBlocks: registry.soilBlocks,
      cropBlocks
    })
      // 原版拾取判定是“玩家 bbox 外扩约 1 格”，1.6 是保守上限；
      // 以前只找 2 个候选、1.4 格内的站位，稍微偏一点的掉落物就永远吸不到。
      .filter((candidate) => horizontal(candidate) <= 1.6 && Math.abs(candidate.y - center.y) <= 1)
      .sort((a, b) => horizontal(a) - horizontal(b))
    const picked = () => entityId == null || !bot.entities[entityId]

    for (const candidate of candidates.slice(0, 4)) {
      if (aborted()) return false
      if (picked()) return true
      try {
        await safeGoto(candidate, 0.6, { timeoutMs: Math.min(feature.pathTimeoutMs, 6000) })
      } catch (err) {
        logger.debug(`种植模块：走向掉落物附近的走道失败：${err.message}`)
        continue
      }
      // 站定后给自动拾取一个 tick 的时间，再判断要不要换下一个站位。
      await delay(150)
      if (picked()) return true
    }
    return picked()
  }

  async function collectDrops (positions) {
    if (feature.collectDrops === false) return 0
    if (!movement || !movement.available) return 0
    const area = boundingArea(positions, feature.dropRadius)
    if (!area) return 0

    // dropWaitMs=0 表示“不等待、立刻扫一次”，不是关闭捡掉落（关闭用 collectDrops=false）。
    if (feature.dropWaitMs > 0) await delay(Math.min(feature.dropWaitMs, 20000))
    const drops = findDroppedItems(area.center, area.radius)
    let handled = 0
    // 掉落物掉进田中间时只能靠“站到走道上自动吸”，这条路很贵，整轮限次。
    let pickupFallbacks = 0

    for (const { entity, item } of drops) {
      if (aborted()) break
      const itemCount = Math.max(1, Number(item && item.count) || 1)
      if (!bot.entities[entity.id]) {
        handled += itemCount
        continue
      }

      // 1) 直接走到掉落物旁边：掉在走道/田埂上时这一步就够了。
      //    掉落物落在作物格/耕地上时 pathfinder 根本站不过去，直接跳过这步，
      //    省掉 3 次注定失败的寻路（每次可能要等满 8 秒）。
      const liveAtStart = bot.entities[entity.id]
      const dropCell = liveAtStart && typeof liveAtStart.position.floored === 'function'
        ? liveAtStart.position.floored()
        : null
      if (dropCell && canStandAt(dropCell)) {
        for (let attempt = 0; attempt < 3 && !aborted(); attempt++) {
          const live = bot.entities[entity.id]
          if (!live) break
          if (bot.entity && bot.entity.position.distanceTo(live.position) <= DROP_PICKUP_DISTANCE) break
          try {
            await safeGoto(live.position, DROP_PATH_RANGE, {
              timeoutMs: Math.min(feature.pathTimeoutMs, 8000)
            })
          } catch (err) {
            logger.debug(`种植模块：走向掉落物失败：${err.message}`)
          }
          await delay(250)
        }
      }

      // 2) 还捡不到（多半是掉在作物中间）：退到最近的走道上等自动拾取。
      const liveEntity = bot.entities[entity.id]
      if (liveEntity && pickupFallbacks < 12 && !aborted()) {
        pickupFallbacks++
        await moveNearForPickup(liveEntity.position, entity.id)
      }

      // 等服务器确认拾取，最多 2 秒（弱网/服务器卡顿时 1.5s 会误判没吸到）。
      for (let wait = 0; wait < 20 && bot.entities[entity.id]; wait++) {
        if (aborted()) break
        await delay(100)
      }
      if (!bot.entities[entity.id]) handled += itemCount
      else logger.debug(`种植模块：掉落物 ${entity.id} 还没吸到，可能被方块挡住或落在作物中间`)
    }

    return handled
  }

  /**
   * 存收获物 + 丢多余种子。
   * 先存箱再丢种子：种子也是“补种完成后”才有多余的，顺序反了会先把种子丢了。
   */
  /**
   * 容器自身的剩余空格数。
   * 注意不能用 window.emptySlotCount()：mineflayer 的窗口包含玩家背包 36 格，
   * 那个值几乎永远 > 2，告警就永远不会触发。这里只数容器槽位
   * （窗口的 [0, inventoryStart) 区间）。
   */
  function containerFreeSlotCount (container) {
    try {
      if (container && Array.isArray(container.slots) && Number.isFinite(container.inventoryStart)) {
        let free = 0
        for (let index = 0; index < container.inventoryStart; index++) {
          if (!container.slots[index]) free++
        }
        return free
      }
      if (container && typeof container.emptySlotCount === 'function') {
        return Number(container.emptySlotCount())
      }
    } catch { /* 读取失败就当未知 */ }
    return null
  }

  /**
   * 开箱回调：容器快满时提前告警，而不是等“存不进去”才报错。
   * 空箱时什么都不做；剩余空格 <= 2 时每 10 分钟提醒一次（warnThrottled 去重）。
   */
  function makeContainerWatcher (label) {
    return (container, block, point) => {
      const free = containerFreeSlotCount(container)
      if (free === null || !Number.isFinite(free) || free > 2) return
      const where = point
        ? `${point.x},${point.y},${point.z}`
        : (block && block.position ? formatPosition(block.position) : '未知位置')
      warnThrottled(`container-nearly-full:${label}:${where}`,
        `种植模块：${label}容器 ${where} 只剩 ${free} 格空格；装满后物品会堆在背包并停止收获，` +
        '请增加容器点位，或接漏斗自动取走', 'warn')
    }
  }

  async function runDisposition (summary, extraReserve) {
    const items = bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
    const plan = planInventoryDisposition(items, registry, keepSeedCount, extraReserve)

    if (plan.deposit.length > 0) {
      try {
        const depositOptions = () => ({
          logger,
          movement,
          tasks,
          lockName: 'farm.deposit',
          containerTypes: chestTypes,
          pathTimeoutMs: feature.pathTimeoutMs,
          actionTimeoutMs: feature.actionTimeoutMs,
          onContainerOpen: makeContainerWatcher('收获物'),
          label: '收获物'
        })
        let result = await depositItemsToContainers(bot, chestPoints, plan.deposit, depositOptions())
        // 没存完先重试一次：实测偶发“角色刚好卡在田里/寻路超时”导致整轮 0 存入，
        // 下一轮通常就好了；本轮补一次能避免物品在背包里过夜。
        if (result.remaining.length > 0) {
          const left = result.remaining.reduce((sum, entry) => sum + entry.count, 0)
          logger.debug(`种植模块：本轮有 ${left} 个收获物没存进去（busySkips=${result.busySkips}），重试一次`)
          await delay(300)
          if (!aborted()) {
            const retry = await depositItemsToContainers(bot, chestPoints, result.remaining, depositOptions())
            result = {
              deposited: result.deposited + retry.deposited,
              remaining: retry.remaining,
              busySkips: retry.busySkips
            }
          }
        }
        summary.deposited += result.deposited
        if (result.remaining.length > 0) {
          const left = result.remaining.reduce((sum, entry) => sum + entry.count, 0)
          if (aborted()) {
            // 被插队/死亡/超时中断时存箱会半路停下：不是故障，下一轮会继续存。
            logger.debug(`种植模块：本轮被中断，还有 ${left} 个收获物留到下一轮再存`)
          } else {
            const hint = result.busySkips > 0
              ? '角色一直被其他任务占用（可适当调大 actionTimeoutMs）'
              : '容器可能已满，或角色走不到容器（请检查箱子点位/走道）'
            warnThrottled('deposit-full',
              `种植模块：还有 ${left} 个收获物没能存入容器（重试一次仍未成功）；${hint}`, 'error')
          }
        }
      } catch (err) {
        logger.warn(`种植模块：存入收获物失败：${err.message}`)
      }
    }

    if (plan.surplusSeeds.length === 0) return
    const count = plan.surplusSeeds.reduce((sum, entry) => sum + entry.count, 0)

    if (!trashFeature || trashFeature.enabled === false || trashPoints.length === 0) {
      // 没有垃圾箱时不能“攒着丢不掉”：farm 自己又把种子注册进背包白名单，
      // inventoryCleanup 也不会清，最终会把背包塞满、整个模块停摆。
      // 兜底是先把多余种子存进收获箱（可回收），并提示去配垃圾箱。
      warnThrottled('no-trash',
        `种植模块：有 ${count} 个多余种子没有垃圾箱可丢（trash/points/ 未配置点位），` +
        '改为存入收获箱；建议配置垃圾箱，或调大 keepSeedStacks', 'warn')
      try {
        const result = await depositItemsToContainers(bot, chestPoints, plan.surplusSeeds, {
          logger,
          movement,
          tasks,
          lockName: 'farm.deposit',
          containerTypes: chestTypes,
          pathTimeoutMs: feature.pathTimeoutMs,
          actionTimeoutMs: feature.actionTimeoutMs,
          onContainerOpen: makeContainerWatcher('多余种子'),
          label: '多余种子'
        })
        summary.deposited += result.deposited
        if (result.remaining.length > 0) {
          const left = result.remaining.reduce((sum, entry) => sum + entry.count, 0)
          warnThrottled('surplus-nowhere',
            `种植模块：还有 ${left} 个多余种子既丢不进垃圾箱（未配置）也存不进箱子，` +
            '会一直占着背包；请尽快配置垃圾箱', 'error')
        }
      } catch (err) {
        logger.warn(`种植模块：存入多余种子失败：${err.message}`)
      }
      return
    }

    try {
      const result = await depositToTrash(bot, trashFeature, plan.surplusSeeds, {
        logger,
        movement,
        tasks,
        pathTimeoutMs: feature.pathTimeoutMs,
        actionTimeoutMs: feature.actionTimeoutMs,
        onContainerOpen: makeContainerWatcher('垃圾箱')
      })
      summary.trashed += result.deposited
      if (result.remaining.length > 0) {
        const left = result.remaining.reduce((sum, entry) => sum + entry.count, 0)
        if (aborted()) {
          logger.debug(`种植模块：本轮被中断，还有 ${left} 个多余种子留到下一轮再丢`)
        } else {
          warnThrottled('trash-full',
            `种植模块：还有 ${left} 个多余种子没能丢进垃圾箱；请清理垃圾箱`, 'warn')
        }
      }
    } catch (err) {
      logger.warn(`种植模块：丢弃多余种子失败：${err.message}`)
    }
  }

  /** 本轮还需要多少种子：成熟待收（收了要补种）+ 能补的空地，按作物计数。 */
  function seedNeedsFromScans (scans) {
    const needs = new Map()
    const bump = (crop) => {
      if (!crop) return
      needs.set(crop, (needs.get(crop) || 0) + 1)
    }
    for (const scan of scans) {
      const fillCrop = scan.fill && scan.fill.crop
      const fillInfo = fillCrop ? registry.definitions.get(fillCrop) : null
      for (const plot of scan.plots) {
        if (plot.status === 'mature') {
          bump(plot.crop)
        } else if (plot.status === 'empty' && fillInfo) {
          if (!plot.soil || plot.soil.name === fillInfo.soil) bump(fillCrop)
        }
      }
    }
    return needs
  }

  function logFarmPlan (scan) {
    const where = farmLabel(scan.farm)
    const counts = scan.counts
    logger.info(`[dryRun] 农田 ${where}：成熟 ${counts.mature}，生长中 ${counts.growing}` +
      `${counts.ageUnknown ? `（读不出成熟度 ${counts.ageUnknown}）` : ''}，` +
      `空地 ${counts.empty}，被占用 ${counts.obstructed}（其中非水 ${counts.blocked}），` +
      `非农田格 ${counts.notPlot}，未加载 ${counts.unloaded}`)
    if (counts.mature > 0) {
      const samples = scan.plots.filter((plot) => plot.status === 'mature').slice(0, 5)
        .map((plot) => `${plot.crop}@${formatPosition(plot.position)}`)
      logger.info(`[dryRun] 农田 ${where}：可收获 ${samples.join('、')}${counts.mature > samples.length ? ' …' : ''}`)
    }
    if (scan.fill.crop) {
      logger.info(`[dryRun] 农田 ${where}：${counts.empty} 格空地会用 ${scan.fill.crop} 补种`)
    } else if (counts.empty > 0) {
      const seen = scan.fill.observed.length > 0 ? scan.fill.observed : scan.fill.previous
      logger.info(`[dryRun] 农田 ${where}：${counts.empty} 格空地不补种（${scan.fill.reason}` +
        `${seen.length ? `，田里种的是 ${seen.join('/')}` : ''}）`)
    }
  }

  async function executeCycle () {
    const summary = {
      farms: 0,
      scanned: 0,
      mature: 0,
      growing: 0,
      obstructed: 0,
      notPlot: 0,
      unloaded: 0,
      ageUnknown: 0,
      harvested: 0,
      harvestFailed: 0,
      plantFailed: 0,
      planted: 0,
      filled: 0,
      deposited: 0,
      trashed: 0,
      collected: 0,
      unreachable: 0,
      skipped: 0,
      plantRetried: 0,
      plantRetryOk: 0,
      timedOut: false,
      aborted: false,
      inventoryFull: false,
      dryRun: feature.dryRun
    }

    // ---------------- 1. 扫描 ----------------
    const scans = []
    for (let farmIndex = 0; farmIndex < farms.length; farmIndex++) {
      const farm = farms[farmIndex]
      if (aborted()) { summary.aborted = true; break }
      // dryRun 只扫描不移动：未加载的格子直接按未加载统计。
      const scan = feature.dryRun ? scanFarm(bot, registry, farm) : await scanFarmWithLoad(farm)
      scan.farmIndex = farmIndex
      scan.fill = planEmptyFill(farm, scan.observedCrops, {
        registry,
        fillEmpty: feature.fillEmpty,
        obstructed: scan.counts.blocked,
        unloaded: scan.counts.unloaded,
        previousCrops: lastObservedByFarm.get(farmIndex)
      })
      // 只有真的看到作物才更新记忆：全空的一轮不覆盖“上次种的是什么”。
      if (scan.observedCrops.size > 0) {
        lastObservedByFarm.set(farmIndex, [...scan.observedCrops])
      }
      scan.harvested = []
      scan.suspected = []
      scans.push(scan)
      summary.farms++
      summary.scanned += scan.plots.length
      summary.mature += scan.counts.mature
      summary.growing += scan.counts.growing
      summary.obstructed += scan.counts.obstructed
      summary.notPlot += scan.counts.notPlot
      summary.unloaded += scan.counts.unloaded
      summary.ageUnknown += scan.counts.ageUnknown
    }

    // 整块田没加载、或整块田一格作物格都认不出来，都是“挂一晚上也看不出问题”的
    // 静默空转。后者最常见的原因是把 y 填成了耕地那一层（作物在耕地上面一格）。
    for (const scan of scans) {
      const where = farmLabel(scan.farm)
      const volume = farmVolume(scan.farm)
      const counts = scan.counts
      if (counts.unloaded >= volume) {
        warnThrottled(`unloaded:${where}`,
          `种植模块：农田 ${where}（${volume} 格）全部没有加载，请检查坐标是否正确、角色能否走到附近`, 'error')
        continue
      }
      if (scan.plots.length === 0) {
        warnThrottled(`no-plot:${where}`,
          `种植模块：农田 ${where}（${volume} 格）里没有识别到任何作物格` +
          `（未加载 ${counts.unloaded}、被占用 ${counts.obstructed}、非农田格 ${counts.notPlot}）；` +
          '区域要框“作物所在的那一层”（耕地在 y=63、作物在 y=64 时填 y = 64），请检查 from/to', 'error')
        continue
      }
      if (counts.unloaded > 0) {
        warnThrottled(`unloaded:${where}`,
          `种植模块：农田 ${where} 有 ${counts.unloaded} 格所在区块未加载，本轮跳过这些格子`, 'warn')
      }
      // 区域里一块作物/空地都认不出来时，最常见的是 y 填错层；但框对层也可能
      // 全是石头/水/别人的作物，这里要把“到底是什么”说清楚。
      if (counts.ageUnknown > 0) {
        const crops = [...scan.ageUnknownCrops].join('/') || '未知'
        const hint = [...registry.definitions.values()]
          .filter((info) => scan.ageUnknownCrops.has(info.name))
          .map((info) => info.ageProperty)
          .join('/')
        warnThrottled(`age-unknown:${where}`,
          `种植模块：农田 ${where} 有 ${counts.ageUnknown} 格作物读不出成熟度（作物 ${crops}，` +
          `读取的属性 ${hint || 'age'}）；如果一直不收获，请检查 crops[].ageProperty 是否写对`, 'error')
      }
      if (counts.notPlot > 0 && counts.notPlot >= volume - counts.unloaded - counts.obstructed) {
        // 整片区域都不是作物土壤：几乎一定是层层数填错（框成空气层/耕地层）。
        // 已在 scans 的 no-plot 分支报过时不重复。
        if (scan.plots.length > 0) {
          warnThrottled(`not-plot:${where}`,
            `种植模块：农田 ${where} 有 ${counts.notPlot} 格不是作物土壤（底下不是耕地/灵魂沙）；` +
            '请确认 from/to 框的是“作物所在那一层”', 'warn')
        }
      }
    }

    if (feature.dryRun) {
      for (const scan of scans) logFarmPlan(scan)
      return summary
    }
    if (aborted()) {
      summary.aborted = true
      return summary
    }

    // 空地补种被跳过的原因要让人看到：田里种的不是推荐作物时不能擅自改种。
    for (const scan of scans) {
      if (scan.counts.empty === 0) continue
      if (scan.fill.crop) continue
      const where = farmLabel(scan.farm)
      if (scan.fill.reason === 'crop-mismatch') {
        // 优先用本轮实际看到的作物，其次是“上次看到的作物”（田被收空的情况）。
        const seen = scan.fill.observed.length > 0 ? scan.fill.observed : scan.fill.previous
        warnThrottled(`fill-mismatch:${where}`,
          `种植模块：农田 ${where} 有 ${scan.counts.empty} 格空地没有补种：` +
          `田里种的是 ${seen.join('/')}，与配置的推荐作物 ${scan.farm.crop} 不一致；` +
          '为避免种错，空地保持原样（需要改种请把该田的 crop 改成田间实际作物）', 'error')
      } else if (scan.fill.reason === 'blocked') {
        const samples = scan.blockedSamples
          .map((sample) => `${sample.name}@${formatPosition(sample.position)}`)
          .join('、')
        const soilHint = scan.blockedSamples.some((sample) => registry.soilBlocks.has(sample.name))
          ? '；占用格里有耕地/灵魂沙，说明 y 可能填低了一层（应填作物那一层）'
          : ''
        warnThrottled(`fill-blocked:${where}`,
          `种植模块：农田 ${where} 有 ${scan.counts.empty} 格空地没有补种：` +
          `田里没有作物，但 ${scan.fill.obstructed} 格被其他方块占着` +
          `${samples ? `（${samples}）` : ''}${soilHint}`, 'warn')
      } else if (scan.fill.reason === 'partial-load') {
        warnThrottled(`fill-partial:${where}`,
          `种植模块：农田 ${where} 有 ${scan.counts.empty} 格空地，但本轮有 ` +
          `${scan.counts.unloaded} 格区块未加载，无法确认田里到底种了什么，暂不补种`, 'warn')
      } else if (scan.fill.reason === 'no-crop') {
        warnThrottled(`fill-nocrop:${where}`,
          `种植模块：农田 ${where} 有 ${scan.counts.empty} 格空地，但没有配置 crop，无法补种`, 'warn')
      } else if (scan.fill.reason === 'disabled') {
        // 用户主动关掉了 fillEmpty，不用每次提醒。
      } else if (scan.fill.reason) {
        warnThrottled(`fill-${scan.fill.reason}:${where}`,
          `种植模块：农田 ${where} 的空地不补种（${scan.fill.reason}）`, 'warn')
      }
    }

    // ---------------- 2. 背包快满先清一次 ----------------
    if (!aborted() && typeof bot.inventory.emptySlotCount === 'function' && bot.inventory.emptySlotCount() < 3) {
      await runDisposition(summary, seedNeedsFromScans(scans))
    }

    if (typeof bot.inventory.emptySlotCount === 'function' && bot.inventory.emptySlotCount() < 1) {
      warnThrottled('inventory-full', '种植模块：背包已满，本轮停止收获；请清理容器或背包', 'error')
      return summary
    }

    // ---------------- 3. 逐田闭环：收一块 → 捡这一块 → 立刻补这一块 ----------------
    // 原来是“所有田全收完 → 逐田捡掉落 → 所有田一起补种”，最早收的格子要等整轮，
    // 实测空窗 60~75s。改成按田闭环后，空窗只覆盖单块田的收/捡/补（约 15s），
    // 掉落物暴露在田里的时间也更短。
    let processed = 0
    let lockBusy = 0
    let doneFarms = 0
    const harvestFailures = new Map()
    const plantFailures = new Map()
    const pending = []
    const unfilledNeeds = new Map()
    const bumpUnfilled = (crop) => {
      if (!crop) return
      unfilledNeeds.set(crop, (unfilledNeeds.get(crop) || 0) + 1)
    }

    while (doneFarms < scans.length) {
      if (aborted()) { summary.timedOut = summary.timedOut || timeUp(); summary.aborted = true; break }
      if (stuckSkip) break
      const scan = scans[doneFarms]
      let stopAfterFarm = false

      // ---- 3.1 收获这块田（按离机器人由近到远）----
      const mature = scan.plots.filter((plot) => plot.status === 'mature')
      const botPosition = bot.entity ? bot.entity.position : null
      if (botPosition) mature.sort((a, b) => botPosition.distanceTo(a.position) - botPosition.distanceTo(b.position))

      for (const plot of mature) {
        if (aborted()) { summary.timedOut = summary.timedOut || timeUp(); summary.aborted = true; break }
        if (stuckSkip) break
        if (feature.maxPlotsPerCycle > 0 && processed >= feature.maxPlotsPerCycle) { stopAfterFarm = true; break }
        // 背包快满时继续收只会让掉落物吸不进来（服务端直接拒收），
        // 收完这块田就停手，剩下的留给下一轮，本轮结束前会先存箱。
        if (typeof bot.inventory.emptySlotCount === 'function' && bot.inventory.emptySlotCount() < 2) {
          warnThrottled('harvest-inventory',
            '种植模块：背包快满了，本轮提前停止收获；剩余作物留给下一轮', 'warn')
          summary.inventoryFull = true
          stopAfterFarm = true
          break
        }
        if (isOnCooldown(plot.position)) { summary.skipped++; continue }

        const result = await harvestPlot(plot)
        if (result.harvested) {
          processed++
          summary.harvested++
          scan.harvested.push({ position: plot.position, crop: result.crop })
        } else if (/服务端未确认/.test(String(result.reason || ''))) {
          // 服务端没确认不等于没掉东西（可能只是回复丢了/被保护插件挡了），
          // 也把它纳入掉落扫描，避免种子落地后没人捡。
          scan.suspected.push(plot.position)
          summary.skipped++
          summary.harvestFailed++
          const reason = String(result.reason)
          harvestFailures.set(reason, (harvestFailures.get(reason) || 0) + 1)
          markUnreachable(plot.position, 'not-confirmed', NOT_CONFIRMED_COOLDOWN_MS)
        } else if (result.reason === 'unreachable') {
          summary.unreachable++
        } else if (result.reason === 'lock-busy') {
          summary.skipped++
          lockBusy++
        } else if (result.reason === 'not-mature' || result.reason === 'not-crop') {
          // 玩家/别的机器人提前收走了，或者作物刚好被替换：属于外部竞争，不算失败。
          summary.skipped++
        } else if (aborted()) {
          summary.aborted = true
        } else {
          summary.skipped++
          summary.harvestFailed++
          const reason = String(result.reason || '未知')
          harvestFailures.set(reason, (harvestFailures.get(reason) || 0) + 1)
        }
      }

      // ---- 3.2 立刻捡这块田的掉落（不等到所有田都收完）----
      if (!aborted()) {
        const positions = [
          ...scan.harvested.map((entry) => entry.position),
          ...(scan.suspected || [])
        ]
        if (positions.length > 0) summary.collected += await collectDrops(positions)
      }

      // ---- 3.3 立刻补这块田：先补刚收的（种子就是刚掉的），再补原本就空的 ----
      if (!aborted()) {
        const plantQueue = []
        for (const entry of scan.harvested) {
          plantQueue.push({ scan, position: entry.position, crop: entry.crop, kind: 'replant' })
        }
        if (scan.fill.crop) {
          const fillInfo = registry.definitions.get(scan.fill.crop)
          if (fillInfo) {
            for (const plot of scan.plots) {
              if (plot.status !== 'empty') continue
              // 一块田里可能同时有耕地和灵魂沙；只补土壤类型对得上的格子。
              if (!plot.soil || plot.soil.name !== fillInfo.soil) continue
              plantQueue.push({ scan, position: plot.position, crop: scan.fill.crop, kind: 'fill' })
            }
          }
        }

        for (let qi = 0; qi < plantQueue.length; qi++) {
          const item = plantQueue[qi]
          if (aborted()) {
            summary.timedOut = summary.timedOut || timeUp()
            summary.aborted = true
            for (let rest = qi; rest < plantQueue.length; rest++) bumpUnfilled(plantQueue[rest].crop)
            break
          }
          if (stuckSkip) {
            for (let rest = qi; rest < plantQueue.length; rest++) bumpUnfilled(plantQueue[rest].crop)
            break
          }
          // 上一轮/本轮的收获阶段已经判定够不到的格子，5 分钟内不要再挨个等满寻路超时。
          if (isOnCooldown(item.position)) { summary.skipped++; continue }

          let result = await plantPlot(item.position, item.crop)
          // 补种失败先本轮回退重试一次（重新靠近 + 重放），仍失败才留给下一轮。
          if (!result.planted && shouldRetryPlant(result.reason)) {
            summary.plantRetried++
            logger.debug(`种植模块：补种 ${formatPosition(item.position)} 失败（${result.reason}），立即重试一次`)
            await delay(200)
            if (aborted()) {
              summary.aborted = true
              for (let rest = qi; rest < plantQueue.length; rest++) bumpUnfilled(plantQueue[rest].crop)
              break
            }
            result = await plantPlot(item.position, item.crop, { forceApproach: true })
            if (result.planted) summary.plantRetryOk++
          }

          if (result.planted) {
            if (item.kind === 'fill') summary.filled++
            else summary.planted++
            const index = item.scan.plots.findIndex((plot) => positionKey(plot.position) === positionKey(item.position))
            if (index >= 0) {
              item.scan.plots[index] = { status: 'growing', crop: item.crop, position: item.position }
            }
          } else if (aborted()) {
            // 死亡/超时/连接结束导致的失败不记为异常
            for (let rest = qi; rest < plantQueue.length; rest++) bumpUnfilled(plantQueue[rest].crop)
            break
          } else if (result.reason === 'already-planted') {
            summary.skipped++
          } else if (result.reason === 'no-seed') {
            pending.push(item)
            bumpUnfilled(item.crop)
          } else if (result.reason === 'lock-busy') {
            summary.skipped++
            lockBusy++
            bumpUnfilled(item.crop)
          } else if (result.reason !== 'unreachable') {
            summary.skipped++
            summary.plantFailed++
            bumpUnfilled(item.crop)
            const reason = String(result.reason || '未知')
            plantFailures.set(reason, (plantFailures.get(reason) || 0) + 1)
            if (/服务端未确认/.test(reason)) markUnreachable(item.position, 'not-confirmed', NOT_CONFIRMED_COOLDOWN_MS)
          } else {
            summary.unreachable++
            bumpUnfilled(item.crop)
          }
        }
      }

      // 中途被打断时不推进 doneFarms：把这块田也算进“下一轮还要补”的需求里（宁可多留种子）。
      if (aborted() || stuckSkip) break
      doneFarms++
      if (stopAfterFarm) break
    }

    // 没轮到的田，本轮的“待补种需求”也要计入种子保留，避免把下一轮要用的种子提前倒掉。
    if (doneFarms < scans.length) {
      const remainingNeeds = seedNeedsFromScans(scans.slice(doneFarms))
      for (const [crop, count] of remainingNeeds) {
        unfilledNeeds.set(crop, (unfilledNeeds.get(crop) || 0) + count)
      }
    }

    // ---------------- 4. 汇总告警 ----------------
    if (harvestFailures.size > 0) {
      const detail = [...harvestFailures].map(([reason, count]) => `${reason} ×${count}`).join('、')
      warnThrottled('harvest-fail',
        `种植模块：本轮有 ${summary.harvestFailed} 格收获失败（${detail}）；持续出现请检查农田布局/站位`, 'warn')
    }

    if (lockBusy > 0) {
      warnThrottled('lock-busy',
        `种植模块：本轮有 ${lockBusy} 格操作因为角色被其他任务占用而跳过；` +
        '可适当调大 features.farm.actionTimeoutMs 或检查是否有模块长期占锁', 'warn')
    }

    if (plantFailures.size > 0) {
      const detail = [...plantFailures].map(([reason, count]) => `${reason} ×${count}`).join('、')
      warnThrottled('plant-fail',
        `种植模块：本轮有 ${summary.plantFailed} 格补种失败（${detail}）；` +
        `${summary.plantRetried > 0 ? `其中 ${summary.plantRetried} 格已立即重试（成功 ${summary.plantRetryOk} 格），` : ''}` +
        '持续出现请检查农田布局/站位', 'warn')
    }

    // 够不到是最常见也最容易被忽略的问题（田里没留走道），必须汇总告警而不是只写在 info 里。
    if (summary.unreachable > 0) {
      warnThrottled('unreachable',
        `种植模块：本轮有 ${summary.unreachable} 格作物/空地够不到，已跳过；` +
        '请在农田里留出可站立的走道（机器人不会踩作物和耕地）', 'warn')
    }

    if (pending.length > 0) {
      const byCrop = new Map()
      for (const item of pending) byCrop.set(item.crop, (byCrop.get(item.crop) || 0) + 1)
      const detail = [...byCrop].map(([crop, count]) => `${crop} ${count} 格`).join('、')
      warnThrottled('no-seed',
        `种植模块：有 ${pending.length} 格无法补种，背包里没有对应种子（${detail}）；` +
        '收获物/掉落物可能没捡到，请检查或手动补种', 'error')
    }

    // ---------------- 6. 存箱 + 丢多余种子 ----------------
    // 把本轮没补上的格数带上：这些种子下一轮还要用，不能提前倒掉。
    if (!aborted()) await runDisposition(summary, unfilledNeeds)

    return summary
  }

  async function runCycle (job = null) {
    if (stopped || running || !control.isActive()) return
    if (!bot.entity || (typeof bot.health === 'number' && bot.health <= 0)) {
      scheduleNext(30000)
      return
    }

    // 移动能力可能在上一次 spawn 时还没初始化好（inject_allowed 顺序异常）；
    // 这种情况不能一次性放弃，定时重试直到可用。
    if (!movement || !movement.available) {
      warnThrottled('movement-unavailable',
        `种植模块：移动能力不可用（${movement ? movement.unavailableReason : '未注入移动服务'}），60 秒后重试`, 'warn')
      scheduleNext(60000)
      return
    }
    if (!movementRecoveredLogged) {
      movementRecoveredLogged = true
      // 只在“启动时不可用、后来恢复”时才有意义；正常启动不会重复打印。
      if (!startupLogged) logger.info('种植模块：移动能力已就绪，开始执行周期')
    }

    running = true
    currentJob = job
    cycleAbort = false
    respawnPending = false
    cycleStart = Date.now()
    cycleDeadline = cycleStart + feature.maxCycleMs
    consecutivePathTimeouts = 0
    stuckSkip = false
    let summary = null

    try {
      // dryRun 只读：不改共享的 pathfinder 配置，避免影响同连接上别的模块。
      if (!feature.dryRun) applyCropAvoidance()
      if (!feature.dryRun) await movement.waitForChunks(20000)
      // 上一轮可能把角色卡在田里/水沟里：开轮先尝试自己走回走道，别带着卡住的状态继续。
      if (!feature.dryRun && !aborted()) {
        if (isInWaterAt() || isStandingInsideFarm(bot.entity.position)) {
          await recoverFromUnsafePosition('周期开始')
        }
      }
      summary = await executeCycle()
    } catch (err) {
      const yielded = Boolean(job && (job.preempted || job.stopped))
      if (!stopped && control.isActive() && !cycleAbort && !yielded) {
        logger.error(`种植模块：周期异常：${err.stack || err.message}`)
      } else {
        logger.debug(`种植模块：周期中止：${err.message}`)
      }
    } finally {
      running = false
      const preempted = Boolean(job && job.preempted)
      const yielded = Boolean(job && (job.preempted || job.stopped))
      currentJob = null
      const elapsed = Date.now() - cycleStart
      if (summary) {
        // 死亡/超时/连接结束/插队也会走到这里：必须和“正常跑完”区分开，
        // 否则日志里只看得到半截统计，运维会误以为周期正常完成。
        const abortedCycle = Boolean(summary.aborted || summary.timedOut) || yielded ||
          stopped || cycleAbort || !control.isActive()
        const prefix = summary.dryRun ? '[dryRun] ' : (abortedCycle ? '[中止] ' : '')
        const extras = []
        if (summary.unloaded > 0) extras.push(`未加载 ${summary.unloaded}`)
        if (summary.obstructed > 0) extras.push(`被其他方块占用 ${summary.obstructed}`)
        if (summary.notPlot > 0) extras.push(`非作物土壤 ${summary.notPlot}`)
        if (summary.ageUnknown > 0) extras.push(`读不出成熟度 ${summary.ageUnknown}`)
        if (summary.harvestFailed > 0) extras.push(`收获失败 ${summary.harvestFailed}`)
        if (summary.plantFailed > 0) extras.push(`补种失败 ${summary.plantFailed}`)
        if (summary.plantRetried > 0) extras.push(`补种重试 ${summary.plantRetried}（成功 ${summary.plantRetryOk}）`)
        const line = `${prefix}种植周期${abortedCycle ? '中止' : '完成'}` +
          `${preempted ? '（插队）' : ''}：` +
          `扫描 ${summary.scanned} 个作物点位（${summary.farms} 块田），` +
          `成熟 ${summary.mature}，生长中 ${summary.growing}，收获 ${summary.harvested}，补种 ${summary.planted}，` +
          `补空地 ${summary.filled}，存箱 ${summary.deposited}，丢多余种子 ${summary.trashed}，` +
          `捡掉落 ${summary.collected}，够不到 ${summary.unreachable}，跳过 ${summary.skipped}，` +
          `${extras.length ? `${extras.join('，')}，` : ''}耗时 ${formatDuration(elapsed)}`
        if (abortedCycle) logger.warn(line)
        else logger.info(line)
        if (summary.timedOut) {
          logger.warn(`种植模块：本轮达到 maxCycleMs=${feature.maxCycleMs}ms，剩余格子留给下一轮`)
        }
      }
      // 被插队中断的周期由队列放回队首，进食结束后立刻继续；这里不能再排下一次，
      // 否则同一次中断会让队列里多出一轮。让出（含连接结束）时也不排。
      if (!yielded && !stopped && control.isActive()) {
        // 本轮提前结束但仍有成熟作物没处理：卡住、背包满、超时。别等满 intervalMs，
        // 90 秒后重试剩余点位（背包满的那批此时已经存过箱、腾出空间了）。
        const earlyRetry = stuckSkip || Boolean(summary && (summary.inventoryFull || summary.timedOut))
        const nextDelay = respawnPending ? 10000 : (earlyRetry ? STUCK_RETRY_MS : feature.intervalMs)
        if (earlyRetry && !respawnPending) {
          const why = stuckSkip ? '卡住' : (summary && summary.inventoryFull ? '背包满' : '单轮超时')
          logger.info(`种植模块：本轮因${why}提前结束，${Math.round(STUCK_RETRY_MS / 1000)} 秒后重试剩余点位`)
        }
        respawnPending = false
        scheduleNext(nextDelay)
      }
    }
  }

  return {
    start () {
      if (stopped || started) return
      started = true
      const totalPlots = farms.reduce((sum, farm) => sum + farmVolume(farm), 0)
      control.onSpawn(() => {
        if (stopped) return
        // pathfinder 在 inject_allowed 之后才真正注入；可用性检查必须放到进服之后。
        // 万一这次真的没就绪（注入顺序异常），不要一次性放弃：定时重试。
        if (!movement || !movement.available) {
          logger.error(`种植模块：移动能力不可用（${movement ? movement.unavailableReason : '未注入移动服务'}），` +
            '每 60 秒重试一次')
          scheduleNext(60000)
          return
        }
        if (!feature.dryRun) applyCropAvoidance()
        bot.on('death', onDeath)
        bot.on('respawn', onRespawn)
        startupLogged = true
        if (feature.dryRun) {
          logger.info(`种植模块已启用：dryRun 演练模式，${farms.length} 块农田（共 ${totalPlots} 格区域），不会移动/破坏/存放`)
        } else {
          logger.info(`种植模块已启用：${farms.length} 块农田（共 ${totalPlots} 格区域），${chestPoints.length} 个容器，` +
            (queue
              ? `每 ${Math.round(feature.intervalMs / 1000)}s 入队一次（任务队列调度），`
              : `每 ${Math.round(feature.intervalMs / 1000)}s 一轮，`) +
            `作物 ${registry.names.join('/') || '无'}` +
            `${feature.storeByproducts ? '，副产物（小麦种子/甜菜种子/毒马铃薯）也存箱' : ''}` +
            `${feature.avoidCrops === false ? '，未开启作物避让' : '，寻路会避开作物'}`)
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
      clearCropAvoidance()
      if (movement) movement.stop()
    }
  }
}

module.exports = {
  name: 'farm',
  scope: 'connection',
  description: '按农田区域自动收获成熟作物、补种同类作物、存箱并丢弃多余种子',

  // 点位/作物表：farm/{crops,farms,chests}/*.toml，每个文件一项；
  // 文件名（去掉 .toml）会成为作物名/农田名，方便日志里区分。
  collections: {
    crops: { dir: 'crops', labelKey: 'name' },
    farms: { dir: 'farms', labelKey: 'name' },
    chests: { dir: 'chests' }
  },

  defaults: {
    enabled: false,
    intervalMs: 300000,
    maxCycleMs: 600000,
    // 作物表：结构见文件开头的 DEFAULT_CROPS 注释；整表替换即可增删作物。
    crops: DEFAULT_CROPS,
    // 每种种子在背包里至少留几组（1 组 = 64 个）。种子≠收获物的多余部分进垃圾桶，
    // 种子=收获物的多余部分存收获箱；留一组保证随时能补种。
    keepSeedStacks: 1,
    // true=把小麦种子/甜菜种子/毒马铃薯当成收获物：存进收获箱并加入背包白名单；
    // false=不存箱、不进白名单（多余种子仍按原规则丢垃圾箱，毒马铃薯交给背包清理）。
    storeByproducts: false,
    collectDrops: true,
    dropRadius: 4,
    dropWaitMs: 1500,
    maxPlotsPerCycle: 0,
    avoidCrops: true,
    fillEmpty: true,
    chestTypes: null,
    dryRun: false,
    pathTimeoutMs: 30000,
    actionTimeoutMs: 15000,
    farms: [],
    chests: []
  },

  validate,

  create,

  // 纯函数/常量导出：单测与工具脚本复用
  DEFAULT_CROPS,
  DEFAULT_CROP_REGISTRY,
  DEFAULT_CROP_BLOCKS,
  HAZARD_BLOCK_NAMES,
  CHEST_BLOCKS,
  MAX_FARMS,
  MAX_CROPS,
  MAX_REGION_VOLUME,
  SEED_STACK_SIZE,
  UNREACHABLE_COOLDOWN_MS,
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
  buildCropRegistry,
  applyByproducts,
  BYPRODUCTS,
  planInventoryDisposition,
  whitelistedItems,
  registerWhitelist,
  findApproachPositions,
  boundingArea,
  isSeedItem,
  isProductItem,
  isToolItem,
  isPassableBlock,
  isStandableBase
}
