const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { test } = require('node:test')

const source = fs.readFileSync(path.join(__dirname, process.env.HERMES_TEST_CATALOG ? 'catalog/desktop/plugin.js' : 'plugin.js'), 'utf8')
  .replace(/^import .*$/gm, '')
  .replace('export default {', 'const plugin = {')

function atom(value) {
  return { get: () => value, set: next => { value = next }, listen: () => () => {} }
}

function load({ legacy = false, route, owner, profile = 'default', connectionId = 'local', probeHome = '/srv/hermes', probeLayout = 'desktop-plugins/resetwatch/probe.py', python, configHome = '/srv/hermes/profiles/backend-worker', shellExec, slashOutput } = {}) {
  const calls = []
  const queries = []
  const cacheWrites = []
  const queryResult = { data: undefined }
  const state = { gateway: atom('open'), focusedSessionId: atom('session-a'), profile: atom(profile) }
  if (!legacy) Object.assign(state, {
    connectionId: atom(connectionId),
    focusedSessionOwner: atom(owner === undefined ? { connectionId, profile } : owner),
    focusedSessionProfile: atom(profile)
  })
  async function reply(method, params) {
    if (method === 'config.show') return { sections: [{ rows: [['Config File', `${configHome}/config.yaml`]] }] }
    if (method === 'shell.exec') {
      if (shellExec) return shellExec(params.command)
      if (python && !params.command.startsWith(`"${python}" `)) return { code: 127, stderr: 'interpreter not found' }
      if (!params.command.includes(`"${probeHome}/${probeLayout}"`)) {
        return { code: 2, stderr: "can't open file 'probe.py'" }
      }
      return { code: 0, stdout: JSON.stringify({ snapshot_pin: 'a'.repeat(32), snapshots: [] }) }
    }
    if (method === 'account.usage') throw new Error('unknown method')
    if (method === 'slash.exec' && slashOutput) return { output: slashOutput }
    return {}
  }
  const host = {
    state,
    request: async (method, params) => { calls.push({ method, params }); return reply(method, params) }
  }
  if (!legacy) Object.assign(host, {
    profileRoutes: async () => route ? [route] : [{ connectionId, profile, targetProfile: profile, mode: 'local' }],
    requestProfile: async (selected, method, params) => { calls.push({ route: selected, method, params }); return reply(method, params) }
  })
  const sdk = {
    host, atom,
    useValue: store => store.get(),
    useQuery: options => { queries.push(options); return queryResult },
    queryClient: {
      fetchQuery: options => { queries.push(options); return options.queryFn() },
      setQueryData: (key, data) => cacheWrites.push({ key, data })
    }
  }
  const states = []
  const effects = new Map()
  const pendingEffects = []
  let cursor = 0
  const context = vm.createContext({
    sdk, console, URL, setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Fragment: 'fragment',
    useState: value => {
      const index = cursor++
      if (!(index in states)) states[index] = typeof value === 'function' ? value() : value
      return [states[index], next => { states[index] = typeof next === 'function' ? next(states[index]) : next }]
    },
    useRef: value => {
      const index = cursor++
      if (!(index in states)) states[index] = { current: value }
      return states[index]
    },
    useEffect: (effect, deps) => {
      const index = cursor++
      const previous = effects.get(index)
      if (!previous || deps.some((value, i) => value !== previous.deps[i])) {
        pendingEffects.push(() => {
          previous?.cleanup?.()
          effects.set(index, { deps, cleanup: effect() })
        })
      }
    },
    useMemo: fn => fn(),
    jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props })
  })
  vm.runInContext(source + '\nglobalThis.page = PluginPageContent; globalThis.queryHook = useLiveCardsQuery; globalThis.polledHook = useLiveCardsPolled;', context)
  const renderHook = (...args) => { cursor = 0; return context.queryHook(...args) }
  const renderPolled = (...args) => {
    cursor = 0
    const result = context.polledHook(...args)
    while (pendingEffects.length) pendingEffects.shift()()
    return result
  }
  const renderPage = () => { cursor = 0; return context.page() }
  return { context, host, sdk, calls, queries, cacheWrites, queryResult, renderHook, renderPolled, renderPage }
}

