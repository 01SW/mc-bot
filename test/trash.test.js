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

test('depositItemsToContainers：锁只覆盖“开箱 -> 存入 -> 关箱”，走路不持锁', async () => {
  const events = []
  const block = { name: 'chest', position: new Vec3(6, 64, 0) }
  const container = {
    async deposit () { events.push('deposit') },
    async close () { events.push('close') }
  }
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    currentWindow: null,
    blockAt: () => block,
    async openContainer () { events.push('open'); return container }
  }
  const movement = {
    available: true,
    async gotoNear () { events.push('walk') }
  }
  const tasks = {
    current: null,
    tryAcquire (name) {
      if (this.current) return null
      this.current = name
      events.push(`acquire:${name}`)
      return () => { this.current = null; events.push('release') }
    }
  }
  const entries = [{ item: { type: 'stick', metadata: 0, nbt: null }, count: 2 }]

  const result = await depositItemsToContainers(bot, [{ x: 6, y: 64, z: 0 }], entries, {
    movement,
    tasks,
    lockName: 'inventoryCleanup',
    lockMode: 'try',
    containerTypes: new Set(['chest'])
  })

  assert.strictEqual(result.deposited, 2)
  assert.strictEqual(result.busySkips, 0)
  // 走路必须在拿锁之前、释放锁之后不能再有动作
  assert.deepStrictEqual(events, ['walk', 'acquire:inventoryCleanup', 'open', 'deposit', 'close', 'release'])
  assert.strictEqual(tasks.current, null)
})

test('depositItemsToContainers：角色被占用时跳过容器并返回 busySkips', async () => {
  let opened = 0
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    currentWindow: null,
    blockAt: () => ({ name: 'chest', position: new Vec3(1, 64, 0) }),
    async openContainer () { opened++; return { async deposit () {}, async close () {} } }
  }
  const movement = { available: true, async gotoNear () {} }
  const tasks = { current: 'treeFarm.deposit', tryAcquire: () => null }

  const result = await depositItemsToContainers(
    bot,
    [{ x: 1, y: 64, z: 0 }],
    [{ item: { type: 'dirt', metadata: 0, nbt: null }, count: 5 }],
    { movement, tasks, lockMode: 'try', containerTypes: new Set(['chest']) }
  )

  assert.strictEqual(opened, 0)
  assert.strictEqual(result.deposited, 0)
  assert.strictEqual(result.busySkips, 1)
  assert.strictEqual(result.remaining[0].count, 5)
})

test('depositItemsToContainers：等待锁超时后不泄漏锁，也不会对后续容器重复等待', async () => {
  const { TaskLock } = require('../lib/task-lock')
  const tasks = new TaskLock()
  const releaseHolder = tasks.tryAcquire('treeFarm.dig')

  let opened = 0
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    currentWindow: null,
    blockAt: () => ({ name: 'chest', position: new Vec3(1, 64, 0) }),
    async openContainer () { opened++; return { async deposit () {}, async close () {} } }
  }
  const movement = { available: true, async gotoNear () {} }

  const result = await depositItemsToContainers(
    bot,
    [{ x: 1, y: 64, z: 0 }],
    [{ item: { type: 'birch_sapling', metadata: 0, nbt: null }, count: 3 }],
    { movement, tasks, lockName: 'treeFarm.surplus', lockTimeoutMs: 50, containerTypes: new Set(['chest']) }
  )

  assert.strictEqual(opened, 0)
  assert.strictEqual(result.deposited, 0)
  assert.strictEqual(result.busySkips, 1)
  assert.strictEqual(result.remaining[0].count, 3)
  // 持锁方不受影响，等待方没有抢走或残留锁
  assert.strictEqual(tasks.currentTask(), 'treeFarm.dig')
  releaseHolder()
  assert.strictEqual(tasks.isBusy(), false)
})
