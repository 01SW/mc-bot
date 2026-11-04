'use strict'

// 把玩家背包格式化成适合终端一屏查看的紧凑文本。
//
// 槽位编号与 Minecraft 玩家窗口一致：
//   0 合成输出，1-4 合成格，5-8 头盔/胸甲/护腿/靴子，
//   9-35 主背包，36-44 快捷栏，45 副手。
//
// 默认显示全部 46 个槽位（含空槽），并按终端宽度自动分列，避免需要上下滚动。

const { itemDisplayName } = require('./i18n/item-names')

const PLAYER_SLOT_COUNT = 46
const HOTBAR_START = 36
const DEFAULT_COLUMNS = 80
const COLUMN_GAP = 3
const MAX_NAME_WIDTH = 18

const GROUPS = [
  {
    title: '装备 / 副手',
    slots: [
      { slot: 5 }, { slot: 6 }, { slot: 7 }, { slot: 8 }, { slot: 45 }
    ]
  },
  {
    title: '合成',
    slots: [{ slot: 0 }, { slot: 1 }, { slot: 2 }, { slot: 3 }, { slot: 4 }]
  },
  {
    title: '背包',
    slots: Array.from({ length: 27 }, (_, index) => ({ slot: 9 + index }))
  },
  {
    title: '快捷栏',
    slots: Array.from({ length: 9 }, (_, index) => ({ slot: HOTBAR_START + index }))
  }
]

/** 终端显示宽度：中文/全角字符占 2 列。 */
function displayWidth (text) {
  let width = 0
  for (const char of String(text)) {
    const code = char.codePointAt(0)
    if (code === 0 || (code >= 0x0300 && code <= 0x036f)) continue
    if (isWideCodePoint(code)) width += 2
    else width += 1
  }
  return width
}

function isWideCodePoint (code) {
  return (code >= 0x1100 && code <= 0x115f) ||
    code === 0x2329 || code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
}

function truncateWidth (text, maxWidth) {
  if (displayWidth(text) <= maxWidth) return text
  let out = ''
  let width = 0
  for (const char of String(text)) {
    const charWidth = displayWidth(char)
    if (width + charWidth + 1 > maxWidth) break
    out += char
    width += charWidth
  }
  return out + '…'
}

function padWidth (text, width) {
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)))
}

function formatCell (slot, item, held) {
  const prefix = String(slot).padStart(2, ' ')
  if (!item) return { text: `${prefix} （空）`, empty: true }
  const name = truncateWidth(itemDisplayName(item), MAX_NAME_WIDTH)
  const count = item.count > 1 ? `×${item.count}` : ''
  return {
    text: `${prefix} ${name}${count}${held ? '*' : ''}`,
    empty: false
  }
}

function layoutCells (cells, columns) {
  const maxWidth = Math.max(...cells.map((cell) => displayWidth(cell.text)))
  const usable = Math.max(20, columns || DEFAULT_COLUMNS) - 2
  const count = Math.max(1, Math.min(6, Math.floor((usable + COLUMN_GAP) / (maxWidth + COLUMN_GAP))))
  const lines = []
  for (let index = 0; index < cells.length; index += count) {
    const row = cells.slice(index, index + count)
      .map((cell) => padWidth(cell.text, maxWidth))
      .join(' '.repeat(COLUMN_GAP))
      .trimEnd()
    lines.push(`  ${row}`)
  }
  return lines
}

/**
 * @param {object} bot mineflayer bot
 * @param {{columns?: number}} [options]
 * @returns {string[]} 可直接逐行打印的背包内容
 */
function formatInventory (bot, { columns = DEFAULT_COLUMNS } = {}) {
  const slots = bot && bot.inventory && Array.isArray(bot.inventory.slots)
    ? bot.inventory.slots
    : null
  if (!slots) return ['无法读取背包：当前没有可用的玩家背包窗口。']

  const quickBarSlot = Number.isInteger(bot.quickBarSlot) ? bot.quickBarSlot : -1
  const heldSlot = quickBarSlot >= 0 && quickBarSlot < 9 ? HOTBAR_START + quickBarSlot : -1
  const used = slots.slice(0, PLAYER_SLOT_COUNT).filter(Boolean).length
  const lines = [`背包（已用 ${used}/${PLAYER_SLOT_COUNT} 格，含空槽；* = 当前手持）`]

  for (const group of GROUPS) {
    const cells = group.slots.map(({ slot }) => formatCell(slot, slots[slot], slot === heldSlot))
    lines.push(`[${group.title}]`)
    lines.push(...layoutCells(cells, columns))
  }

  return lines
}

module.exports = {
  formatInventory,
  displayWidth,
  PLAYER_SLOT_COUNT,
  HOTBAR_START
}
