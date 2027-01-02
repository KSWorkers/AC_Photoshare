// Node.js 22以降: node --test worker/backup.test.mjs
// お客様情報のバックアップ：書き出す内容と、読めなかったときに前回の分を残すこと。
// 受注カレンダーの Code.gs が隣にあれば（GAS_CODE で場所を指定）、署名の確認からシートへの書き込みまで通して確かめる
import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {createHmac} from 'node:crypto'
import vm from 'node:vm'
import worker from './index.js'

const GAS='https://script.google.com/macros/s/x/exec'
const day=n=>new Date(Date.now()+n*864e5).toISOString().slice(0,10)
const kase=(id,d,more={})=>({id,source:'planner',confirmed:true,weddingDate:d,families:id+'・乙',planner:'担当',tmr:[],notified:[],memo:'',adminMemo:'',createdAt:'2026-12-01T00:00:00Z',updatedAt:'2026-12-01T00:00:00Z',...more})
function setup(init,reply){
  const kv=new Map(Object.entries({'session:adm':{role:'admin',expiresAt:Date.now()+1e7},'calendar:key':'k','calendar:url':GAS,...init}).map(([k,v])=>[k,typeof v==='string'?v:JSON.stringify(v)])),sent=[],bg=[]
  const env={SITE_URL:'https://local.invalid',
    ALBUMS:{get:async(k,t)=>{const v=kv.get(k)??null;return v&&t==='json'?JSON.parse(v):v},put:async(k,v)=>{kv.set(k,String(v))},delete:async k=>{kv.delete(k)},
      list:async({prefix=''}={})=>({keys:[...kv.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true})},
    HERO_IMAGES:{get:async()=>null,put:async()=>({}),delete:async()=>{},list:async()=>({objects:[],truncated:false})}}
  globalThis.fetch=async(u,i)=>{assert.equal(String(u),GAS);const b=JSON.parse(i.body);sent.push(b);return Response.json(reply(b))}
  const ctx={waitUntil:p=>bg.push(p)}
  return{kv,sent,env,ctx,state:()=>JSON.parse(kv.get('backup:customers')),
    cron:async()=>{await worker.scheduled({cron:'5 * * * *'},env,ctx);while(bg.length)await bg.shift()},
    post:async h=>{const r=await worker.fetch(new Request('https://local.invalid/api/admin/cases/backup',{method:'POST',headers:h}),env,ctx);return{s:r.status,b:await r.json()}}}
}
const data={'case:aa':kase('aa',day(30),{weddingTime:'11:00',adminMemo:'=1+1',tmr:[{id:'b1',date:day(5),kind:'前撮り'}],email:'m@example.invalid'}),'case:bb':kase('bb',day(10)),'case:cc':kase('cc',day(-10)),
  'linec:cust:U1':{userId:'U1',caseId:'aa',name:'aa・乙',displayName:'はな',weddingDate:day(30),email:'l@example.invalid',sns:{v:'ng',when:[],at:'2026-12-01T00:00:00Z'},createdAt:'2026-12-01T00:00:00Z'}}
const ok=()=>({value:{url:'https://docs.google.com/spreadsheets/d/x/edit'}})

test('1時間ごとの処理で、挙式日順に分けて書き出す',async()=>{
  const x=setup(data,ok);await x.cron()
  assert.equal(x.sent.length,1)
  const b=x.sent[0],d=JSON.parse(decodeURIComponent(b.backup)),[next,past]=d.tabs
  assert.equal(b.sig,createHmac('sha256','k').update(`backup.${b.at}.${b.backup}`).digest('hex'))
  assert.deepEqual(next.rows.map(r=>r.at(-1)),['bb','aa']);assert.deepEqual(past.rows.map(r=>r.at(-1)),['cc'])
  const row=Object.fromEntries(d.head.map((h,i)=>[h,next.rows[1][i]]))
  assert.equal(row['メールアドレス'],'l@example.invalid\nm@example.invalid');assert.equal(row['LINE名'],'はな');assert.equal(row['SNS掲載'],'掲載NG')
  assert.equal(row['撮影の予定'],`${day(5).replace(/-/g,'/')} 前撮り`)
  assert.equal(x.state().count,3);assert.equal(x.state().error,null)
})
test('1件も読めないとき・書き込めないときは、前回の分を残して知らせる',async()=>{
  const was={at:'2027-01-01T00:00:00Z',url:'u',count:3,error:null}
  let x=setup({'backup:customers':was},ok);await x.cron()
  assert.equal(x.sent.length,0);assert.equal(x.state().at,was.at);assert.match(x.state().error,/1件も/)
  x=setup({...data,'backup:customers':was},()=>({status:500}));await x.cron()
  assert.equal(x.state().at,was.at);assert.equal(x.state().url,'u');assert.match(x.state().error,/書き込めません/)
})
test('今すぐ更新は管理者だけ',async()=>{
  const x=setup(data,ok)
  assert.equal((await x.post({})).s,401);assert.equal(x.sent.length,0)
  const r=await x.post({Authorization:'Bearer adm'});assert.equal(r.s,200);assert.equal(r.b.backup.count,3)
})

const gasFile=process.env.GAS_CODE
test('GASでの書き込み（2回目は減った行が残らない）',{skip:!gasFile||!existsSync(gasFile)},async()=>{
  const props=new Map([['PHOTOSHARE_KEY','k']]),files=new Map()
  const sheet=name=>{let g=[],max=5,cols=5;return{name,g:()=>g,getLastRow:()=>g.findLastIndex(r=>r.some(v=>v!==''))+1,getMaxRows:()=>max,getMaxColumns:()=>cols,insertRowsAfter:(_,n)=>{max+=n},insertColumnsAfter:(_,n)=>{cols+=n},setFrozenRows(){},setColumnWidths(){},
    getRange(r,c,h,w){assert.ok(r+h-1<=max&&c+w-1<=cols,'範囲の外');const me={setNumberFormat:()=>me,setFontWeight:()=>me,setValues:v=>{assert.equal(v.length,h);v.forEach((row,i)=>{assert.equal(row.length,w);g[r-1+i]=row});return me}};return me}}}
  const make=id=>{let l=[sheet('シート1')];const ss={getId:()=>id,getUrl:()=>'https://docs.google.com/spreadsheets/d/'+id+'/edit',getSheetByName:n=>l.find(s=>s.name===n)||null,insertSheet:(n,i)=>{const s=sheet(n);l.splice(i,0,s);return s},getNumSheets:()=>l.length,deleteSheet:s=>{l=l.filter(x=>x!==s)},names:()=>l.map(s=>s.name)};files.set(id,ss);return ss}
  const g=vm.createContext({console:{...console,error(){}},PropertiesService:{getScriptProperties:()=>({getProperty:k=>props.get(k)??null,setProperty:(k,v)=>props.set(k,v)})},LockService:{getScriptLock:()=>({waitLock(){},releaseLock(){}})},
    SpreadsheetApp:{create:()=>make('file'+files.size),openById:id=>{if(!files.has(id))throw new Error('ない');return files.get(id)}},
    Utilities:{formatDate:()=>'日時',computeHmacSha256Signature:(t,k)=>[...createHmac('sha256',k).update(t).digest()].map(b=>b>127?b-256:b)},
    ContentService:{MimeType:{JSON:1},createTextOutput:t=>({setMimeType:()=>t})}})
  vm.runInContext(readFileSync(gasFile,'utf8'),g)
  const call=b=>JSON.parse(g.doPost({postData:{contents:JSON.stringify(b)}}))
  const x=setup(data,call);await x.cron();assert.equal(x.state().error,null)
  const ss=files.get(props.get('CUSTOMER_BACKUP_ID'));assert.deepEqual(ss.names(),['これから','施行済'])
  const t=ss.getSheetByName('これから');assert.equal(t.getLastRow(),4);assert.ok(t.g()[3].includes('＝1+1'))
  x.kv.delete('case:bb');await x.cron();assert.equal(t.getLastRow(),3);assert.equal(files.size,1)
  assert.deepEqual(call({backup:'x',at:Date.now(),sig:'だめ'}),{status:403})
  files.clear();await x.cron();assert.equal(files.size,1);assert.equal(x.state().error,null)   // ファイルが消されていたら作り直す
})