test('quota mode persists through registration and updates the header without fetching', () => {
  const saved = new Map()
  const register = app => {
    app.context.ctx = {
      storage: { get: (key, fallback) => saved.get(key) ?? fallback, set: (key, value) => saved.set(key, value) },
      registerMany: () => {}, onDispose: () => {}
    }
    vm.runInContext('plugin.register(ctx)', app.context)
  }
  const findSelector = tree => {
    if (!tree || typeof tree !== 'object') return null
    // HeaderSelect renders a native <select> when the SDK has no Select, as in this harness.
    if (tree.type?.name === 'HeaderSelect') tree = tree.type(tree.props)
    if (tree.props?.['aria-label'] === 'Quota display mode') return tree
    for (const child of [tree.props?.children].flat(Infinity)) {
      const match = findSelector(child)
      if (match) return match
    }
    return null
  }
  const app = load()
  register(app)
  const selector = findSelector(app.renderPage())
  assert.equal(selector.props.value, 'remaining')
  selector.props.onChange({ target: { value: 'used' } })
  assert.equal(saved.get('display_mode'), 'used')
  assert.equal(findSelector(app.renderPage()).props.value, 'used')
  assert.equal(app.calls.length, 0, 'display mode must not issue gateway requests')
  const reloaded = load()
  register(reloaded)
  assert.equal(findSelector(reloaded.renderPage()).props.value, 'used')
  saved.set('display_mode', 'invalid')
  register(reloaded)
  assert.equal(findSelector(reloaded.renderPage()).props.value, 'remaining')
})

test('status bar window persists and lists the labels on screen', () => {
  const saved = new Map()
  const register = app => {
    app.context.ctx = {
      storage: { get: (key, fallback) => saved.get(key) ?? fallback, set: (key, value) => saved.set(key, value) },
      registerMany: () => {}, onDispose: () => {}
    }
    vm.runInContext('plugin.register(ctx)', app.context)
  }
  const findChipWindow = tree => {
    if (!tree || typeof tree !== 'object') return null
    // HeaderSelect renders a native <select> when the SDK has no Select, as in this harness.
    if (tree.type?.name === 'HeaderSelect') tree = tree.type(tree.props)
    if (tree.props?.['aria-label'] === 'Status bar window') return tree
    for (const child of [tree.props?.children].flat(Infinity)) {
      const match = findChipWindow(child)
      if (match) return match
    }
    return null
  }
  const cards = {
    cards: [
      { id: 'account:opencode-go:0:5h', provider: 'OpenCode Go', group: 'OpenCode Go', label: '5h', remaining: 98, used: 2 },
      { id: 'account:opencode-go:1:Monthly', provider: 'OpenCode Go', group: 'OpenCode Go', label: 'Monthly', remaining: 87, used: 13 },
      { id: 'account:opencode-go:2:5Hdup', provider: 'OpenCode Go', group: 'OpenCode Go', label: '5H', remaining: 91, used: 9 }
    ],
    errors: []
  }
  const app = load()
  register(app)
  app.queryResult.data = cards
  const selector = () => findChipWindow(app.renderPage())
  const node = selector()
  assert.ok(node, 'status bar window select')
  assert.equal(node.props.value, '')
  const values = () => [selector().props.children].flat().map(option => option.props.value)
  assert.deepEqual(values(), ['', '5h', 'Monthly'])
  assert.equal([selector().props.children].flat()[0].props.children, 'Least remaining')
  selector().props.onChange({ target: { value: '5h' } })
  assert.equal(saved.get('chip_window'), '5h')
  assert.equal(selector().props.value, '5h')
  assert.equal(app.calls.length, 0, 'the status bar window must not issue gateway requests')
  vm.runInContext("saveProviderPreferences({ disabled: ['opencode-go'], order: [] })", app.context)
  assert.deepEqual(values(), ['', '5h'], 'hidden providers leave the menu, and the saved label stays')
  vm.runInContext('saveProviderPreferences({ disabled: [], order: [] })', app.context)
  const reloaded = load()
  register(reloaded)
  reloaded.queryResult.data = cards
  assert.equal(findChipWindow(reloaded.renderPage()).props.value, '5h')
  saved.set('chip_window', 'monthly')
  register(reloaded)
  assert.equal(findChipWindow(reloaded.renderPage()).props.value, 'Monthly')
  saved.set('chip_window', 'Weekly')
  register(reloaded)
  const pinned = findChipWindow(reloaded.renderPage())
  assert.equal(pinned.props.value, 'Weekly')
  assert.ok([pinned.props.children].flat().some(option => option.props.value === 'Weekly'))
  saved.set('chip_window', '   ')
  register(reloaded)
  assert.equal(findChipWindow(reloaded.renderPage()).props.value, '')
})

