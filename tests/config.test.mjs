import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import vm from 'node:vm'
import Ajv from 'ajv/dist/2020.js'
import '../extension/errors.js'
import '../extension/platform.js'
import '../extension/core.js'
import '../extension/subscription-catalog.js'
import '../extension/subscriptions.js'

const M = globalThis.MegaProxy
const schema = JSON.parse(await readFile('config-schema/megaproxy-v9.schema.json'))
const ajv = new Ajv({ strict: true })
const validate = ajv.compile(schema)
const validateBrowser = ajv.compile(JSON.parse(await readFile('schemas/browser-v1.schema.json')))
const portable = {
  schema: 'net.megaproxy487.config',
  version: 9,
  routing: { bypassLocalNetworks: true },
  profiles: [
    {
      id: 'server',
      name: 'Server',
      color: 5,
      countryCode: 'US',
      proxy: {
        type: 'HTTPS',
        host: 'proxy.example',
        port: 443,
        username: 'user',
        password: 'secret'
      },
      dns: { provider: 'QUAD9' },
      tls: { fingerprint: 'CHROME_ANDROID' },
      browser: { knockHost: 'knock.example' }
    }
  ]
}

test('vendored schemas match recorded checksums and identify their upstream revision', async () => {
  const lock = JSON.parse(await readFile('config-schema/schema-lock.json'))
  assert.match(lock.commit, /^[a-f0-9]{40}$/)
  assert.deepEqual(lock.files, lock.upstreamFiles)
  assert.deepEqual(lock.overrides, [])
  for (const [file, hash] of Object.entries(lock.files)) {
    assert.equal(
      createHash('sha256')
        .update(await readFile(`config-schema/${file}`))
        .digest('hex'),
      hash
    )
  }
})

test('SOCKS5 imports and exports preserve the protocol and report unsupported authentication', () => {
  const config = structuredClone(portable)
  config.profiles[0].proxy.type = 'SOCKS5'
  config.profiles[0].proxy.port = 1080
  assert.ok(validate(config), JSON.stringify(validate.errors))
  const result = M.importProfiles(config, 'firefox')
  const state = M.mergeImport(M.defaults(), result)
  assert.equal(state.profiles[0].type, 'socks5')
  const exported = M.exportConfig(state, true)
  assert.ok(validate(exported), JSON.stringify(validate.errors))
  assert.equal(exported.profiles[0].proxy.type, 'SOCKS5')
  assert.equal(exported.profiles[0].proxy.password, 'secret')
  assert.equal(M.exportConfig(state).profiles[0].proxy.password, undefined)
  assert.deepEqual(M.importProfiles(config, 'chromium').profiles, [])
  delete config.profiles[0].proxy.username
  delete config.profiles[0].proxy.password
  assert.equal(M.importProfiles(config, 'chromium').profiles[0].type, 'socks5')
  assert.equal(M.importProfiles('socks5://proxy.example', 'chromium').profiles[0].port, 1080)
  assert.equal(M.importProfiles('socks5://u:p@proxy.example', 'firefox').profiles[0].password, 'p')
  assert.equal(
    M.importProfiles({ data: [{ type: 'socks', host: 'proxy.example' }] }, 'firefox').profiles[0]
      .type,
    'socks5'
  )
  assert.deepEqual(M.importProfiles('socks5://u:p@proxy.example', 'chromium').profiles, [])
})

test('mixed imports skip browser-incompatible profiles and unknown fields without losing compatible profiles', () => {
  const config = structuredClone(portable)
  config.profiles.push(
    { id: 'masque', name: 'MASQUE', proxy: { type: 'MASQUE', host: 'masque.example', port: 443 } },
    {
      id: 'socks',
      name: 'SOCKS auth',
      proxy: { type: 'SOCKS5', host: 'socks.example', port: 1080, username: 'u', password: 'p' }
    },
    { id: 'ssh', name: 'SSH', proxy: { type: 'SSH', host: 'ssh.example', port: 22 } }
  )
  config.profiles[0].browser.futureOption = true
  config.activeProfileId = 'masque'
  assert.ok(validate(config), JSON.stringify(validate.errors))
  const result = M.importProfiles(config, 'chromium')
  assert.deepEqual(
    result.profiles.map(p => p.id),
    ['server']
  )
  assert.deepEqual(result.skipped, ['MASQUE', 'SOCKS auth', 'SSH'])
  assert.equal(result.unknownFields, true)
  assert.equal(result.profiles[0].portable.browser.futureOption, undefined)
  assert.equal(M.mergeImport(M.defaults(), result).profiles.length, 1)
  const urls = M.importProfiles(
    'masque://masque.example\nsocks5://u:p@socks.example\nhttps://u:p@proxy.example',
    'chromium'
  )
  assert.equal(urls.profiles.length, 1)
  assert.deepEqual(urls.skipped, ['masque.example', 'socks.example'])
  const allSkipped = M.importProfiles({ profiles: config.profiles.slice(1) }, 'chromium')
  const existing = M.mergeImport(M.defaults(), result)
  assert.deepEqual(M.mergeImport(existing, allSkipped), existing)
  const omega = M.importProfiles(
    {
      schemaVersion: 2,
      '+Working': {
        profileType: 'FixedProfile',
        fallbackProxy: { scheme: 'https', host: 'proxy.example', port: 443 }
      },
      '+SOCKS auth': {
        profileType: 'FixedProfile',
        fallbackProxy: { scheme: 'socks5', host: 'socks.example', port: 1080 },
        auth: { all: { username: 'u', password: 'p' } }
      }
    },
    'chromium'
  )
  assert.deepEqual(
    omega.profiles.map(p => p.name),
    ['Working']
  )
  assert.deepEqual(omega.skipped, ['SOCKS auth'])
  assert.throws(() =>
    M.importProfiles(
      { profiles: [{ type: 'https', host: 'https://invalid.example', port: 443 }] },
      'chromium'
    )
  )
})

