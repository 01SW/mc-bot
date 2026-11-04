'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const {
  MicrosoftAuth,
  readLoginHint,
  resolveCacheDir,
  mcTokenCachePath,
  classifyMicrosoftFailure
} = require('../lib/auth/microsoft')
const { createAuthProvider } = require('../lib/auth')
const { buildBotOptions, createMicrosoftSessionAuth } = require('../lib/connection')

const PROFILE = { id: 'a'.repeat(32), name: 'MsaPlayer' }
const PROFILE_KEYS = { publicPEM: 'test-public-key', privatePEM: 'test-private-key', marker: true }
const TOKEN = 'msa-access-token-for-test-123456'

function noopLogger () {
  return { info () {}, warn () {}, debug () {}, error () {} }
}

function captureLogger () {
  const lines = []
  return {
    lines,
    info (msg) { lines.push(msg) },
    warn (msg) { lines.push(msg) },
    debug () {},
    error (msg) { lines.push(msg) }
  }
}

/** 返回一个假的 prismarine-auth Authflow 类，并记录创建参数。 */
function fakeAuthflow (defaultResult) {
  const calls = []
  class FakeAuthflow {
    constructor (...args) {
      this.args = args
      this.result = FakeAuthflow.nextResults.length
        ? FakeAuthflow.nextResults.shift()
        : (FakeAuthflow.nextResult || defaultResult || {
            token: TOKEN,
            certificates: { profileKeys: PROFILE_KEYS }
          })
      this.error = FakeAuthflow.nextError || null
      calls.push(this)
    }

    async getMinecraftJavaToken (options) {
      this.tokenOptions = options
      if (this.error) throw this.error
      return this.result
    }
  }
  FakeAuthflow.nextResult = null
  FakeAuthflow.nextResults = []
  FakeAuthflow.nextError = null
  return { FakeAuthflow, calls }
}

function makeTempDir () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bot-msa-'))
}

test('readLoginHint 去除首尾空白，并拒绝空值或中间空白', () => {
  assert.deepStrictEqual(readLoginHint({ username: ' user@example.com ' }), {
    username: 'user@example.com',
    problems: []
  })
  assert.match(readLoginHint({ username: '' }).problems[0], /不能为空/)
  assert.match(readLoginHint({ username: '   ' }).problems[0], /不能为空/)
  assert.match(readLoginHint({ username: 'bad name' }).problems[0], /不能包含空白/)
})

test('令牌缓存目录默认在 session.json 同级的 msa-cache', () => {
  assert.strictEqual(
    resolveCacheDir(path.join('data', 'session.json')),
    path.resolve('data', 'msa-cache')
  )
  assert.strictEqual(
    mcTokenCachePath('/tmp/msa-cache', 'user@example.com'),
    path.join('/tmp/msa-cache', '63a710_mca-cache.json')
  )
})

test('MicrosoftAuth 获取令牌并返回统一的微软 session', async () => {
  const dir = makeTempDir()
  const cacheFile = path.join(dir, 'session.json')
  const { FakeAuthflow, calls } = fakeAuthflow()
  const logger = noopLogger()
  const profileTokens = []
  const auth = new MicrosoftAuth(
    { auth: { username: 'user@example.com' } },
    logger,
    cacheFile,
    {
      Authflow: FakeAuthflow,
      fetchProfile: async (token) => {
        profileTokens.push(token)
        return PROFILE
      }
    }
  )

  const session = await auth.ensureSession()

  assert.strictEqual(calls.length, 1)
  assert.deepStrictEqual(calls[0].args.slice(0, 3), [
    'user@example.com',
    path.join(dir, 'msa-cache'),
    { flow: 'live', authTitle: '00000000441cc96b', deviceType: 'Nintendo' }
  ])
  assert.strictEqual(typeof calls[0].args[3], 'function', '应传入设备码回调')
  assert.deepStrictEqual(calls[0].tokenOptions, { fetchProfile: false, fetchCertificates: true })
  assert.deepStrictEqual(profileTokens, [TOKEN])
  assert.deepStrictEqual(session, {
    auth: 'microsoft',
    username: 'MsaPlayer',
    accessToken: TOKEN,
    selectedProfile: PROFILE,
    profileKeys: PROFILE_KEYS,
    source: 'microsoft'
  })

  fs.rmSync(dir, { recursive: true, force: true })
})

test('设备码回调只打印网址和代码，不打印令牌', async () => {
  const dir = makeTempDir()
  const { FakeAuthflow, calls } = fakeAuthflow()
  const logger = captureLogger()
  const auth = new MicrosoftAuth(
    { auth: { username: 'user@example.com' } },
    logger,
    path.join(dir, 'session.json'),
    { Authflow: FakeAuthflow, fetchProfile: async () => PROFILE }
  )
  await auth.ensureSession()

  calls[0].args[3]({
    user_code: 'ABCD-EFGH',
    verification_uri: 'https://www.microsoft.com/link',
    expires_in: 900
  })

  const text = logger.lines.join('\n')
  assert.match(text, /ABCD-EFGH/)
  assert.match(text, /www\.microsoft\.com\/link/)
  assert.match(text, /15 分钟/)
  assert.ok(!text.includes(TOKEN), '日志不应包含 accessToken')

  fs.rmSync(dir, { recursive: true, force: true })
})