test('live and manual quota labels and meters agree in both modes without changing warning meaning', () => {
  const app = load()
  for (const source of ['account', 'manual']) {
    for (const remaining of [0, 5, 30, 72, 100]) {
      for (const mode of ['remaining', 'used']) {
        app.context.fixture = { source, label: 'Weekly', remaining }
        app.context.mode = mode
        const row = vm.runInContext('saveDisplayMode(mode); LimitCard({card: fixture, nowMs: 0})', app.context)
        const [bar, label] = row.props.children[1].props.children
        const percent = mode === 'used' ? 100 - remaining : remaining
        assert.equal(label.props.children, `${percent}% ${mode === 'used' ? 'used' : 'left'}`)
        const meter = bar.type(bar.props)
        assert.equal(meter.props.children.props.style.width, `${percent}%`)
        assert.equal(meter.props['aria-valuenow'], percent)
        assert.equal(meter.props['aria-label'], `Weekly: ${label.props.children}`)
        assert.equal(meter.props.children.props.style.background,
          remaining <= 10 ? 'var(--ui-red)' : remaining <= 30 ? 'var(--ui-yellow)' : 'var(--ui-text-primary)')
        assert.equal(app.context.fixture.remaining, remaining, 'display does not mutate manual clock data')
      }
    }
  }
})

test('used-only data can display either mode; unknown balances and errors never acquire a fake percentage', () => {
  const app = load()
  for (const mode of ['remaining', 'used']) {
    app.context.mode = mode
    const row = vm.runInContext(`saveDisplayMode(mode); LimitCard({card: {label:'Weekly', used:28}, nowMs:0})`, app.context)
    assert.equal(row.props.children[1].props.children[1].props.children, mode === 'used' ? '28% used' : '72% left')
    for (const value of [null, undefined, '', NaN]) {
      app.context.fixture = { label: 'Credits', remaining: value, used: value, detail: '$12.00 left' }
      const balance = vm.runInContext('LimitCard({card:fixture, nowMs:0})', app.context)
      assert.equal(balance.props.children[1], null)
      assert.equal(balance.props.children[0].props.children[3].props.children, '$12.00 left')
    }
    const failed = vm.runInContext(`LimitCard({card:{label:'Weekly', remaining:72, error:true}, nowMs:0})`, app.context)
    assert.equal(failed.props.children[1].props.children, 'unavailable')
  }
})