test('stable-ID merges retain order and clear omitted or explicit empty credentials and remove only selected absent profiles', () => {
  const first = M.importProfiles(portable)
  let state = M.mergeImport(M.defaults(), first)
  state.profiles.push(M.profile({ id: 'local', name: 'Local', host: 'other.example', port: 443 }))
  state.activeId = 'server'
  const updated = structuredClone(portable)
  updated.profiles[0].name = 'Updated'
  delete updated.profiles[0].proxy.password
  state = M.mergeImport(state, M.importProfiles(updated))
  assert.deepEqual(
    state.profiles.map(p => p.id),
    ['server', 'local']
  )
  assert.equal(state.profiles[0].password, '')
  assert.equal(state.activeId, 'server')
  updated.profiles[0].proxy.password = ''
  state = M.mergeImport(state, M.importProfiles(updated), ['local'])
  assert.equal(state.profiles[0].password, '')
  assert.equal(state.profiles.length, 1)
  assert.throws(() => M.mergeImport(state, first, ['server']))
  assert.throws(() =>
    M.importProfiles({ ...portable, profiles: [...portable.profiles, ...portable.profiles] })
  )
  assert.throws(
    () => M.importProfiles({ ...portable, activeProfileId: 'missing' }),
    /errorProfileMissing/
  )
})

test('export validates against the shared schema and discards unsupported fields without leaking omitted secrets', () => {
  const state = M.mergeImport(M.defaults(), M.importProfiles(portable))
  state.profiles[0].name = 'Edited'
  const config = M.exportConfig(state)
  assert.ok(validate(config), JSON.stringify(validate.errors))
  assert.equal(config.profiles[0].dns, undefined)
  assert.equal(M.importProfiles(portable).unknownFields, true)
  assert.equal(config.profiles[0].name, 'Edited')
  assert.equal(config.profiles[0].proxy.password, undefined)
  assert.equal(JSON.stringify(config).includes('secret'), false)
  assert.equal(M.exportConfig(state, true).profiles[0].proxy.password, 'secret')
  assert.equal(M.importProfiles(config).profiles[0].knockHost, 'knock.example')
  state.profiles[0].type = 'http'
  assert.throws(() => M.exportConfig(state), /errorExportProtocol/)
})

test('knock refresh preference stays local across configuration export and import', () => {
  for (const enabled of [true, false]) {
    const state = M.mergeImport(M.defaults(), M.importProfiles(portable))
    state.knockRefreshEnabled = enabled
    const config = M.exportConfig(state)
    assert.equal(Object.hasOwn(config, 'knockRefreshEnabled'), false)
    assert.equal(Object.hasOwn(config.browser, 'knockRefreshEnabled'), false)
    assert.equal(M.mergeImport(state, M.importProfiles(config)).knockRefreshEnabled, enabled)
  }
})

test('importing a profile without a username clears an omitted local password', () => {
  const state = M.mergeImport(M.defaults(), M.importProfiles(portable))
  const config = structuredClone(portable)
  config.profiles[0].proxy.username = ''
  delete config.profiles[0].proxy.password
  const merged = M.mergeImport(state, M.importProfiles(config))
  assert.equal(merged.profiles[0].password, '')
  assert.doesNotThrow(() => merged.profiles.map(p => M.profile(p)))
})

test('import rejects knock conflicts introduced by preserving omitted local bypass rules', () => {
  const state = M.mergeImport(M.defaults(), M.importProfiles(portable))
  state.profiles[0].bypass = ['internal.example']
  const config = structuredClone(portable)
  config.profiles[0].browser = { knockHost: 'internal.example' }
  assert.throws(() => M.mergeImport(state, M.importProfiles(config)), /errorKnockBypass/)
  assert.equal(state.profiles[0].knockHost, 'knock.example')
})