test('forceRefresh 只清 Minecraft 令牌，保留微软授权缓存并标记 refresh', async () => {
  const dir = makeTempDir()
  const cacheDir = path.join(dir, 'msa-cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  const { FakeAuthflow, calls } = fakeAuthflow()
  let mcaExistedAtConstruct = true
  class CheckingAuthflow extends FakeAuthflow {
    constructor (...args) {
      super(...args)
      mcaExistedAtConstruct = fs.existsSync(mcTokenCachePath(cacheDir, 'user@example.com'))
    }
  }

  const otherCache = path.join(cacheDir, 'abcdef_xbl-cache.json')
  fs.writeFileSync(otherCache, '{"keep":true}')

  const auth = new MicrosoftAuth(
    { auth: { username: 'user@example.com' } },
    noopLogger(),
    path.join(dir, 'session.json'),
    { Authflow: CheckingAuthflow, fetchProfile: async () => PROFILE }
  )
  const mcaFile = auth.mcTokenCachePath('user@example.com')
  fs.writeFileSync(mcaFile, '{"old":true}')

  const session = await auth.ensureSession({ forceRefresh: true })

  assert.strictEqual(mcaExistedAtConstruct, false, '创建 Authflow 前应删除 mca 缓存')
  assert.strictEqual(fs.existsSync(mcaFile), false)
  assert.strictEqual(fs.existsSync(otherCache), true, '不应删除微软账号授权缓存')
  assert.strictEqual(calls.length, 1)
  assert.strictEqual(session.source, 'refresh')

  fs.rmSync(dir, { recursive: true, force: true })
})

test('微软返回的错误会包装为带 kind 的 AuthError', async () => {
  const dir = makeTempDir()
  const { FakeAuthflow } = fakeAuthflow()
  const auth = new MicrosoftAuth(
    { auth: { username: 'user@example.com' } },
    noopLogger(),
    path.join(dir, 'session.json'),
    { Authflow: FakeAuthflow }
  )

  FakeAuthflow.nextError = new Error('fetch failed: getaddrinfo ENOTFOUND')
  await assert.rejects(
    auth.ensureSession(),
    (err) => err.name === 'AuthError' && err.kind === 'network' && /微软账号登录失败/.test(err.message)
  )

  fs.rmSync(dir, { recursive: true, force: true })
})

test('缺少令牌或 Minecraft 档案时给出明确错误', async () => {
  const dir = makeTempDir()
  const cacheFile = path.join(dir, 'session.json')
  const { FakeAuthflow } = fakeAuthflow()

  const noToken = new MicrosoftAuth(
    { auth: { username: 'user@example.com' } },
    noopLogger(),
    cacheFile,
    { Authflow: FakeAuthflow, fetchProfile: async () => PROFILE }
  )
  FakeAuthflow.nextResult = { certificates: { profileKeys: PROFILE_KEYS } }
  await assert.rejects(noToken.ensureSession(), /未返回 Minecraft accessToken/)

  const noProfile = new MicrosoftAuth(
    { auth: { username: 'user@example.com' } },
    noopLogger(),
    cacheFile,
    { Authflow: FakeAuthflow, fetchProfile: async () => null }
  )
  FakeAuthflow.nextResult = null
  await assert.rejects(
    noProfile.ensureSession(),
    (err) => err.name === 'AuthError' && err.kind === 'invalid_credentials' && /没有可用的 Minecraft Java 档案/.test(err.message)
  )

  fs.rmSync(dir, { recursive: true, force: true })
})

test('档案接口 404 归类为账号没有 Java 版', async () => {
  const dir = makeTempDir()
  const { FakeAuthflow } = fakeAuthflow()
  const auth = new MicrosoftAuth(
    { auth: { username: 'user@example.com' } },
    noopLogger(),
    path.join(dir, 'session.json'),
    {
      Authflow: FakeAuthflow,
      fetchProfile: async () => { throw new Error('404 Not Found {"error":"NOT_FOUND"}') }
    }
  )

  await assert.rejects(
    auth.ensureSession(),
    (err) => err.name === 'AuthError' && err.kind === 'invalid_credentials' && /获取 Minecraft Java 档案失败/.test(err.message)
  )
  fs.rmSync(dir, { recursive: true, force: true })
})

test('档案接口临时网络失败会自动重试，不会误判为账号问题', async () => {
  const dir = makeTempDir()
  const { FakeAuthflow } = fakeAuthflow()
  let attempts = 0
  const auth = new MicrosoftAuth(
    { auth: { username: 'user@example.com' } },
    noopLogger(),
    path.join(dir, 'session.json'),
    {
      Authflow: FakeAuthflow,
      delay: async () => {},
      fetchProfile: async () => {
        attempts++
        if (attempts === 1) throw new Error('fetch failed')
        return PROFILE
      }
    }
  )

  const session = await auth.ensureSession()
  assert.strictEqual(attempts, 2)
  assert.strictEqual(session.username, 'MsaPlayer')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('档案接口返回 401 时清除 mca 缓存并重新获取一次令牌', async () => {
  const dir = makeTempDir()
  const { FakeAuthflow, calls } = fakeAuthflow()
  FakeAuthflow.nextResults = [
    { token: 'rejected-token', certificates: { profileKeys: PROFILE_KEYS } },
    { token: 'fresh-token', certificates: { profileKeys: PROFILE_KEYS } }
  ]
  const profileTokens = []
  const auth = new MicrosoftAuth(
    { auth: { username: 'user@example.com' } },
    noopLogger(),
    path.join(dir, 'session.json'),
    {
      Authflow: FakeAuthflow,
      fetchProfile: async (token) => {
        profileTokens.push(token)
        if (token === 'rejected-token') throw new Error('401 Unauthorized')
        return PROFILE
      }
    }
  )

  const session = await auth.ensureSession()
  assert.strictEqual(calls.length, 2, '应重新创建 Authflow 换取新令牌')
  assert.deepStrictEqual(profileTokens, ['rejected-token', 'fresh-token'])
  assert.strictEqual(session.accessToken, 'fresh-token')
  assert.strictEqual(fs.existsSync(auth.mcTokenCachePath('user@example.com')), false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('classifyMicrosoftFailure 能区分常见失败类型', () => {
  assert.strictEqual(classifyMicrosoftFailure(new Error('fetch failed')), 'network')
  assert.strictEqual(classifyMicrosoftFailure(new Error('429 Too Many Requests')), 'rate_limited')
  assert.strictEqual(classifyMicrosoftFailure(new Error('AADSTS70000 invalid_grant')), 'invalid_credentials')
  assert.strictEqual(classifyMicrosoftFailure(new Error('The account does not own Minecraft')), 'invalid_credentials')
  assert.strictEqual(classifyMicrosoftFailure(new Error('401 Unauthorized')), 'invalid_token')
  assert.strictEqual(classifyMicrosoftFailure(new Error('something odd')), 'unknown')
})

test('登录方式注册表能创建微软 provider', () => {
  const provider = createAuthProvider(
    { auth: { mode: 'microsoft', username: 'user@example.com' } },
    noopLogger(),
    path.join(os.tmpdir(), 'mc-bot-msa-registry-session.json')
  )
  assert.ok(provider instanceof MicrosoftAuth)
})

test('buildBotOptions 把微软 session 转成自定义 auth 回调，连接被推迟', async () => {
  const session = {
    auth: 'microsoft',
    username: 'MsaPlayer',
    accessToken: TOKEN,
    selectedProfile: { id: 'b'.repeat(32), name: 'MsaPlayer' },
    profileKeys: PROFILE_KEYS
  }
  const options = buildBotOptions(session, {
    server: { host: '127.0.0.1', port: 25565, version: '1.21.4' }
  })

  assert.strictEqual(typeof options.auth, 'function')
  assert.ok(!('session' in options), '不应走 mojang/yggdrasil 的 session 校验分支')
  assert.ok(!('authServer' in options))

  const events = []
  const client = {
    emit (name, payload) { events.push({ name, payload }) }
  }
  const connectOptions = {
    connect (target) {
      events.push({ name: 'connect', payload: target })
    }
  }

  options.auth(client, connectOptions)
  assert.ok(!events.some((event) => event.name === 'connect'), 'connect 必须晚于协议层安装')

  await new Promise((resolve) => setImmediate(resolve))

  assert.strictEqual(client.username, 'MsaPlayer')
  assert.strictEqual(client.session.accessToken, TOKEN)
  assert.deepStrictEqual(client.session.selectedProfile, session.selectedProfile)
  assert.strictEqual(client.profileKeys, PROFILE_KEYS)
  assert.strictEqual(connectOptions.accessToken, TOKEN)
  assert.strictEqual(connectOptions.haveCredentials, true)
  assert.strictEqual(connectOptions.username, 'MsaPlayer')
  assert.ok(events.some((event) => event.name === 'session'))
  assert.ok(events.some((event) => event.name === 'connect' && event.payload === client))
})

test('缺少令牌时自定义 auth 回调发 error 且不建立连接', async () => {
  const auth = createMicrosoftSessionAuth({ auth: 'microsoft', username: 'NoToken' })
  const events = []
  const client = {
    emit (name, payload) { events.push({ name, payload }) }
  }
  let connected = false
  auth(client, { connect () { connected = true } })

  await new Promise((resolve) => setImmediate(resolve))
  assert.strictEqual(connected, false)
  const errorEvent = events.find((event) => event.name === 'error')
  assert.ok(errorEvent)
  assert.match(errorEvent.payload.message, /缺少 accessToken/)
})
