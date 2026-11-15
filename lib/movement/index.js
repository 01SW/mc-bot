'use strict'

// 基础移动能力（不属于某个 feature，所有连接都可以用）。
//
// 设计原则：
//   * 移动是“被动能力”：没有任务调用 goto 时，角色不会自己走；
//   * 物理默认开启，但控制键全部松开，所以原地待命时不会移动；
//   * 寻路只走地面/楼梯/梯子等常规路径，默认不挖方块、不搭方块、不跑酷，
//     避免为了抄近路把基地挖穿或把自己困住；
//   * movementGuard 判定要屏蔽移动包（block 模式）时，本服务直接标记为不可用，
//     任务应跳过而不是假装移动（客户端动了服务端没动只会更糟）；
//   * 同一连接的寻路请求串行执行：pathfinder 只有一个 goal，两个模块同时
//     goto 会互相取消（表现为 "The goal was changed before it could be
//     completed"）。这里用队列保证同一时刻只有一个寻路在跑，后到的请求
//     等前一个结束（成功/失败/超时）后自动开始。
//
// 任务模块通过 createMovement() 返回的对象使用：
//   await movement.gotoNear(position, 2, { timeoutMs: 30000 })
//   movement.stop()
//   movement.close()

const pathfinderModule = require('mineflayer-pathfinder')
const { pathfinder, Movements, goals } = pathfinderModule
const { GoalNear, GoalBlock } = goals
const { withTimeout, delay } = require('../util/async')
const { formatPosition } = require('../util/format')

const DEFAULT_PATH_TIMEOUT_MS = 30000
const DEFAULT_REACH = 4.4

const HAZARD_BLOCKS = [
  'lava',
  'fire',
  'soul_fire',
  'campfire',
  'soul_campfire',
  'magma_block',
  'cactus',
  'sweet_berry_bush',
  'powder_snow',
  'cobweb',
  'wither_rose'
]

class MovementUnavailableError extends Error {
  constructor (message) {
    super(message)
    this.name = 'MovementUnavailableError'
    this.code = 'MOVEMENT_UNAVAILABLE'
  }
}

class MovementTimeoutError extends Error {
  constructor (message) {
    super(message)
    this.name = 'MovementTimeoutError'
    this.code = 'MOVEMENT_TIMEOUT'
  }
}

/** 排队中的寻路被 stop()/close() 取消。 */
class MovementAbortedError extends Error {
  constructor (message) {
    super(message)
    this.name = 'MovementAbortedError'
    this.code = 'MOVEMENT_ABORTED'
  }
}

function configureMovements (bot) {
  const movements = new Movements(bot)
  // 只走路，不为了抄近路挖/搭方块；树场任务自己负责砍树。
  movements.canDig = false
  movements.allowParkour = false
  movements.allow1by1towers = false
  movements.allowSprinting = true
  movements.allowFreeMotion = false
  movements.canOpenDoors = false
  movements.maxDropDown = 4
  movements.scafoldingBlocks = []

  for (const name of HAZARD_BLOCKS) {
    const block = bot.registry && bot.registry.blocksByName && bot.registry.blocksByName[name]
    if (block) movements.blocksToAvoid.add(block.id)
  }

  return movements
}

/**
 * 创建一次连接内的移动服务。即使没有任务使用，也不会产生任何移动。
 *
 * @param {object} bot mineflayer bot
 * @param {object} logger
 * @param {{blocked?: boolean, reason?: string}} [options]
 * @returns {{
 *   available:boolean, unavailableReason:string|null,
 *   gotoNear:Function, gotoBlock:Function, stop:Function, close:Function,
 *   waitForChunks:Function, lookAt:Function, isMoving:Function,
 *   canReach:Function, movements:object|null
 * }}
 */