test('Grok unknown usage keeps its plan and reset without a meter, while explicit zero displays in both modes', () => {
  const app = load()
  app.context.snapshots = [{
    provider: 'grok', plan: 'SuperGrok', details: [],
    windows: [
      { label: 'Weekly', used_percent: null, remaining_percent: null,
        reset_at: '2026-09-30T14:17:12.715439+00:00', detail: 'Usage unavailable' },
      { label: 'Build', used_percent: 0, remaining_percent: 100,
        reset_at: '2026-09-30T14:17:12.715439+00:00', detail: null }
    ]
  }]
  const cards = vm.runInContext('cardsFromAccountSnapshots(snapshots)', app.context)
  assert.equal(cards[0].provider, 'Grok (SuperGrok)')
  assert.equal(cards[0].remaining, null)
  assert.equal(cards[0].used, null)
  assert.equal(cards[0].resetAt, '2026-09-30T14:17:12.715439+00:00')
  for (const mode of ['remaining', 'used']) {
    app.context.mode = mode
    app.context.card = cards[0]
    const unknown = vm.runInContext('saveDisplayMode(mode); LimitCard({card, nowMs: Date.parse("2026-09-23T14:17:12.715439+00:00")})', app.context)
    assert.equal(unknown.props.children[0].props.children[0].props.children, 'Weekly')
    assert.match(unknown.props.children[0].props.children[2].props.children, /^Resets in 7d 0h /)
    assert.equal(unknown.props.children[0].props.children[3].props.children, 'Usage unavailable')
    assert.equal(unknown.props.children[1], null)
    app.context.card = cards[1]
    const zero = vm.runInContext('LimitCard({card, nowMs: 0})', app.context)
    assert.equal(zero.props.children[1].props.children[1].props.children,
      mode === 'used' ? '0% used' : '100% left')
  }
})

test('provider controls persist toggles and order, filter cached cards, and route filtered fetches', async () => {
  const app = load()
  const saved = new Map()
  app.context.storageFixture = { get: (key, fallback) => saved.get(key) ?? fallback, set: (key, value) => saved.set(key, value) }
  vm.runInContext('storage = storageFixture', app.context)
  const controls = () => vm.runInContext('ProviderControls({ preferences: $providerPreferences.get() })', app.context)
  const row = (tree, key) => tree.props.children.find(child => child?.props?.children?.[0]?.props?.children?.[1] === key)
  const cursorRow = row(controls(), 'Cursor')
  cursorRow.props.children[0].props.children[0].props.onChange({ target: { checked: false } })
  assert.deepEqual(Array.from(saved.get('providers').disabled), ['cursor'])
  const reordered = row(controls(), 'Cursor')
  reordered.props.children[1].props.onClick()
  assert.ok(saved.get('providers').order.indexOf('cursor') < saved.get('providers').order.indexOf('openrouter'))
  vm.runInContext('$providerPreferences.set(normalizeProviderPreferences(stored("providers", {})))', app.context)
  app.renderPage()
  await app.queries[0].queryFn()
  assert.ok(app.calls.some(call => call.params.command?.includes('--disabled-providers=cursor')))
  assert.ok(!app.calls.some(call => ['account.usage', 'slash.exec'].includes(call.method)))
  const arranged = vm.runInContext(`arrangeProviderCards([
    {id:'account:cursor:0', provider:'Cursor Pro'},
    {id:'account:openai-codex:a:0', provider:'Codex Plus'},
    {id:'account:anthropic:b:0', provider:'Claude Max'},
    {id:'account:anthropic:c:0', provider:'Claude Max'}
  ], {disabled:['cursor'], order:['anthropic','openai-codex']})`, app.context)
  assert.deepEqual(Array.from(arranged, card => card.id), ['account:anthropic:b:0', 'account:anthropic:c:0', 'account:openai-codex:a:0'])
})

test('all providers disabled performs no gateway requests; Nous-only still launches the probe for usage-window plans', async () => {
  const app = load()
  vm.runInContext('saveProviderPreferences({ disabled: LIVE_PROVIDERS })', app.context)
  app.renderPage()
  const empty = await app.queries.at(-1).queryFn()
  assert.equal(empty.cards.length, 0)
  assert.equal(app.calls.length, 0)
  vm.runInContext('saveProviderPreferences({ disabled: LIVE_PROVIDERS.filter(key => key !== "nous") })', app.context)
  app.renderPage()
  await app.queries.at(-1).queryFn()
  assert.deepEqual(app.calls.map(call => call.method).slice(0, 2), ['usage.bars', 'subscription.state'])
  const commands = app.calls.filter(call => call.method === 'shell.exec').map(call => call.params.command)
  assert.ok(commands.length)
  assert.ok(commands.every(command => !/--disabled-providers=[^ ]*\bnous\b/.test(command)))
})

