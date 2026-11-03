'use strict'

// 单实例锁：避免同一账号在本机被重复启动（多开/顶号）。
// 进程崩溃后锁文件残留时，会通过 PID 检测自动覆盖。

const fs = require('fs')
const path = require('path')

function isProcessAlive (pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

/**
 * 获取锁文件；成功返回 true，已有存活实例返回 false。
 * @param {string} file 锁文件路径
 * @param {object} logger
 */
function acquireLock (file, logger) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const fd = fs.openSync(file, 'wx')
    fs.writeSync(fd, String(process.pid))
    fs.closeSync(fd)
    return true
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
    let pid = 0
    try { pid = Number(fs.readFileSync(file, 'utf8').trim()) } catch { /* 忽略 */ }
    if (pid && pid !== process.pid && isProcessAlive(pid)) {
      logger.error(`已有实例在运行（pid ${pid}），本次退出。若确认没有运行，删除 ${file} 后重试。`)
      return false
    }
    fs.writeFileSync(file, String(process.pid))
    return true
  }
}

function releaseLock (file) {
  try {
    fs.unlinkSync(file)
  } catch { /* 已删除 */ }
}

module.exports = { isProcessAlive, acquireLock, releaseLock }