test('all Android input formats preserve encoded credentials, metadata and skip unsupported transports', () => {
  for (const prefix of ['', '# superproxy:proxylist:v1\n']) {
    const result = M.importProfiles(
      prefix +
        '# comment\nhttps://a%2Bb:p%3Aa%2Bss@proxy.example?title=My+proxy&cc=de\nssh://user:secret@ssh.example'
    )
    assert.equal(result.profiles[0].username, 'a+b')
    assert.equal(result.profiles[0].password, 'p:a+ss')
    assert.equal(result.profiles[0].name, 'My proxy')
    assert.equal(result.profiles[0].countryCode, 'DE')
    assert.equal(result.skipped.length, 1)
  }
  const foxy = M.importProfiles(
    JSON.stringify({
      data: [
        {
          type: 'ssl',
          address: 'proxy.example',
          port: '8443',
          title: 'Foxy',
          cc: 'GB',
          username: 'user',
          password: 'secret'
        }
      ]
    })
  )
  assert.equal(foxy.profiles[0].port, 8443)
  assert.equal(foxy.profiles[0].countryCode, 'GB')
  assert.throws(() => M.importProfiles('https://user@proxy.example'))
  const chain = structuredClone(portable)
  chain.profiles[0].proxy.type = 'HTTPS_JUMP'
  chain.profiles[0].proxy.jump = { host: 'jump.example', port: 443 }
  assert.deepEqual(M.importProfiles(chain).profiles, [])
})

test('imports without colors choose random distinct palette colors and preserve supplied colors', t => {
  const random = t.mock.method(Math, 'random', () => 0.999)
  const urls = Array.from(
    { length: M.colors.length + 1 },
    (_, index) => `https://user:secret@proxy${index}.example:443`
  ).join('\n')
  const imported = M.importProfiles(urls).profiles
  assert.equal(imported[0].color, M.colors.length - 1)
  assert.equal(new Set(imported.slice(0, M.colors.length).map(p => p.color)).size, M.colors.length)
  assert.ok(
    imported.every(p => Number.isInteger(p.color) && p.color >= 0 && p.color < M.colors.length)
  )
  random.mock.mockImplementation(() => 0)
  assert.equal(M.importProfiles(urls).profiles[0].color, 0)

  const entries = [
    { host: 'one.example', type: 'https', color: 0 },
    { host: 'two.example', type: 'https' },
    { host: 'three.example', type: 'https', color: M.colors[5] }
  ]
  for (const input of [entries, { profiles: entries }, { data: entries }]) {
    assert.deepEqual(
      M.importProfiles(input).profiles.map(p => p.color),
      [0, 1, 5]
    )
  }
  assert.equal(M.importProfiles(portable).profiles[0].color, 5)
  const withoutColor = structuredClone(portable)
  delete withoutColor.profiles[0].color
  assert.equal(M.importProfiles(withoutColor).profiles[0].color, 0)
})

test('local networks bypass by default and disabling it routes literals through the proxy', () => {
  const p = M.profile({ host: 'proxy.example', port: 443 })
  for (const host of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.0.1',
    '[::1]',
    '[fd00::1]',
    '[fe80::1]',
    '[::ffff:192.168.1.1]',
    'localhost',
    'printer.local'
  ]) {
    const state = { ...M.defaults(), profiles: [p], activeId: p.id }
    assert.equal(M.proxyInfo(`https://${host}`, state).type, 'direct', host)
    state.bypassLocalNetworks = false
    assert.equal(M.proxyInfo(`https://${host}`, state).type, 'https', host)
  }
  for (const host of ['172.15.1.1', '172.32.0.1', '1.1.1.1', '[2606:4700::1111]', 'example.com']) {
    assert.equal(M.localHost(M.host(host)), false, host)
  }
  assert.ok(M.chromiumConfig(p).rules.bypassList.includes('192.168.0.0/16'))
  assert.deepEqual(M.chromiumConfig(p, { bypassLocalNetworks: false }).rules.bypassList, [
    '<-loopback>'
  ])
})