test('a probed Nous usage-window card is not repeated from /usage', async () => {
  const snapshot = { provider: 'nous', plan: 'Hermes Plus', details: [],
    windows: [{ label: 'Today', used_percent: 64, remaining_percent: 36, reset_at: '2026-11-16T04:36:07Z' }] }
  const app = load({
    shellExec: command => ({ code: 0, stdout: JSON.stringify({ snapshot_pin: 'a'.repeat(32),
      snapshots: command.includes('--pin-snapshot') ? [snapshot] : [] }) }),
    slashOutput: 'Hermes Plus\nToday  [||||    ]  64% used  ·  resets in 4h'
  })
  app.renderPage()
  const result = await app.queries.at(-1).queryFn()
  assert.ok(app.calls.some(call => call.method === 'slash.exec'))
  const today = result.cards.filter(card => card.label === 'Today')
  assert.equal(today.length, 1, JSON.stringify(result.cards.map(card => card.id)))
  assert.ok(String(today[0].id).startsWith('account:nous'))
})

test('disabling Nous skips its RPCs and refresh keeps the provider selection', async () => {
  const app = load()
  const hook = app.renderHook('open', 'session', 'local', 'default', ['nous'])
  await hook.refetch()
  assert.ok(!app.calls.some(call => ['usage.bars', 'subscription.state', 'account.usage', 'slash.exec'].includes(call.method)))
  assert.ok(app.calls.filter(call => call.method === 'shell.exec').every(call => call.params.command.includes('--disabled-providers=nous') && call.params.command.includes('--fresh')))
})

test('provider query keys change only with the selection, not display order', () => {
  const app = load()
  app.renderPage()
  const original = JSON.stringify(app.queries.at(-1).queryKey)
  vm.runInContext('saveProviderPreferences({ order: ["cursor"] })', app.context)
  app.renderPage()
  assert.equal(JSON.stringify(app.queries.at(-1).queryKey), original)
  vm.runInContext('saveProviderPreferences({ disabled: ["cursor"] })', app.context)
  app.renderPage()
  assert.notEqual(JSON.stringify(app.queries.at(-1).queryKey), original)
})

