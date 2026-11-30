'use strict'

// 连接级任务队列（TaskQueue）。
//
// 背景：treeFarm / farm 这类“生产任务”各有自己的周期，但同一个角色同一时刻只能
// 做一件事。没有队列时它们只靠 TaskLock 互斥“关键动作”，两轮周期仍会交错执行
// （A 砍树走到一半、B 种植插进来收作物），日志互相穿插，很难判断当前在干什么，
// 也很难说清“先做哪个”。
//
// 约定：
//   * 模块把自己的周期任务 register() 到队列；周期到了只 enqueue()，不直接执行；
//   * 队列串行执行：同一时刻只跑一个任务，同优先级按入队顺序（FIFO）；
//   * 紧急任务（进食）可以插队：队列给正在执行的任务打 preempted 标记、调用它的
//     interrupt()（例如让寻路立刻停下），任务自己在下一个检查点退出；队列随即执行
//     插队任务，然后把被中断的任务放回队首，等插队任务完成后继续；
//   * 默认同一个任务不会重复入队（allowDuplicate=false）：队列里（含正在执行）已有
//     同名任务时忽略本次入队；allowDuplicate=true 时每次入队都会增加一个待执行项；
//   * 队列只做“任务级”串行，不替代 TaskLock：任务内部的关键动作仍要自己持锁，
//     因为 inventoryCleanup / trash 这类不经过队列的模块也会占用角色。
//
// 用法（模块侧）：
//
//   queue.register('treeFarm', {
//     label: '砍树',
//     priority: PRIORITY.NORMAL,
//     run: (job) => runCycle(job),
//     interrupt: () => movement.stop()
//   })
//   queue.enqueue('treeFarm')
//
//   async function runCycle (job) {
//     ...
//     if (job && job.preempted) return   // 在安全点让出
//   }
//
// 让出是“协作式”的：队列不能强行打断 JS 正在 await 的操作，只能通过 job.preempted
// 标记 + interrupt() 通知任务自己收手。因此任务必须在关键循环里检查 job.preempted，
// 并在检查点之间尽快返回。

const PRIORITY = {
  BACKGROUND: 0, // 后台任务：食物补货、背包清理等，闲下来才做
  NORMAL: 10, // 生产任务：砍树、种植
  URGENT: 100 // 紧急任务：进食；可以插队
}

// 只有 >= URGENT 的任务才会插队；低优先级任务永远排队。
const PREEMPT_MIN_PRIORITY = PRIORITY.URGENT
// 插队后正在执行的任务迟迟不让出时提醒一次，方便排查卡死。
const YIELD_WARN_MS = 10000

function labelOf (job) {
  return job ? job.label : '(无)'
}

class TaskQueue {
  /**
   * @param {object} [options]
   * @param {object} [options.logger] 带 debug/info/warn/error 的 logger
   * @param {boolean} [options.allowDuplicate=false] 是否允许同名任务重复入队
   * @param {number} [options.yieldWarnMs] 插队后等待让出的提醒阈值（测试可调小）
   */
  constructor ({ logger = null, allowDuplicate = false, yieldWarnMs = YIELD_WARN_MS } = {}) {
    this.logger = logger
    this.allowDuplicate = Boolean(allowDuplicate)
    this.yieldWarnMs = Number(yieldWarnMs) > 0 ? Number(yieldWarnMs) : YIELD_WARN_MS

    /** @type {Map<string, object>} 已注册的任务定义 */
    this.definitions = new Map()
    /** @type {object[]} 待执行任务（入队顺序；取任务时按优先级挑选） */
    this.pending = []
    /** @type {{job:object, ctx:object, def:object}|null} 正在执行的任务 */
    this.current = null

    this.stopped = false
    this.pumping = false
    this.pumpScheduled = false
    this.idleWaiters = []
    this.stats = { started: 0, completed: 0, failed: 0, preempted: 0, skipped: 0 }
  }

  _debug (message) {
    if (this.logger && typeof this.logger.debug === 'function') this.logger.debug(message)
  }

  _info (message) {
    if (this.logger && typeof this.logger.info === 'function') this.logger.info(message)
  }

  _warn (message) {
    if (this.logger && typeof this.logger.warn === 'function') this.logger.warn(message)
  }

  _error (message) {
    if (this.logger && typeof this.logger.error === 'function') this.logger.error(message)
  }