test('standalone browser validator rejects invalid optional fields at import', async () => {
  await import('../scripts/build.mjs')
  const context = vm.createContext({ crypto, URL, TextEncoder, btoa, structuredClone })
  vm.runInContext(await readFile('dist/chromium/config-validator.js', 'utf8'), context)
  vm.runInContext(await readFile('extension/errors.js', 'utf8'), context)
  vm.runInContext(await readFile('extension/platform.js', 'utf8'), context)
  vm.runInContext(await readFile('extension/core.js', 'utf8'), context)
  vm.runInContext(await readFile('extension/subscription-catalog.js', 'utf8'), context)
  vm.runInContext(await readFile('extension/subscriptions.js', 'utf8'), context)
  const invalid = structuredClone(portable)
  invalid.profiles[0].browser.authMode = 'invalid'
  assert.throws(() => context.MegaProxy.importProfiles(invalid), /errorProfileFields/)
  const config = context.MegaProxy.exportConfig(
    M.mergeImport(M.defaults(), M.importProfiles(portable))
  )
  assert.ok(context.MegaValidate(config))
  const mixed = structuredClone(config)
  mixed.profiles.push({
    id: 'masque',
    name: 'MASQUE',
    proxy: { type: 'MASQUE', host: 'masque.example', port: 443 }
  })
  assert.equal(context.MegaProxy.importProfiles(mixed, 'chromium').profiles.length, 1)
  assert.deepEqual(Array.from(context.MegaProxy.importProfiles(mixed, 'chromium').skipped), [
    'MASQUE'
  ])
  const future = structuredClone(config)
  future.subscription = { url: 'https://configs.example/', futureSetting: { secret: 'hidden' } }
  future.profiles[0].routing = { bypassLocalNetworks: false }
  future.browser.routing = {
    strategy: 'failover',
    assignments: [{ domain: 'example.com', profileId: 'server' }]
  }
  for (const target of ['chromium', 'firefox']) {
    const imported = context.MegaProxy.importProfiles(future, target)
    assert.equal(imported.unknownFields, true)
    assert.equal(imported.config.subscription.futureSetting, undefined)
    assert.equal(imported.profiles[0].portable.routing, undefined)
    assert.equal(imported.config.browser.routing.strategy, 'manual')
    assert.equal(imported.config.browser.routing.enabled, false)
    assert.equal(imported.config.browser.routing.assignments.length, 0)
    const exported = context.MegaProxy.exportConfig(
      context.MegaProxy.mergeImport(context.MegaProxy.defaults(), imported)
    )
    assert.equal(exported.subscription.futureSetting, undefined)
    assert.equal(exported.profiles[0].routing, undefined)
    assert.ok(context.MegaValidate(exported))
  }
  future.profiles[0].dns = { provider: 'FUTURE_DNS_PROVIDER' }
  future.profiles[0].tls = { fingerprint: 'FUTURE_TLS' }
  future.profiles.push({ id: 'future', proxy: { type: 'FUTURE_TRANSPORT', port: 'unused' } })
  const compatible = context.MegaProxy.importProfiles(future)
  assert.equal(compatible.profiles.length, 1)
  assert.equal(compatible.unknownFields, true)
  assert.deepEqual(Array.from(compatible.skipped), ['future_transport'])
  for (const routing of [
    { domains: null },
    { domains: ['example.com', 'example.com'] },
    { sites: null },
    { subscriptions: { domainSources: null } },
    { subscriptions: { siteSources: ['youtube', 'youtube'] } }
  ]) {
    assert.throws(
      () => context.MegaProxy.importProfiles({ ...config, browser: { routing } }, 'firefox'),
      /errorProfileFields/
    )
  }
  future.profiles[0].proxy.port = '443'
  assert.throws(() => context.MegaProxy.importProfiles(future), /errorProfileFields/)
  future.profiles[0].proxy.port = 443
  future.subscription.intervalMinutes = '60'
  assert.throws(() => context.MegaProxy.importProfiles(future), /errorConfigSubscription/)
})

test('unknown and unsupported fields produce one flag and never survive import or export', () => {
  const config = structuredClone(portable)
  config.futureGlobal = { password: 'hidden' }
  config.profiles[0].futureProfile = 'future'
  config.profiles[0].browser.unknownBrowserOption = true
  const imported = M.importProfiles(config)
  assert.equal(imported.unknownFields, true)
  assert.equal(imported.config.futureGlobal, undefined)
  assert.equal(imported.profiles[0].portable.dns, undefined)
  assert.equal(imported.profiles[0].portable.futureProfile, undefined)
  assert.equal(imported.profiles[0].portable.browser.unknownBrowserOption, undefined)
  const exported = M.exportConfig(M.mergeImport(M.defaults(), imported))
  assert.equal(exported.futureGlobal, undefined)
  assert.equal(exported.profiles[0].futureProfile, undefined)
  assert.equal(exported.profiles[0].dns, undefined)
  assert.equal(M.importProfiles(exported).unknownFields, false)
  const partial = structuredClone(portable)
  partial.profiles[0].browser = { unknownBrowserOption: true }
  const existing = M.mergeImport(M.defaults(), M.importProfiles(portable))
  const merged = M.mergeImport(existing, M.importProfiles(partial))
  assert.equal(merged.profiles[0].knockHost, 'knock.example')
  assert.equal(M.importProfiles('https://user:secret@proxy.example?future=1').unknownFields, true)
  assert.equal(
    M.importProfiles({
      data: [{ type: 'https', hostname: 'proxy.example', port: 443, unknown: true }]
    }).unknownFields,
    true
  )
})