test('remote UI discovers a custom gateway venv with bare system Python and a stale dependency cache', { skip: process.platform !== 'linux' }, async () => {
  const { spawnSync } = require('node:child_process')
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'resetwatch-runtime-'))
  const run = (exe, args, options = {}) => {
    const result = spawnSync(exe, args, { encoding: 'utf8', timeout: 30000, ...options })
    assert.equal(result.status, 0, result.stderr || String(result.error))
    return result.stdout.trim()
  }
  try {
    const systemPython = run('python3', ['-c', 'import sys; print(sys.executable)'])
    const venv = path.join(root, 'system install', 'venv')
    run(systemPython, ['-m', 'venv', '--without-pip', venv])
    const runtime = path.join(venv, 'bin', 'python3')
    const site = run(runtime, ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'])
    // A dependency fixture: no vendor network or real account credentials.
    fs.writeFileSync(path.join(site, 'httpx.py'), 'import os, sys\nfrom pathlib import Path\nPath(os.environ["RESETWATCH_TEST_RUNTIME_LOG"]).write_text(sys.executable)\n')
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'python3'), `#!/bin/sh\nexec '${systemPython.replace(/'/g, "'\\''")}' -S "$@"\n`, { mode: 0o755 })
    const home = path.join(root, 'home')
    const profileHome = path.join(home, 'profiles', 'worker')
    fs.mkdirSync(profileHome, { recursive: true })
    const installed = path.join(home, 'plugins', 'hermes-resetwatch', 'desktop', 'probe.py')
    fs.mkdirSync(path.dirname(installed), { recursive: true })
    fs.copyFileSync(path.join(__dirname, process.env.HERMES_TEST_CATALOG ? 'catalog/desktop/probe.py' : 'probe.py'), installed)
    const cache = path.join(profileHome, 'cache', 'resetwatch')
    fs.mkdirSync(cache, { recursive: true })
    const poison = JSON.stringify({ fetched_at: Date.now() / 1000, snapshots: [{ provider: 'resetwatch', details: ['probe cannot import httpx: missing'] }] })
    for (const mode of ['cli', 'full']) fs.writeFileSync(path.join(cache, `probe_snapshots.${mode}.json`), poison)
    const log = path.join(root, 'runtime.txt')
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, RESETWATCH_TEST_RUNTIME_LOG: log }
    assert.notEqual(spawnSync(path.join(bin, 'python3'), ['-c', 'import httpx'], { env }).status, 0)
    const gateway = path.join(root, 'gateway.py')
    fs.writeFileSync(gateway, 'import json, subprocess, sys\nr = subprocess.run(sys.argv[1], shell=True, capture_output=True, text=True, timeout=20)\nprint(json.dumps(dict(code=r.returncode, stdout=r.stdout, stderr=r.stderr)))\n')
    const route = { connectionId: 'remote', profile: 'desktop-alias', targetProfile: 'worker', mode: 'remote' }
    const app = load({ route, connectionId: 'remote', profile: 'desktop-alias', configHome: profileHome,
      shellExec: command => JSON.parse(run(runtime, [gateway, command], { env, cwd: root })) })
    app.context.page()
    const data = await app.queries[0].queryFn()
    assert.equal(data.errors.length, 0, JSON.stringify(data.errors))
    assert.equal(fs.readFileSync(log, 'utf8'), runtime)
    assert.ok(app.calls.every(call => call.route === route))
    assert.ok(app.calls.filter(call => call.method === 'shell.exec').every(call => call.params.command.includes('--profile "worker"')))
    vm.runInContext('saveProviderPreferences({ disabled: ["cursor"] })', app.context)
    app.renderPage()
    const filtered = await app.queries.at(-1).queryFn()
    assert.equal(filtered.errors.length, 0, JSON.stringify(filtered.errors))
    assert.ok(app.calls.some(call => call.params.command?.includes('--disabled-providers=cursor')))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('older SDK state can render and use the normal request method', async () => {
  const app = load({ legacy: true })
  app.context.page()
  await app.queries[0].queryFn()
  assert.ok(app.calls.some(call => call.method === 'usage.bars'))
  assert.ok(app.calls.every(call => !call.route))
})

test('remote discovery does not borrow Desktop environment paths', async () => {
  const app = load({ shellExec: () => ({ code: 127, stderr: 'not found' }) })
  app.context.process = { env: { HERMES_HOME: '/desktop/home', HERMES_PYTHON: '/desktop/python', HOME: '/desktop' } }
  await app.context.probeStockAccountUsage(app.host.request, { profile: 'default' })
  assert.ok(app.calls.some(call => call.method === 'shell.exec'))
  assert.ok(app.calls.every(call => !call.params.command?.includes('/desktop/')))
})

test('a remote alias sends every request to the route and the backend name to the probe', async () => {
  const route = { connectionId: 'remote', profile: 'remote-worker', targetProfile: 'backend-worker', mode: 'remote' }
  const app = load({ route, connectionId: 'remote', profile: 'remote-worker' })
  app.context.page()
  await app.queries[0].queryFn()
  assert.ok(app.calls.every(call => call.route === route))
  for (const method of ['usage.bars', 'account.usage', 'subscription.state', 'config.show', 'shell.exec', 'slash.exec']) {
    assert.ok(app.calls.some(call => call.method === method), method)
  }
  const commands = app.calls.filter(call => call.method === 'shell.exec').map(call => call.params.command)
  assert.ok(commands.length)
  assert.ok(commands.every(command => command.includes('--profile "backend-worker"')))
})

