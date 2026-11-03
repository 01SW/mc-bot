'use strict'

// 通用异步小工具，避免每个模块各写一份 setTimeout 包装。

function delay (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 给任意 Promise 加超时，超时后 reject（不会取消底层操作）。 */
function withTimeout (promise, ms, message) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message || `操作超时（${ms}ms）`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** 可被“停止信号”提前打断的等待，返回 false 表示等待期间被要求停止。 */
function sleepInterruptible (ms, isStopping) {
  return new Promise((resolve) => {
    if (ms <= 0) return resolve(!isStopping())
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (isStopping()) { clearInterval(timer); resolve(false); return }
      if (Date.now() - startedAt >= ms) { clearInterval(timer); resolve(true) }
    }, Math.min(500, ms))
  })
}

module.exports = { delay, withTimeout, sleepInterruptible }