test('subscription preferences round-trip, preserve Android compatibility and discard unsupported Firefox source lists in Chromium', () => {
  const state = M.mergeImport(M.defaults(), M.importProfiles(portable))
  state.browserRouting = M.routing({
    enabled: true,
    mode: 'tabs',
    subscriptions: {
      domainSources: ['youtube'],
      siteSources: ['discord'],
      throughProxy: true,
      autoUpdate: false
    }
  })
  state.subscriptionCache = {
    domains: ['**.cached.example'],
    updatedAt: Date.now(),
    error: 'hidden'
  }
  const config = M.exportConfig(state)
  assert.ok(validate(config), JSON.stringify(validate.errors))
  assert.equal(config.subscriptionCache, undefined)
  assert.equal(JSON.stringify(config).includes('cached.example'), false)
  const chromium = M.mergeImport(M.defaults(), M.importProfiles(config, 'chromium'))
  assert.deepEqual(chromium.browserRouting.subscriptions.siteSources, [])
  assert.deepEqual(chromium.browserRouting.subscriptions.domainSources, ['youtube'])
  assert.equal(chromium.browserRouting.subscriptions.throughProxy, true)
  assert.equal(chromium.browserRouting.subscriptions.autoUpdate, false)
})

test('WebRTC round-trips while obsolete assignments are ignored with a warning', () => {
  const config = structuredClone(portable)
  config.browser = {
    webRTC: 'disabled',
    routing: {
      enabled: true,
      mode: 'tabs',
      sites: ['example.com'],
      assignments: [{ domain: 'example.com', profileId: 'server' }]
    }
  }
  assert.ok(validate(config), JSON.stringify(validate.errors))
  const imported = M.importProfiles(config, 'firefox')
  const exported = M.exportConfig(M.mergeImport(M.defaults(), imported), true)
  assert.equal(exported.browser.webRTC, 'disabled')
  assert.deepEqual(exported.browser.routing.assignments, [])
  assert.equal(imported.unknownFields, true)
  const chromium = M.importProfiles(config, 'chromium')
  assert.equal(chromium.unsupportedSplitProxy, true)
  assert.equal(chromium.unsupportedWebRTC, true)
  assert.equal(chromium.browserRouting.assignments.length, 0)
  assert.equal(chromium.config.browser.webRTC, 'browser')
  config.browser.routing.assignments[0].profileId = 'missing'
  assert.deepEqual(M.importProfiles(config, 'firefox').browserRouting.assignments, [])
  config.browser.routing.assignments[0].domain = '*.example.com'
  assert.equal(validateBrowser(config), false)
})

test('dynamic subscription IDs validate, round-trip and reject unsafe identifiers', () => {
  const config = structuredClone(portable)
  config.browser = {
    routing: { subscriptions: { domainSources: ['google_meet', 'future_service'] } }
  }
  assert.ok(validate(config), JSON.stringify(validate.errors))
  const imported = M.importProfiles(config)
  const exported = M.exportConfig({ ...M.defaults(), ...imported }, true)
  assert.deepEqual(exported.browser.routing.subscriptions.domainSources, [
    'future_service',
    'google_meet'
  ])
  assert.ok(validate(exported), JSON.stringify(validate.errors))
  config.browser.routing.subscriptions.domainSources = ['../evil']
  assert.equal(validateBrowser(config), false)
  assert.throws(() => M.importProfiles(config))
})

test('exclusive routing strategies validate and round-trip without discarding inactive controls', () => {
  const state = {
    ...M.defaults(),
    profiles: [M.profile({ id: 'server', host: 'proxy.example', port: 443 })],
    browserRouting: M.routing({
      enabled: true,
      strategy: 'lists',
      domains: ['manual.example'],
      subscriptions: { domainSources: ['youtube'] }
    })
  }
  const exported = M.exportConfig(state)
  assert.ok(validate(exported), JSON.stringify(validate.errors))
  const imported = M.importProfiles(exported, 'firefox')
  assert.equal(imported.browserRouting.strategy, 'lists')
  assert.deepEqual(imported.browserRouting.domains, ['manual.example'])
})

test('Chromium downgrades obsolete profile assignments and inactive tab settings', () => {
  const config = structuredClone(portable)
  config.browser = {
    routing: {
      enabled: true,
      strategy: 'profiles',
      mode: 'domains',
      sites: ['tab.example'],
      assignments: [{ domain: 'assigned.example', profileId: 'server' }]
    }
  }
  const imported = M.importProfiles(config, 'chromium')
  assert.equal(imported.browserRouting.strategy, 'manual')
  assert.deepEqual(imported.browserRouting.assignments, [])
  assert.equal(imported.unknownFields, true)
  assert.deepEqual(imported.browserRouting.sites, [])
  assert.equal(imported.unsupportedSplitProxy, true)
})