test('a profile gateway can find the probe installed in the base home', async () => {
  const app = load({ profile: 'backend-worker' })
  app.context.page()
  const data = await app.queries[0].queryFn()
  assert.ok(!data.errors.some(error => /probe.py not found/.test(error)))
  assert.ok(app.calls.some(call => call.params.command?.includes('"/srv/hermes/desktop-plugins/resetwatch/probe.py"')))
})

test('combined packages are discovered on the selected gateway and profile', async () => {
  for (const base of ['/srv/custom home', 'C:\\Users\\Test User\\hermes']) {
    for (const profile of ['default', 'backend-worker']) {
      for (const localInstall of [false, true]) {
        for (const folder of ['resetwatch', 'hermes-resetwatch']) {
          const home = localInstall ? `${base}/profiles/backend-worker` : base
          const probeLayout = `plugins/${folder}/desktop/probe.py`
          const route = { connectionId: 'remote', profile: 'desktop-alias', targetProfile: profile, mode: 'remote' }
          const app = load({ connectionId: 'remote', profile: 'desktop-alias', route,
            configHome: `${base}/profiles/backend-worker`, probeHome: home, probeLayout })
          app.context.page()
          const data = await app.queries[0].queryFn()
          assert.equal(data.errors.length, 0)
          const commands = app.calls.filter(call => call.method === 'shell.exec')
          assert.ok(commands.some(call => call.params.command.includes(`"${home}/${probeLayout}"`)))
          assert.ok(commands.every(call => call.route === route && call.params.command.includes(`--profile "${profile}"`)))
        }
      }
    }
  }
})

test('unknown focused ownership does not query the active account', async () => {
  const app = load({ owner: null })
  app.context.page()
  await assert.rejects(app.queries[0].queryFn(), /focused session|owner/i)
  assert.equal(app.calls.length, 0)
})

test('the focused owner supplies both the connection and profile', async () => {
  const route = { connectionId: 'other', profile: 'beta', targetProfile: 'beta', mode: 'remote' }
  const app = load({ owner: { connectionId: 'other', profile: 'beta' }, route, profile: 'alpha' })
  app.context.page()
  await app.queries[0].queryFn()
  assert.ok(app.calls.every(call => call.route === route))
})

test('query keys separate connections and profiles', () => {
  const keys = []
  for (const [connectionId, profile] of [['one', 'alpha'], ['one', 'beta'], ['two', 'alpha']]) {
    const app = load({ connectionId, profile })
    app.context.page()
    keys.push(JSON.stringify(app.queries[0].queryKey))
  }
  assert.equal(new Set(keys).size, 3)
})

test('a missing route never falls back to another account', async () => {
  const app = load({ route: { connectionId: 'other', profile: 'default', targetProfile: 'default' } })
  app.context.page()
  await assert.rejects(app.queries[0].queryFn(), /No Desktop route/)
  assert.equal(app.calls.length, 0)
})

test('a profile-local probe can use the base home Python', async () => {
  const app = load({ profile: 'backend-worker', probeHome: '/srv/hermes/profiles/backend-worker', python: '/srv/hermes/hermes-agent/.venv/bin/python' })
  app.context.page()
  const data = await app.queries[0].queryFn()
  assert.equal(data.errors.length, 0)
})

test('Windows profile paths can find the base install and interpreter', async () => {
  const base = 'C:\\Users\\Test User\\hermes'
  const app = load({ profile: 'beta', configHome: `${base}\\profiles\\beta`, probeHome: base, python: `${base}/hermes-agent/.venv/Scripts/python.exe` })
  app.context.page()
  const data = await app.queries[0].queryFn()
  assert.equal(data.errors.length, 0)
})

test('legacy focused profiles without a source do not borrow the active connection', async () => {
  const app = load({ legacy: true })
  app.host.state.focusedSessionProfile = atom('other')
  app.context.page()
  await assert.rejects(app.queries[0].queryFn(), /owner/)
  assert.equal(app.calls.length, 0)
})

