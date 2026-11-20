'use strict'

// 外置登录（Yggdrasil / Authlib-Injector / Drasl）客户端。
//
// 目标：任何时候都能拿到一枚“当前有效”的 accessToken。
//   1. 本地缓存 data/session.json 中的令牌先做 /validate；
//   2. 失效则用 /refresh 刷新（clientToken 必须与上次一致）；
//   3. 刷新也失败（被吊销/过期）才用账号密码 /authenticate 重新登录。
// 这样既不会频繁用密码登录（避免触发风控），又能保证令牌失效后自动恢复。
//
// 返回的 session 是“与登录方式无关的统一结构”，连接层只认这个结构：
//   { auth, username, accessToken, clientToken, selectedProfile,
//     authServer, sessionServer, source }

const fs = require('fs')
const path = require('path')
const https = require('https')
const http = require('http')
const { AuthError, maskToken } = require('./errors')

const USER_AGENT = 'ws01-mc-bot/1.0 (mineflayer)'

/** 发送 JSON POST，返回 { status, raw }；网络层错误统一包装成 AuthError。 */
function postJson (urlString, payload, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = new URL(urlString)
    } catch {
      return reject(new AuthError(`认证地址不合法: ${urlString}`, { kind: 'config' }))
    }
    const lib = url.protocol === 'http:' ? http : https
    const body = Buffer.from(JSON.stringify(payload))
    const req = lib.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'http:' ? 80 : 443),
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        'User-Agent': USER_AGENT
      }
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, raw: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', (err) => reject(new AuthError(`认证服务器连接失败: ${err.message}`, { kind: 'network' })))
    req.setTimeout(timeoutMs, () => req.destroy(new Error('认证请求超时')))
    req.end(body)
  })
}

