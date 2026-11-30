'use strict'

// 功能模块：任务队列（taskQueue）。
//
// 负责给同一个连接上的“会操作角色”的周期任务排队：treeFarm / farm 的周期到了
// 只入队，由队列依次执行；autoEat 的进食任务优先级最高，可以插队。
//
// 队列本身不产生任何游戏动作，关闭后各模块会退回“各自定时跑一轮”的旧行为，
// 仍然靠 TaskLock 互斥关键动作——只是两轮周期会交错执行。
//
// 配置：data/config/taskQueue/config.toml
//   enabled = true          关闭后不使用队列（退回旧行为）
//   allowDuplicate = false  队列里已有同名任务时不再入队；true = 每次周期都入队

const { TaskQueue, PRIORITY } = require('../task-queue')

module.exports = {
  name: 'taskQueue',
  scope: 'connection',
  description: '把砍树/种植等周期任务排成队列依次执行，并允许进食插队',

  defaults: {
    enabled: true,
    allowDuplicate: false
  },

  validate (feature) {
    const problems = []
    if (typeof feature.allowDuplicate !== 'boolean') {
      problems.push(`allowDuplicate 必须是 true/false，收到 ${JSON.stringify(feature.allowDuplicate)}`)
    }
    return problems
  },

  create ({ logger, featureConfig, control }) {
    const queue = new TaskQueue({
      logger,
      allowDuplicate: featureConfig.allowDuplicate
    })

    // 共享给同一连接上后创建的模块（treeFarm / farm / autoEat ...）。
    // connection.js 为每个连接创建一个 services 对象，模块之间不直接互相引用。
    if (control.services && typeof control.services === 'object') {
      control.services.queue = queue
      control.addCleanup(() => {
        if (control.services.queue === queue) control.services.queue = null
      })
    }

    logger.info(`任务队列已启用：串行执行各模块周期任务，` +
      `同名任务${featureConfig.allowDuplicate ? '允许重复入队' : '不重复入队'}`)

    return {
      // 队列在 create() 里就绪，不需要等进服
      start () {},

      stop () {
        queue.stop('连接结束')
        // 连接结束/模块停止后，后创建的模块不应再拿到一个已经停止的队列。
        if (control.services && control.services.queue === queue) control.services.queue = null
      },

      // 供单测/诊断使用
      queue,
      status: () => queue.snapshot()
    }
  },

  // 单测与工具脚本直接复用
  TaskQueue,
  PRIORITY
}
