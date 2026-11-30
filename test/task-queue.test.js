'use strict'

// 任务队列（lib/task-queue.js）单测：串行、优先级、去重、插队让出、停止。

const test = require('node:test')
const assert = require('node:assert')

const { TaskQueue, PRIORITY } = require('../lib/task-queue')
const taskQueueFeature = require('../lib/features/task-queue')

const silentLogger = { debug () {}, info () {}, warn () {}, error () {} }

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function waitFor (predicate, timeoutMs = 2000, intervalMs = 10) {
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

test('任务队列：同一时刻只跑一个任务，同优先级按入队顺序', async () => {
  const queue = new TaskQueue({ logger: silentLogger })
  const events = []
  let concurrent = 0
  let maxConcurrent = 0

  const makeTask = (name) => async () => {
    concurrent++
    maxConcurrent = Math.max(maxConcurrent, concurrent)
    events.push(`${name}:start`)
    await wait(10)
    events.push(`${name}:end`)
    concurrent--
  }

  queue.register('a', { label: 'A', priority: PRIORITY.NORMAL, run: makeTask('a') })
  queue.register('b', { label: 'B', priority: PRIORITY.NORMAL, run: makeTask('b') })

  queue.enqueue('a')
  queue.enqueue('b')
  await queue.waitIdle()

  assert.deepStrictEqual(events, ['a:start', 'a:end', 'b:start', 'b:end'])
  assert.strictEqual(maxConcurrent, 1, '任务必须串行执行')
})

test('任务队列：紧急任务优先于普通任务执行', async () => {
  const queue = new TaskQueue({ logger: silentLogger })
  const order = []
  queue.register('normal', { priority: PRIORITY.NORMAL, run: async () => { order.push('normal') } })
  queue.register('urgent', { priority: PRIORITY.URGENT, run: async () => { order.push('urgent') } })
  queue.register('background', { priority: PRIORITY.BACKGROUND, run: async () => { order.push('background') } })

  // 同一轮事件循环内入队，执行顺序应按优先级而不是入队顺序
  queue.enqueue('background')
  queue.enqueue('normal')
  queue.enqueue('urgent')
  await queue.waitIdle()

  assert.deepStrictEqual(order, ['urgent', 'normal', 'background'])
})

test('任务队列：默认不允许重复，队列里已有同名任务时忽略入队', async () => {
  const queue = new TaskQueue({ logger: silentLogger })
  let runs = 0
  let gate
  const gatePromise = new Promise((resolve) => { gate = resolve })

  queue.register('farm', {
    priority: PRIORITY.NORMAL,
    run: async () => {
      runs++
      await gatePromise
    }
  })

  assert.strictEqual(queue.enqueue('farm'), true)
  await waitFor(() => runs === 1)
  // 正在执行时再次入队：默认去重
  assert.strictEqual(queue.enqueue('farm'), false)
  assert.strictEqual(runs, 1)

  queue.enqueue('farm') // 被去重
  gate()
  await queue.waitIdle()
  assert.strictEqual(runs, 1, '重复入队不应多跑一轮')
  assert.strictEqual(queue.stats.skipped, 2)
})

test('任务队列：allowDuplicate=true 时每次入队都增加一个待执行项', async () => {
  const queue = new TaskQueue({ logger: silentLogger, allowDuplicate: true })
  let runs = 0
  let gate
  const gatePromise = new Promise((resolve) => { gate = resolve })

  queue.register('farm', {
    priority: PRIORITY.NORMAL,
    run: async () => {
      runs++
      await gatePromise
    }
  })

  queue.enqueue('farm')
  await waitFor(() => runs === 1)
  queue.enqueue('farm')
  queue.enqueue('farm')
  assert.strictEqual(queue.snapshot().pending.length, 2)

  gate()
  await waitIdleWithGate(queue, () => runs >= 3)
  assert.strictEqual(runs, 3)
})

/** waitIdle 在 gate resolve 之后才可能真正空闲，这里用轮询等更稳。 */
async function waitIdleWithGate (queue, predicate) {
  await waitFor(predicate, 3000)
  await queue.waitIdle()
}

test('任务队列：紧急任务插队，正在执行的任务在安全点让出后回到队首继续', async () => {
  const queue = new TaskQueue({ logger: silentLogger, yieldWarnMs: 0 })
  const events = []
  let chopRuns = 0
  queue.register('chop', {
    label: '砍树',
    priority: PRIORITY.NORMAL,
    run: async (job) => {
      chopRuns++
      events.push('chop:start')
      if (chopRuns === 1) {
        while (!job.preempted) await wait(5)
        events.push('chop:paused')
      }
    },
    interrupt: () => events.push('chop:interrupt')
  })
  queue.register('eat', {
    label: '进食',
    priority: PRIORITY.URGENT,
    preemptible: false,
    run: async () => {
      events.push('eat:start')
      await wait(10)
      events.push('eat:end')
    }
  })

  queue.enqueue('chop')
  await waitFor(() => events.includes('chop:start'))

  const accepted = queue.enqueue('eat')
  assert.strictEqual(accepted, true)
  await queue.waitIdle()

  assert.deepStrictEqual(events.slice(0, 6),
    ['chop:start', 'chop:interrupt', 'chop:paused', 'eat:start', 'eat:end', 'chop:start'],
    '插队顺序：中断 -> 进食 -> 被中断任务从队首继续')
  assert.strictEqual(queue.snapshot().stats.preempted, 1)
})

test('任务队列：等待插队任务时，被中断的任务不会排到其他待执行任务后面', async () => {
  const queue = new TaskQueue({ logger: silentLogger, yieldWarnMs: 0 })
  const events = []
  let chopRuns = 0
  queue.register('chop', {
    priority: PRIORITY.NORMAL,
    run: async (job) => {
      chopRuns++
      events.push('chop:start')
      if (chopRuns === 1) {
        while (!job.preempted) await wait(5)
        events.push('chop:paused')
      }
    }
  })
  queue.register('farm', {
    priority: PRIORITY.NORMAL,
    run: async () => {
      events.push('farm:start')
      await wait(10)
      events.push('farm:end')
    }
  })
  queue.register('eat', {
    priority: PRIORITY.URGENT,
    preemptible: false,
    run: async () => { events.push('eat') }
  })

  queue.enqueue('chop')
  await waitFor(() => events.includes('chop:start'))
  queue.enqueue('farm') // 排在砍树后面
  queue.enqueue('eat') // 插队
  await queue.waitIdle()

  assert.deepStrictEqual(events, ['chop:start', 'chop:paused', 'eat', 'chop:start', 'farm:start', 'farm:end'])
})

test('任务队列：任务抛异常不会卡住队列', async () => {
  const errors = []
  const queue = new TaskQueue({
    logger: { debug () {}, info () {}, warn () {}, error (message) { errors.push(message) } }
  })
  const order = []
  queue.register('bad', { priority: PRIORITY.NORMAL, run: async () => { throw new Error('boom') } })
  queue.register('good', { priority: PRIORITY.NORMAL, run: async () => { order.push('good') } })

  queue.enqueue('bad')
  queue.enqueue('good')
  await queue.waitIdle()

  assert.deepStrictEqual(order, ['good'])
  assert.strictEqual(errors.length, 1)
  assert.match(errors[0], /boom/)
  assert.strictEqual(queue.snapshot().stats.failed, 1)
})

test('任务队列：未注册的任务会被忽略，注册缺少 run 会报错', async () => {
  const queue = new TaskQueue({ logger: silentLogger })
  assert.strictEqual(queue.enqueue('unknown'), false)
  assert.throws(() => queue.register('bad', { label: 'X' }), /run\(job\)/)
  assert.strictEqual(queue.enqueue('unknown'), false)
})

test('任务队列：stop 清空待执行任务并通知正在执行的任务退出', async () => {
  const queue = new TaskQueue({ logger: silentLogger })
  const events = []
  queue.register('slow', {
    priority: PRIORITY.NORMAL,
    run: async (job) => {
      events.push('slow:start')
      while (!job.stopped) await wait(5)
      events.push('slow:stop')
    }
  })
  queue.register('never', { priority: PRIORITY.NORMAL, run: async () => { events.push('never') } })

  queue.enqueue('slow')
  await waitFor(() => events.includes('slow:start'))
  queue.enqueue('never')
  assert.strictEqual(queue.snapshot().pending.length, 1)

  queue.stop('连接结束')
  assert.strictEqual(queue.snapshot().pending.length, 0)
  await queue.waitIdle()

  assert.deepStrictEqual(events, ['slow:start', 'slow:stop'])
  assert.strictEqual(queue.enqueue('never'), false, '停止后不能再入队')
})

test('taskQueue 模块：create 会把队列放到共享服务，stop 时清理；配置校验 allowDuplicate', () => {
  assert.strictEqual(taskQueueFeature.name, 'taskQueue')
  assert.strictEqual(taskQueueFeature.defaults.enabled, true)
  assert.strictEqual(taskQueueFeature.defaults.allowDuplicate, false)

  assert.deepStrictEqual(taskQueueFeature.validate({ allowDuplicate: true }), [])
  assert.strictEqual(taskQueueFeature.validate({ allowDuplicate: 1 }).length, 1)

  const control = {
    services: {},
    addCleanup (fn) { this.cleanup = fn }
  }
  const instance = taskQueueFeature.create({
    logger: silentLogger,
    featureConfig: { ...taskQueueFeature.defaults },
    control
  })
  assert.ok(control.services.queue instanceof TaskQueue, '队列应挂到 control.services.queue')
  instance.stop()
  assert.strictEqual(control.services.queue, null)
})

test('taskQueue 注册在 treeFarm / farm / autoEat 之前，保证它们 create() 时能拿到队列', () => {
  const { listFeatures } = require('../lib/features')
  const names = listFeatures().map((feature) => feature.name)
  const index = names.indexOf('taskQueue')
  assert.ok(index > -1, 'taskQueue 必须注册')
  for (const name of ['autoEat', 'treeFarm', 'farm']) {
    assert.ok(index < names.indexOf(name), `taskQueue 应早于 ${name}`)
  }
})

test('任务队列：单个任务可以覆盖全局去重策略，enqueue 参数优先级最高', async () => {
  const queue = new TaskQueue({ logger: silentLogger, allowDuplicate: false })
  const events = []
  let gate
  const gatePromise = new Promise((resolve) => { gate = resolve })
  queue.register('mining', {
    priority: PRIORITY.NORMAL,
    // 新模块可以只让自己的任务允许重复，不影响其他模块
    allowDuplicate: true,
    run: async () => {
      events.push('mining')
      await gatePromise
    }
  })
  queue.register('scan', {
    priority: PRIORITY.NORMAL,
    run: async () => { events.push('scan') }
  })

  queue.enqueue('mining')
  await waitFor(() => events.length === 1)
  // 执行中再入队：allowDuplicate=true 的任务应接受
  assert.strictEqual(queue.enqueue('mining'), true)
  // 该任务去重仍按全局/参数：第一次可以，第二次被去重
  assert.strictEqual(queue.enqueue('scan'), true)
  assert.strictEqual(queue.enqueue('scan'), false)
  assert.strictEqual(queue.enqueue('scan', { allowDuplicate: true }), true)

  gate()
  await waitFor(() => events.filter((name) => name === 'mining').length === 2 && events.filter((name) => name === 'scan').length === 2)
  await queue.waitIdle()
  assert.deepStrictEqual(events.slice().sort(), ['mining', 'mining', 'scan', 'scan'])
})
