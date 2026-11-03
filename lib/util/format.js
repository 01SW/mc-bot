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

module.exports = { formatPosition, describeReason }
