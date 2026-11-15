'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.4')
const { createMovement, MovementAbortedError } = require('../lib/movement')

const silentLogger = { debug () {}, info () {}, warn () {}, error () {} }

function delay (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 假 pathfinder：goto 挂起直到测试手动 resolve，setGoal(null) 模拟
 * mineflayer-pathfinder 的“目标被取消”行为（拒绝挂起的 goto）。
 */
function makeFakeBot () {
  const gotoGoals = []
  let pending = null
  const pathfinder = {
    setMovements () {},
    setGoal (goal) {
      if (goal === null && pending) {
        const current = pending
        pending = null
        current.reject(new Error('The goal was changed before it could be completed!'))
      }
    },
    goto (goal) {
      gotoGoals.push(goal)
      return new Promise((resolve, reject) => { pending = { resolve, reject } })
    },
    isMoving: () => Boolean(pending)
  }
  const bot = {
    registry: mcData,
    pathfinder,
    clearControlStates () {},
    on () {},
    removeListener () {},
    loadPlugin () {}
  }
  return {
    bot,
    gotoGoals,
    resolveCurrent () {
      const current = pending
      pending = null
      if (current) current.resolve()
    },
    hasPending: () => Boolean(pending)
  }
}

test('同一连接的寻路请求串行执行，不会互相覆盖 goal', async () => {
  const fake = makeFakeBot()
  const movement = createMovement(fake.bot, silentLogger)

  const first = movement.gotoNear(new Vec3(1, 64, 1), 1, { timeoutMs: 5000 })
  const second = movement.gotoNear(new Vec3(2, 64, 2), 1, { timeoutMs: 5000 })
  await delay(0)

  assert.strictEqual(fake.gotoGoals.length, 1, '第二个请求必须等第一个结束')
  assert.strictEqual(movement.isMoving(), true)

  fake.resolveCurrent()
  await first
  await delay(0)
  assert.strictEqual(fake.gotoGoals.length, 2, '第一个结束后应自动开始第二个')

  fake.resolveCurrent()
  await second
  movement.close()
})

test('寻路超时只中止自己，不会取消排队中的其他请求', async () => {
  const fake = makeFakeBot()
  const movement = createMovement(fake.bot, silentLogger)

  const first = movement.gotoNear(new Vec3(1, 64, 1), 1, { timeoutMs: 30 })
  const second = movement.gotoNear(new Vec3(2, 64, 2), 1, { timeoutMs: 5000 })

  await assert.rejects(first, /寻路超时/)
  await delay(0)
  assert.strictEqual(fake.gotoGoals.length, 2, '超时后排队请求应继续执行')

  fake.resolveCurrent()
  await second
  movement.close()
})

test('stop() 立即取消当前和排队中的寻路', async () => {
  const fake = makeFakeBot()
  const movement = createMovement(fake.bot, silentLogger)

  const first = movement.gotoNear(new Vec3(1, 64, 1), 1, { timeoutMs: 5000 })
  const second = movement.gotoNear(new Vec3(2, 64, 2), 1, { timeoutMs: 5000 })
  await delay(0)

  movement.stop()
  await assert.rejects(first, /goal was changed|移动已停止/)
  await assert.rejects(second, (err) => err instanceof MovementAbortedError && err.code === 'MOVEMENT_ABORTED')
  assert.strictEqual(fake.gotoGoals.length, 1, '被取消的排队请求不应真的发起寻路')
  movement.close()
})

test('移动能力被屏蔽时 gotoNear 立即报错，不排队', async () => {
  const fake = makeFakeBot()
  const movement = createMovement(fake.bot, silentLogger, { blocked: true, reason: '测试屏蔽' })

  assert.strictEqual(movement.available, false)
  await assert.rejects(
    movement.gotoNear(new Vec3(0, 64, 0), 1, { timeoutMs: 1000 }),
    /测试屏蔽/
  )
  assert.strictEqual(fake.gotoGoals.length, 0)
  movement.close()
})

test('close() 后排队中的寻路请求失败，不会再次发起寻路', async () => {
  const fake = makeFakeBot()
  const movement = createMovement(fake.bot, silentLogger)

  const first = movement.gotoNear(new Vec3(1, 64, 1), 1, { timeoutMs: 5000 })
  const second = movement.gotoNear(new Vec3(2, 64, 2), 1, { timeoutMs: 5000 })
  await delay(0)

  movement.close()
  await assert.rejects(first)
  await assert.rejects(second, (err) => err.code === 'MOVEMENT_ABORTED' || err.code === 'MOVEMENT_UNAVAILABLE')
  assert.strictEqual(fake.gotoGoals.length, 1)
})
