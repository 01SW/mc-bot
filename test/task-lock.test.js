'use strict'

const test = require('node:test')
const assert = require('node:assert')

const { TaskLock } = require('../lib/task-lock')

test('TaskLock 同一时刻只允许一个任务，释放后按顺序唤醒', async () => {
  const lock = new TaskLock()
  const releaseA = lock.tryAcquire('A')
  assert.ok(releaseA, '空闲时应能立即获取')
  assert.strictEqual(lock.isBusy(), true)
  assert.strictEqual(lock.currentTask(), 'A')
  assert.strictEqual(lock.tryAcquire('B'), null, '占用中 tryAcquire 应失败')

  let gotB = false
  const waitB = lock.acquire('B', 1000).then((release) => {
    gotB = true
    assert.strictEqual(lock.currentTask(), 'B')
    return release
  })

  assert.strictEqual(gotB, false, 'A 未释放时 B 不能拿到锁')
  releaseA()
  const releaseB = await waitB
  assert.strictEqual(gotB, true)
  releaseB()
  assert.strictEqual(lock.isBusy(), false)
})

test('TaskLock 排队超时会报错，且不会影响当前持有者', async () => {
  const lock = new TaskLock()
  const release = lock.tryAcquire('A')
  await assert.rejects(lock.acquire('B', 50), /等待任务锁超时/)
  assert.strictEqual(lock.currentTask(), 'A')
  release()
  assert.strictEqual(lock.isBusy(), false)
})

test('TaskLock cancelAll 会拒绝等待者，当前锁被清空', async () => {
  const lock = new TaskLock()
  const release = lock.tryAcquire('A')
  const waiting = lock.acquire('B', 5000)
  lock.cancelAll('连接结束')
  await assert.rejects(waiting, /连接结束/)
  assert.strictEqual(lock.isBusy(), false)
  release() // 重复/延迟释放是安全的
})

test('TaskLock 重复释放不会释放别人的锁', () => {
  const lock = new TaskLock()
  const releaseA = lock.tryAcquire('A')
  releaseA()
  const releaseB = lock.tryAcquire('B')
  releaseA() // 已释放，且名字不同，应无效果
  assert.strictEqual(lock.currentTask(), 'B')
  releaseB()
})
