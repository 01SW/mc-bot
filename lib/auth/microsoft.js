'use strict'

// 微软正版登录（Microsoft / MSA）。
//
// 使用 prismarine-auth 完成设备码授权：
//   1. 首次登录 / 授权缓存失效：日志打印授权网址和设备码，用户在浏览器完成授权；
//   2. 之后重连：直接复用 data/msa-cache 里的令牌，必要时静默刷新；
//   3. 服务器判定会话无效：只删除 Minecraft accessToken 缓存，保留微软账号授权缓存，
//      通常可以静默换一枚新令牌，不需要再次输入设备码。
//
// 返回统一的 session 结构（连接层会把它注入 mineflayer，不会再次走微软登录）：
//   { auth: 'microsoft', username, accessToken, selectedProfile, profileKeys, source }

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { Authflow, Titles } = require('prismarine-auth')
const { AuthError, maskToken } = require('./errors')
const { delay } = require('../util/async')

const PROFILE_URL = 'https://api.minecraftservices.com/minecraft/profile'

// 与 minecraft-protocol 内置微软登录保持一致：以 Nintendo Switch 客户端身份授权。
const AUTH_OPTIONS = {
  flow: 'live',
  authTitle: Titles.MinecraftNintendoSwitch,
  deviceType: 'Nintendo'
}

/**
 * 读取微软登录用的账号标识。
 * 它不是游戏内名字，也不参与密码校验：只作为 prismarine-auth 的缓存键，
 * 用于区分多个微软账号。可以填微软账号邮箱，也可以填任意稳定且唯一的标识。
 * @returns {{ username: string, problems: string[] }}
 */
function readLoginHint (auth) {
  const raw = auth && auth.username
  const username = typeof raw === 'string' ? raw.trim() : ''
  const problems = []

  if (!username) {
    problems.push('auth.username 不能为空（微软登录必填：填微软账号邮箱或任意唯一标识，用于缓存令牌）')
  } else if (/\s/.test(username)) {
    problems.push('auth.username 不能包含空白字符')
  }

  return { username, problems }
}

/** 令牌缓存默认放在 data/session.json 旁边的 data/msa-cache/。 */
function resolveCacheDir (cacheFile) {
  const sessionFile = path.resolve(cacheFile || path.join('data', 'session.json'))
  return path.join(path.dirname(sessionFile), 'msa-cache')
}

/**
 * prismarine-auth 的缓存文件名是 sha1(username) 前 6 位的十六进制 + _mca-cache.json。
 * 这里复刻它的命名，只用于让 forceRefresh 精确删除 Minecraft 令牌。
 */
function mcTokenCachePath (cacheDir, username) {
  const hash = crypto.createHash('sha1').update(username || '', 'binary').digest('hex').slice(0, 6)
  return path.join(cacheDir, `${hash}_mca-cache.json`)
}

/** 把 prismarine-auth 抛出的错误归类成主循环认识的 AuthError.kind。 */
function classifyMicrosoftFailure (err) {
  const message = String((err && err.message) || err || '')
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|network|socket hang up|aborted|timed? ?out/i.test(message)) {
    return 'network'
  }
  if (/429|too many|rate.?limit/i.test(message)) return 'rate_limited'
  if (/AADSTS|invalid_grant|authorization_declined|authentication|sign.?in|device code|expired/i.test(message)) {
    return 'invalid_credentials'
  }
  if (/owns minecraft|does not own|entitlement|no .*profile|404/i.test(message)) return 'invalid_credentials'
  if (/401|403|unauthorized|forbidden|invalid.*(token|grant)/i.test(message)) return 'invalid_token'
  return 'unknown'
}

/** 直接查询 Minecraft 档案，保留 HTTP 状态码，便于区分 401 / 404 / 429。 */
async function fetchMinecraftProfile (accessToken) {
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(15000)
    : undefined
  const res = await fetch(PROFILE_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json'
    },
    signal
  })
  if (!res.ok) {
    let detail = ''
    try { detail = (await res.text()).slice(0, 300) } catch { /* 忽略 */ }
    throw new Error(`${res.status} ${res.statusText}${detail ? ` ${detail}` : ''}`)
  }
  return res.json()
}

class MicrosoftAuth {
  constructor (config, logger, cacheFile = path.join('data', 'session.json'), deps = {}) {
    this.config = config
    this.logger = logger
    this.cacheDir = deps.cacheDir ? path.resolve(deps.cacheDir) : resolveCacheDir(cacheFile)
    this.Authflow = deps.Authflow || Authflow
    this.fetchProfileFn = deps.fetchProfile || fetchMinecraftProfile
    this.delay = deps.delay || delay
  }

  mcTokenCachePath (username) {
    return mcTokenCachePath(this.cacheDir, username)
  }

