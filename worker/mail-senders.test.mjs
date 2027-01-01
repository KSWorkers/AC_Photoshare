// Node.js 24: node --test worker/mail-senders.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import worker from './index.js'

const key = 'settings/mail-senders'
const path = '/api/admin/case-settings'
const origin = 'https://local.invalid'
const script = id => 'https://script.google.com/macros/s/dummy-' + id + '/exec'
const form = id => ({
  id, url:script(id), senderName:'担当 ' + id, subject:'件名 ' + id, body:'本文 ' + id + ' 【URL】'
})
const saved = id => {
  const {id:unused, ...fields} = form(id)
  return {...fields, account:id + '@example.invalid'}
}
const legacy = {archived:{...saved('archived'), extra:{keep:true}}}

// 時間に頼らず、先行リクエストの ping または put を1回だけ保留する。
function pauseOnce() {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  let taken = false
  return {
    entered:entered.promise, release:resume.resolve,
    async wait() {
      if (taken) return
      taken = true
      entered.resolve()
      await resume.promise
    }
  }
}

function setup(t, initial, options = {}) {
  let data = JSON.stringify(initial), version = 1
  const pings = [], unexpected = [], attempts = [], reads = []
  const r2 = {
    async list() { return {objects:[], truncated:false} },
    async get(k) {
      if (k !== key) return null
      reads.push(version)
      if (data === undefined) return null
      const snapshot = data
      return {etag:String(version), text:async () => snapshot}
    },
    async put(k, value, {onlyIf} = {}) {
      assert.equal(k, key)
      attempts.push(onlyIf)
      await options.put?.wait()
      // 条件判定と更新の間には await を挟まない。条件不成立時は R2 と同じく null。
      if (options.failOnce && attempts.length === 1) throw new Error('temporary R2 error')
      if (options.busy && onlyIf) return null
      if (onlyIf instanceof Headers) {
        assert.equal(onlyIf.get('If-None-Match'), '*')
        if (data !== undefined) return null
      } else if (onlyIf) {
        assert.equal(typeof onlyIf.etagMatches, 'string')
        if (data === undefined || onlyIf.etagMatches !== String(version)) return null
      }
      data = value
      return {etag:String(++version)}
    }
  }
  const kv = {
    async list() { return {keys:[], list_complete:true} },
    async get(k) {
      if (k === 'session:dummy') return {role:'admin', expiresAt:Date.now()+60000}
      if (k === 'mail:config') return {secret:'dummy', url:script('base'), account:'base@example.invalid', senderName:'共通'}
      if (k === 'calendar:key') return 'dummy-key'
      if (k.startsWith('album:')) return {categoryId:k.slice(6)}
      return null
    }
  }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const id = ['nikko','other'].find(id => script(id) === url)
    if (!id || init?.method !== 'POST' || JSON.parse(init.body).action !== 'ping') {
      unexpected.push('blocked')
      throw new Error('外部通信・送信は禁止')
    }
    pings.push(id)
    await options.ping?.wait()
    return Response.json(options.reply ?? {ok:true, account:id+'@example.invalid'})
  })
  t.after(() => assert.deepEqual(unexpected, []))
  function request(route, body, token = 'dummy') {
    const headers = {Authorization:'Bearer '+token, 'Content-Type':'application/json'}
    const req = new Request(origin+route, {headers, method:body?'POST':'GET', body:JSON.stringify(body)})
    return worker.fetch(req, {HERO_IMAGES:r2, ALBUMS:kv, SITE_URL:origin}, {})
  }
  const post = (body, token) => request(path+'/mail-sender', body, token)
  async function save(body) {
    const res = await post(body)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), body.off ? {ok:true} : {ok:true, account:body.url?saved(body.id).account:''})
  }
  return {request, post, save, pings, attempts, reads, read:() => data === undefined ? undefined : JSON.parse(data)}
}

async function overlap(f, gate, first, second) {
  const pending = f.save(first)
  try {
    await Promise.race([gate.entered, pending.then(() => assert.fail('待機点を通らず終了'))])
    await f.save(second)
  } finally {
    gate.release()
    await pending
  }
}

test('PR #175: 日光の ping 待ちに「その他」を保存しても両方残る', async t => {
  const ping = pauseOnce(), f = setup(t, legacy, {ping})
  await overlap(f, ping, form('nikko'), form('other'))
  assert.deepEqual(f.read(), {...legacy, nikko:saved('nikko'), other:saved('other')})
  assert.deepEqual(f.pings, ['nikko','other'])
})

test('別区分のオフを遅い ping の完了で復活させない', async t => {
  const ping = pauseOnce(), f = setup(t, {...legacy, other:saved('other')}, {ping})
  await overlap(f, ping, form('nikko'), {id:'other', off:true})
  assert.deepEqual(f.read(), {...legacy, nikko:saved('nikko')})
  assert.deepEqual(f.pings, ['nikko'])
})

