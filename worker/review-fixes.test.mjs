// Node.js 22以降: node --test worker/review-fixes.test.mjs
// 同時の保存・自動の書き込みで、ほかの人の変更が消えないことと、ログイン・片付けの動きを確かめる
import test from 'node:test'
import assert from 'node:assert/strict'
import worker from './index.js'
import {onRequestGet} from '../frontend/functions/a/[token].js'

const O='https://local.invalid',ADMIN={Authorization:'Bearer adm'},DAY=864e5
const base={name:'テスト',folderId:'folderAAAAAAAAA',published:true,createdAt:'2026-12-01'}
const ago=d=>new Date(Date.now()-d*DAY).toISOString()
function setup(init={}){
  const kv=new Map(),r2=new Map(),hooks={},calls=[],bg=[];let ver=0
  const seed={'session:adm':{role:'admin',expiresAt:Date.now()+1e7},'gtoken:ro':{tok:'x',exp:Date.now()+1e7},'gtoken:rw':{tok:'x',exp:Date.now()+1e7},'calendar:key':'k','maint:dupFolderName:v1':{done:true},...init}
  for(const[k,v]of Object.entries(seed))kv.set(k,{v:typeof v==='string'?v:JSON.stringify(v)})
  const read=(k,t)=>{const s=hooks.stale?.(k)??kv.get(k)?.v;return s==null?null:t==='json'?JSON.parse(s):s}
  const env={SITE_URL:O,DRIVE_ROOT_FOLDER_ID:'root',ADMIN_SECRET:'first-secret',
    ALBUMS:{get:async(k,t)=>read(k,t),getWithMetadata:async k=>({value:read(k),metadata:kv.get(k)?.m||null}),
      put:async(k,v,o)=>{kv.set(k,{v:String(v),m:o?.metadata})},delete:async k=>{kv.delete(k)},
      // 1回に返すのは3件まで（続きを読んでいるかを確かめるため）
      list:async({prefix='',cursor}={})=>{const all=[...kv.keys()].filter(k=>k.startsWith(prefix)).sort(),i=Number(cursor||0),end=i+3>=all.length
        return{keys:all.slice(i,i+3).map(name=>({name,metadata:kv.get(name).m})),list_complete:end,cursor:end?undefined:String(i+3)}}},
    HERO_IMAGES:{get:async k=>{const o=r2.get(k);return o?{etag:o.e,json:async()=>JSON.parse(o.v),text:async()=>o.v}:null},
      put:async(k,v,{onlyIf}={})=>{await hooks.r2put?.(k);const c=r2.get(k)
        if(onlyIf instanceof Headers?c:onlyIf?.etagDoesNotMatch?c:onlyIf&&onlyIf.etagMatches!==c?.e)return null
        r2.set(k,{v,e:String(++ver)});return{etag:String(ver)}},
      delete:async k=>{for(const x of[k].flat())r2.delete(x)},list:async()=>({objects:[],truncated:false})}}
  globalThis.fetch=async(u,i={})=>{u=String(u)
    if(u.includes('workers.dev'))return worker.fetch(new Request(u),env,ctx)
    if(!u.startsWith('https://www.googleapis.com/drive/'))throw new Error('外部通信は禁止 '+u)
    calls.push({m:i.method||'GET',u:decodeURIComponent(u)});return hooks.drive?.(calls.at(-1))||Response.json({files:[]})}
  const ctx={waitUntil:p=>bg.push(p)}
  const req=async(method,path,body,headers=ADMIN)=>{const r=await worker.fetch(new Request(O+path,{method,headers:{'Content-Type':'application/json',...headers},body:body&&JSON.stringify(body)}),env,ctx);return{s:r.status,b:await r.json().catch(()=>null)}}
  return{kv,r2,hooks,calls,req,env,ctx,flush:async()=>{while(bg.length)await bg.shift()},album:t=>JSON.parse(kv.get('album:'+t).v),
    cron:async()=>{await worker.scheduled({cron:'0 18 * * *'},env,ctx);while(bg.length)await bg.shift()}}
}
test('閲覧と重なっても、非公開・パスワードが戻らない',async()=>{
  const x=setup({'album:aaa':{...base,stats:{views:5,downloads:2}},'select:sel':{albumToken:'aaa',selections:{},rev:0}})
  const old=x.kv.get('album:aaa').v
  assert.equal((await x.req('PATCH','/api/admin/albums/aaa',{published:false,password:'abcd1234'})).s,200)
  x.hooks.stale=k=>k==='album:aaa'?old:undefined   // 離れた場所で、まだ前の内容が読まれている
  await x.req('GET','/api/album/aaa',null,{});await x.flush()
  await x.req('POST','/api/select/sel',{selections:{p1:['f']},submitted:true,rev:0},{});await x.flush()
  await x.req('PATCH','/api/admin/albums/aaa',{name:'新しい名前'})
  const a=x.album('aaa')
  assert.equal(a.published,false);assert.ok(a.password);assert.equal(a.name,'新しい名前')
  x.hooks.stale=null
  const{b}=await x.req('GET','/api/admin/albums')
  assert.equal(b.albums[0].stats.views,6);assert.equal(b.albums[0].stats.downloads,2)
})
test('非公開にしたあと、10分を過ぎれば控えを使わない',async t=>{
  const x=setup({'album:aaa':base});await x.req('PATCH','/api/admin/albums/aaa',{published:false})
  t.mock.timers.enable({apis:['Date'],now:Date.now()+11*60e3})
  x.kv.set('album:aaa',{v:JSON.stringify(base)});await x.req('PATCH','/api/admin/albums/aaa',{name:'n'})
  assert.equal(x.album('aaa').published,true)
})
test('共有用のURLから開いても、閲覧数は1回',async()=>{
  const x=setup({'album:aaa':base})
  await onRequestGet({params:{token:'aaa'}});await x.req('GET','/api/album/aaa',null,{});await x.flush()
  assert.equal(x.kv.get('stats:aaa').m.views,1)
})
test('片付け終えたアルバムが多くても、新しく終わった分を片付ける',async()=>{
  const init={};for(let i=0;i<60;i++)init['album:a'+String(i).padStart(3,'0')]={...base,folderId:'f'+i,expiresAt:ago(200-i),folderRenamed:true,folderTrashedAt:ago(100)}
  init['album:new']={...base,folderId:'fnew',expiresAt:ago(1)}
  const x=setup(init);for(let d=0;d<3;d++)await x.cron()
  assert.equal(x.album('new').folderRenamed,true)
  x.calls.length=0;await x.cron();assert.equal(x.calls.filter(c=>c.u.includes('/files')).length,0)
})
test('フォルダが無いアルバムに、毎日の上限を使わない',async()=>{
  const x=setup({'album:gone':{...base,folderId:'gone',expiresAt:ago(60)}})
  x.hooks.drive=()=>new Response('not found',{status:404})
  await x.cron();x.calls.length=0;await x.cron();assert.equal(x.calls.length,0)
})
test('公開が残った動画は、確かめ済みの印があっても取り消す',async()=>{
  const x=setup({'album:aaa':{...base,published:false,folderRenamed:true},'gvdone:aaa':'1','gv:aaa:vid0000001':{grantedAt:ago(1)}})
  x.hooks.drive=c=>c.m==='DELETE'?new Response(null,{status:204}):Response.json({permissions:[{id:'anyoneWithLink',type:'anyone'}],files:[]})
  await x.cron();assert.ok(x.calls.some(c=>c.m==='DELETE'));assert.equal(x.kv.has('gv:aaa:vid0000001'),false)
})
test('担当マスタを同時に保存しても、両方残る',async()=>{
  const x=setup(),save=b=>x.req('POST','/api/admin/case-settings/planners',b)
  await save({planners:[{name:'甲'}],loaded:[]})
  const list=JSON.parse(x.r2.get('settings/planners').v).list
  const r=await Promise.all(['乙','丙'].map(name=>save({planners:[...list,{name}],loaded:list})))
  assert.deepEqual(r.map(x=>x.s),[200,200])
  assert.deepEqual(JSON.parse(x.r2.get('settings/planners').v).list.map(p=>p.name).sort(),['丙','乙','甲'])
})
test('カレンダーの最初の突き合わせ',async()=>{
  const x=setup(),{b}=await x.req('POST','/api/calendar/staff',{join:['甲','乙']},{'X-Calendar-Key':'k'})
  assert.deepEqual(b.planners.map(p=>p.name),['甲','乙']);assert.equal(b.synced,true)
})
async function accounts(x){
  const s=(sub,b)=>x.req('POST','/api/admin/case-settings/'+sub,b)
  await s('planners',{planners:[{name:'甲',email:'p@example.invalid'}],loaded:[]});await s('calendar-email',{email:'a@example.invalid'})
  assert.equal((await s('calendar-password',{password:'admin-pass-1'})).s,200);assert.equal((await s('calendar-password',{password:'partner-pass',partner:true})).s,200)
  return s
}
const settings={customerCategories:[{id:'v',name:'会場',code:'ac'}]}
test('管理パスワードは、どちらで変えても1つになる',async()=>{
  const x=setup({'session:old':{role:'admin',expiresAt:Date.now()+1e7}}),s=await accounts(x)
  const login=token=>x.req('POST','/api/admin/login',{token,email:'a@example.invalid'},{}).then(r=>r.s)
  assert.equal(x.kv.has('session:old'),false)
  assert.equal(await login('first-secret'),401);assert.equal(await login('admin-pass-1'),200)
  assert.equal((await x.req('POST','/api/admin/password',{currentPassword:'admin-pass-1',newPassword:'admin-pass-2'})).s,200)
  assert.equal(await login('admin-pass-1'),401);assert.equal(await login('admin-pass-2'),200)
  const cal=(password,email,partner=false)=>x.req('POST','/api/calendar/login',{password,email,partner},{'X-Calendar-Key':'k'}).then(r=>r.b)
  assert.equal((await cal('admin-pass-2','a@example.invalid')).ok,true)
  assert.deepEqual(await cal('admin-pass-2','z@example.invalid'),{ok:false});assert.deepEqual(await cal('partner-pass','z@example.invalid',true),{ok:false})
  assert.equal((await cal('partner-pass','p@example.invalid',true)).ok,true)
  assert.equal((await x.req('POST','/api/admin/password',{currentPassword:'admin-pass-2',newPassword:'partner-pass'})).s,400)
  assert.equal((await s('calendar-password',{password:'admin-pass-2',partner:true})).s,400)
})
test('カレンダーのパスワードが未設定なら、管理パスワードを変えても未設定のまま',async()=>{
  const x=setup();assert.equal((await x.req('POST','/api/admin/password',{currentPassword:'first-secret',newPassword:'admin-pass-2'})).s,200)
  assert.equal(x.kv.has('calendar:password'),false)
})
test('プランナーのログインをはさんでも、管理パスワードを試せる回数は増えない',async()=>{
  const x=setup();await accounts(x)
  const cats=(await x.req('GET','/api/admin/settings')).b.customerCategories
  const login=(token,email)=>x.req('POST','/api/admin/login',{token,email},{}).then(r=>r.s)
  const own=await login('partner-pass','p@example.invalid');assert.equal(own,200,JSON.stringify(cats))
  const got=[];for(let i=0;i<7;i++){got.push(await login('guess'+i,'a@example.invalid'));await login('partner-pass','p@example.invalid')}
  assert.deepEqual(got,[401,401,401,401,401,429,429])
  for(let i=0;i<8;i++)assert.equal((await x.req('POST','/api/admin/login',{token:'partner-pass',email:'p@example.invalid'},{'CF-Connecting-IP':'2.2.2.2'})).s,200)
})
test('アップロードの送り先とファイル名',async()=>{
  const x=setup({'album:aaa':{...base,allowCustomerUpload:true}})
  for(const u of['https://evil.invalid/upload/drive/','https://www.googleapis.com.evil.invalid/upload/drive/','https://www.googleapis.com/drive/v3/files','x'])
    for(const[p,h]of[['/api/album/aaa/upload/chunk',{}],['/api/admin/albums/aaa/upload/chunk',ADMIN]])
      assert.equal((await x.req('POST',p,{},{...h,'X-Session-Uri':u,'X-Content-Range':'bytes 0-1/2'})).s,400,p+u)
  x.hooks.drive=()=>Response.json({files:[{id:'1',name:'n',size:'1'}]})
  await x.req('POST','/api/album/aaa/upload/lookup',{name:"a\\' or b"},{})
  assert.match(x.calls.at(-1).u,/name='a\\\\\\' or b' and/)
})
test('納品の文面を同時に保存しても、両方残る',async()=>{
  const x=setup(),t=(await x.req('GET','/api/admin/case-settings')).b.templates,save=b=>x.req('POST','/api/admin/case-settings/templates',b)
  const r=await Promise.all([save({...t,line:{body:'L【URL】'},loaded:t}),save({...t,mail:{...t.mail,subject:'S'},loaded:t})])
  assert.deepEqual(r.map(x=>x.s),[200,200])
  const now=(await x.req('GET','/api/admin/case-settings')).b.templates
  assert.equal(now.line.body,'L【URL】');assert.equal(now.mail.subject,'S');assert.equal(now.mail.body,t.mail.body)
  assert.equal((await save(t)).s,200);assert.deepEqual((await x.req('GET','/api/admin/case-settings')).b.templates,t)
})