  /**
   * 注册一个可入队的任务。
   * @param {string} key 任务标识（模块名）
   * @param {{label?:string, priority?:number, run:Function, interrupt?:Function,
   *          preemptible?:boolean, allowDuplicate?:boolean}} definition
   *   run(job)        执行任务；job.preempted / job.stopped 为 true 时应尽快在安全点返回
   *   interrupt()     队列请求让出时立即调用（例如 movement.stop()），可省略
   *   preemptible     false 表示不允许被插队（默认 true）
   *   priority        默认优先级，可被 enqueue({priority}) 覆盖
   *   allowDuplicate  单个任务的去重策略；不填则跟随队列的 allowDuplicate
   * @returns {Function} 注销函数
   */
  register (key, definition) {
    if (!key || typeof key !== 'string') throw new TypeError('任务 key 必须是非空字符串')
    if (!definition || typeof definition.run !== 'function') {
      throw new TypeError(`任务 ${key} 必须提供 run(job) 函数`)
    }
    const def = {
      key,
      label: definition.label || key,
      priority: Number.isFinite(definition.priority) ? definition.priority : PRIORITY.NORMAL,
      run: definition.run,
      interrupt: typeof definition.interrupt === 'function' ? definition.interrupt : null,
      preemptible: definition.preemptible !== false,
      // undefined = 跟随队列配置；true/false = 该任务固定策略
      allowDuplicate: typeof definition.allowDuplicate === 'boolean'
        ? definition.allowDuplicate
        : undefined
    }
    this.definitions.set(key, def)
    return () => {
      if (this.definitions.get(key) === def) this.definitions.delete(key)
    }
  }

  /** 任务是否已注册。 */
  has (key) {
    return this.definitions.has(key)
  }

  /**
   * 任务是否已经在队列里（正在执行或等待执行）。
   * 默认去重就是靠它判断“队列中是否已经有这个任务”。
   */
  hasJob (key) {
    if (this.current && this.current.job.key === key) return true
    return this.pending.some((job) => job.key === key)
  }

  /**
   * 入队。
   * @param {string} key 已注册的任务标识
   * @param {{priority?:number, reason?:string, allowDuplicate?:boolean}} [options]
   * @returns {boolean} 是否真的入队（去重跳过 / 未注册 / 队列已停止时返回 false）
   */
  enqueue (key, options = {}) {
    if (this.stopped) return false
    const def = this.definitions.get(key)
    if (!def) {
      this._warn(`任务队列：未注册的任务 ${key}，已忽略`)
      return false
    }

    // 去重策略优先级：enqueue 参数 > 任务注册时的 allowDuplicate > 队列全局配置。
    const allowDuplicate = typeof options.allowDuplicate === 'boolean'
      ? options.allowDuplicate
      : (typeof def.allowDuplicate === 'boolean' ? def.allowDuplicate : this.allowDuplicate)
    if (!allowDuplicate && this.hasJob(key)) {
      this.stats.skipped++
      this._debug(`任务队列：${def.label} 已在队列中，忽略本次入队（去重）`)
      return false
    }

    const priority = Number.isFinite(options.priority) ? options.priority : def.priority
    const job = {
      key,
      label: def.label,
      priority,
      reason: options.reason || '',
      enqueuedAt: Date.now(),
      attempts: 0
    }

    // 紧急任务插队：请求当前任务在安全点让出。
    const current = this.current
    if (current && this._canPreempt(current, job)) {
      this._requestPreempt(current, job)
    }

    this.pending.push(job)
    this._debug(`任务队列：${job.label} 入队（优先级 ${priority}，待执行 ${this.pending.length}）` +
      `${job.reason ? `，原因：${job.reason}` : ''}`)
    this._schedulePump()
    return true
  }

  _canPreempt (current, job) {
    if (!current || current.ctx.preempted || current.ctx.stopped) return false
    if (!current.def.preemptible) return false
    if (job.priority < PREEMPT_MIN_PRIORITY) return false
    return job.priority > current.job.priority
  }

  _requestPreempt (current, urgentJob) {
    const ctx = current.ctx
    ctx.preempted = true
    ctx.preemptReason = urgentJob.label
    this._info(`任务队列：${urgentJob.label} 插队，暂停当前任务 ${current.job.label}`)

    if (typeof current.def.interrupt === 'function') {
      try {
        current.def.interrupt()
      } catch (err) {
        this._debug(`任务队列：${current.job.label} interrupt 异常：${err && err.message}`)
      }
    }

    if (this.yieldWarnMs > 0) {
      current.yieldWarnTimer = setTimeout(() => {
        if (this.current !== current || ctx.settled) return
        this._warn(`任务队列：${current.job.label} 在 ${Math.round(this.yieldWarnMs / 1000)}s 内还没有让出，` +
          `${urgentJob.label} 需要继续等待（检查该任务是否卡在长动作上）`)
      }, this.yieldWarnMs)
      if (typeof current.yieldWarnTimer.unref === 'function') current.yieldWarnTimer.unref()
    }
  }

  _schedulePump () {
    if (this.stopped || this.pumping || this.pumpScheduled) return
    this.pumpScheduled = true
    // 让 enqueue() 先返回，执行放到下一轮事件循环，避免在调用方栈里重入。
    setImmediate(() => {
      this.pumpScheduled = false
      this._pump().catch((err) => {
        this.pumping = false
        this._error(`任务队列：调度异常：${err && err.stack ? err.stack : err}`)
        this._settleIdle()
      })
    })
  }

