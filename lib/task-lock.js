'use strict'

// 连接级任务互斥锁。
//
// 背景：同一个连接上可能有多个“会操作角色”的模块（自动进食、砍树、以后还会有
// 更多生产任务）。它们都依赖 bot.equip / bot.dig / bot.openContainer 这类
// 有状态的操作，如果同时执行会互相打断（例如 autoEat 会关闭当前打开的箱子）。
//
// 约定：
//   * 任务在“关键动作”前后 acquire / release，而不是在整个长任务期间一直持有；
//   * 后台型任务（autoEat）用 tryAcquire，拿不到锁就跳过本轮，不排队；
//   * 生产任务用 acquire(name, timeoutMs)，短暂等待前一个动作结束；
//   * 连接结束时调用 cancelAll()，让还在排队的任务立即失败，避免悬挂。
//
// 锁只做互斥，不做并发限流、不做优先级；保持简单可预测。

class TaskLock {
  constructor () {
    this.current = null
    this.waiters = []
  }

  isBusy () {
    return this.current !== null
  }

  currentTask () {
    return this.current
  }

  /**
   * 立即获取锁；失败返回 null，不排队。
   * @param {string} name 任务名（用于日志/诊断）
   * @returns {Function|null} 释放函数
   */
  tryAcquire (name) {
    if (this.current !== null) return null
    this.current = name
    return this._makeRelease(name)
  }

  /**
   * 获取锁；被占用时排队等待。
   * @param {string} name 任务名
   * @param {number} [timeoutMs] 排队超时；0 表示一直等
   * @returns {Promise<Function>} 释放函数
   */
  acquire (name, timeoutMs = 0) {
    const immediate = this.tryAcquire(name)
    if (immediate) return Promise.resolve(immediate)

    return new Promise((resolve, reject) => {
      const waiter = {
        name,
        resolve,
        reject,
        timer: null,
        settled: false,
        release: null
      }

      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (waiter.settled) return
          waiter.settled = true
          const index = this.waiters.indexOf(waiter)
          if (index !== -1) this.waiters.splice(index, 1)
          reject(new Error(`等待任务锁超时（${timeoutMs}ms，当前任务：${this.current || '无'}）`))
        }, timeoutMs)
        if (typeof waiter.timer.unref === 'function') waiter.timer.unref()
      }

      waiter.resolve = (release) => {
        waiter.settled = true
        if (waiter.timer) clearTimeout(waiter.timer)
        waiter.timer = null
        resolve(release)
      }
      this.waiters.push(waiter)
    })
  }

  /**
   * 释放当前锁并唤醒下一个等待者。
   * 只有锁的持有者能释放；重复释放/释放别人的锁会被忽略。
   */
  _release (name) {
    if (this.current !== name) return
    this.current = null

    while (this.waiters.length > 0) {
      const next = this.waiters.shift()
      if (next.settled) continue
      this.current = next.name
      const release = this._makeRelease(next.name)
      next.release = release
      next.resolve(release)
      return
    }
  }

  _makeRelease (name) {
    let released = false
    return () => {
      if (released) return
      released = true
      this._release(name)
    }
  }

  /**
   * 连接结束时取消所有等待者。当前持锁者的释放函数之后会变成空操作。
   * @param {string} [reason]
   */
  cancelAll (reason = '连接已结束') {
    this.current = null
    for (const waiter of this.waiters.splice(0)) {
      if (waiter.settled) continue
      waiter.settled = true
      if (waiter.timer) clearTimeout(waiter.timer)
      waiter.timer = null
      waiter.reject(new Error(reason))
    }
  }
}

module.exports = { TaskLock }
