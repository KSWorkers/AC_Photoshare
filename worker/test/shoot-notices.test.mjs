// node --test worker/test/shoot-notices.test.mjs
// 実際の Worker を隔離して実行。外部 I/O は全てメモリ内。Cron 全体や HTTP 入口は呼ばない。
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
assert.equal(source.match(/^export default \{/gm)?.length, 1)
const worker = new vm.Script(source.replace(/^export default \{/m, 'const worker = {') + `
  lineApi = fakeLine
  callMailScript = fakeMail
  ;({answerShoot, noteShootPhoto, sendShootNotices, changeShoot, notifyView, saveNotify})
`, {filename: 'worker/index.js'})
const DOC = 'shoot/demo', MARK = 'shoot-notice/demo', PREF = 'settings/notify'
const WAIT = 180000, DAY = 86400000
const plannerOn = {p: {'shoot.line': true}}

function fixture(t, prefs = plannerOn, linked = true) {
  let now = Date.parse('2030-01-01T00:00:00Z'), seq = 0
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  const objects = new Map(), calls = [], errors = [], unexpected = [], fail = new Set()
  const hook = {} // one-shot before a storage operation or after an attempted delivery
  async function fire(name) {
    const fn = hook[name]
    if (fn) { delete hook[name]; await fn() }
  }
  function seed(key, data) {
    const raw = JSON.stringify(data)
    const obj = {key, uploaded: new Date(now), etag: String(++seq), text: async () => raw, raw}
    objects.set(key, obj)
    return obj
  }
  const read = key => objects.has(key) ? JSON.parse(objects.get(key).raw) : null
  const bucket = {
    async get(key) { await fire('get:' + key); return objects.get(key) || null },
    async list({prefix}) {
      const rows = [...objects.values()].filter(o => o.key.startsWith(prefix))
      await fire('listed')
      return {objects: rows, truncated: false}
    },
    async delete(key) { await fire('delete:' + key); objects.delete(key) },
    async put(key, raw, {onlyIf} = {}) {
      await fire('put:' + key)
      if (onlyIf?.etagMatches && objects.get(key)?.etag !== onlyIf.etagMatches) return null
      if (onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null
      return seed(key, JSON.parse(raw))
    }
  }
  seed(DOC, {caseId:'demo', booking:{date:'2030-02-01'}, sentAt:new Clock().toISOString(),
    photos:[], noticedAt:''})
  seed('settings/planners', {list:[{id:'p', name:'担当A', email:'p@example.invalid'}]})
  seed('settings/planner-line', {links:linked ? {p:{userId:'planner-id'}} : {}})
  if (prefs) seed(PREF, prefs)
  const kv = new Map(Object.entries({
    'case:demo': {id:'demo', families:'テスト両家', planner:'担当A'},
    'linec:cust:dummy': {caseId:'demo'},
    'line:config': {channelId:'dummy', channelSecret:'dummy'},
    'line:recipients': [{userId:'s1'}, {userId:'s2'}],
    'mail:config': {url:'https://example.invalid/', secret:'dummy',
      account:'test@example.invalid', senderName:'テスト'}
  }))
  const env = {HERO_IMAGES:bucket, ALBUMS:{
    async get(k, format) {
      const v = kv.get(k)
      if (v === undefined) return null
      return format === 'json' ? structuredClone(v) : typeof v === 'string' ? v : JSON.stringify(v)
    },
    async put(k, v) { kv.set(k, JSON.parse(v)) }
  }}
  async function deliver(kind, to, body) {
    calls.push({kind, to:Array.isArray(to) ? [...to] : to, body})
    await fire('send:' + kind)
    if (fail.has(kind)) throw new Error('synthetic failure: ' + kind)
    return {}
  }
  const api = worker.runInNewContext({
    Date:Clock, structuredClone, Headers, Response, setTimeout:fn => fn(),
    console:{error:(...args) => errors.push(args.join(' ')), warn:(...args) => errors.push(args.join(' '))},
    fetch:async () => { unexpected.push('fetch'); throw new Error('network disabled') },
    fakeLine:async (_env, _cfg, path, data) => {
      const kind = {'/v2/bot/message/push':'planner', '/v2/bot/message/multicast':'staff'}[path]
      if (!kind) unexpected.push(path)
      return deliver(kind, data.to, data.messages[0].text)
    },
    fakeMail:async (_cfg, data) => deliver('mail', data.to, data.body)
  })
  t.after(() => {
    assert.deepEqual(unexpected, [])
    assert.deepEqual(errors.filter(e => !e.includes('synthetic failure')), [])
    assert.deepEqual(Object.keys(hook), [], 'race hook was not reached')
  })
  return {
    calls, fail, hook, seed, kv, read, now:() => now, advance:ms => { now += ms },
    doc:() => read(DOC), mark:() => read(MARK), kinds:() => calls.map(x => x.kind),
    answer:(v='meeting', note='旧希望') => api.answerShoot(env, read(DOC), {v, note}),
    photo:() => api.noteShootPhoto(env, 'dummy'),
    reset:at => api.changeShoot(env, kv.get('case:demo'), {op:'reset', at}),
    run:async (ms=WAIT) => { now += ms; await api.sendShootNotices(env) },
    view:() => api.notifyView(env), save:(account, channel, on, kind='shoot') =>
      api.saveNotify(env, {account, channel, on, kind})
  }
}

test('defaults: planner off, both staff on, other kinds unaffected', async t => {
  const f = fixture(t, null)
  const {kinds} = await f.view()
  const row = (kind, id) => kinds.find(x => x.id === kind).accounts.find(x => x.id === id)
  assert.equal(row('shoot','p').line, false)
  assert.equal(row('shoot','p').mail, false)
  assert.equal(row('shoot','staff:s1').line, true)
  assert.equal(row('shoot','staff:s1').mail, null)
  assert.equal(row('schedule','p').line, true)
  assert.equal(row('tasks','p').line, true)
  assert.equal(row('change','group').line, true)
  await f.answer()
  await f.run()
  assert.deepEqual(f.kinds(), ['staff'])
  assert.deepEqual(f.calls[0].to, ['s1','s2'])
  assert.equal(f.mark(), null)
})
test('save settings: per account and channel, reject invalid, restore defaults', async t => {
  const f = fixture(t, {p:{'tasks.line':false}})
  assert.equal(await f.save('p','line',true), null)
  assert.equal(await f.save('p','mail',true), null)
  assert.equal(await f.save('staff:s1','line',false), null)
  for (const args of [['staff:s2','mail',true],['group','line',true],['bad','line',true],
    ['p','line','false'],['p','fax',true],['p','line',true,'unknown']]) {
    assert.ok(await f.save(...args))
  }
  await f.answer()
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','mail','staff'])
  assert.deepEqual(f.calls.map(c => c.to), ['planner-id','p@example.invalid',['s2']])
  assert.equal(await f.save('p','line',false), null)
  assert.equal(await f.save('p','mail',false), null)
  assert.equal(await f.save('staff:s1','line',true), null)
  assert.deepEqual(f.read(PREF), {p:{'tasks.line':false}})
})
test('save settings: concurrent edit retained after ETag conflict', async t => {
  const f = fixture(t)
  f.hook['put:'+PREF] = () => f.seed(PREF, {...plannerOn, 'staff:s2':{'shoot.line':false}})
  assert.equal(await f.save('p','mail',true), null)
  assert.deepEqual(f.read(PREF), {p:{'shoot.line':true,'shoot.mail':true}, 'staff:s2':{'shoot.line':false}})
})
test('unlinked planner: mail only, staff disabled, no retry', async t => {
  const f = fixture(t, null, false)
  assert.ok(await f.save('p','line',true))
  for (const id of ['staff:s1','staff:s2']) await f.save(id,'line',false)
  await f.save('p','mail',true)
  await f.answer()
  await f.run()
  assert.deepEqual(f.kinds(), ['mail'])
  assert.equal(f.mark(), null)
})
test('LINE failure falls back to mail once, omakase skips staff', async t => {
  const f = fixture(t)
  f.fail.add('planner')
  await f.answer('omakase')
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','mail'])
  assert.equal(f.mark(), null)
})
test('unassigned planner: opt-in routes mail to sender account', async t => {
  const f = fixture(t, null)
  f.kv.get('case:demo').planner = ''
  assert.equal(await f.save('none','mail',true), null)
  await f.answer('omakase')
  await f.run()
  assert.deepEqual(f.kinds(), ['mail'])
  assert.equal(f.calls[0].to, 'test@example.invalid')
})
test('3 minute wait, identical answer and second cron do not duplicate', async t => {
  const f = fixture(t)
  await f.answer()
  await f.run(WAIT-1)
  assert.deepEqual(f.kinds(), [])
  await f.answer()
  await f.run(1)
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','staff'])
  assert.equal(f.doc().noticedAt, f.doc().answer.at)
  assert.equal(f.mark(), null)
})
async function partial(f, failed='staff') {
  await f.answer()
  f.fail.add(failed)
  if (failed === 'planner') f.fail.add('mail')
  await f.run()
  assert.equal(f.doc().noticedAt, '')
  assert.deepEqual(f.mark().done, [failed === 'staff' ? 'planner' : 'staff'])
  f.fail.clear()
  f.calls.length = 0
}
for (const failed of ['staff','planner']) {
  test('same version retries only ' + failed, async t => {
    const f = fixture(t)
    await partial(f, failed)
    await f.run()
    assert.deepEqual(f.kinds(), [failed])
    assert.equal(f.mark(), null)
    assert.equal(f.doc().noticedAt, f.doc().answer.at)
  })
}
test('same version uses latest staff opt-outs on retry', async t => {
  const f = fixture(t)
  await partial(f)
  await f.save('staff:s1','line',false)
  await f.run()
  assert.deepEqual(f.kinds(), ['staff'])
  assert.deepEqual(f.calls[0].to, ['s2'])
})
test('same version retains original 24 hour deadline', async t => {
  const f = fixture(t)
  await partial(f)
  const {first} = f.mark()
  f.fail.add('staff')
  await f.run()
  assert.equal(f.mark().first, first)
  await f.run(DAY - (f.now() - first))
  assert.equal(f.mark(), null)
  assert.deepEqual(f.kinds(), ['staff','staff'])
})

for (const [label, failed, change, expected] of [
  ['new answer', 'staff', f => f.answer('photo','新しい回答'), '新しい回答'],
  ['note only', 'planner', f => f.answer('meeting','追記あり'), '追記あり'],
  ['photo only', 'staff', f => f.photo(), 'トークに届いています'],
]) {
  test('#188: ' + label + ' between marker read and delete reaches both', async t => {
    const f = fixture(t)
    await partial(f, failed)
    f.hook['delete:'+MARK] = () => change(f)
    await f.run()
    // A new version may be requeued for the full debounce interval.
    if (!f.calls.length) {
      assert.ok(f.mark())
      assert.equal(f.doc().noticedAt, '')
    }
    await f.run()
    assert.deepEqual(f.kinds(), ['planner','staff'])
    assert.ok(f.calls.every(c => c.body.includes(expected)))
    assert.equal(f.mark(), null)
    assert.equal(f.doc().noticedAt, f.doc().photoAt || f.doc().answer.at)
  })
}
test('#188: expired retry must not exhaust a new answer’s retry window', async t => {
  const f = fixture(t)
  await partial(f)
  f.fail.add('staff')
  f.hook['delete:'+MARK] = () => f.answer('photo','新希望')
  const changedAt = f.now() + DAY
  await f.run(DAY)
  if (!f.calls.length) await f.run()
  assert.ok(f.mark()?.first >= changedAt)
  assert.deepEqual(f.mark().done, ['planner'])
  assert.deepEqual(f.kinds(), ['planner','staff'])
  assert.equal(f.doc().noticedAt, '')
  f.fail.clear()
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','staff','staff'])
})
test('legacy partial marker without version cannot prove prior delivery', async t => {
  const f = fixture(t)
  await f.answer()
  f.seed(MARK,{first:f.now()-DAY,done:['planner']})
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','staff'])
  assert.equal(f.mark(), null)
})
test('retry records version without note, preserves it over repeated failures', async t => {
  const f = fixture(t)
  await f.answer()
  const fresh = f.mark()
  f.fail.add('staff')
  await f.run()
  assert.ok(f.mark().version)
  assert.equal(f.mark().version, fresh.version)
  assert.ok(!JSON.stringify(f.mark()).includes('旧希望'))
  await f.run()
  assert.equal(f.mark().version, fresh.version)
  assert.equal(f.mark().first, fresh.first)
  assert.deepEqual(f.kinds(), ['planner','staff','staff'])
})
test('listed marker replaced before get keeps the new 3 minute wait', async t => {
  const f = fixture(t)
  await partial(f)
  f.hook.listed = () => f.answer('meeting','更新直後')
  await f.run()
  assert.deepEqual(f.kinds(), [])
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','staff'])
})
test('change while sending: failed old attempt cannot overwrite fresh marker', async t => {
  const f = fixture(t)
  await f.answer()
  f.hook['send:staff'] = () => f.answer('photo','新希望')
  f.fail.add('staff')
  await f.run()
  assert.equal(f.mark().first, f.now())
  assert.deepEqual(f.mark().done || [], [])
  f.fail.clear()
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','staff','planner','staff'])
  assert.ok(f.calls.slice(2).every(c => c.body.includes('新希望')))
})
test('change during completion: ETag retry must not finalize another version', async t => {
  const f = fixture(t)
  await f.answer()
  f.hook['put:'+DOC] = () => f.answer('meeting','更新版')
  await f.run()
  assert.equal(f.doc().noticedAt, '')
  assert.equal(f.doc().answer.note, '更新版')
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','staff','planner','staff'])
  assert.equal(f.doc().noticedAt, f.doc().answer.at)
})
test('same millisecond: updated note and first photo both get newer versions', async t => {
  const f = fixture(t)
  await f.answer()
  const a = f.doc().answer.at
  await f.answer('meeting','変更後')
  assert.ok(f.doc().answer.at > a)
  await f.photo()
  assert.ok(f.doc().photoAt > f.doc().answer.at)
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','staff'])
  assert.ok(f.calls.every(c => c.body.includes('変更後') && c.body.includes('トークに届いています')))
  assert.equal(f.doc().noticedAt, f.doc().photoAt)
})
test('photo after delivery sends once, subsequent photos are coalesced', async t => {
  const f = fixture(t)
  await f.answer('photo','')
  await f.run()
  assert.ok(f.calls.every(c => c.body.includes('これから')))
  await f.photo()
  await f.run()
  await f.photo()
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','staff','planner','staff'])
  assert.ok(f.calls.slice(2).every(c => c.body.includes('トークに届いています')))
  assert.equal(f.doc().noticedAt, f.doc().photoAt)
})
test('photo during omakase must not reset a planner retry', async t => {
  const f = fixture(t)
  await f.answer('omakase')
  f.fail.add('planner'); f.fail.add('mail')
  await f.run()
  const old = f.mark()
  await f.photo()
  assert.deepEqual(f.mark(), old)
  f.fail.clear()
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','mail','planner'])
  assert.equal(f.doc().noticedAt, f.doc().answer.at)
})
test('photo delivery uses the committed answer after a concurrent change', async t => {
  const f = fixture(t)
  await f.answer('omakase')
  f.hook['put:'+DOC] = async () => {
    await f.answer('meeting','写真も確認')
    await f.run()
  }
  await f.photo()
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','staff','planner','staff'])
  assert.ok(f.calls.slice(2).every(c => c.body.includes('トークに届いています')))
})
test('transient read error after deletion restores only the pending recipient', async t => {
  const f = fixture(t)
  await partial(f)
  const retry = f.mark()
  f.hook['get:'+DOC] = () => { throw new Error('synthetic failure: storage read') }
  await f.run()
  assert.deepEqual(f.mark(), retry)
  await f.run()
  assert.deepEqual(f.kinds(), ['staff'])
  assert.equal(f.mark(), null)
})
test('transient completion error restores both receipts without resending', async t => {
  const f = fixture(t)
  await f.answer()
  f.hook['put:'+DOC] = () => { throw new Error('synthetic failure: storage write') }
  await f.run()
  assert.deepEqual(f.mark()?.done, ['planner','staff'])
  assert.equal(f.doc().noticedAt, '')
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','staff'])
  assert.equal(f.doc().noticedAt, f.doc().answer.at)
  assert.equal(f.mark(), null)
})
test('retry cannot roll back a newer noticedAt even if old marker returns', async t => {
  const f = fixture(t)
  await partial(f)
  const retry = f.mark()
  await f.answer('meeting','最新の内容')
  await f.run()
  const at = f.doc().noticedAt
  f.seed(MARK, retry)
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','staff'])
  assert.equal(f.doc().noticedAt, at)
  assert.equal(f.mark(), null)
})
test('both planner channels enabled: successful LINE prevents duplicate after mail error', async t => {
  const f = fixture(t)
  await f.save('p','mail',true)
  f.fail.add('mail')
  await f.answer()
  await f.run()
  await f.run()
  assert.deepEqual(f.kinds(), ['planner','mail','staff'])
  assert.equal(f.mark(), null)
})
test('all disabled: no external attempt and no endless retries', async t => {
  const f = fixture(t, null)
  await f.save('staff:s1','line',false)
  await f.save('staff:s2','line',false)
  await f.answer()
  await f.run()
  assert.deepEqual(f.kinds(), [])
  assert.equal(f.mark(), null)
  assert.equal(f.doc().noticedAt, f.doc().answer.at)
})
test('photo arrival during retry after planner success schedules both for photo version', async t => {
  const f = fixture(t)
  await partial(f)
  f.hook['send:staff'] = () => f.photo()
  await f.run()
  assert.ok(f.mark())
  await f.run()
  assert.deepEqual(f.kinds(), ['staff','planner','staff'])
  assert.ok(f.calls.slice(1).every(c => c.body.includes('トークに届いています')))
  assert.equal(f.doc().noticedAt, f.doc().photoAt)
})

test('reset: clears answer and photo, drops the pending notice, same answer is notified again', async t => {
  const f = fixture(t, null)
  await f.answer('photo', '希望'); await f.photo()
  assert.equal(await f.reset(f.doc().answer.at), null)
  assert.equal(f.doc().answer, null)
  assert.equal(f.doc().photoAt, undefined)
  assert.ok(f.read('shoot-remind/2030-01-25_demo'))
  await f.run()
  assert.deepEqual(f.kinds(), [])
  await f.answer('photo', '希望'); await f.run()
  assert.deepEqual(f.kinds(), ['staff'])
})

test('reset: an answer newer than the one on screen is kept', async t => {
  const f = fixture(t, null)
  await f.answer('meeting', '旧'); const at = f.doc().answer.at
  f.advance(1000); await f.answer('meeting', '新')
  assert.equal((await f.reset(at)).status, 409)
  assert.equal(f.doc().answer.note, '新')
})
