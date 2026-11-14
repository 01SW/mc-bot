'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { depositItemsToContainers } = require('../lib/features/trash')

test('depositItemsToContainers 把物品存入最近容器并返回剩余', async () => {
  const calls = []
  const block = { name: 'chest', position: new Vec3(1, 64, 0) }
  const container = {
    async deposit (type, metadata, count, nbt) {
      calls.push({ type, metadata, count, nbt })
    },
    async close () {}
  }
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    currentWindow: null,
    blockAt: () => block,
    async openContainer () { return container }
  }
  const movement = { available: true, async gotoNear () {} }
  const entries = [{ item: { type: 'birch_sapling', metadata: 0, nbt: null }, count: 5 }]

  const result = await depositItemsToContainers(bot, [{ x: 1, y: 64, z: 0 }], entries, {
    movement,
    containerTypes: new Set(['chest']),
    logger: null
  })

  assert.strictEqual(result.deposited, 5)
  assert.deepStrictEqual(result.remaining, [])
  assert.deepStrictEqual(calls, [{ type: 'birch_sapling', metadata: 0, count: 5, nbt: null }])
})
