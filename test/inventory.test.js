'use strict'

const test = require('node:test')
const assert = require('node:assert')

const { formatInventory, PLAYER_SLOT_COUNT, HOTBAR_START, displayWidth } = require('../lib/inventory-view')
const { itemDisplayName } = require('../lib/i18n/item-names')

function fakeItem (name, count = 1) {
  return { name, count, displayName: `EN:${name}` }
}

test('itemDisplayName 优先输出中文名，未知物品回退英文名', () => {
  assert.strictEqual(itemDisplayName(fakeItem('rotten_flesh')), '腐肉')
  assert.strictEqual(itemDisplayName(fakeItem('diamond_sword')), '钻石剑')
  assert.strictEqual(itemDisplayName(fakeItem('minecraft:oak_planks')), '橡木木板')
  assert.strictEqual(itemDisplayName(fakeItem('future_mod_item')), 'EN:future_mod_item')
  assert.strictEqual(itemDisplayName(null), '（空）')
})

test('displayWidth 按终端列数处理中文和英文', () => {
  assert.strictEqual(displayWidth('abc'), 3)
  assert.strictEqual(displayWidth('腐肉'), 4)
  assert.strictEqual(displayWidth('腐肉×64'), 7)
})

test('formatInventory 显示全部槽位、中文名、数量与手持标记', () => {
  const slots = new Array(PLAYER_SLOT_COUNT).fill(null)
  slots[5] = fakeItem('diamond_helmet')
  slots[9] = fakeItem('rotten_flesh', 64)
  slots[36] = fakeItem('diamond_sword')
  slots[45] = fakeItem('shield')
  slots[0] = fakeItem('oak_planks', 4)
  const bot = { inventory: { slots }, quickBarSlot: 0 }

  const text = formatInventory(bot).join('\n')

  assert.match(text, /已用 5\/46 格/)
  assert.match(text, /5 钻石头盔/)
  assert.match(text, /9 腐肉×64/)
  assert.match(text, /36 钻石剑\*/)
  assert.match(text, /45 盾牌/)
  assert.match(text, /0 橡木木板×4/)
  assert.match(text, /10 （空）/, '空槽也应该显示')
})

test('formatInventory 根据快捷栏位置标记手持物品', () => {
  const slots = new Array(PLAYER_SLOT_COUNT).fill(null)
  slots[HOTBAR_START] = fakeItem('apple')
  slots[HOTBAR_START + 4] = fakeItem('bread')
  const bot = { inventory: { slots }, quickBarSlot: 4 }

  const lines = formatInventory(bot)
  const hotbar = lines.slice(lines.indexOf('[快捷栏]')).join('\n')
  assert.match(hotbar, /36 苹果(?!\*)/)
  assert.match(hotbar, /40 面包\*/)
})

test('默认布局包含全部槽位和分组', () => {
  const slots = new Array(PLAYER_SLOT_COUNT).fill(null)
  slots[9] = fakeItem('rotten_flesh', 64)
  const bot = { inventory: { slots }, quickBarSlot: 0 }

  const text = formatInventory(bot, { columns: 80 }).join('\n')
  assert.match(text, /已用 1\/46 格/)
  assert.match(text, /9 腐肉×64/)
  assert.match(text, /10 （空）/)
  assert.match(text, /\[装备 \/ 副手\]/)
  assert.match(text, /\[合成\]/)
  assert.match(text, /\[快捷栏\]/)
})

test('装满背包时紧凑布局仍能控制在一屏左右', () => {
  const slots = new Array(PLAYER_SLOT_COUNT).fill(null)
  for (let slot = 0; slot < PLAYER_SLOT_COUNT; slot++) {
    slots[slot] = fakeItem(slot % 2 ? 'rotten_flesh' : 'diamond_sword', slot % 2 ? 64 : 1)
  }
  const lines = formatInventory({ inventory: { slots }, quickBarSlot: 0 }, { columns: 80 })
  assert.ok(lines.length <= 24, `紧凑布局行数过多：${lines.length}`)
})

test('空背包也会显示全部 46 个空槽', () => {
  const bot = { inventory: { slots: new Array(PLAYER_SLOT_COUNT).fill(null) } }
  const lines = formatInventory(bot)
  const text = lines.join('\n')
  assert.match(text, /已用 0\/46 格/)
  assert.match(text, /5 （空）/)
  assert.match(text, /\[快捷栏\]/)
  assert.ok(lines.length <= 24, `空背包布局行数过多：${lines.length}`)
})

test('formatInventory 在没有玩家背包窗口时给出提示', () => {
  assert.deepStrictEqual(formatInventory({}), ['无法读取背包：当前没有可用的玩家背包窗口。'])
  assert.deepStrictEqual(formatInventory(null), ['无法读取背包：当前没有可用的玩家背包窗口。'])
})