test('MASQUE import and export preserve the Firefox template and skip Chromium', () => {
  const config = structuredClone(portable)
  config.profiles[0].proxy.type = 'MASQUE'
  config.profiles[0].proxy.username = ''
  config.profiles[0].proxy.password = ''
  config.profiles[0].browser.masqueTemplate = '/custom/{target_host}/{target_port}/'
  assert.ok(validate(config), JSON.stringify(validate.errors))
  const imported = M.importProfiles(config, 'firefox', true)
  const state = M.mergeImport(M.defaults(), imported)
  assert.equal(state.profiles[0].masqueTemplate, config.profiles[0].browser.masqueTemplate)
  const exported = M.exportConfig(state, true)
  assert.equal(exported.profiles[0].proxy.type, 'MASQUE')
  assert.equal(
    exported.profiles[0].browser.masqueTemplate,
    config.profiles[0].browser.masqueTemplate
  )
  assert.ok(validate(exported), JSON.stringify(validate.errors))
  assert.deepEqual(
    M.importProfiles(M.exportConfig(state, false), 'firefox', true).missingPasswords,
    []
  )
  assert.deepEqual(M.importProfiles(config, 'chromium').profiles, [])
})

test('disabled MASQUE imports skip profiles with a warning, including MASQUE-only files', () => {
  assert.equal(M.defaults().masqueEnabled, false)
  for (const data of [
    'masque://proxy.example:8443',
    {
      profiles: [
        { name: 'Experimental', proxy: { type: 'MASQUE', host: 'proxy.example', port: 443 } }
      ]
    }
  ]) {
    const result = M.importProfiles(data, 'firefox')
    assert.equal(result.skippedMasque, true)
    assert.equal(result.skipped.length, 1)
    assert.deepEqual(result.profiles, [])
    const state = M.defaults()
    assert.deepEqual(M.mergeImport(state, result), state)
  }
  const config = structuredClone(portable)
  config.profiles.push({
    id: 'masque',
    name: 'Experimental',
    proxy: { type: 'MASQUE', host: 'proxy.example', port: 443 }
  })
  const result = M.importProfiles(config, 'firefox')
  assert.equal(result.skippedMasque, true)
  assert.equal(result.profiles.length, portable.profiles.length)
  assert.equal(M.importProfiles(config, 'firefox', true).profiles.length, config.profiles.length)
})

test('root config subscriptions validate, round-trip and follow secret omission semantics', () => {
  const config = structuredClone(portable)
  config.subscription = {
    url: 'https://config.example/MegaProxy.json',
    username: 'reader',
    password: 'private',
    fallbackUrls: ['https://backup.example/MegaProxy.json']
  }
  assert.ok(validate(config), JSON.stringify(validate.errors))
  let state = M.mergeImport(M.defaults(), M.importProfiles(config, 'firefox'))
  assert.equal(state.subscription.enabled, true)
  assert.equal(state.subscription.intervalMinutes, 60)
  const exported = M.exportConfig(state)
  assert.ok(validate(exported), JSON.stringify(validate.errors))
  assert.equal(exported.subscription.password, undefined)
  assert.equal(M.exportConfig(state, true).subscription.password, 'private')
  state = M.mergeImport(state, M.importProfiles(exported, 'firefox'))
  assert.equal(state.subscription.password, 'private')
  const publicConfig = { ...config, subscription: { url: 'https://public.example/' } }
  const publicState = M.mergeImport(M.defaults(), M.importProfiles(publicConfig, 'firefox'))
  assert.equal(
    Object.hasOwn(
      M.mergeImport(publicState, M.importProfiles(publicConfig, 'firefox')).subscription,
      'password'
    ),
    false
  )
  const changed = structuredClone(exported)
  changed.subscription.url = 'https://other.example/MegaProxy.json'
  assert.equal(
    M.mergeImport(state, M.importProfiles(changed, 'firefox')).subscription.password,
    undefined
  )
  for (const invalid of [
    { url: 'http://config.example/' },
    { url: 'https://reader:secret@config.example/' },
    { url: 'https://config.example/#fragment' },
    { url: 'https://config.example/', username: 'user:other' },
    { url: 'https://config.example/', password: 'secret\n' },
    { url: 'https://config.example/', intervalMinutes: 0 },
    { url: 'https://config.example/', intervalMinutes: 1.5 },
    { url: 'https://config.example/', enabled: 'yes' },
    { url: 'https://config.example/', fallbackUrls: 'https://backup.example/' },
    { url: 'https://config.example/', fallbackUrls: ['http://backup.example/'] },
    { url: 'https://config.example/', fallbackUrls: ['https://CONFIG.example/'] },
    { url: 'https://config.example/', fallbackUrls: ['https://reader:secret@backup.example/'] }
  ]) {
    assert.throws(() => M.importProfiles({ ...config, subscription: invalid }, 'firefox'))
  }
  state = M.mergeImport(state, M.importProfiles({ ...config, subscription: null }, 'firefox'))
  assert.equal(state.subscription, null)
  assert.equal(M.exportConfig(state, true).subscription, undefined)
})