  ensureCacheDir () {
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 })
      fs.chmodSync(this.cacheDir, 0o700)
    } catch (err) {
      throw new AuthError(`无法创建微软令牌缓存目录 ${this.cacheDir}: ${err.message}`, { kind: 'config' })
    }
  }

  /** 缓存里含微软 refresh token，尽量收紧为目录 0700、文件 0600。 */
  hardenCachePermissions () {
    try { fs.chmodSync(this.cacheDir, 0o700) } catch { /* 某些文件系统不支持 */ }
    let entries = []
    try {
      entries = fs.readdirSync(this.cacheDir)
    } catch {
      return
    }
    for (const name of entries) {
      if (!name.endsWith('-cache.json')) continue
      try { fs.chmodSync(path.join(this.cacheDir, name), 0o600) } catch { /* 忽略 */ }
    }
  }

  /** prismarine-auth 的设备码回调：只打印网址和代码，不打印任何令牌。 */
  onMsaCode (data) {
    const url = data && (data.verificationUri || data.verification_uri || data.verificationUrl)
    const code = data && (data.userCode || data.user_code)
    const expiresIn = data && (data.expiresIn || data.expires_in)
    this.logger.info('============================================================')
    this.logger.info('微软正版登录需要授权（首次登录或授权缓存失效时）：')
    this.logger.info(`  1. 用浏览器打开：${url || 'https://www.microsoft.com/link'}`)
    this.logger.info(`  2. 输入代码：${code || '(未获取到代码，请查看 Microsoft 提示)'}`)
    if (expiresIn) {
      this.logger.info(`  代码约 ${Math.max(1, Math.round(Number(expiresIn) / 60))} 分钟内有效`)
    }
    this.logger.info('  授权完成后程序会自动继续，无需重启。')
    this.logger.info('============================================================')
  }

  /** 只删 Minecraft 令牌；微软账号的 refresh token 保留，通常可静默续期。 */
  invalidateMcToken (username) {
    const file = this.mcTokenCachePath(username)
    try {
      fs.unlinkSync(file)
      this.logger.warn('已清除 Minecraft 令牌缓存，尝试用缓存的微软授权静默续期...')
    } catch (err) {
      if (err.code !== 'ENOENT') this.logger.warn(`清除 Minecraft 令牌缓存失败（忽略）：${err.message}`)
    }
  }

  createFlow (username) {
    try {
      return new this.Authflow(
        username,
        this.cacheDir,
        { ...AUTH_OPTIONS },
        (data) => this.onMsaCode(data)
      )
    } catch (err) {
      throw new AuthError(`初始化微软登录失败：${err.message}`, { kind: classifyMicrosoftFailure(err) })
    }
  }

  /**
   * 档案接口偶尔会网络失败/限流。prismarine-auth 的 fetchProfile 会吞掉错误，
   * 所以这里单独请求并重试，避免把临时故障误判成“账号没有 Java 版”。
   */
  async fetchProfileWithRetry (accessToken) {
    let lastError = null
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await this.fetchProfileFn(accessToken)
      } catch (err) {
        lastError = err
        const kind = classifyMicrosoftFailure(err)
        if (kind === 'invalid_token' || kind === 'invalid_credentials') throw err
        if (attempt < 3) {
          const waitMs = 1000 * attempt
          this.logger.warn(`获取 Minecraft 档案失败（${kind}），${waitMs / 1000}s 后重试...`)
          await this.delay(waitMs)
        }
      }
    }
    throw lastError
  }

  async ensureSession ({ forceRefresh = false } = {}) {
    const { username, problems } = readLoginHint(this.config.auth)
    if (problems.length) throw new AuthError(problems.join('；'), { kind: 'config' })

    this.ensureCacheDir()
    if (forceRefresh) this.invalidateMcToken(username)
    this.logger.info(forceRefresh
      ? '正在刷新微软登录令牌（通常无需再次输入设备码）...'
      : '正在检查微软登录令牌（首次登录会显示设备码，请稍候）...')

    // 档案接口返回 401 时说明 Minecraft 令牌已被拒绝：清掉 mca 缓存，
    // 用缓存的微软授权重新换一枚令牌，最多自动重试一次。
    for (let attempt = 0; attempt < 2; attempt++) {
      const flow = this.createFlow(username)

      let result
      try {
        result = await flow.getMinecraftJavaToken({ fetchProfile: false, fetchCertificates: true })
      } catch (err) {
        throw new AuthError(
          `微软账号登录失败：${err && err.message ? err.message : err}`,
          { kind: classifyMicrosoftFailure(err) }
        )
      } finally {
        this.hardenCachePermissions()
      }

      const token = result && result.token
      if (!token) throw new AuthError('微软登录未返回 Minecraft accessToken', { kind: 'unknown' })

      let profile
      try {
        profile = await this.fetchProfileWithRetry(token)
      } catch (err) {
        const kind = classifyMicrosoftFailure(err)
        if (kind === 'invalid_token' && attempt === 0) {
          this.logger.warn('Minecraft 档案接口拒绝了当前令牌，清除令牌缓存后重新获取...')
          this.invalidateMcToken(username)
          continue
        }
        throw new AuthError(
          `微软账号 ${username} 获取 Minecraft Java 档案失败：${err && err.message ? err.message : err}`,
          { kind }
        )
      }

      if (!profile || !profile.id || !profile.name) {
        throw new AuthError(
          `微软账号 ${username} 没有可用的 Minecraft Java 档案（请确认已购买 Minecraft 并创建角色）`,
          { kind: 'invalid_credentials' }
        )
      }

      const session = {
        auth: 'microsoft',
        username: profile.name,
        accessToken: token,
        selectedProfile: { id: profile.id, name: profile.name },
        source: forceRefresh ? 'refresh' : 'microsoft'
      }

      const profileKeys = result.certificates && result.certificates.profileKeys
      if (profileKeys) {
        session.profileKeys = profileKeys
      } else {
        this.logger.warn('未获取到聊天签名密钥，将以无签名会话连接（部分正版服务器可能限制聊天）')
      }

      this.logger.info(`微软正版登录成功：${session.username}（令牌 ${maskToken(token)}）`)
      return session
    }

    throw new AuthError('微软登录在刷新令牌后仍未拿到 Minecraft Java 档案', { kind: 'unknown' })
  }
}

module.exports = {
  MicrosoftAuth,
  readLoginHint,
  resolveCacheDir,
  mcTokenCachePath,
  classifyMicrosoftFailure,
  fetchMinecraftProfile,
  AUTH_OPTIONS
}