function createMovement (bot, logger, options = {}) {
  const blocked = Boolean(options.blocked)
  const blockedReason = options.reason || '本次连接已禁用移动包（movementGuard=block）'
  let available = false
  let closed = false
  let movements = null
  let unavailableReason = blocked ? blockedReason : '移动能力尚未初始化'
  // 寻路请求队列：moveChain 始终是“上一个请求结束”的 Promise；moveEpoch
  // 在 stop() 时自增，让还在排队、尚未开始的请求立即失败。
  let moveChain = Promise.resolve()
  let moveEpoch = 0

  function init () {
    if (closed || blocked) return
    try {
      if (!bot.pathfinder) {
        // inject_allowed 还没到，继续等；重复 loadPlugin 是幂等的。
        bot.loadPlugin(pathfinder)
      }
      if (!bot.pathfinder) {
        unavailableReason = '移动能力初始化失败：pathfinder 插件未注入'
        logger.error(unavailableReason)
        return
      }
      movements = configureMovements(bot)
      bot.pathfinder.setMovements(movements)
      available = true
      unavailableReason = null
    } catch (err) {
      unavailableReason = `移动能力初始化失败：${err.message}`
      logger.error(`移动能力初始化失败，本次连接不能执行需要移动的任务：${err.message}`)
    }
  }

  if (blocked) {
    logger.warn(`移动能力不可用：${blockedReason}`)
  } else if (bot.pathfinder) {
    // 其他插件或测试桩已经加载过 pathfinder，直接配置。
    init()
  } else {
    // mineflayer 的 loadPlugin 在 inject_allowed 之前只是排队；不能立刻读 bot.pathfinder。
    try {
      bot.loadPlugin(pathfinder)
      bot.once('inject_allowed', init)
    } catch (err) {
      unavailableReason = `移动能力初始化失败：${err.message}`
      logger.error(unavailableReason)
    }
  }

  function ensureAvailable () {
    if (closed) throw new MovementUnavailableError('连接已结束，移动服务不可用')
    if (!available || !bot.pathfinder) {
      throw new MovementUnavailableError(blocked ? blockedReason : '移动能力未初始化')
    }
  }

  /** 只中止当前寻路，不影响排队中的其他请求（寻路失败时用）。 */
  function abortCurrentPath () {
    if (!bot || !bot.pathfinder) return
    try {
      // 不要用 bot.pathfinder.stop()：它内部只是把 stopPathing 置为 true，
      // 下一次 setGoal 会在 resetPath 里被 stop() 清掉新目标，表现为后续
      // 所有 goto 立刻 "PathStopped"。清空目标可以立即停下，又不会污染下一次寻路。
      bot.pathfinder.setGoal(null)
    } catch { /* pathfinder 未加载或已停止 */ }
    try {
      bot.clearControlStates()
    } catch { /* 连接可能已关闭 */ }
  }

  /** 立即停止移动，并取消所有排队中、尚未开始的寻路请求。 */
  function stop () {
    moveEpoch += 1
    abortCurrentPath()
  }

  /**
   * 把一次寻路放到队尾；同一时刻只有一个 pathfinder.goto 在跑。
   * 排队期间连接关闭或被 stop() 时立即失败，不占用 pathfinder。
   */
  function enqueueMove (run) {
    const epoch = moveEpoch
    const queued = moveChain.then(() => {
      if (closed || !available) {
        throw new MovementUnavailableError(closed ? '连接已结束，移动服务不可用' : (unavailableReason || '移动能力不可用'))
      }
      if (epoch !== moveEpoch) {
        throw new MovementAbortedError('移动已停止，排队中的寻路已取消')
      }
      return run()
    })
    moveChain = queued.then(() => {}, () => {})
    return queued
  }

  async function gotoNear (position, range = 2, { timeoutMs = DEFAULT_PATH_TIMEOUT_MS } = {}) {
    ensureAvailable()
    if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y) || !Number.isFinite(position.z)) {
      throw new TypeError('gotoNear 需要有效的 x/y/z 坐标')
    }
    const goal = new GoalNear(position.x, position.y, position.z, Math.max(0, Number(range) || 0))
    return enqueueMove(async () => {
      try {
        await withTimeout(
          bot.pathfinder.goto(goal),
          timeoutMs,
          `寻路超时（目标 ${formatPosition(position)}，${timeoutMs}ms）`
        )
      } catch (err) {
        // 只清空当前目标，不能顺手取消别的模块排队的寻路。
        abortCurrentPath()
        if (/寻路超时/.test(err.message)) {
          throw new MovementTimeoutError(err.message)
        }
        throw err
      }
    })
  }

  async function gotoBlock (block, range = 2, options = {}) {
    if (!block || !block.position) throw new TypeError('gotoBlock 需要有效的方块')
    return gotoNear(block.position, range, options)
  }

  async function waitForChunks (timeoutMs = 30000) {
    if (!bot || typeof bot.waitForChunksToLoad !== 'function') return
    try {
      await withTimeout(bot.waitForChunksToLoad(), timeoutMs, `等待区块加载超时（${timeoutMs}ms）`)
    } catch (err) {
      logger.debug(`等待区块加载失败：${err.message}`)
    }
  }

  async function lookAt (position, timeoutMs = 5000) {
    if (!position || typeof bot.lookAt !== 'function') return
    const target = position.offset ? position.offset(0.5, 0.5, 0.5) : position
    try {
      await withTimeout(bot.lookAt(target, true), timeoutMs, `转向超时（${formatPosition(position)}）`)
    } catch (err) {
      logger.debug(`转向失败：${err.message}`)
    }
  }

  function canReach (block, maxDistance = DEFAULT_REACH) {
    if (!block || !block.position || !block.diggable) return false
    if (!bot || !bot.entity || !bot.entity.position) return false
    const eyeHeight = Number.isFinite(bot.entity.eyeHeight) ? bot.entity.eyeHeight : 1.62
    const eye = bot.entity.position.offset(0, eyeHeight, 0)
    const center = block.position.offset(0.5, 0.5, 0.5)
    return eye.distanceTo(center) <= maxDistance
  }

  /**
   * 如果机器人正站在树叶上，向下逐层破坏脚下的树叶，直到落到非树叶方块。
   * 树场里 pathfinder 有时会为了靠近原木走到树冠上；树冠离地 4 格以上时
   * 默认 maxDropDown 下不来，就会卡在树上，表现为“砍完却走不到箱子”。
   *
   * 只破坏脚下这一格树叶，不改变 pathfinder 的 canDig 配置，也不挖其他方块。
   * @returns {Promise<boolean>} 是否真的破坏过树叶
   */
  async function descendFromCanopy (maxSteps = 6) {
    if (!bot.entity || !bot.entity.position) return false
    let dug = false
    for (let step = 0; step < maxSteps; step++) {
      const below = bot.blockAt(bot.entity.position.offset(0, -1, 0))
      if (!below || !below.name.endsWith('_leaves')) break
      try {
        const digMs = typeof bot.digTime === 'function' ? Number(bot.digTime(below)) : 500
        const timeoutMs = Math.max(2000, (Number.isFinite(digMs) ? digMs : 500) + 2000)
        await withTimeout(bot.dig(below, true), timeoutMs, '清理脚下树叶超时')
        dug = true
        await delay(250)
      } catch (err) {
        logger.debug(`清理脚下树叶失败：${err.message}`)
        break
      }
    }
    if (dug) {
      logger.info('移动恢复：已从树冠向下清理树叶，尝试回到地面')
      await delay(400)
    }
    return dug
  }

  function close () {
    if (closed) return
    closed = true
    stop()
    try { bot.removeListener('inject_allowed', init) } catch { /* 连接已关闭 */ }
    available = false
  }

  return {
    get available () { return available && !closed },
    get unavailableReason () { return available ? null : (unavailableReason || blockedReason) },
    get movements () { return movements },
    gotoNear,
    gotoBlock,
    stop,
    close,
    waitForChunks,
    lookAt,
    canReach,
    descendFromCanopy,
    isMoving: () => Boolean(bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving())
  }
}

module.exports = {
  createMovement,
  configureMovements,
  MovementUnavailableError,
  MovementTimeoutError,
  MovementAbortedError,
  DEFAULT_REACH,
  HAZARD_BLOCKS
}