test('merge rejects duplicate IDs introduced after import without dropping an existing profile', () => {
  const imported = M.importProfiles(portable)
  const state = M.mergeImport(M.defaults(), imported)
  imported.profiles.push({ ...imported.profiles[0], host: 'other.example' })
  assert.throws(() => M.mergeImport(state, imported), /errorDuplicateIds/)
  assert.equal(state.profiles.length, 1)
  assert.equal(state.profiles[0].host, 'proxy.example')
})

test('omitted proxy passwords clear imports for every endpoint and account', () => {
  const state = M.mergeImport(M.defaults(), M.importProfiles(portable))
  for (const change of [
    {},
    { host: 'new.example' },
    { port: 8443 },
    { type: 'SOCKS5' },
    { username: 'other' }
  ]) {
    const config = structuredClone(portable)
    delete config.profiles[0].proxy.password
    Object.assign(config.profiles[0].proxy, change)
    const imported = M.mergeImport(state, M.importProfiles(config, 'firefox'))
    assert.equal(imported.profiles[0].password, '')
    config.profiles[0].proxy.password = 'explicit'
    assert.equal(
      M.mergeImport(state, M.importProfiles(config, 'firefox')).profiles[0].password,
      'explicit'
    )
  }
})

test('SOCKS5 usernames with colons round-trip without relaxing HTTP Basic validation', () => {
  const config = structuredClone(portable)
  config.profiles[0].proxy.type = 'SOCKS5'
  config.profiles[0].proxy.username = 'user:account'
  assert.ok(validate(config), JSON.stringify(validate.errors))
  const imported = M.importProfiles(config, 'firefox')
  const state = M.mergeImport(M.defaults(), imported)
  assert.equal(state.profiles[0].username, 'user:account')
  assert.equal(M.exportConfig(state, true).profiles[0].proxy.username, 'user:account')
  assert.equal(
    M.importProfiles('socks5://user%3Aaccount:secret@proxy.example', 'firefox').profiles[0]
      .username,
    'user:account'
  )
  assert.equal(M.importProfiles(config, 'chromium').profiles.length, 0)
  for (const type of ['https', 'http']) {
    assert.throws(() => M.profile({ ...state.profiles[0], type }, 'firefox'), /errorCredentials/)
  }
  assert.throws(
    () => M.profile({ ...state.profiles[0], username: 'user\naccount' }, 'firefox'),
    /errorCredentials/
  )
})

test('shared knock host wins legacy alias, survives export and explicitly clears merges', () => {
  const config = structuredClone(portable)
  delete config.profiles[0].dns
  delete config.profiles[0].tls
  config.profiles[0].proxy.knockHost = 'shared.example'
  const imported = M.importProfiles(config, 'firefox')
  const state = M.mergeImport(M.defaults(), imported)
  assert.equal(state.profiles[0].knockHost, 'shared.example')
  const exported = M.exportConfig(state, true)
  assert.ok(validate(exported), JSON.stringify(validate.errors))
  assert.equal(exported.profiles[0].proxy.knockHost, 'shared.example')
  assert.equal(exported.profiles[0].browser.knockHost, undefined)
  config.profiles[0].proxy.knockHost = ''
  const cleared = M.mergeImport(state, M.importProfiles(config, 'firefox'))
  assert.equal(cleared.profiles[0].knockHost, '')
  delete config.profiles[0].proxy.knockHost
  delete config.profiles[0].browser
  const preserved = M.mergeImport(state, M.importProfiles(config, 'firefox'))
  assert.equal(preserved.profiles[0].knockHost, 'shared.example')
})

test('v8 and v9 clear omitted credentials while preserving optional profile fields and local connection intent', () => {
  for (const version of [8, 9]) {
    const initial = M.mergeImport(M.defaults(), M.importProfiles(portable))
    initial.activeId = 'server'
    initial.connectionMode = 'direct'
    initial.profiles[0].bypass = ['local.example']
    const incoming = structuredClone(portable)
    incoming.version = version
    delete incoming.profiles[0].name
    delete incoming.profiles[0].color
    delete incoming.profiles[0].countryCode
    delete incoming.profiles[0].proxy.username
    delete incoming.profiles[0].proxy.password
    delete incoming.profiles[0].browser
    incoming.activeProfileId = 'server'
    const merged = M.mergeImport(initial, M.importProfiles(incoming))
    assert.equal(merged.profiles[0].username, '')
    assert.equal(merged.profiles[0].password, '')
    assert.equal(merged.profiles[0].name, 'Server')
    assert.equal(merged.profiles[0].color, 5)
    assert.equal(merged.profiles[0].countryCode, 'US')
    assert.deepEqual(merged.profiles[0].bypass, ['local.example'])
    assert.equal(merged.activeId, 'server')
    assert.equal(merged.connectionMode, 'direct')
    const exported = M.exportConfig(merged, true)
    assert.equal(exported.version, 9)
    assert.equal(exported.browser.version, 1)
    assert.equal(exported.profiles[0].browser.version, 1)
    assert.equal(exported.profiles[0].proxy.password, '')
    assert.ok(validate(exported), JSON.stringify(validate.errors))
    assert.ok(validateBrowser(exported), JSON.stringify(validateBrowser.errors))
    assert.equal(M.mergeImport(M.defaults(), M.importProfiles(incoming)).activeId, null)
  }
})

