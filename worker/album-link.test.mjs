// Node.js 22以降: node --test worker/album-link.test.mjs
// 作成済みのアルバムを、お客さまに手で紐づける・外す動きを確かめる
import test from 'node:test'
import assert from 'node:assert/strict'
import worker from './index.js'

const O='https://local.invalid',ADMIN={Authorization:'Bearer adm'},PLAN={Authorization:'Bearer pln'}
const kase=(id,families,x={})=>({id,source:'planner',confirmed:true,planner:'',tmr:[],notified:[],memo:'',weddingDate:'2027-05-01',families,createdAt:'2026-01-01',updatedAt:'2026-01-01',...x})
const alb=(name,shootDate,x={})=>({name,shootDate,folderId:'f'+name,published:true,createdAt:'2026-12-01',categoryId:'c-ac',...x})
function setup(init={}){
  const kv=new Map(),r2=new Map()
  const seed={'session:adm':{role:'admin',expiresAt:Date.now()+1e7},'session:pln':{role:'viewer',categoryId:'c-ac',expiresAt:Date.now()+1e7},'calendar:key':'k',
    'system:settings':{customerCategories:[{id:'c-ac',name:'会場',code:'ac'},{id:'c-x',name:'ほか',code:'xx'}]},
    'case:c1':kase('c1','山田・川上'),'case:c2':kase('c2','森・林'),
    'album:own':alb('270501_山田・川上さま','2027-05-01'),'album:odd':alb('撮影データ','2027-04-02'),'album:other':alb('別区分','2027-05-01',{categoryId:'c-x'}),'album:none':alb('区分なし','2027-05-01',{categoryId:null}),...init}
  for(const[k,v]of Object.entries(seed))kv.set(k,typeof v==='string'?v:JSON.stringify(v))
  const obj=(k,o)=>({key:k,uploaded:o.at,customMetadata:o.m,etag:'e',json:async()=>JSON.parse(o.v),text:async()=>o.v})
  const env={SITE_URL:O,ADMIN_SECRET:'s',
    ALBUMS:{get:async(k,t)=>{const s=kv.get(k);return s==null?null:t==='json'?JSON.parse(s):s},getWithMetadata:async k=>({value:kv.get(k)??null,metadata:null}),put:async(k,v)=>{kv.set(k,String(v))},delete:async k=>{kv.delete(k)},
      list:async({prefix=''}={})=>({keys:[...kv.keys()].filter(k=>k.startsWith(prefix)).sort().map(name=>({name})),list_complete:true})},
    HERO_IMAGES:{get:async k=>r2.has(k)?obj(k,r2.get(k)):null,put:async(k,v,o)=>{r2.set(k,{v,at:new Date(),m:o?.customMetadata});return{etag:'e'}},delete:async k=>{for(const x of[k].flat())r2.delete(x)},
      list:async({prefix=''}={})=>({objects:[...r2].filter(([k])=>k.startsWith(prefix)).map(([k,o])=>obj(k,o)),truncated:false})}}
  globalThis.fetch=async u=>{throw new Error('外部通信は禁止 '+u)}
  const req=async(method,path,body,headers=ADMIN)=>{const r=await worker.fetch(new Request(O+path,{method,headers:{'Content-Type':'application/json',...headers},body:body&&JSON.stringify(body)}),env,{waitUntil(){}});return{s:r.status,b:await r.json().catch(()=>null)}}
  const chip=async id=>(await req('GET','/api/calendar/customers/'+id,null,{'x-calendar-key':'k'})).b.customer
  return{kv,r2,env,req,chip,kase:id=>JSON.parse(kv.get('case:'+id)),slot:(id,s)=>env.HERO_IMAGES.put('case-album/'+id,JSON.stringify(s))}
}
const link=(x,id,token,h)=>x.req('POST','/api/admin/cases/album-link',{id,token},h)
const pick=async(x,id,h)=>(await x.req('GET','/api/admin/cases/albums?id='+id,null,h)).b.albums
test('日付も名前も合わないアルバムを紐づけると、詳細とカレンダーに出て、外すと消える',async()=>{
  const x=setup()
  assert.ok(!(await x.chip('c1')).albums.some(a=>a.url.endsWith('/odd')))
  assert.equal((await link(x,'c1','odd')).s,200)
  assert.ok((await x.chip('c1')).albums.some(a=>a.url.endsWith('/odd')))
  const c=(await x.req('GET','/api/admin/cases')).b.cases.find(c=>c.id==='c1')
  assert.deepEqual(c.linkedAlbums,[{token:'odd',date:'2027-04-02',url:O+'/a/odd'}]);assert.deepEqual(c.notified,[])
  assert.ok(!(await pick(x,'c1')).some(a=>a.token==='odd'))
  assert.equal((await x.req('POST','/api/admin/cases/album-unlink',{id:'c1',token:'odd'})).s,200)
  assert.ok(!(await x.chip('c1')).albums.some(a=>a.url.endsWith('/odd')))
  assert.equal((await x.req('POST','/api/admin/cases/album-unlink',{id:'c1',token:'odd'})).s,404)
})
test('ほかのお客さまに紐づけ直すと、元のお客さまからは外れる',async()=>{
  const x=setup();await link(x,'c1','odd')
  assert.equal((await pick(x,'c2')).find(a=>a.token==='odd').linkedTo,'山田・川上')
  await link(x,'c2','odd')
  assert.deepEqual(x.kase('c1').albums,[]);assert.equal(x.kase('c2').albums[0].token,'odd')
  // 自動で一致するアルバムも、手で紐づけた別のお客さまのほうにだけ出る
  await link(x,'c2','own')
  assert.deepEqual((await x.chip('c1')).albums,[]);assert.equal((await x.chip('c2')).albums.length,2)
})
test('ほかのお客さまに用意したURLのアルバムは、紐づけられない',async()=>{
  const x=setup();await x.slot('c1',{at:'2027-01-01',token:'own',filled:true})
  assert.equal((await pick(x,'c2')).find(a=>a.token==='own').fixedTo,'山田・川上')
  assert.equal((await link(x,'c2','own')).s,409);assert.equal(x.kase('c2').albums,undefined)
})
test('区分と権限：ほかの区分は選べない。プランナーは会場の区分だけ',async()=>{
  const x=setup()
  assert.deepEqual((await pick(x,'c1')).map(a=>a.token).sort(),['none','odd','own'])
  assert.deepEqual((await pick(x,'c1',PLAN)).map(a=>a.token).sort(),['odd','own'])
  assert.equal((await link(x,'c1','other')).s,404);assert.equal((await link(x,'c1','none',PLAN)).s,404)
  assert.equal((await link(x,'c1','odd',PLAN)).s,200);assert.equal(x.kase('c1').albums[0].by,'プランナー')
  assert.equal((await link(x,'c1','odd',{})).s,401)
})
test('まとめると引き継ぎ、分けると元に戻る',async()=>{
  const line={userId:'U1',caseId:'c2',name:'森・林',weddingDate:'2027-05-01',createdAt:'2026-01-01'}
  const x=setup({'linec:cust:U1':line});await link(x,'c2','odd')
  assert.equal((await x.req('POST','/api/admin/cases/c1/merge',{from:'c2'})).s,200)
  assert.deepEqual(x.kase('c1').albums.map(a=>a.token),['odd'])
  const r=await x.req('POST','/api/admin/cases/unlink',{userId:'U1'});assert.equal(r.s,200)
  assert.deepEqual(x.kase('c1').albums,[]);assert.deepEqual(x.kase(r.b.id).albums.map(a=>a.token),['odd'])
})
test('お知らせの画面では、紐づけたお客さまが最初から選ばれる',async()=>{
  const x=setup();await link(x,'c2','own')
  const{b}=await x.req('GET','/api/admin/albums/own/notify')
  assert.deepEqual(b.candidates,['c2'])
})
