'use strict'

// 纯格式化工具：不依赖 mineflayer，方便单测。

function formatPosition (position) {
  if (!position) return '(未知)'
  const round = (n) => (typeof n === 'number' ? n.toFixed(1) : '?')
  return `${round(position.x)}, ${round(position.y)}, ${round(position.z)}`
}

function describeReason (reason) {
  if (reason == null) return ''
  if (typeof reason === 'string') return reason
  try {
    const text = JSON.stringify(reason)
    return text === '{}' ? String(reason) : text
  } catch {
    return String(reason)
  }
}

/** 毫秒 → `1h 02m 03s` / `2m 03s` / `12s`。 */
function formatDuration (ms) {
  if (!Number.isFinite(ms) || ms < 0) return '(未知)'
  const totalSeconds = Math.floor(ms / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  return `${seconds}s`
}

module.exports = { formatPosition, describeReason, formatDuration }
