'use strict'

// 测试用配置目录构造器。
//
// 测试里仍然用“嵌套对象”描述配置，这里负责拆成新目录结构：
//   { server, auth, reconnect, log }  -> config.toml
//   { alert }                         -> alert/config.toml + alert/email.toml
//   { features: { farm: { farms: [..] } } } -> farm/config.toml + farm/farms/*.toml
//
// 点位数组按模块声明的 collections 拆成每个点位一个文件；
// 文件名用 labelKey（如 farm 的 name、treeFarm 的 label），否则用 point-1.toml。

const fs = require('fs')
const path = require('path')
const toml = require('@iarna/toml')
const { getFeature } = require('../../lib/features')

const BASIC_KEYS = ['server', 'auth', 'reconnect', 'log']

function safeFileName (value) {
  const text = String(value == null ? '' : value).replace(/[\\/:*?"<>|\0]/g, '_').trim()
  return text || 'point'
}

function writePoint (pointDir, point, label) {
  const name = safeFileName(label)
  let file = path.join(pointDir, `${name}.toml`)
  for (let suffix = 2; fs.existsSync(file); suffix += 1) {
    file = path.join(pointDir, `${name}-${suffix}.toml`)
  }
  const data = point && typeof point === 'object' && !Array.isArray(point) ? point : { value: point }
  fs.writeFileSync(file, toml.stringify(data))
}

function writeModule (configDir, name, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const feature = getFeature(name)
  const collections = (feature && feature.collections) || {}
  const moduleDir = path.join(configDir, name)
  fs.mkdirSync(moduleDir, { recursive: true })

  const params = {}
  for (const [key, entry] of Object.entries(value)) {
    const spec = collections[key]
    if (!spec || !Array.isArray(entry)) {
      params[key] = entry
      continue
    }
    const pointDir = path.join(moduleDir, spec.dir)
    fs.mkdirSync(pointDir, { recursive: true })
    entry.forEach((point, index) => {
      const label = spec.labelKey && point && typeof point === 'object' ? point[spec.labelKey] : null
      writePoint(pointDir, point, label || `point-${index + 1}`)
    })
  }
  fs.writeFileSync(path.join(moduleDir, 'config.toml'), toml.stringify(params))
}

/**
 * 在 dir 下写出一整套配置目录，返回 dir。
 * @param {string} configDir 已存在的空目录（或自动创建）
 * @param {object} raw 与旧版单文件配置结构相同的嵌套对象
 */
function writeConfigDir (configDir, raw = {}) {
  fs.mkdirSync(configDir, { recursive: true })

  const basic = {}
  for (const key of BASIC_KEYS) {
    if (raw[key] !== undefined) basic[key] = raw[key]
  }
  fs.writeFileSync(path.join(configDir, 'config.toml'), toml.stringify(basic))

  if (raw.alert && typeof raw.alert === 'object') {
    const alertDir = path.join(configDir, 'alert')
    fs.mkdirSync(alertDir, { recursive: true })
    const { email, ...policy } = raw.alert
    fs.writeFileSync(path.join(alertDir, 'config.toml'), toml.stringify(policy))
    if (email && typeof email === 'object') {
      fs.writeFileSync(path.join(alertDir, 'email.toml'), toml.stringify(email))
    }
  }

  if (raw.features && typeof raw.features === 'object') {
    for (const [name, value] of Object.entries(raw.features)) writeModule(configDir, name, value)
  }

  return configDir
}

module.exports = { writeConfigDir, writeModule, writePoint }