function parseBody (raw) {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function errorMessageOf (body) {
  if (!body) return ''
  return body.errorMessage || body.error || body.cause || ''
}

function classifyAuthFailure (status, body) {
  const message = String(errorMessageOf(body))
  if (status === 429 || /rate|too many|频繁/i.test(message)) return 'rate_limited'
  if (/invalid|forbidden|credentials|密码|用户名|token/i.test(message)) return 'invalid_credentials'
  return 'unknown'
}

function delay (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function randomClientToken () {
  return Array.from({ length: 16 }, () => Math.floor(Math.random() * 36).toString(36)).join('')
}

/**
 * 刷新令牌失败时的日志级别。
 * 服务器重启或换新登录都会把旧令牌作废，这时 /refresh 必然返回
 * 403 Invalid token，属于预期路径（紧接着就用账号密码登录），
 * 用 info 而不是 warn，免得每次重启都刷两条告警。
 */
function logRefreshFallback (logger, err) {
  const message = String((err && err.message) || err)
  const expected = /invalid token|invalid session|HTTP 403/i.test(message)
  const text = `令牌刷新失败：${message}，改用账号密码登录`
  if (expected) logger.info(text)
  else logger.warn(text)
}

class YggdrasilAuth {
  constructor (config, logger, cacheFile = 'data/session.json') {
    this.config = config
    this.logger = logger
    this.cacheFile = path.resolve(cacheFile)
    this.clientToken = null
    this.lastPasswordLoginAt = 0
  }

  get _base () {
    return String(this.config.auth.authServer || '').replace(/\/+$/, '')
  }

  loadCache () {
    try {
      const raw = fs.readFileSync(this.cacheFile, 'utf8')
      const data = JSON.parse(raw)
      if (data && data.accessToken && data.selectedProfile && data.selectedProfile.name) {
        this.clientToken = data.clientToken || this.clientToken
        return data
      }
    } catch { /* 无缓存或缓存损坏，按没有处理 */ }
    return null
  }

  saveCache (session) {
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true })
      const payload = {
        accessToken: session.accessToken,
        clientToken: session.clientToken,
        selectedProfile: session.selectedProfile,
        savedAt: new Date().toISOString()
      }
      fs.writeFileSync(this.cacheFile, JSON.stringify(payload, null, 2), { mode: 0o600 })
      try { fs.chmodSync(this.cacheFile, 0o600) } catch { /* 某些文件系统不支持 */ }
    } catch (err) {
      this.logger.warn(`令牌缓存写入失败（不影响本次登录）: ${err.message}`)
    }
  }

  _sessionFrom (data, source) {
    if (!data.selectedProfile || !data.selectedProfile.name) {
      throw new AuthError('认证返回结果缺少 selectedProfile', { kind: 'unknown' })
    }
    return {
      auth: 'mojang',
      username: data.selectedProfile.name,
      accessToken: data.accessToken,
      clientToken: data.clientToken || this.clientToken,
      selectedProfile: { id: data.selectedProfile.id, name: data.selectedProfile.name },
      authServer: this.config.auth.authServer,
      sessionServer: this.config.auth.sessionServer,
      source
    }
  }

  /** /validate：204 或 200 视为有效。 */
  async validate (accessToken, clientToken) {
    const res = await postJson(`${this._base}/validate`, { accessToken, clientToken })
    if (res.status === 204 || res.status === 200) return true
    if (res.status === 403) {
      this.logger.debug(`令牌校验未通过（HTTP 403）: ${errorMessageOf(parseBody(res.raw)) || '令牌无效'}`)
      return false
    }
    const body = parseBody(res.raw)
    throw new AuthError(`令牌校验接口异常 (HTTP ${res.status}) ${errorMessageOf(body)}`.trim(), {
      kind: 'unknown',
      status: res.status
    })
  }

  async refresh (accessToken, clientToken) {
    const res = await postJson(`${this._base}/refresh`, { accessToken, clientToken, requestUser: true })
    const body = parseBody(res.raw)
    if (res.status === 200 && body && body.accessToken) {
      return this._sessionFrom({
        accessToken: body.accessToken,
        clientToken: body.clientToken || clientToken,
        selectedProfile: body.selectedProfile || (this.loadCache() || {}).selectedProfile
      }, 'refresh')
    }
    throw new AuthError(`令牌刷新失败 (HTTP ${res.status}) ${errorMessageOf(body)}`.trim(), {
      kind: res.status === 403 ? 'invalid_token' : 'unknown',
      status: res.status
    })
  }

  async authenticate () {
    const { username, password } = this.config.auth
    if (!username || !password) throw new AuthError('配置缺少账号或密码', { kind: 'config' })

    // 该服的令牌是“进服即作废”的单次令牌，重连会频繁用密码登录，
    // 这里做一次最小间隔限制，避免短时间大量登录触发风控/限流。
    const minInterval = Number(this.config.reconnect && this.config.reconnect.minAuthIntervalMs) || 0
    if (minInterval > 0 && this.lastPasswordLoginAt) {
      const waitMs = minInterval - (Date.now() - this.lastPasswordLoginAt)
      if (waitMs > 0) {
        this.logger.debug(`距上次密码登录不足 ${Math.round(minInterval / 1000)}s，等待 ${(waitMs / 1000).toFixed(1)}s`)
        await delay(waitMs)
      }
    }

    this.clientToken = this.clientToken || randomClientToken()
    this.logger.info(`正在使用账号密码登录外置认证服务器（账号 ${username}）...`)
    const res = await postJson(`${this._base}/authenticate`, {
      agent: { name: 'Minecraft', version: 1 },
      username,
      password,
      clientToken: this.clientToken,
      requestUser: true
    })
    this.lastPasswordLoginAt = Date.now()
    const body = parseBody(res.raw)
    if (res.status === 200 && body && body.accessToken) {
      const session = this._sessionFrom(body, 'password')
      this.logger.info(`密码登录成功：${session.username}（令牌 ${maskToken(session.accessToken)}）`)
      return session
    }
    throw new AuthError(`密码登录失败 (HTTP ${res.status}) ${errorMessageOf(body)}`.trim(), {
      kind: classifyAuthFailure(res.status, body),
      status: res.status
    })
  }

  /**
   * 返回一个可用的会话。
   *
   * @param {object} options
   * @param {boolean} options.forceRefresh 服务器判定会话无效时，跳过校验直接刷新
   * @param {boolean} options.skipCache 已知缓存令牌被服务端作废（例如刚进过服），直接密码登录
   *
   * 注意：本服（Drasl）的 accessToken 在玩家进入游戏后立即被作废（单次使用），
   * 所以“进过服”之后的缓存令牌一定不可用，skipCache=true 可以省掉两次注定失败的请求。
   */
  async ensureSession ({ forceRefresh = false, skipCache = false } = {}) {
    const cached = this.loadCache()

    if (cached && skipCache) {
      this.logger.info('上次进服后令牌已被服务端作废，直接使用账号密码重新登录')
    } else if (cached && !forceRefresh) {
      try {
        if (await this.validate(cached.accessToken, cached.clientToken)) {
          this.logger.info(`复用本地令牌（校验通过，${maskToken(cached.accessToken)}）`)
          return this._sessionFrom(cached, 'cache')
        }
      } catch (err) {
        this.logger.warn(`令牌校验请求失败，将尝试刷新：${err.message}`)
      }

      this.logger.info('本地令牌已失效，尝试刷新令牌...')
      try {
        const refreshed = await this.refresh(cached.accessToken, cached.clientToken)
        this.saveCache(refreshed)
        this.logger.info(`令牌刷新成功（新令牌 ${maskToken(refreshed.accessToken)}）`)
        return refreshed
      } catch (err) {
        logRefreshFallback(this.logger, err)
      }
    } else if (cached && forceRefresh) {
      this.logger.warn('服务器判定当前会话无效，主动刷新令牌...')
      try {
        const refreshed = await this.refresh(cached.accessToken, cached.clientToken)
        this.saveCache(refreshed)
        this.logger.info(`令牌刷新成功（新令牌 ${maskToken(refreshed.accessToken)}）`)
        return refreshed
      } catch (err) {
        logRefreshFallback(this.logger, err)
      }
    }

    const session = await this.authenticate()
    this.saveCache(session)
    return session
  }

  /** 尽力让服务端作废旧令牌（退出时可选调用），失败无所谓。 */
  async invalidate (accessToken, clientToken) {
    if (!accessToken) return
    try {
      await postJson(`${this._base}/invalidate`, { accessToken, clientToken })
    } catch { /* 忽略 */ }
  }
}

module.exports = { YggdrasilAuth, classifyAuthFailure }
