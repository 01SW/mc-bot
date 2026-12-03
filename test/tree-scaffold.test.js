'use strict'

// 回归测试：垫脚方块（pillarUpOne）必须返回“坐标”（Vec3）。
// 之前它返回 mineflayer 的 Block 对象，后续拆除代码用 bot.blockAt(steps[i]) 当坐标用，
// world.getBlock() 直接返回 null —— 于是垫脚方块永远拆不掉，在树场里越积越多。

const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')

const { pillarUpOne } = require('../lib/features/tree-farm')

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }

function keyOf (x, y, z) {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`
}

/**
 * 造一个只够 pillarUpOne 用的最小世界：
 *   - 脚下 (-122031, 63, 82350) 是实心地面；
 *   - 脚/头 (-122031, 64..65, 82349) 是空气；
 *   - placeBlock 会把方块写进 world，blockAt 能读回来。
 */
function makeBot () {
  const world = new Map()
  world.set(keyOf(-122031, 63, 82349), 'smooth_stone')
  world.set(keyOf(-122031, 64, 82349), 'air')
  world.set(keyOf(-122031, 65, 82349), 'air')

  const bot = {
    entity: { position: new Vec3(-122030.5, 64, 82349.5), onGround: true },
    inventory: { items: () => [{ name: 'dirt', count: 64, slot: 0 }] },
    heldItem: null,
    blockAt (pos) {
      const x = Math.floor(pos.x); const y = Math.floor(pos.y); const z = Math.floor(pos.z)
      const name = world.get(keyOf(x, y, z))
      if (!name) return null
      return {
        name,
        position: new Vec3(x, y, z),
        boundingBox: name === 'air' ? 'empty' : 'block',
        diggable: name !== 'air'
      }
    },
    async equip () {},
    setControlState () {},
    async placeBlock (reference, face) {
      const p = reference.position.offset(face.x, face.y, face.z)
      world.set(keyOf(p.x, p.y, p.z), 'dirt')
    }
  }
  return bot
}

test('pillarUpOne 返回坐标（Vec3），拆除代码能直接用它取到方块', async () => {
  const bot = makeBot()
  const feature = { stepBlock: 'dirt', actionTimeoutMs: 2000 }
  const placed = await pillarUpOne(bot, feature, logger)

  assert.ok(placed, '垫高应该成功')
  assert.strictEqual(typeof placed.position, 'undefined', '返回值不能是 Block 对象')
  assert.strictEqual(placed.x, -122031)
  assert.strictEqual(placed.y, 64)
  assert.strictEqual(placed.z, 82349)

  // 关键：拆除循环里就是这么用的，必须能取到方块而不是 null
  const blockAtPlaced = bot.blockAt(placed)
  assert.ok(blockAtPlaced, 'bot.blockAt(返回的坐标) 不应该为 null')
  assert.strictEqual(blockAtPlaced.name, 'dirt')
})

test('pillarUpOne 脚下不是实心/没有垫脚方块时安全失败（返回 null）', async () => {
  const bot = makeBot()
  bot.inventory = { items: () => [] }
  const placed = await pillarUpOne(bot, { stepBlock: 'dirt', actionTimeoutMs: 500 }, logger)
  assert.strictEqual(placed, null)
})