  async _pump () {
    if (this.pumping || this.stopped) return
    this.pumping = true
    try {
      while (!this.stopped && this.pending.length > 0) {
        const job = this._takeNext()
        const def = this.definitions.get(job.key)
        if (!def) continue

        const ctx = {
          key: job.key,
          priority: job.priority,
          preempted: false,
          preemptReason: '',
          stopped: false,
          settled: false
        }
        const current = { job, ctx, def, yieldWarnTimer: null }
        this.current = current
        this.stats.started++
        const startedAt = Date.now()
        this._debug(`任务队列：开始执行 ${job.label}（待执行 ${this.pending.length}）`)

        try {
          await def.run(ctx)
          this.stats.completed++
        } catch (err) {
          this.stats.failed++
          if (ctx.preempted || this.stopped) {
            this._debug(`任务队列：${job.label} 被中断：${err && err.message}`)
          } else {
            this._error(`任务队列：${job.label} 执行异常：${err && err.stack ? err.stack : err}`)
          }
        } finally {
          ctx.settled = true
          if (current.yieldWarnTimer) {
            clearTimeout(current.yieldWarnTimer)
            current.yieldWarnTimer = null
          }
          const interrupted = ctx.preempted
          this.current = null

          if (interrupted && !this.stopped) {
            // 被插队中断：放回队首（同优先级里最先继续），等插队任务做完接着跑。
            this.stats.preempted++
            this.pending.unshift(Object.assign({}, job, { attempts: job.attempts + 1 }))
            this._info(`任务队列：${job.label} 已暂停，${ctx.preemptReason || '插队任务'} 完成后继续`)
          } else if (!this.stopped && this.pending.length === 0) {
            this._debug(`任务队列：${job.label} 完成，耗时 ${Date.now() - startedAt}ms`)
          }
        }
      }
    } finally {
      this.pumping = false
      this.pumpScheduled = false
      this._settleIdle()
    }
  }

  /** 按优先级取下一个任务；同优先级取入队最早的。 */
  _takeNext () {
    let bestIndex = 0
    for (let i = 1; i < this.pending.length; i++) {
      if (this.pending[i].priority > this.pending[bestIndex].priority) bestIndex = i
    }
    return this.pending.splice(bestIndex, 1)[0]
  }

  _settleIdle () {
    if (this.pumping) return
    // 已停止时不用再等调度器：待执行项已清空，剩下的 setImmediate 只会空跑一次。
    if (!this.stopped && (this.pumpScheduled || this.pending.length > 0)) return
    const waiters = this.idleWaiters.splice(0)
    for (const resolve of waiters) resolve()
  }

  /** 队列空闲（没有任务在跑也没有待执行项、或已停止）时 resolve；主要给测试用。 */
  waitIdle () {
    if (!this.pumping && (this.stopped || (!this.pumpScheduled && this.pending.length === 0))) {
      return Promise.resolve()
    }
    return new Promise((resolve) => this.idleWaiters.push(resolve))
  }

  /** 当前状态快照（日志/诊断用）。 */
  snapshot () {
    const current = this.current
    return {
      stopped: this.stopped,
      allowDuplicate: this.allowDuplicate,
      running: current
        ? {
            key: current.job.key,
            label: current.job.label,
            priority: current.job.priority,
            elapsedMs: Date.now() - current.job.enqueuedAt,
            preempting: current.ctx.preempted
          }
        : null,
      pending: this.pending.map((job) => ({
        key: job.key,
        label: job.label,
        priority: job.priority,
        waitingMs: Date.now() - job.enqueuedAt
      })),
      stats: Object.assign({}, this.stats)
    }
  }

  /**
   * 停止队列：清空待执行任务，并通知正在执行的任务尽快退出。
   * 已在执行的任务由模块自己的 stop() / 检查点收尾，不会在这里被强杀。
   */
  stop (reason = '连接结束') {
    if (this.stopped) return
    this.stopped = true
    this.pending.length = 0
    const current = this.current
    if (current) {
      current.ctx.stopped = true
      if (typeof current.def.interrupt === 'function') {
        try {
          current.def.interrupt()
        } catch { /* 连接已结束时 interrupt 失败可以忽略 */ }
      }
      this._debug(`任务队列：${reason}，通知 ${current.job.label} 停止`)
    }
    this._settleIdle()
  }

  /** 日志里的任务名（调试用）。 */
  describeCurrent () {
    return labelOf(this.current && this.current.job)
  }
}

module.exports = { TaskQueue, PRIORITY, PREEMPT_MIN_PRIORITY, YIELD_WARN_MS }