for (const initial of [undefined, legacy]) {
  test((initial?'既存設定の更新':'初回作成')+'で読み込み後に別の保存が先に確定しても再試行する', async t => {
    const put = pauseOnce(), f = setup(t, initial, {put})
    await overlap(f, put, form('nikko'), form('other'))
    assert.deepEqual(f.read(), {...initial, nikko:saved('nikko'), other:saved('other')})
    assert.equal(f.attempts.length, 3)
    assert.deepEqual(f.pings, ['nikko','other'])
  })
}

test('オフの書き込み自体も競合時に再試行し、別区分の変更を残す', async t => {
  const put = pauseOnce(), f = setup(t, {...legacy, nikko:saved('nikko')}, {put})
  await overlap(f, put, {id:'nikko', off:true}, form('other'))
  assert.deepEqual(f.read(), {...legacy, other:saved('other')})
  assert.deepEqual(f.pings, ['other'])
})

test('競合が続けば成功扱いにせず 409 を返す', {timeout:10000}, async t => {
  const f = setup(t, legacy, {busy:true})
  const res = await f.post(form('nikko'))
  assert.equal(res.status, 409)
  assert.ok((await res.json()).error)
  assert.equal(f.attempts.length, 6)
  assert.deepEqual(f.pings, ['nikko'])
  assert.deepEqual(f.read(), legacy)
})

test('一時的な書き込みエラーは同じ条件で再試行し、ping は繰り返さない', async t => {
  const f = setup(t, legacy, {failOnce:true})
  await f.save(form('nikko'))
  assert.equal(f.attempts.length, 2)
  assert.deepEqual(f.attempts[0], f.attempts[1])
  assert.deepEqual(f.pings, ['nikko'])
  assert.deepEqual(f.read(), {...legacy, nikko:saved('nikko')})
})

test('設定が想定外の配列なら空の設定で上書きせず 500 を返す', async t => {
  const f = setup(t, [saved('other')])
  const res = await f.post({id:'nikko', off:true})
  assert.equal(res.status, 500)
  assert.equal(f.attempts.length, 0)
  assert.deepEqual(f.read(), [saved('other')])
})

test('同一区分の再保存では対象の内容を置き換え、他区分に触れない', async t => {
  const initial = {...legacy, other:saved('other')}
  const f = setup(t, {...initial, nikko:{...saved('nikko'), subject:'旧件名'}})
  await f.save(form('nikko'))
  assert.deepEqual(f.read(), {...initial, nikko:saved('nikko')})
})

test('ping の確認が済むまでは送信元マップを読み込まない', async t => {
  const f = setup(t, legacy, {reply:{ok:false, error:'dummy'}})
  assert.equal((await f.post(form('nikko'))).status, 400)
  assert.equal(f.reads.length, 0)
})

test('ping 失敗・アカウント未取得では更新も削除もしない', async t => {
  const initial = {...legacy, nikko:saved('nikko')}
  for (const reply of [{ok:false,error:'dummy'}, {ok:true,account:''}]) {
    const f = setup(t, initial, {reply})
    assert.equal((await f.post(form('nikko'))).status, 400)
    assert.deepEqual(f.pings, ['nikko'])
    assert.equal(f.attempts.length, 0)
    assert.deepEqual(f.read(), initial)
  }
})

test('未認証・会場・不明な区分・不正URL・不正文面は ping 前に拒否する', async t => {
  const f = setup(t, legacy)
  assert.equal((await f.post(form('nikko'), 'invalid')).status, 401)
  for (const id of ['alcyone','missing']) {
    assert.equal((await f.post(form(id))).status, 404)
    assert.equal((await f.post({id,off:true})).status, 404)
  }
  assert.equal((await f.post({...form('nikko'), url:origin})).status, 400)
  assert.equal((await f.post({...form('nikko'), body:'URLなし'})).status, 400)
  assert.deepEqual(f.pings, [])
  assert.equal(f.attempts.length, 0)
})

test('管理画面と納品プレビューで旧設定・URL空欄・オフ後の共通送信元を確認', async t => {
  const f = setup(t, {...legacy, other:saved('other')})
  await f.save({...form('nikko'), url:''})
  const settings = await (await f.request(path)).json()
  assert.deepEqual(settings.mailSenders.find(c=>c.id==='other').saved, saved('other'))
  assert.equal(settings.mailSenders.some(c=>c.id==='alcyone'), false)
  const preview = async id => (await f.request('/api/admin/albums/'+id+'/notify')).json()
  const other = await preview('other'), nikko = await preview('nikko')
  assert.deepEqual(other.mailFrom, {account:'other@example.invalid', name:'担当 other'})
  assert.equal(other.texts.mail.subject, '件名 other')
  assert.deepEqual(nikko.mailFrom, {account:'base@example.invalid', name:'担当 nikko'})
  assert.deepEqual(nikko.texts.mail, {subject:'件名 nikko', body:'本文 nikko '+origin+'/a/nikko'})
  await f.save({id:'nikko', off:true})
  assert.deepEqual((await preview('nikko')).mailFrom, {account:'base@example.invalid', name:'共通'})
  assert.deepEqual(f.read(), {...legacy, other:saved('other')})
  assert.deepEqual(f.pings, [])
})