test('unsupported browser versions and foreign sections cannot execute or survive export', () => {
  const incoming = structuredClone(portable)
  incoming.browser = { version: 2, theme: 'invalid', routing: { enabled: true, domains: null } }
  incoming.android = { version: 1, routing: { bypassLocalNetworks: false }, token: 'hidden-token' }
  incoming.profiles[0].browser = {
    version: 2,
    knockHost: 'foreign.example',
    bypass: ['proxy.example']
  }
  incoming.profiles[0].windows = { secret: 'hidden-token' }
  incoming.profiles[0].proxy.preferHttp2 = true
  incoming.profiles[0].proxy.preferHttp3 = true
  incoming.profiles[0].proxy.knockHost = ''
  const state = M.mergeImport(M.defaults(), M.importProfiles(portable))
  state.theme = 'dark'
  const result = M.importProfiles(incoming)
  assert.equal(result.unknownFields, true)
  const merged = M.mergeImport(state, result)
  assert.equal(merged.theme, 'dark')
  assert.equal(merged.browserRouting.enabled, false)
  assert.equal(merged.bypassLocalNetworks, true)
  assert.equal(merged.profiles[0].knockHost, '')
  const exported = M.exportConfig(merged, true)
  assert.equal(exported.android, undefined)
  assert.equal(exported.profiles[0].windows, undefined)
  assert.equal(exported.profiles[0].proxy.preferHttp2, undefined)
  assert.equal(exported.profiles[0].proxy.preferHttp3, undefined)
  assert.equal(JSON.stringify(exported).includes('hidden-token'), false)
  for (const browser of [null, [], 'invalid', { version: '1' }]) {
    assert.throws(() => M.importProfiles({ ...portable, browser }), /errorProfileFields/)
  }
})

test('unknown transport selection is ignored but missing IDs and malformed known transports fail', async () => {
  await import('../scripts/build.mjs')
  const context = vm.createContext({ crypto, URL, TextEncoder, btoa, structuredClone })
  for (const path of [
    'dist/chromium/config-validator.js',
    'extension/platform.js',
    'extension/core.js'
  ]) {
    vm.runInContext(await readFile(path, 'utf8'), context)
  }
  const config = structuredClone(portable)
  config.profiles.push({
    id: 'future',
    proxy: { type: 'FUTURE_TRANSPORT' },
    browser: { version: 'opaque' }
  })
  config.activeProfileId = 'future'
  const result = context.MegaProxy.importProfiles(config)
  assert.equal(result.profiles.length, 1)
  assert.equal(result.skipped.length, 1)
  assert.equal(context.MegaProxy.mergeImport(context.MegaProxy.defaults(), result).activeId, null)
  config.activeProfileId = 'missing'
  assert.throws(() => context.MegaProxy.importProfiles(config), /errorProfileMissing/)
  config.activeProfileId = null
  config.profiles[1].id = ''
  assert.throws(() => context.MegaProxy.importProfiles(config), /errorProfileFields/)
  config.profiles.pop()
  for (const proxy of [{ port: '443' }, { host: 'https://proxy.example' }, { username: 42 }]) {
    const invalid = structuredClone(config)
    Object.assign(invalid.profiles[0].proxy, proxy)
    assert.throws(() => context.MegaProxy.importProfiles(invalid))
  }
  config.browser = { version: 99, language: 'invalid', routing: { domains: null } }
  config.profiles[0].browser = { version: 99, bypass: ['proxy.example'] }
  assert.equal(context.MegaProxy.importProfiles(config).unknownFields, true)
})

test('proxy credentials clear independently and incomplete credentials remain valid for sync', () => {
  const state = M.mergeImport(M.defaults(), M.importProfiles(portable))
  for (const field of ['username', 'password']) {
    const incoming = structuredClone(portable)
    delete incoming.profiles[0].proxy[field]
    const merged = M.mergeImport(state, M.importProfiles(incoming))
    assert.equal(merged.profiles[0][field], '')
    const other = field === 'username' ? 'password' : 'username'
    assert.equal(merged.profiles[0][other], state.profiles[0][other])
    assert.doesNotThrow(() => M.profile({ ...merged.profiles[0], portable: undefined }))
  }
  const subscribed = {
    ...state,
    subscription: M.subscription({
      url: 'https://config.example/',
      username: '',
      password: 'feed-secret'
    })
  }
  const incoming = { ...portable, subscription: { url: 'https://config.example/' } }
  assert.equal(
    M.mergeImport(subscribed, M.importProfiles(incoming)).subscription.password,
    'feed-secret'
  )
})