test('an old refresh writes only to its own profile cache', async () => {
  const app = load()
  let finish
  app.sdk.queryClient.fetchQuery = () => new Promise(resolve => { finish = resolve })
  const first = app.renderHook('open', 'same-session', 'one', 'alpha')
  const pending = first.refetch()
  const second = app.renderHook('open', 'same-session', 'two', 'beta')
  assert.equal(second.isFetching, false)
  const result = { cards: [{ id: 'alpha' }], errors: [] }
  finish(result)
  await pending
  assert.equal(JSON.stringify(app.cacheWrites[0].key), JSON.stringify(['resetwatch', 'live', 'one', 'alpha', '']))
  assert.equal(app.renderHook('open', 'same-session', 'two', 'beta').data, undefined)
})

test('an old refresh error does not appear under the new profile', async () => {
  const app = load()
  let fail
  app.sdk.queryClient.fetchQuery = () => new Promise((resolve, reject) => { fail = reject })
  const pending = app.renderHook('open', 'same-session', 'one', 'alpha').refetch()
  app.renderHook('open', 'same-session', 'two', 'beta')
  fail(new Error('alpha failed'))
  await pending
  assert.equal(app.renderHook('open', 'same-session', 'two', 'beta').data, undefined)
})

test('route errors are shown on the page', () => {
  const app = load()
  app.queryResult.error = new Error('Could not find the owner of the focused session')
  const result = app.renderHook('open', 'same-session', null, null)
  assert.match(result.data.errors[0], /owner of the focused session/)
})

test('an old poll cannot unblock or replace a new profile request', async () => {
  const app = load()
  const routes = ['alpha', 'beta'].map(profile => ({ connectionId: 'one', profile, targetProfile: profile, mode: 'local' }))
  app.host.profileRoutes = async () => routes
  const original = app.host.requestProfile
  const finish = {}
  const starts = { alpha: 0, beta: 0 }
  app.host.requestProfile = (route, method, params) => {
    if (method === 'usage.bars') {
      starts[route.profile]++
      return new Promise(resolve => { finish[route.profile] = resolve })
    }
    return original(route, method, params)
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  app.renderPolled('open', 'same-session', 'one', 'alpha')
  await settle()
  app.renderPolled('open', 'same-session', 'one', 'beta')
  await settle()
  finish.alpha({})
  await settle()
  app.renderPolled('open', 'same-session', 'one', 'beta').refetch()
  assert.equal(starts.beta, 1, 'the old request must not clear the new request lock')
  assert.equal(app.renderPolled('open', 'same-session', 'one', 'beta').isFetching, true)
  finish.beta({})
  await settle()
  assert.equal(app.renderPolled('open', 'same-session', 'one', 'beta').isFetching, false)
})

test('probe commands never hand the backend shell an expandable path', async () => {
  const app = load({ configHome: '/srv/$(touch pwned)/hermes', shellExec: () => ({ code: 127, stderr: 'not found' }) })
  const result = await app.context.probeStockAccountUsage(app.host.request, { profile: 'default' })
  assert.ok(app.calls.every(call => call.method !== 'shell.exec'), 'no command is built from the unsafe home')
  assert.match(result.error, /would expand/)
  for (const unsafe of ['/srv/a"b', '/srv/`id`', 'C:/100%HOME%', 'C:/x!PATH!', '/srv/$HOME']) {
    assert.throws(() => app.context.quoteShell(unsafe), /would expand/, unsafe)
  }
  const windowsPython = String.raw`C:\Users\me\hermes-agent\.venv\Scripts\python.exe`
  assert.equal(app.context.quoteShell(windowsPython), `"${windowsPython}"`)
})

test('Hermes runtime interpreter tokens still reach the shell for expansion', async () => {
  const commands = []
  const app = load({ shellExec: command => { commands.push(command); return { code: 127, stderr: 'not found' } } })
  await app.context.probeStockAccountUsage(app.host.request, { profile: 'default' })
  assert.ok(commands.some(command => command.startsWith('"$HERMES_PYTHON" "/srv/hermes/')))
})
