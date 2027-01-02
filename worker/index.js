/**
 * 納品システム Worker v4.0
 * 追加: 選定機能 / 動画対応 / システム設定
 */

// ─── Google Drive ────────────────────────────────────

async function getAccessToken(env, readonly=false) {
  const cacheKey=`gtoken:${readonly?'ro':'rw'}`
  try{const c=await env.ALBUMS.get(cacheKey,'json');if(c&&c.exp>Date.now()+60000)return c.tok}catch{}
  const scope=readonly?'https://www.googleapis.com/auth/drive.readonly':'https://www.googleapis.com/auth/drive'
  const now=Math.floor(Date.now()/1000)
  const b64=o=>btoa(JSON.stringify(o)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'')
  const hdr={alg:'RS256',typ:'JWT'},pay={iss:env.GD_CLIENT_EMAIL,scope,aud:'https://oauth2.googleapis.com/token',exp:now+3600,iat:now}
  const unsigned=`${b64(hdr)}.${b64(pay)}`
  const pem=env.GD_PRIVATE_KEY.replace(/\\n/g,'\n')
  const body=pem.replace(/-----BEGIN.*?-----/g,'').replace(/-----END.*?-----/g,'').replace(/\s/g,'')
  const der=Uint8Array.from(atob(body),c=>c.charCodeAt(0))
  const key=await crypto.subtle.importKey('pkcs8',der.buffer,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['sign'])
  const sig=await crypto.subtle.sign('RSASSA-PKCS1-v1_5',key,new TextEncoder().encode(unsigned))
  const sigB64=btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'')
  const jwt=`${unsigned}.${sigB64}`
  const res=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`})
  const d=await res.json()
  if(!d.access_token)throw new Error(`Token: ${JSON.stringify(d)}`)
  await env.ALBUMS.put(cacheKey,JSON.stringify({tok:d.access_token,exp:Date.now()+50*60*1000}),{expirationTtl:3000})
  return d.access_token
}

// 画像を「流し渡し」で返す。Googleから届いた分をそのまま渡し、Worker側で丸ごと読み込まない
// （大きな写真をいったん読み込むとCPU時間を多く使うため）。取得に失敗したらエラーを返す
function passImage(upstream,headers){
  if(!upstream.ok)return new Response(JSON.stringify({error:`Image fetch failed: ${upstream.status}`}),{status:502,headers:{'Content-Type':'application/json',...CORS}})
  const h={'Content-Type':upstream.headers.get('Content-Type')||'image/jpeg',...headers,...CORS}
  const len=upstream.headers.get('Content-Length');if(len)h['Content-Length']=len
  return new Response(upstream.body,{headers:h})
}

async function driveReq(path,token){
  const sep=path.includes('?')?'&':'?'
  const res=await fetch(`https://www.googleapis.com/drive/v3${path}${sep}supportsAllDrives=true&includeItemsFromAllDrives=true`,{headers:{Authorization:`Bearer ${token}`}})
  if(!res.ok)throw new Error(`Drive ${res.status}: ${await res.text()}`)
  return res.json()
}

// Drive files.list はnextPageTokenが続く限り1ページ（最大1000件）ずつしか返さないため、
// 全件取得したい呼び出し元はこの関数を通す。fieldsにnextPageTokenを含め忘れると
// 次ページの合図が返らず1ページで止まるので、必ずfields側でも付与する。
async function driveListAllPages(q,fields,token){
  const fieldsWithPageToken=fields.includes('nextPageToken')?fields:`nextPageToken,${fields}`
  let files=[],pageToken=null
  for(let i=0;i<50;i++){
    const pt=pageToken?`&pageToken=${encodeURIComponent(pageToken)}`:''
    const d=await driveReq(`/files?q=${q}&fields=${encodeURIComponent(fieldsWithPageToken)}&orderBy=name&pageSize=1000${pt}`,token)
    files=files.concat(d.files||[])
    pageToken=d.nextPageToken||null
    if(!pageToken)return files
  }
  throw new Error('Drive pagination exceeded 50 pages')
}

async function listPhotos(folderId,token){
  const q=encodeURIComponent(`'${folderId}' in parents and mimeType contains 'image/' and trashed = false`)
  const f='files(id,name,size,thumbnailLink,createdTime,imageMediaMetadata(width,height,time))'
  return await driveListAllPages(q,f,token)
}

async function listVideos(folderId,token){
  const mimes=['video/mp4','video/quicktime','video/x-msvideo','video/webm','video/x-matroska']
  const mimeQ=mimes.map(m=>`mimeType='${m}'`).join(' or ')
  const q=encodeURIComponent(`'${folderId}' in parents and (${mimeQ}) and trashed = false`)
  const f='files(id,name,size,mimeType,thumbnailLink,webViewLink)'
  return await driveListAllPages(q,f,token)
}

async function createFolder(name,parentId,token){
  const res=await fetch('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({name,mimeType:'application/vnd.google-apps.folder',parents:[parentId]})})
  if(!res.ok)throw new Error(`CreateFolder: ${await res.text()}`)
  return res.json()
}

// アップロードの続きの送り先。Googleドライブのアップロード用のアドレス以外には送らない
function isUploadUri(v){
  try{const u=new URL(v);return u.origin==='https://www.googleapis.com'&&u.pathname.startsWith('/upload/drive/')}catch{return false}
}
async function deleteFile(fileId,token){
  const res=await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true`,{method:'DELETE',headers:{Authorization:`Bearer ${token}`}})
  if(!res.ok){const body=await res.text().catch(()=>'');const e=new Error(`Delete: ${res.status} ${body}`);e.status=res.status;throw e}
}

async function patchDriveFile(fileId,body,token){
  const res=await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true`,{method:'PATCH',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body)})
  if(!res.ok)throw new Error(`PatchFile: ${res.status} ${await res.text()}`)
  return res.json()
}

// ─── 動画権限管理 ───────────────────────────────────

async function grantAnyoneRead(fileId,token){
  try{await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions?supportsAllDrives=true`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({type:'anyone',role:'reader'})})}catch{}
}

async function revokeAnyoneRead(fileId,token){
  try{
    const d=await driveReq(`/files/${fileId}/permissions?fields=permissions(id,type)`,token)
    const p=(d.permissions||[]).find(p=>p.type==='anyone')
    if(!p)return
    await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions/${p.id}?supportsAllDrives=true`,{method:'DELETE',headers:{Authorization:`Bearer ${token}`}})
  }catch{}
}

async function syncVideoPerms(folderId,grant,token){
  const videos=await listVideos(folderId,token)
  await Promise.all(videos.map(v=>grant?grantAnyoneRead(v.id,token):revokeAnyoneRead(v.id,token)))
}

// ─── 期限切れ・非公開アルバムの動画アクセス取り消し ──────────────
// 動画1本の公開を取り消す。成功/失敗と、消費したDrive呼び出し回数を返す（エラーはログに残す）
async function revokeVideoAccess(fileId,token){
  let callsUsed=0
  try{
    const d=await driveReq(`/files/${fileId}/permissions?fields=permissions(id,type)`,token)
    callsUsed++
    const p=(d.permissions||[]).find(p=>p.type==='anyone')
    if(!p)return{ok:true,callsUsed}
    const res=await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions/${p.id}?supportsAllDrives=true`,{method:'DELETE',headers:{Authorization:`Bearer ${token}`}})
    callsUsed++
    if(!res.ok)throw new Error(`revoke delete failed: ${res.status} ${await res.text()}`)
    return{ok:true,callsUsed}
  }catch(e){
    console.error(`revokeVideoAccess failed for ${fileId}`,e)
    return{ok:false,callsUsed}
  }
}

// アルバム1件ぶんの動画公開を、控え（gv:トークン:ファイルID）を頼りに取り消す。
// Driveへの呼び出し回数は呼び出し元と共有するbudgetオブジェクトで管理し、
// 予算が尽きたら取り消しきれなかった分の控えを残したまま打ち切る（次回の巡回で拾われる）。
// 戻り値のallClearは「このアルバムの動画公開を確認できる範囲で全部取り消せたか」を示す
// （アルバム削除など、取り消し切るまで先に進んではいけない処理から使う）。
const VIDEO_MIMES=['video/mp4','video/quicktime','video/x-msvideo','video/webm','video/x-matroska']
const GV_DONE='gvdone:'   // 控えの仕組みより前の公開が残っていないことを、確かめ終えたアルバムの印
async function sweepAlbumVideoGrants(env,token,folderId,at,budget){
  const prefix=`gv:${token}:`
  let fileIds
  try{
    const listed=await env.ALBUMS.list({prefix})
    fileIds=listed.keys.map(k=>k.name.slice(prefix.length))
  }catch(e){console.error(`list gv markers failed for ${token}`,e);return{allClear:false}}

  // 控えが1件も無い場合は、控えの仕組みより前から公開されたままの動画が無いか、
  // 一度だけDriveに直接問い合わせて確認する（fields内のpermissionsを使い、動画1本ずつの個別確認は行わない）
  if(fileIds.length===0){
    if(await env.ALBUMS.get(GV_DONE+token))return{allClear:true}
    if(budget.remaining<1)return{allClear:false}
    budget.remaining--
    let videos
    try{
      const mimeQ=VIDEO_MIMES.map(m=>`mimeType='${m}'`).join(' or ')
      const q=encodeURIComponent(`'${folderId}' in parents and (${mimeQ}) and trashed = false`)
      videos=await driveListAllPages(q,'files(id,permissions(type))',at)
    }catch(e){
      // フォルダがもう無い
      if(isDrive404(e)){await markVideosChecked(env,token);return{allClear:true}}
      console.error(`backfill video list failed for ${token}`,e);return{allClear:false}}
    const publicIds=videos.filter(v=>(v.permissions||[]).some(p=>p.type==='anyone')).map(v=>v.id)
    if(publicIds.length===0){await markVideosChecked(env,token);return{allClear:true}}
    // 控えを全部書けたときだけ先へ進む。一部しか書けなければ何もせず次回に委ねる
    let allWritten=true
    for(const id of publicIds){
      try{await env.ALBUMS.put(`gv:${token}:${id}`,JSON.stringify({grantedAt:new Date().toISOString(),backfilled:true}))}
      catch(e){console.error(`backfill marker write failed ${token}:${id}`,e);allWritten=false;break}
    }
    if(!allWritten)return{allClear:false}
    await markVideosChecked(env,token)   // ここから先は、控えを頼りに取り消せる
    fileIds=publicIds
  }

  let allClear=true
  for(const fileId of fileIds){
    if(budget.remaining<2){allClear=false;break} // 1本あたり最大2回分の余裕が無ければ打ち切り。控えは残る
    const{ok,callsUsed}=await revokeVideoAccess(fileId,at)
    budget.remaining-=callsUsed
    if(ok){
      try{await env.ALBUMS.delete(`gv:${token}:${fileId}`)}
      catch(e){console.error(`gv marker delete failed ${token}:${fileId}`,e);allClear=false}
    }else{
      allClear=false
      // 失敗した場合は控えをそのまま残す（次回の巡回で再試行される）
    }
  }
  return{allClear}
}

const isDrive404=e=>/^(Drive|PatchFile): ?404|^Drive 404/.test(String(e?.message||''))
const markVideosChecked=(env,token)=>env.ALBUMS.put(GV_DONE+token,'1').catch(e=>console.error('video check mark failed',token,e))
// 動画の公開が残っているかもしれないアルバムだけを選ぶ（片付け終えたアルバムに、毎回の上限を使い切らないように）
async function needVideoSweep(env,albums){
  if(!albums.length)return[]
  const[gv,done]=await Promise.all([listKvKeys(env,'gv:'),listKvKeys(env,GV_DONE)])
  const open=new Set(gv.map(k=>k.name.split(':')[1])),ok=new Set(done.map(k=>k.name.slice(GV_DONE.length)))
  return albums.filter(a=>open.has(a.token)||!ok.has(a.token))
}
async function listKvKeys(env,prefix){
  let cursor;const out=[]
  do{const l=await env.ALBUMS.list({prefix,cursor});out.push(...l.keys);cursor=l.list_complete?null:l.cursor}while(cursor)
  return out
}

function isAlbumActive(album){
  if(album.published===false)return false
  if(album.expiresAt&&new Date(album.expiresAt)<new Date())return false
  return true
}

// ─── 期限切れアルバムのDriveフォルダ整理 ──────────────
// 期限切れになったアルバムのDriveフォルダ名の先頭に目印を付けて、Drive側を直接見ても
// 公開終了と分かるようにする。猶予期間が過ぎたらゴミ箱へ移動（完全削除はしない）。
// 猶予期間中に期限が延長・再公開された場合はリネーム/ゴミ箱入りを両方とも自動で元に戻す
const EXPIRED_FOLDER_PREFIX='【公開終了】'
const EXPIRE_TRASH_GRACE_MS=30*24*60*60*1000
const expiredFolderName=name=>String(name||'').startsWith(EXPIRED_FOLDER_PREFIX)?name:`${EXPIRED_FOLDER_PREFIX}${name}`
const unexpiredFolderName=name=>String(name||'').startsWith(EXPIRED_FOLDER_PREFIX)?name.slice(EXPIRED_FOLDER_PREFIX.length):name
// 目印の付け外しは、Drive上の今のフォルダ名に対して行う（手作業で付けた名前や撮影日・番号を消さないため）
async function currentDriveName(fileId,at){return(await driveReq(`/files/${fileId}?fields=name`,at)).name}

async function sweepAlbumFolderLifecycle(env,token,at,budget){
  if(budget.remaining<1)return
  const album=await freshAlbum(env,token)
  if(!album||!album.folderId)return
  if(isAlbumActive(album)){
    if(!album.folderRenamed)return
    try{
      budget.remaining-=2
      const cur=await currentDriveName(album.folderId,at)
      await patchDriveFile(album.folderId,{name:unexpiredFolderName(cur),trashed:false},at)
      await saveAlbum(env,token,{...album,folderRenamed:false,folderTrashedAt:null})
    }catch(e){console.error(`folder restore failed ${token}`,e)}
    return
  }
  if(!album.folderRenamed){
    try{
      budget.remaining-=2
      const cur=await currentDriveName(album.folderId,at)
      await patchDriveFile(album.folderId,{name:expiredFolderName(cur||album.name)},at)
      await saveAlbum(env,token,{...album,folderRenamed:true})
    }catch(e){
      // フォルダがもう無いときは、片付け済みにする（毎日やり直して、上限を使わないように）
      if(isDrive404(e))return saveAlbum(env,token,{...album,folderRenamed:true,folderTrashedAt:new Date().toISOString()})
      console.error(`folder expire-rename failed ${token}`,e)}
    return
  }
  if(!album.folderTrashedAt&&album.expiresAt&&Date.now()-new Date(album.expiresAt).getTime()>EXPIRE_TRASH_GRACE_MS){
    try{
      budget.remaining--
      await patchDriveFile(album.folderId,{trashed:true},at)
      await saveAlbum(env,token,{...album,folderTrashedAt:new Date().toISOString()})
    }catch(e){
      if(isDrive404(e))return saveAlbum(env,token,{...album,folderTrashedAt:new Date().toISOString()})
      console.error(`folder trash failed ${token}`,e)}
  }
}

// ─── 日付が重複したDriveフォルダ名の修正（一度だけ） ───
// 以前、アルバム名の先頭に日付があると「261203_261203_…」のように日付が重複したフォルダ名を付けていた。
// そうなっているフォルダだけを正しい名前（YYMMDD_番号_名前）に直す。手作業で付けた他のフォルダ名には触れない。
// Driveへの呼び出しが多くならないよう、1回の実行で最大15件ずつ進め、全件確認したら終わる
async function repairDuplicatedFolderNames(env){
  const KEY='maint:dupFolderName:v1'
  const st=(await env.ALBUMS.get(KEY,'json'))||{checked:[],done:false}
  if(st.done)return
  const albums=(await listAlbums(env)).filter(a=>a.folderId&&!st.checked.includes(a.token))
  if(!albums.length){await env.ALBUMS.put(KEY,JSON.stringify({...st,done:true}));return}
  const at=await getAccessToken(env,false)
  for(const a of albums.slice(0,15)){
    try{
      const ymd=a.shootDate?a.shootDate.replace(/-/g,'').slice(2):''
      const cur=await currentDriveName(a.folderId,at).catch(()=>null)
      if(cur&&ymd){
        const expired=cur.startsWith(EXPIRED_FOLDER_PREFIX)
        const base=unexpiredFolderName(cur)
        const target=buildFolderName(a)
        const dupDate=base.split(/[_＿]/).filter(t=>t===ymd).length>=2
        if(dupDate&&base!==target)await patchDriveFile(a.folderId,{name:expired?expiredFolderName(target):target},at)
      }
    }catch(e){console.error('folder name repair failed',a.token,e)}
    st.checked.push(a.token)
  }
  await env.ALBUMS.put(KEY,JSON.stringify(st))
}

// Cronトリガー（毎日1回）から呼ばれる本体。管理画面を誰も開かなくても進む
async function runExpirySweep(env){
  const albums=await listAlbums(env)
  const reactivated=albums.filter(a=>a.folderId&&a.folderRenamed&&isAlbumActive(a))
  const off=albums.filter(a=>a.folderId&&!isAlbumActive(a)),video=new Set(await needVideoSweep(env,off))
  const trashDue=a=>!a.folderTrashedAt&&a.expiresAt&&Date.now()-new Date(a.expiresAt).getTime()>EXPIRE_TRASH_GRACE_MS
  const inactive=off.filter(a=>!a.folderRenamed||trashDue(a)||video.has(a))
  if(!reactivated.length&&!inactive.length)return
  let at
  try{at=await getAccessToken(env,false)}catch(e){console.error('expiry sweep: getAccessToken failed',e);return}
  const budget={remaining:40}
  for(const a of reactivated){
    if(budget.remaining<1)break
    await sweepAlbumFolderLifecycle(env,a.token,at,budget)
  }
  // 期限切れからの経過が長い順ではなく短い順に処理すると、予算切れ時に古い未処理が
  // 溜まり続けるため、期限が古い（＝対応が遅れている）ものから優先して処理する
  inactive.sort((a,b)=>new Date(a.expiresAt||0)-new Date(b.expiresAt||0))
  for(const a of inactive){
    if(budget.remaining<1)break
    // 動画の公開が残っていないかを先に確かめる（フォルダをゴミ箱に入れると、中の動画が探せなくなるため）
    if(video.has(a))await sweepAlbumVideoGrants(env,a.token,a.folderId,at,budget)
    await sweepAlbumFolderLifecycle(env,a.token,at,budget)
  }
}

// ─── Macのフォルダからの自動アルバム作成 ─────────────────
// Googleドライブ for デスクトップで同期している「監視フォルダ」の中に作られたサブフォルダを、
// Cronで定期的に見つけて公開状態のアルバムにする。写真の同期が終わる（2回続けて枚数が変わらない）まで待ち、
// アルバム化したフォルダはアルバム置き場（DRIVE_ROOT_FOLDER_ID）へ移す（監視フォルダから消える＝取り込み済みの目印）。
// 移動できない場合（権限・ドライブ違いなど）はその場に置いたままアルバムにし、記録（autoimport:done:<id>）で二重取り込みを防ぐ。
const AUTO_IMPORT_CRON='*/10 * * * *'
// 「監視フォルダを新しく作る」で作るフォルダ名。先頭の00_でアルバム置き場の一番上に並ぶ
const AUTO_IMPORT_FOLDER_NAME='00_Inbox'
const FOLDER_MIME='application/vnd.google-apps.folder'
const getAutoImportConfig=async env=>(await env.ALBUMS.get('autoimport:config','json'))||{folderId:null}
// フォルダ名「YYMMDD_顧客管理番号_案件名」を撮影日・番号・名前に分ける（全角の＿も区切りとして扱う）。
// 撮影日・番号はどちらも省略可。番号は「西暦下1桁＋記号＋連番」（例：6ac-12）。
// 読み取れなかった部分はすべて名前に残すので、組み立て直すと元のフォルダ名に戻る（例：261208_1_NM山田様）
function parseAutoImportFolderName(raw){
  const parts=String(raw||'').trim().split(/[_＿]/)
  let shootDate=null,customerNo=null
  let dateTok=''
  if(parts.length>1&&/^\d{6}$/.test(parts[0])){
    const d=normalizeShootDate(`20${parts[0].slice(0,2)}-${parts[0].slice(2,4)}-${parts[0].slice(4,6)}`)
    if(d){shootDate=d;dateTok=parts.shift()}
  }
  if(parts.length>1&&/^\d[a-z]{1,4}-\d+$/i.test(parts[0]))customerNo=normalizeCustomerNo(parts.shift())
  // アルバム名は、これまでの手作業の命名（例：261129_久保・秋元さま）に合わせて先頭の日付を残す。
  // 顧客管理番号はバッジで表示するので名前からは外す
  const rest=parts.join('_').trim()
  return{shootDate,customerNo,name:(rest?(dateTok?`${dateTok}_${rest}`:rest):'')||String(raw||'').trim()}
}
// 番号の記号（6ac-12 → ac）、無ければ名前の先頭の英字2〜4文字（NM山田様 → nm）が、区分の記号と一致すればその区分
function guessCategoryId({customerNo,name},categories){
  const withCode=categories.filter(c=>c.code)
  const m=String(customerNo||'').match(/^\d([a-z]{1,4})-/i)
  if(m){const c=withCode.find(c=>c.code===m[1].toLowerCase());if(c)return c.id}
  // アルバム名の先頭に日付（261210_）があれば、その後ろの記号で判定する
  const n=String(name||'').replace(/^\d{6}[_＿]/,'').match(/^([A-Za-z]{1,4})(?![A-Za-z])/)
  if(n){const c=withCode.find(c=>c.code===n[1].toLowerCase());if(c)return c.id}
  return null
}
// URL（…/folders/<id>?…）でもIDそのままでも受け付ける
function parseDriveFolderId(v){
  const s=String(v||'').trim()
  const m=s.match(/\/folders\/([A-Za-z0-9_-]{10,})/)||s.match(/[?&]id=([A-Za-z0-9_-]{10,})/)
  if(m)return m[1]
  return /^[A-Za-z0-9_-]{10,}$/.test(s)?s:null
}
async function countFolderMedia(folderId,at){
  const [photos,videos]=await Promise.all([listPhotos(folderId,at),listVideos(folderId,at)])
  return{photos:photos.length,videos:videos.length,total:photos.length+videos.length}
}
async function moveDriveFile(fileId,addParent,removeParent,at){
  const res=await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true&addParents=${encodeURIComponent(addParent)}&removeParents=${encodeURIComponent(removeParent)}`,{method:'PATCH',headers:{Authorization:`Bearer ${at}`,'Content-Type':'application/json'},body:'{}'})
  if(!res.ok)throw new Error(`Move: ${res.status} ${await res.text()}`)
}
// force=true（管理画面の「今すぐ取り込む」）なら同期の落ち着きを待たずに取り込む
async function runAutoImport(env,{force=false}={}){
  const cfg=await getAutoImportConfig(env)
  const result={ranAt:new Date().toISOString(),created:[],waiting:[],errors:[]}
  if(!cfg.folderId){result.skipped='監視フォルダが未設定です';return result}
  // Cronと「今すぐ取り込む」が重なって同じフォルダを二重にアルバム化しないよう、実行中の目印を置く
  if(await env.ALBUMS.get('autoimport:lock')){result.skipped='別の取り込みを実行中です。少し待ってからもう一度お試しください';return result}
  await env.ALBUMS.put('autoimport:lock','1',{expirationTtl:120})
  try{
    const at=await getAccessToken(env,false)
    const q=encodeURIComponent(`'${cfg.folderId}' in parents and mimeType='${FOLDER_MIME}' and trashed = false`)
    const folders=(await driveListAllPages(q,'files(id,name,createdTime)',at)).slice(0,10)
    const prepared=preparedAlbums(env)
    for(const f of folders){
      if(/^[._]/.test(f.name))continue
      if(await env.ALBUMS.get(`autoimport:done:${f.id}`))continue
      try{
        const c=await countFolderMedia(f.id,at)
        const pendKey=`autoimport:pending:${f.id}`
        const prev=await env.ALBUMS.get(pendKey,'json')
        if(!c.total){result.waiting.push({name:f.name,reason:'写真がまだありません'});continue}
        // 前回の確認時から枚数が変わっていなければ同期完了とみなす
        if(!force&&(!prev||prev.total!==c.total)){
          await env.ALBUMS.put(pendKey,JSON.stringify({total:c.total,at:result.ranAt}),{expirationTtl:7*86400})
          result.waiting.push({name:f.name,reason:`同期待ち（${c.total}件）`});continue
        }
        const{name,customerNo,shootDate}=parseAutoImportFolderName(f.name)
        const{customerCategories}=await getSystemSettings(env)
        const guessed=guessCategoryId({customerNo,name},customerCategories)
        // お客様の登録時にURLとフォルダを予約してあれば、そのURLでアルバムを作る
        const ready=await prepared.find({name,customerNo,shootDate,categoryId:guessed},at,{folderId:f.id})
        const token=(ready.slot||ready.finished)?.token||genToken()
        const categoryId=guessed||ready.slot&&caseCategoryId(customerCategories)||UNASSIGNED_CATEGORY_ID
        // finished：前回アルバムまで作って途中で止まっていた（または、もう公開したフォルダが移されてきた）ので、残りの処理だけ行う
        const album=ready.finished?await getAlbum(env,token):{...newAlbumRecord({name,customerNo,shootDate,categoryId,folderId:f.id}),autoImported:true}
        if(!ready.finished)await saveAlbum(env,token,album)
        else if(!ready.finished.filled)await prepared.use(ready.finished,f.id,at)
        if(ready.slot)await prepared.use(ready.slot,f.id,at)
        await env.ALBUMS.put(`autoimport:done:${f.id}`,token)
        await env.ALBUMS.delete(pendKey)
        let moved=false
        if(env.DRIVE_ROOT_FOLDER_ID&&env.DRIVE_ROOT_FOLDER_ID!==cfg.folderId){
          try{await moveDriveFile(f.id,env.DRIVE_ROOT_FOLDER_ID,cfg.folderId,at);moved=true}
          catch(e){console.error('auto import: move failed',f.id,e)}
        }
        try{await persistAlbumCounts(env,token,computeAlbumCounts(await listPhotos(f.id,at)),album)}catch{}
        // お客様へのお知らせは管理画面から手動で送る。ここでは送り先の候補（LINE登録のお客様）だけ調べてスタッフに知らせる
        let lineCandidates=[]
        try{const cs=await listCases(env),m=albumCandidates(cs,album);lineCandidates=cs.filter(c=>[...m.candidates,...m.possible].includes(c.id)).map(c=>c.families)}catch(e){console.error('line candidates failed',e)}
        if(!ready.finished?.filled)result.created.push({token,name,customerNo,shootDate,categoryId,photos:c.photos,videos:c.videos,moved,
          ...(ready.slot?{preparedFor:ready.slot.name}:{}),...(ready.doubt?.length?{preparedDoubt:ready.doubt}:{}),
          ...(lineCandidates.length?{lineCandidates}:{})})
      }catch(e){console.error('auto import folder failed',f.id,e);result.errors.push({name:f.name,error:String(e.message||e).slice(0,200)})}
    }
  }catch(e){console.error('auto import failed',e);result.errors.push({name:'',error:String(e.message||e).slice(0,200)})}
  await env.ALBUMS.delete('autoimport:lock').catch(()=>{})
  // 直近の結果と、作成したアルバムの履歴（新しい順に20件）を残して管理画面に出す
  const st=(await env.ALBUMS.get('autoimport:status','json'))||{history:[]}
  const history=[...result.created.map(c=>({...c,at:result.ranAt})),...(st.history||[])].slice(0,20)
  await env.ALBUMS.put('autoimport:status',JSON.stringify({last:result,history}))
  try{await notifyAutoImportErrors(env,result.errors)}catch(e){console.error('line notify failed',e)}
  return result
}

// ─── お客様の登録時に、アルバムのフォルダとURLを先に用意する ─────────────
// 挙式日とご両家名がそろったお客様に、空のフォルダとURLを予約しておく。お客様への通知はしない。
// 予約（slot）はアルバムの記録（album:…）とは分けてR2に置き、写真が届いたときに、予約したURLで通常のアルバムを作る。
// （写真の入ったアルバムの公開・期限・編集は、これまでのアルバムと何も変わらない。R2はKVと違い、書いた内容がすぐどこからでも見える）
//   case-album/<お客様のID> ：{at,token,folderId,name,date,no,filled}。filled＝アルバムになった（または既存のアルバムに紐づけた）
//   case-album-url/<token>  ：予約中のURLか（開かれたときに「非公開」と出すため）
const CASE_ALBUM_SINCE='2026-12-22T22:30:00.000Z'  // この機能を入れた日時。これより前からいるお客様には、手で「アルバムを用意する」
const SLOT='case-album/',SLOT_URL='case-album-url/'
const caseAlbumName=c=>`${c.weddingDate.replace(/-/g,'').slice(2)}_${String(c.families).replace(/\s*(様|さま)$/,'').replace(/[\/\\]/g,'・')}さま`
const slotFolderName=s=>buildFolderName({name:s.name,customerNo:s.no,shootDate:s.date})
const getSlot=async(env,id)=>{const o=await env.HERO_IMAGES.get(SLOT+id);return o?{...JSON.parse(await o.text()),caseId:id}:null}
// 一覧を1回の読み取りで済ませるため、同じ内容をメタデータにも入れておく
const putSlot=(env,id,{caseId:_,...s})=>{const d=JSON.stringify(s);return withRetry(()=>env.HERO_IMAGES.put(SLOT+id,d,{customMetadata:{d:encodeURIComponent(d)}}))}
async function listSlots(env){
  const out=new Map();let cursor
  do{
    const l=await env.HERO_IMAGES.list({prefix:SLOT,cursor,include:['customMetadata']})
    for(const o of l.objects){const id=o.key.slice(SLOT.length),d=o.customMetadata?.d,s=d?{...JSON.parse(decodeURIComponent(d)),caseId:id}:await getSlot(env,id);if(s)out.set(id,s)}
    cursor=l.truncated?l.cursor:null
  }while(cursor)
  return out
}
async function dropSlot(env,s){await env.HERO_IMAGES.delete([SLOT+s.caseId,...(s.token?[SLOT_URL+s.token]:[])])}
const isReservedUrl=async(env,token)=>!!await env.HERO_IMAGES.get(SLOT_URL+token).catch(()=>null)
// 空のフォルダか。Driveで消されていたら空とみなす
async function folderIsEmpty(folderId,at){
  try{
    const d=await driveReq(`/files?q=${encodeURIComponent(`'${folderId}' in parents and trashed = false`)}&fields=${encodeURIComponent('files(id)')}&pageSize=1`,at)
    return Array.isArray(d.files)&&!d.files.length
  }catch(e){if(/^Drive 404/.test(e.message))return true;throw e}
}
const trashFolder=(id,at)=>patchDriveFile(id,{trashed:true},at).catch(e=>{if(!/404/.test(e.message))console.error('empty folder trash failed',id,e)})
async function createSlot(env,c,at){
  const old=await getSlot(env,c.id),me=genToken(12)
  // 作りかけのまま15分たったものは、途中で止まったとみなして作り直す
  if(old&&(old.token||Date.now()-new Date(old.at).getTime()<15*60e3))return null
  await putSlot(env,c.id,{at:new Date().toISOString(),me})
  await new Promise(r=>setTimeout(r,500))
  if((await getSlot(env,c.id))?.me!==me)return null  // ほかの処理が作っている
  let folderId=null
  try{
    const s={at:new Date().toISOString(),token:genToken(),name:caseAlbumName(c),date:c.weddingDate,no:c.customerNo||null}
    folderId=(await createFolder(slotFolderName(s),env.DRIVE_ROOT_FOLDER_ID,at)).id
    if(!folderId)throw new Error('フォルダを作れませんでした')
    await env.HERO_IMAGES.put(SLOT_URL+s.token,c.id)
    await putSlot(env,c.id,{...s,folderId})
    return{...s,folderId,caseId:c.id}
  }catch(e){
    if(folderId)await trashFolder(folderId,at)
    await env.HERO_IMAGES.delete(SLOT+c.id).catch(()=>{})
    throw e
  }
}
// アルバムを作り終えた（または既存のアルバムに紐づけた）
async function fillSlot(env,s,token=s.token){
  await putSlot(env,s.caseId,{...s,token,filled:true,linked:null})
  if(s.token)await env.HERO_IMAGES.delete(SLOT_URL+s.token).catch(()=>{})
}
const caseCategoryId=categories=>categories.find(x=>x.code===CASE_CATEGORY_CODE)?.id||null
// 予約の一覧とお客様は、必要になったときに1回だけ読む
function preparedAlbums(env){
  let data=null
  const load=()=>data||(data=(async()=>{
    const slots=await listSlots(env)
    if(!slots.size)return{slots}
    const [cases,{customerCategories},tmr]=await Promise.all([casesWithCustomers(env),getSystemSettings(env),env.ALBUMS.get('tmr:status','json')])
    return{slots,cases,ac:caseCategoryId(customerCategories),unmatched:[...(tmr?.unmatched||[]),...(tmr?.rivals||[])]}
  })())
  return{
    // 写真のフォルダ（や手で作るアルバム）が、どの予約に当たるか。ほかの方の写真を予約したURLに入れてしまわないよう、確かなときだけ slot を返す。
    // 決められないときは doubt に候補を、前回アルバムまで作って途中で止まっていたら finished にそのURLを入れる。
    //   album.categoryId：分かっている区分（分からなければ null）、folderId：届いたフォルダ、reuse：用意したフォルダをそのまま使う（空でなくてよい）
    async find(album,at,{folderId=null,reuse=false}={}){
      const{slots,cases,ac,unmatched}=await load(),all=[...slots.values()].filter(s=>s.token&&s.folderId)
      if(!all.length)return{}
      const check=async s=>{
        const cur=await getSlot(env,s.caseId)
        if(!cur||cur.token!==s.token)return{}
        const made=await getAlbum(env,s.token)
        if(made)return folderId&&made.folderId===folderId?{finished:cur}:{}
        return cur.filled?{}:{slot:cur}
      }
      const own=folderId&&all.find(s=>s.folderId===folderId)
      if(own)return check(own)  // 用意したフォルダそのものが監視フォルダに移された
      // 会場の挙式以外の区分（日光前撮り.jp など）の写真には使わない
      if(album.categoryId&&album.categoryId!==ac)return{}
      const date=albumDate(album)
      if(!date)return{}
      const m=albumCandidates(cases,album),of=id=>cases.find(c=>c.id===id).weddingDate===date?all.find(s=>s.caseId===id):null
      const hit=m.candidates[0]&&of(m.candidates[0]),r=hit?await check(hit):{}
      if(r.finished)return r
      if(r.slot){
        // ご両家の姓がそろっているか、会場の番号などで区分が分かっていて、同じ日に紛らわしい予約がないときだけ
        const names=albumNameSurnames(album.name),both=surnameMatches(names,familySurnames(cases.find(c=>c.id===hit.caseId).families))>=2
        // ほかのお客様の、カレンダーの予約・まとめる前の登録・LINE登録のお名前も見る（かなで登録されていることなどがあるため）
        const others=cases.filter(x=>x.id!==hit.caseId).flatMap(x=>[...(x.tmr||[]).map(b=>[b.weddingDate||x.weddingDate,b.families]),...(x.merged||[]).map(m=>[m.from.weddingDate,m.from.families]),...x.customers.map(r=>[r.weddingDate,r.name])])
        const rival=[...unmatched.map(b=>[b.weddingDate,b.families]),...others].some(([d,f])=>d===date&&surnameMatches(names,familySurnames(f||'')))
        // 用意したフォルダに写真が入っていれば、差し替えると見えなくなる
        if((both||album.categoryId&&!rival)&&(reuse||await folderIsEmpty(r.slot.folderId,at)))return r
        return{doubt:[hit.name]}
      }
      return{doubt:m.candidates[0]?[]:m.possible.map(of).filter(s=>s&&!s.filled).map(s=>s.name)}
    },
    // 使い終わった。フォルダを差し替えたときは、空のフォルダをゴミ箱へ
    async use(slot,folderId,at){
      await fillSlot(env,{...slot,folderId})
      if(data)(await data).slots.delete(slot.caseId)
      if(folderId!==slot.folderId&&await folderIsEmpty(slot.folderId,at).catch(()=>false))await trashFolder(slot.folderId,at)
    }
  }
}
// 手で紐づけた、作成済みのアルバム（c.albums：[{token,date,at,by}]。date は紐づけたときの撮影日）
const linkedTokens=c=>(c.albums||[]).map(a=>a.token)
const isLinkableAlbum=(a,role,categories)=>role==='admin'?isCaseCategory(a,categories):albumCategoryId(a,categories)===caseCategoryId(categories)
// 用意したURLや自動の紐づけで、このアルバムが出ているほかのお客様
const albumSlotOwner=(token,c,cases,slots)=>cases.find(x=>{const s=x.id!==c.id&&slotForCase(x,slots,cases);return s&&(s.linked===token||s.token===token)})||null
// お客様の挙式と、取り違えずに一致する既存のアルバム：会場の区分（または区分なし）で、番号かご両家の姓の両方が同じもの
function existingAlbumOf(c,cases,albums,slots,categories){
  const used=new Set([...[...slots.values()].filter(s=>s.caseId!==c.id).map(s=>s.token),...cases.filter(x=>x.id!==c.id).flatMap(linkedTokens)])
  const m=albums.filter(a=>!used.has(a.token)&&albumDate(a)===c.weddingDate&&isCaseCategory(a,categories)&&caseAlbumMatch(c,a)===2
    &&(surnameMatches(albumNameSurnames(a.name),familySurnames(c.families))>=2||!!c.customerNo&&String(c.customerNo).toLowerCase()===String(a.customerNo||'').toLowerCase())
    &&cases.filter(x=>caseAlbumMatch(x,a)===2).length===1)
  return m.length===1?m[0]:null
}
// 会場の挙式のアルバムとみてよい区分か（区分ができる前の古いアルバムは「区分なし」とみる）
const isCaseCategory=(a,categories)=>{const id=a.categoryId?albumCategoryId(a,categories):UNASSIGNED_CATEGORY_ID;return id===UNASSIGNED_CATEGORY_ID||id===caseCategoryId(categories)}
// 画面に出すアルバム。手でまとめたお客様は、まとめる前の予約も見て、写真の入ったほうを出す（まとめを元に戻せば、それぞれの予約に戻る）
function slotForCase(c,slots,cases){
  const all=[c.id,...lineage(c).filter(id=>!cases.some(x=>x.id===id))].map(id=>slots.get(id)).filter(s=>s?.token)
  return all.find(s=>s.filled||s.linked)||all[0]||null
}
// このお客様にまとまった、前のマスタのID（何度かまとめたときも、すべて）
const lineage=c=>[...new Set([...(c.absorbed||[]),...(c.merged||[]).flatMap(m=>[m.from.id,...lineage(m.from)])])].filter(id=>id!==c.id)
// カレンダーのチップを押したときに出す、お客様のアルバム（挙式・前撮り）と公開期限。
// ほかの方のアルバムを出さないよう、用意したURL・お知らせを送ったもの・日付とご両家の姓（か番号）がどちらも一致するものだけにする
async function albumsForCase(env,c){
  const slots=await listSlots(env).catch(e=>{console.error('album slots read failed',e);return new Map()})
  const alive=(await Promise.all(lineage(c).map(id=>getCase(env,id)))).filter(Boolean),slot=slotForCase(c,slots,alive),out=new Map()
  const add=(token,a)=>{
    if(out.has(token))return
    const date=albumDate(a),mae=date!==c.weddingDate&&caseMaedoriDates(c).includes(date)
    out.set(token,{kind:date===c.weddingDate?'挙式':mae?'前撮り':'',date,name:a.name,url:`${env.SITE_URL}/a/${token}`,state:isAlbumActive(a)?'open':a.expiresAt&&new Date(a.expiresAt)<new Date()?'expired':'closed',
      expiresAt:a.expiresAt?jstDay(a.expiresAt):null,count:a.photoCount||0,password:!!a.password})
  }
  const known=[...new Set([slot&&(slot.linked||slot.filled&&slot.token),...linkedTokens(c),...(c.notified||[]).map(n=>n.token)].filter(Boolean))]
  for(const [t,a] of await Promise.all(known.map(async t=>[t,await getAlbum(env,t)])))if(a)add(t,a)
  // まだ見つかっていない日付（前撮りや、用意したものとは別のURLでできた挙式のアルバムなど）は、アルバムの一覧から探す
  const have=new Set([...out.values()].map(a=>a.date)),dates=[c.weddingDate,...caseMaedoriDates(c)].filter(d=>d&&!have.has(d))
  let unsure=false  // 似た名前のアルバムがあるが、このお客様のものとは決められない
  if(dates.length){
    const [{customerCategories},albums,cases]=await Promise.all([getSystemSettings(env),listAlbums(env),listCases(env)])
    // ほかのお客様に用意した・お知らせしたもの
    const others=new Set([...[...slots.values()].filter(s=>s!==slot).flatMap(s=>[s.token,s.linked]),...cases.filter(x=>x.id!==c.id).flatMap(x=>[...(x.notified||[]).map(n=>n.token),...linkedTokens(x)])])
    for(const a of albums){
      if(out.has(a.token)||others.has(a.token)||!dates.includes(albumDate(a))||!isCaseCategory(a,customerCategories)||!caseAlbumMatch(c,a))continue
      const sure=caseAlbumMatch(c,a)===2&&(surnameMatches(albumNameSurnames(a.name),familySurnames(c.families))>=2||!!c.customerNo&&String(c.customerNo).toLowerCase()===String(a.customerNo||'').toLowerCase())
      if(sure&&!cases.some(x=>x.id!==c.id&&caseAlbumMatch(x,a)===2))add(a.token,a);else unsure=true
    }
  }
  // 用意したURLは、挙式のアルバムがまだないときだけ出す
  if(slot&&!slot.filled&&!slot.linked&&![...out.values()].some(a=>a.date===c.weddingDate))out.set(slot.token,{kind:'挙式',date:c.weddingDate,name:slot.name,url:`${env.SITE_URL}/a/${slot.token}`,state:'waiting',expiresAt:null,count:0,password:false})
  return{albums:[...out.values()].sort((a,b)=>String(b.date).localeCompare(String(a.date))),albumsUnsure:unsure}
}
const jstDay=iso=>new Date(new Date(iso).getTime()+9*3600e3).toISOString().slice(0,10)
// full：Cronからの実行。いなくなったお客様の予約の片付けと、用意したフォルダに直接入れた写真の確認も行う
async function syncCaseAlbums(env,{full=false}={}){
  if(!env.DRIVE_ROOT_FOLDER_ID)return
  const [cases,slots]=await Promise.all([listCases(env),listSlots(env)]),today=jstToday(),since=env.CASE_ALBUM_SINCE||CASE_ALBUM_SINCE
  const byId=new Map(cases.map(c=>[c.id,c])),mergedInto=new Map(cases.flatMap(c=>lineage(c).map(id=>[id,c])))
  // 手でまとめたお客様の予約は、元に戻せるように、そのまま残しておく
  const owner=s=>byId.get(s.caseId)||mergedInto.get(s.caseId)
  let tok=null
  const drive=async()=>tok||(tok=await getAccessToken(env,false)),step=async(id,fn)=>{try{await fn()}catch(e){console.error('case album failed',id,e)}}
  if(full){
    // ① お客様がいなくなった（まとめた・削除した）予約：同じ内容のお客様に引き継ぐか、空のフォルダごと片付ける
    const gone=[...slots.values()].filter(s=>s.token&&!s.left&&!owner(s)&&Date.now()-new Date(s.at).getTime()>10*60e3)
    for(const s of gone.slice(0,5))await step(s.caseId,async()=>{
      if(await getCase(env,s.caseId))return
      // 自動でまとまったときは、同じ内容のお客様に引き継ぐ
      const heir=s.name?findMatchingCase(cases,s.date,s.name.replace(/^\d{6}_/,''),null,true):null
      if(heir&&!slots.get(heir.id)?.token){
        if(!s.filled)await env.HERO_IMAGES.put(SLOT_URL+s.token,heir.id)
        await putSlot(env,heir.id,s);slots.set(heir.id,{...s,caseId:heir.id})
        await env.HERO_IMAGES.delete(SLOT+s.caseId);slots.delete(s.caseId)
        return
      }
      if(!s.filled){
        const at=await drive()
        // 写真が入っているフォルダには触れない（印を付けて、次からは見ない）
        if(s.folderId&&!await folderIsEmpty(s.folderId,at)){await putSlot(env,s.caseId,{...s,left:true});return}
        if(s.folderId)await trashFolder(s.folderId,at)
      }
      await dropSlot(env,s);slots.delete(s.caseId)
    })
  }
  // ② お客様の挙式日・ご両家名・番号の変更に、フォルダ名を合わせる
  let renamed=0
  // カレンダーの行が別のご両家に書き換えられて、自動で作ったマスタがそのまま変わったもの：前の方に伝えたかもしれないURLは引き継がない
  const changedCouple=(c,s)=>c.source==='tmr'&&!c.confirmed&&s.date!==c.weddingDate&&!surnameMatches(familySurnames(s.name.replace(/^\d{6}_/,'')),familySurnames(c.families))
  const retireSlot=async s=>{
    if(!s.filled&&s.folderId){const at=await drive();if(await folderIsEmpty(s.folderId,at))await trashFolder(s.folderId,at)}
    await dropSlot(env,s);slots.delete(s.caseId)
  }
  for(const s of [...slots.values()]){
    const c=byId.get(s.caseId)
    if(c&&s.filled&&s.name&&changedCouple(c,s)){await step(s.caseId,()=>retireSlot(s));continue}
    if(!c||s.filled||!s.folderId||!c.weddingDate||!c.families)continue
    const next={name:caseAlbumName(c),date:c.weddingDate,no:c.customerNo||null}
    if(s.name===next.name&&s.date===next.date&&(s.no||null)===next.no)continue
    if(renamed++>=10)break
    if(changedCouple(c,s)){await step(s.caseId,()=>retireSlot(s));continue}
    await step(s.caseId,async()=>{
      await patchDriveFile(s.folderId,{name:slotFolderName(next)},await drive()).catch(e=>{if(!/404/.test(e.message))throw e})
      const cur=await getSlot(env,s.caseId)  // 名前を変えている間に写真が届いていたら、書き戻さない
      if(cur&&!cur.filled&&cur.token===s.token){await putSlot(env,s.caseId,{...cur,...next});Object.assign(s,next)}
    })
  }
  // ③ まだ用意していない、これから挙式のお客様に用意する
  const need=cases.filter(c=>c.weddingDate>=today&&c.families&&(c.createdAt||'')>=since&&!slots.get(c.id)?.token
    &&!(c.albums||[]).some(a=>a.date===c.weddingDate)).slice(0,10)  // 残りは次の回に
  if(need.length){
    const albums=await listAlbums(env),{customerCategories}=await getSystemSettings(env)
    for(const c of need)await step(c.id,async()=>{
      const same=existingAlbumOf(c,cases,albums,slots,customerCategories)
      const s=same?{caseId:c.id,at:new Date().toISOString(),token:same.token,filled:true}:await createSlot(env,c,await drive())
      if(same)await putSlot(env,c.id,s)
      if(s)slots.set(c.id,s)
    })
  }
  // ④ 用意したフォルダに直接写真を入れたもの：枚数が2回続けて同じなら入れ終わったとみなし、予約したURLでアルバムを作る
  if(!full)return
  const open=[...slots.values()].filter(s=>s.folderId&&!s.filled&&owner(s))
  if(!open.length)return
  const at=await drive(),{customerCategories}=await getSystemSettings(env)
  // 何か入っているフォルダを、まとめて探す
  const busy=[]
  for(let i=0;i<open.length;i+=30){
    const part=open.slice(i,i+30)
    try{
      const q=encodeURIComponent(`(${part.map(s=>`'${s.folderId}' in parents`).join(' or ')}) and trashed = false`)
      const d=await driveReq(`/files?q=${q}&fields=${encodeURIComponent('files(id,parents)')}&pageSize=1000`,at),has=new Set((d.files||[]).flatMap(f=>f.parents||[]))
      busy.push(...part.filter(s=>has.has(s.folderId)))
    }catch(e){
      // Driveで完全に消されたフォルダが混ざっていると、まとめて探せない。消されたものは作り直す
      console.error('prepared folders lookup failed',e)
      for(const s of part)await step(s.caseId,async()=>{
        try{await driveReq(`/files/${s.folderId}?fields=id`,at);if(!await folderIsEmpty(s.folderId,at))busy.push(s)}
        catch(e){
          if(!/^Drive 404/.test(e.message))throw e
          const f=await createFolder(slotFolderName(s),env.DRIVE_ROOT_FOLDER_ID,at),cur=await getSlot(env,s.caseId)
          if(f.id&&cur&&!cur.filled&&cur.token===s.token)await putSlot(env,s.caseId,{...cur,folderId:f.id})
        }
      })
    }
  }
  const inbox=(await getAutoImportConfig(env)).folderId
  for(const s of busy.slice(0,20))await step(s.caseId,async()=>{
    const n=await countFolderMedia(s.folderId,at),key=`case-album:pending:${s.token}`
    if(!n.total)return
    if((await env.ALBUMS.get(key,'json'))?.total!==n.total)return env.ALBUMS.put(key,JSON.stringify({total:n.total}),{expirationTtl:7*86400})
    // 監視フォルダに移されたものは、そちらの取り込みに任せる
    if(inbox&&((await driveReq(`/files/${s.folderId}?fields=parents`,at)).parents||[]).includes(inbox))return
    const cur=await getSlot(env,s.caseId)
    if(!cur||cur.filled||cur.token!==s.token)return
    if(await getAlbum(env,s.token))return fillSlot(env,cur)
    const categoryId=caseCategoryId(customerCategories)||UNASSIGNED_CATEGORY_ID
    const album={...newAlbumRecord({name:cur.name,customerNo:cur.no,shootDate:cur.date,categoryId,folderId:cur.folderId}),autoImported:true}
    await saveAlbum(env,cur.token,album)
    await fillSlot(env,cur)
    await env.ALBUMS.delete(key)
    try{await persistAlbumCounts(env,cur.token,computeAlbumCounts(await listPhotos(cur.folderId,at)),album)}catch{}
  })
}

// ─── スタッフへのLINE通知 ───────────────────────────────
// スタッフ通知専用のLINE公式アカウント（Messaging API）から、アルバムの自動作成のエラーと、お客様の日程の回答（担当あて）をスタッフのLINEへ知らせる。
// 管理画面にチャネルIDとチャネルシークレットを入れるだけで、接続確認・Webhook URLの登録までここで行う。
// アクセストークンは保存せず、送るたびに短時間（15分）用のものを発行する。
// 通知先は「友だち追加→管理画面で発行した登録コードを送信」したスタッフだけ（アルバム名＝お客様名を外に出さないため）。
const LINE_API='https://api.line.me'
const LINE_MAX_RECIPIENTS=20
const LINE_CODE_TTL_MS=30*60*1000
const LINE_CODE_MAX_TRIES=5
// staff＝スタッフ通知用アカウント、customer＝お客様用の公式アカウント（@alcyone_photo など）
const LINE_CONFIG_KEYS={staff:'line:config',customer:'linec:config'}
const getLineConfig=async(env,kind='staff')=>(await env.ALBUMS.get(LINE_CONFIG_KEYS[kind],'json'))||{}
const getLineRecipients=async env=>(await env.ALBUMS.get('line:recipients','json'))||[]
const lineConfigured=cfg=>!!(cfg.channelId&&cfg.channelSecret)
async function lineAccessToken(env,cfg){
  if(!lineConfigured(cfg))throw new Error('LINEのチャネルが未設定です')
  const cacheKey=`line:token:${cfg.channelId}`
  const cached=await env.ALBUMS.get(cacheKey,'json')
  if(cached&&cached.channelSecretHash===await sha256hex(cfg.channelSecret)&&cached.exp>Date.now()+60000)return cached.token
  const res=await fetch(`${LINE_API}/oauth2/v3/token`,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({grant_type:'client_credentials',client_id:cfg.channelId,client_secret:cfg.channelSecret}).toString()})
  const d=await res.json().catch(()=>({}))
  if(!res.ok||!d.access_token){
    const e=new Error(`LINEの認証に失敗しました（${res.status}${d.error_description?` ${d.error_description}`:''}）。チャネルIDとチャネルシークレットを確認してください`);e.auth=true;throw e
  }
  const ttl=Math.max(60,Number(d.expires_in)||900)
  await env.ALBUMS.put(cacheKey,JSON.stringify({channelSecretHash:await sha256hex(cfg.channelSecret),token:d.access_token,exp:Date.now()+ttl*1000}),{expirationTtl:ttl})
  return d.access_token
}
async function lineApi(env,cfg,path,body,method='POST'){
  const at=await lineAccessToken(env,cfg)
  const res=await fetch(`${LINE_API}${path}`,{method,headers:{Authorization:`Bearer ${at}`,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined})
  const text=await res.text()
  let d={};try{d=text?JSON.parse(text):{}}catch{}
  if(!res.ok){
    // 月の無料通数を使い切ると429になる
    const msg=res.status===429?'今月のLINE送信数の上限に達しています（LINE公式アカウントの料金プランを確認してください）':`LINE ${res.status} ${d.message||text}`
    const e=new Error(msg.slice(0,300));e.status=res.status;throw e
  }
  return d
}
async function verifyLineSignature(secret,raw,sig){
  if(!secret||!sig)return false
  let sigBytes;try{sigBytes=Uint8Array.from(atob(sig),c=>c.charCodeAt(0))}catch{return false}
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify'])
  return crypto.subtle.verify('HMAC',key,sigBytes,new TextEncoder().encode(raw))
}
// 返信（リプライ）はLINEの無料通数を使わない。文字列か、メッセージ（クイックリプライ付きなど）を渡す
async function lineReply(env,cfg,replyToken,msg){
  if(!replyToken)return
  try{await lineApi(env,cfg,'/v2/bot/message/reply',{replyToken,messages:[typeof msg==='string'?{type:'text',text:msg}:msg]})}catch(e){console.error('line reply failed',e)}
}
const toHalfWidthDigits=s=>String(s||'').replace(/[０-９]/g,c=>String.fromCharCode(c.charCodeAt(0)-0xFEE0))
// 担当マスタの人ごとのLINE {links:{担当のid:{userId,name,at}},codes:{担当のid:{code,exp}}}。お客さまの日程の回答を、担当の人だけに知らせる。
// 登録コードは8桁（アルバム作成の通知先に使う6桁と見分ける）。続けて書き換えても消えないように、R2に条件付きで書く
const PLANNER_LINE='settings/planner-line'
const PLANNER_CODE_TTL_MS=24*60*60*1000
async function readPlannerLine(env){
  const o=await env.HERO_IMAGES.get(PLANNER_LINE),d=o?JSON.parse(await o.text()):{}
  return{etag:o?.etag,d:{links:d.links||{},codes:Object.fromEntries(Object.entries(d.codes||{}).filter(([,c])=>c.exp>Date.now()))}}
}
// fn が false を返したら書かない
async function editPlannerLine(env,fn){
  for(let i=0;i<6;i++){
    const{etag,d}=await readPlannerLine(env)
    if(fn(d)===false)return d
    if(await env.HERO_IMAGES.put(PLANNER_LINE,JSON.stringify(d),{onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'}}))return d
    await new Promise(r=>setTimeout(r,60+Math.random()*200*(i+1)))
  }
  throw new Error('混み合っています。もう一度お試しください')
}
async function linkPlannerLine(env,cfg,ev,userId,code){
  if(!await countTry(env,userId,'planner-line'))return lineReply(env,cfg,ev.replyToken,'続けて送信されたため、しばらく受け付けできません。15分ほど待ってからお試しください。')
  let name=''
  try{name=(await lineApi(env,cfg,`/v2/bot/profile/${encodeURIComponent(userId)}`,null,'GET')).displayName||''}catch{}
  const planners=await getLinePlanners(env)
  let who=null
  await editPlannerLine(env,d=>{
    who=planners.find(p=>d.codes[p.id]?.code===code)||null
    if(!who)return false
    d.links[who.id]={userId,name,at:new Date().toISOString()};delete d.codes[who.id]
  })
  await lineReply(env,cfg,ev.replyToken,who?`${who.name}さんのLINEとして登録しました。担当のお客さまから日程の回答が届くと、このトークでお知らせします。`:'登録コードが違うか、有効期限が切れています。管理者にコードを確認してください。')
}
async function handleLineEvent(env,cfg,ev){
  const userId=ev.source?.type==='user'?ev.source.userId:null
  if(!userId)return  // グループ・複数人トークは対象外
  const recipients=await getLineRecipients(env)
  const registered=recipients.some(r=>r.userId===userId)
  const isPlanner=async()=>Object.values((await readPlannerLine(env)).d.links).some(l=>l.userId===userId)
  if(ev.type==='unfollow'){
    if(registered)await env.ALBUMS.put('line:recipients',JSON.stringify(recipients.filter(r=>r.userId!==userId)))
    await editPlannerLine(env,d=>{const ids=Object.keys(d.links).filter(id=>d.links[id].userId===userId);if(!ids.length)return false;ids.forEach(id=>delete d.links[id])})
    return
  }
  if(ev.type==='follow'){
    await lineReply(env,cfg,ev.replyToken,registered
      ?'通知の登録は済んでいます。前撮りのリクエストなどを、このトークでお知らせします。'
      :'スタッフ通知用のアカウントです。\n管理者から受け取った登録コード（数字）を、このトークに送ってください。')
    return
  }
  if(ev.type!=='message'||ev.message?.type!=='text')return
  const input=toHalfWidthDigits(ev.message.text).replace(/\s/g,'')
  if(/^\d{8}$/.test(input))return linkPlannerLine(env,cfg,ev,userId,input)
  if(registered){
    if(/^\d{6}$/.test(input))await lineReply(env,cfg,ev.replyToken,'このLINEはすでに通知先に登録されています。')
    return
  }
  if(!/^\d{6}$/.test(input))return await isPlanner()?undefined:lineReply(env,cfg,ev.replyToken,'通知を受け取るには、管理者から受け取った登録コード（数字）を送ってください。')
  const rc=await env.ALBUMS.get('line:regcode','json')
  if(!rc||rc.exp<Date.now())return lineReply(env,cfg,ev.replyToken,'有効な登録コードがありません。管理画面で登録コードを発行してから送ってください。')
  if(input!==rc.code){
    rc.tries=(rc.tries||0)+1
    if(rc.tries>=LINE_CODE_MAX_TRIES){
      await env.ALBUMS.delete('line:regcode')
      return lineReply(env,cfg,ev.replyToken,'登録コードが違います。続けて間違えたため、このコードは無効にしました。管理画面で発行し直してください。')
    }
    await env.ALBUMS.put('line:regcode',JSON.stringify(rc),{expirationTtl:Math.max(60,Math.ceil((rc.exp-Date.now())/1000))})
    return lineReply(env,cfg,ev.replyToken,'登録コードが違います。管理画面に表示されている6桁の数字を確認してください。')
  }
  if(recipients.length>=LINE_MAX_RECIPIENTS)return lineReply(env,cfg,ev.replyToken,`通知先は${LINE_MAX_RECIPIENTS}人までです。管理画面で不要な通知先を削除してから、もう一度送ってください。`)
  let name=''
  try{name=(await lineApi(env,cfg,`/v2/bot/profile/${encodeURIComponent(userId)}`,null,'GET')).displayName||''}catch{}
  recipients.push({userId,name,addedAt:new Date().toISOString()})
  await env.ALBUMS.put('line:recipients',JSON.stringify(recipients))
  await env.ALBUMS.delete('line:regcode')  // 登録コードは1回限り
  await lineReply(env,cfg,ev.replyToken,'通知先に登録しました。前撮りのリクエストなどを、このトークでお知らせします。')
}
async function handleLineWebhook(req,env){
  const cfg=await getLineConfig(env)
  const raw=await req.text()
  if(!lineConfigured(cfg)||!await verifyLineSignature(cfg.channelSecret,raw,req.headers.get('x-line-signature')))return errR('Bad signature',401)
  let body;try{body=JSON.parse(raw)}catch{return errR('Bad request',400)}
  for(const ev of Array.isArray(body.events)?body.events:[]){
    try{await handleLineEvent(env,cfg,ev)}catch(e){console.error('line event failed',e)}
  }
  return jsonR({ok:true})
}
// チャネルIDとシークレットを確かめて保存し、Webhook URLの登録と疎通確認まで行う。
// 空欄で送ると保存済みの値を使う（接続し直し）
const LINE_WEBHOOK_PATHS={staff:'/api/line/webhook',customer:'/api/line/customer/webhook'}
async function connectLineChannel(env,kind,body,origin){
  const prev=await getLineConfig(env,kind)
  const channelId=String(body.channelId||'').trim()||prev.channelId||''
  const channelSecret=String(body.channelSecret||'').trim()||prev.channelSecret||''
  if(!/^\d{6,15}$/.test(channelId))return errR('チャネルIDは数字だけです（LINE Developersの「チャネル基本設定」に表示されています）')
  if(!/^[A-Za-z0-9]{16,64}$/.test(channelSecret))return errR('チャネルシークレットの形式が正しくありません（英数字のみ）')
  // Webhookの送り先は1チャネルに1つなので、スタッフ用とお客様用に同じアカウントは使えない
  const other=await getLineConfig(env,kind==='staff'?'customer':'staff')
  if(other.channelId===channelId)return errR(kind==='staff'?'このチャネルはお客様用として接続済みです。スタッフ通知には別のアカウントを使ってください':'このチャネルはスタッフ通知用として接続済みです。お客様用には公式アカウントのチャネルを入れてください')
  const cfg={channelId,channelSecret}
  let bot
  try{bot=await lineApi(env,cfg,'/v2/bot/info',null,'GET')}
  catch(e){return errR(e.auth?e.message:`LINEに接続できませんでした：${e.message}`)}
  cfg.bot={basicId:bot.basicId||'',displayName:bot.displayName||'',pictureUrl:bot.pictureUrl||''}
  // 別のアカウントにつなぎ替えたら、前のアカウントの登録（LINEの利用者IDはアカウントごとに違う）は使えないので消す
  if(prev.channelId&&prev.channelId!==channelId){
    if(kind==='staff'){await env.ALBUMS.delete('line:recipients');await env.ALBUMS.delete('line:regcode');await env.HERO_IMAGES.delete(PLANNER_LINE)}
    else await deleteAllLineCustomers(env)
  }
  // Webhookの疎通確認でLINEがここへ署名付きで送ってくるので、先に保存しておく
  await env.ALBUMS.put(LINE_CONFIG_KEYS[kind],JSON.stringify(cfg))
  const endpoint=`${origin}${LINE_WEBHOOK_PATHS[kind]}`
  const webhook={url:endpoint,set:false,ok:false,reason:''}
  try{
    await lineApi(env,cfg,'/v2/bot/channel/webhook/endpoint',{endpoint},'PUT')
    webhook.set=true
    const t=await lineApi(env,cfg,'/v2/bot/channel/webhook/test',{endpoint})
    webhook.ok=!!t.success
    if(!t.success)webhook.reason=`${t.statusCode||''} ${t.reason||''} ${t.detail||''}`.trim().slice(0,200)
  }catch(e){webhook.reason=String(e.message||e).slice(0,200)}
  webhook.checkedAt=new Date().toISOString()
  cfg.webhook=webhook
  await env.ALBUMS.put(LINE_CONFIG_KEYS[kind],JSON.stringify(cfg))
  return jsonR({ok:true,bot:cfg.bot,webhook})
}
// ─── 通知のオンオフ ───────────────────────────────
// 内輪への自動の通知を、種別（kind）・手段（line / mail）・アカウントごとに止められるようにする。設定「通知のオンオフ」から変える。
// アルバムの自動作成のエラー（import）は管理画面、それ以外は受注カレンダーの設定に出す（notifyPage）
// 保存するのは、初期値から変えたものだけ {アカウント:{'schedule.line':false}}。アカウントは、担当のid・staff:LINEの利用者ID・none（担当未定）・group（受注カレンダーのLINEグループ）
// 通知の種別を足すときは、ここに足す。planner：担当プランナーの初期値、staff：スタッフ用LINEの通知先の初期値、group：LINEグループの初期値（なければ、その相手には送らない種別）
const NOTIFY='settings/notify',NOTIFY_KINDS={
  schedule:{name:'日程調整の回答（お客さま）',planner:true},
  tasks:{name:'お客さまのタスクの更新',planner:true},
  shoot:{name:'前撮りのリクエストの回答',planner:false,staff:true,note:'写真スタッフには、「おまかせ」の回答は送りません。'},
  import:{name:'アルバムの自動作成のエラー',staff:true},
  change:{name:'案件の日程変更',group:true},
  votes:{name:'業者の回答がそろったとき',group:true},
}
async function readNotify(env){const o=await env.HERO_IMAGES.get(NOTIFY);return{etag:o?.etag,d:o?JSON.parse(await o.text()):{}}}
const notifyTarget=acc=>acc==='group'?'group':acc.startsWith('staff:')?'staff':'planner'
// linked：その担当がLINEを登録しているか。していなければ、初期値ではメールで送る
function notifyOn(d,acc,kind,ch,linked){
  const own=d[acc]||{},line=own[`${kind}.line`]??NOTIFY_KINDS[kind][notifyTarget(acc)]??false
  return ch==='line'?line:own[`${kind}.mail`]??(line&&!linked)
}
// ── LINEを送る時間帯 ──
// customer：お客様あて、staff：担当・スタッフ用LINE・受注カレンダーのLINEグループあて。[始まり,終わり]（日本時間の時。終わりの時刻ちょうどからは送らない）。なければ、いつでも送る
// 時間帯の外に出た通知は R2 に預かり、時間帯に入ってから10分おきのCronで送る。メールと、お客様の操作へのその場の返信には使わない
const HOURS='settings/notify-hours/',LINE_HELD='line-held/',DELIVERY_HELD='delivery-held/'
const validHours=w=>Array.isArray(w)&&w.length===2&&w.every(Number.isInteger)&&w[0]>=0&&w[0]<w[1]&&w[1]<=24
async function readHours(env,who){const o=await env.HERO_IMAGES.get(HOURS+who),w=o?JSON.parse(await o.text()):null;return validHours(w)?w:null}
const inHours=(w,now=Date.now())=>{const h=new Date(now+9*3600e3).getUTCHours();return!w||h>=w[0]&&h<w[1]}
// 次に時間帯に入る時刻。いま時間帯の中なら null
function nextHours(w,now=Date.now()){
  if(inHours(w,now))return null
  const d=new Date(now+9*3600e3),late=d.getUTCHours()>=w[1]
  d.setUTCHours(w[0],0,0,0)
  return new Date(d.getTime()-9*3600e3+(late?86400e3:0)).toISOString()
}
const holdLine=(env,x)=>env.HERO_IMAGES.put(`${LINE_HELD}${String(Date.now()).padStart(15,'0')}-${genToken(8)}`,JSON.stringify(x))
// 預かっていた、担当・スタッフ・LINEグループあての通知を送る。オンオフは、送るときの設定に従う。送れなければ1日の間はやり直す
async function sendHeldLines(env){
  const held=await listKeys(env,LINE_HELD)
  if(!held.length||!inHours(await readHours(env,'staff')))return
  for(const o of held.slice(0,40)){
    let x
    try{
      const m=await env.HERO_IMAGES.get(o.key)
      if(!m)continue
      x=JSON.parse(await m.text())
      await env.HERO_IMAGES.delete(o.key)
      if(x.t==='planner')await notifyPlanner(env,x.kind,x.n)
      else if(x.t==='staff')await notifyLine(env,x.text,x.kind)
      else if(x.t==='group'&&notifyOn((await readNotify(env)).d,'group',x.kind,'line',true)&&!(await callCalendar(env,'group',{text:x.text}))?.value)throw new Error('calendar did not send')
    }catch(e){
      console.error('held line failed',e)
      if(!x)continue
      x.first=x.first||Date.now()
      if(Date.now()-x.first<86400e3)await env.HERO_IMAGES.put(o.key,JSON.stringify(x)).catch(err=>console.error('held line restore failed',err))
    }
  }
}
// 予約した送信ができなかったことを、送信用Gmail自身に知らせる
async function mailFailure(env,subject,body){
  const cfg=await getMailConfig(env)
  if(!mailConfigured(cfg))return
  await callMailScript(cfg,{action:'send',to:cfg.account,name:await mailSenderName(env,cfg),subject,body}).catch(e=>console.error('failure mail failed',e))
}
// 時間帯の外で「納品のお知らせ」を送ったときの、LINEの予約。お客様とアルバムごとに1つ {caseId,name,userIds,body}
const deliveryHeldKey=(token,caseId)=>`${DELIVERY_HELD}${token}/${caseId}`
async function heldDeliveries(env,token){
  const at=nextHours(await readHours(env,'customer'))
  return(await Promise.all((await listKeys(env,`${DELIVERY_HELD}${token}/`)).map(async o=>{const m=await env.HERO_IMAGES.get(o.key);if(!m)return null;const x=JSON.parse(await m.text());return{caseId:x.caseId,name:x.name,at:x.dead?null:at,error:x.error||'',dead:!!x.dead}}))).filter(Boolean)
}
async function sendHeldDeliveries(env){
  const held=await listKeys(env,DELIVERY_HELD)
  if(!held.length||!inHours(await readHours(env,'customer')))return
  const all=await casesWithCustomers(env)
  for(const o of held.slice(0,40)){
    let x
    try{
      const m=await env.HERO_IMAGES.get(o.key),token=o.key.slice(DELIVERY_HELD.length).split('/')[0]
      const cur=m?JSON.parse(await m.text()):null
      if(!cur||cur.dead)continue
      const album=await getAlbum(env,token),c=all.find(c=>c.id===cur.caseId)
      await env.HERO_IMAGES.delete(o.key)
      if(!album||!c)continue
      x=cur
      if(!isAlbumActive(album))throw new Error('アルバムが非公開か、公開期限が切れています')
      const to=c.customers.filter(r=>!r.blocked&&x.userIds.includes(r.userId))
      if(!to.length)throw new Error('お客さまのLINEの登録がなくなっているか、ブロックされています')
      const[res]=await sendDelivery(env,token,album,[{...c,customers:to}],{line:true,mail:false,texts:{line:{body:x.body}},toOf:new Map(),from:{},held:true})
      if(!res.line)throw new Error(res.errors.join('、')||'LINEに送れませんでした')
    }catch(e){
      console.error('held delivery failed',e)
      if(!x)continue
      x.first=x.first||Date.now();x.error=String(e.message||e).slice(0,200);x.dead=Date.now()-x.first>=86400e3
      await env.HERO_IMAGES.put(o.key,JSON.stringify(x),{onlyIf:{etagDoesNotMatch:'*'}}).catch(err=>console.error('held delivery restore failed',err))
      if(x.dead)await mailFailure(env,`【LINE未送信】${x.name}さまへの納品のお知らせ`,`予約していた納品のお知らせ（LINE）を送れませんでした。\n${x.name}さま\n理由：${x.error}\n\n管理画面のアルバムのカードの「お知らせ」から、もう一度お送りください。`)
    }
  }
}
async function saveHours(env,b){
  if(!['customer','staff'].includes(b.who)||b.range!==null&&!validHours(b.range))return'時間帯を確認してください'
  if(b.range)await env.HERO_IMAGES.put(HOURS+b.who,JSON.stringify(b.range));else await env.HERO_IMAGES.delete(HOURS+b.who)
  return null
}
async function notifyView(env){
  const[{d},planners,pl,cfg,recipients,mail]=await Promise.all([readNotify(env),getPlanners(env),readPlannerLine(env),getLineConfig(env),getLineRecipients(env),getMailConfig(env)])
  const ok=lineConfigured(cfg),linked=id=>ok&&!!pl.d.links[id]
  const people=[...planners.map(p=>({id:p.id,name:p.name,linked:linked(p.id),note:p.email?'':'メール未登録のため、メールは送信用Gmailに届きます'})),{id:'none',name:'担当が未定のとき',linked:false,mailOnly:true,note:'送信用Gmailに届きます'}]
  const row=(k,a)=>({...a,line:a.linked?notifyOn(d,a.id,k,'line',true):null,mail:a.noMail?null:notifyOn(d,a.id,k,'mail',a.linked)})
  const[customer,staff]=await Promise.all(['customer','staff'].map(w=>readHours(env,w)))
  return{mailReady:mailConfigured(mail),hours:{customer,staff},kinds:Object.entries(NOTIFY_KINDS).map(([id,k])=>({id,name:k.name,note:k.note||'',accounts:[
    ...('planner'in k?people:[]),
    ...('staff'in k&&ok?recipients.map(r=>({id:`staff:${r.userId}`,name:r.name||'（名前不明）',note:'スタッフ用のLINE',linked:true,noMail:true})):[]),
    ...('group'in k?[{id:'group',name:'受注カレンダーのLINEグループ',note:'',linked:true,noMail:true}]:[]),
  ].map(a=>row(id,a))}))}
}
// 設定の画面に出す分。calendar：受注カレンダーの設定か（でなければ、管理画面の設定）
async function notifyPage(env,calendar){const v=await notifyView(env);return{...v,kinds:v.kinds.filter(k=>(k.id!=='import')===calendar)}}
// calendar：どちらの設定の画面からか。その画面に出していない種別は変えさせない
async function saveNotify(env,b,calendar){
  const view=await(calendar===undefined?notifyView(env):notifyPage(env,calendar)),acc=String(b.account||''),kind=String(b.kind||''),ch=String(b.channel||''),a=view.kinds.find(k=>k.id===kind)?.accounts.find(x=>x.id===acc)
  if(!a||!['line','mail'].includes(ch)||typeof b.on!=='boolean'||a[ch]===null)return'設定できない項目です。画面を開き直してください'
  for(let i=0;i<6;i++){
    const{etag,d}=await readNotify(env),own=d[acc]={...d[acc]},k=`${kind}.${ch}`
    // 初期値と同じなら、保存せずに初期値に戻す（あとでLINEの登録が変わったときに、初期値が追随する）
    delete own[k];if(notifyOn(d,acc,kind,ch,a.linked)!==b.on)own[k]=b.on
    if(!Object.keys(own).length)delete d[acc]
    if(await env.HERO_IMAGES.put(NOTIFY,JSON.stringify(d),{onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'}}))return null
    await new Promise(r=>setTimeout(r,60+Math.random()*200*(i+1)))
  }
  return'混み合っています。もう一度お試しください'
}
// 登録済みのスタッフに送る（1人につき1通として無料通数を使う）。kind を渡すと、その種別をオンにしている人だけに送る
async function notifyLine(env,text,kind){
  const cfg=await getLineConfig(env)
  if(!lineConfigured(cfg))return{skipped:'LINEのチャネルが未設定です'}
  const all=(await getLineRecipients(env)).map(r=>r.userId)
  if(!all.length)return{skipped:'通知先が登録されていません'}
  const d=kind?(await readNotify(env)).d:null,to=kind?all.filter(id=>notifyOn(d,`staff:${id}`,kind,'line',true)):all
  if(!to.length)return{sent:0}
  if(kind&&!inHours(await readHours(env,'staff'))){await holdLine(env,{t:'staff',kind,text:String(text)});return{sent:0,held:true}}
  try{
    await lineApi(env,cfg,'/v2/bot/message/multicast',{to,messages:[{type:'text',text:String(text).slice(0,4900)}]})
    await env.ALBUMS.put('line:status',JSON.stringify({lastSentAt:new Date().toISOString(),lastError:null}))
    return{sent:to.length}
  }catch(e){
    const st=(await env.ALBUMS.get('line:status','json'))||{}
    await env.ALBUMS.put('line:status',JSON.stringify({...st,lastError:{at:new Date().toISOString(),error:String(e.message||e).slice(0,300)}}))
    throw e
  }
}
// 作成できたことは知らせず（管理画面の履歴で見られる）、エラーだけをスタッフに知らせる
async function notifyAutoImportErrors(env,errors){
  if(!errors.length||!lineConfigured(await getLineConfig(env)))return
  // 同じエラーは1日1回まで（10分おきに同じ通知が続かないように）
  const fresh=[]
  for(const e of errors){
    const key=`line:errsent:${(await sha256hex(`${e.name}\n${e.error}`)).slice(0,32)}`
    if(await env.ALBUMS.get(key))continue
    await env.ALBUMS.put(key,'1',{expirationTtl:86400})
    fresh.push(e)
  }
  if(fresh.length)await notifyLine(env,['⚠️ 自動アルバム作成でエラーがありました',...fresh.map(e=>`${e.name?`${e.name}：`:''}${e.error}`),'管理画面の「設定」で状況を確認してください。'].join('\n'),'import')
}

// ─── お客様へのLINE通知（既存の公式アカウント） ─────────────────
// お客様がリッチメニューの「お客さま情報の登録」を押すと、トーク上で挙式日・ご両家名・メールアドレスを伺い、
// 確認のうえ登録する（スタッフの承認は不要）。
// 納品のお知らせは自動では送らず、準備ができたアルバムのカードの「LINE通知」からスタッフが送る。
// 前撮りの撮影日はお客様に伺わず、スタッフが管理画面で登録に入れておく（送り先の候補選びに使う）。
// 登録の会話以外のメッセージには一切反応しない（スタッフのチャット対応をそのまま続けられるように）。
const LINEC_TRIGGER='お客さま情報の登録'
// 以前のボタンの文言も受け付ける（リッチメニューを変える前に押された場合のため）
const LINEC_TRIGGERS=[LINEC_TRIGGER,'フォトアルバム登録'].map(t=>t.replace(/\s/g,''))
const LINEC_EDIT='登録内容を変更する'
const LINEC_OK='この内容で登録する'
const LINEC_REDO='最初から入力し直す'
const LINEC_READY_MSG='データ納品の準備が完了したら、こちらのアカウントからお知らせいたします。'
const LINEC_CONV_TTL=60*60
const lineCustomerKey=userId=>`linec:cust:${userId}`
const jstToday=()=>new Date(Date.now()+9*3600e3).toISOString().slice(0,10)
function addYears(ymd,n){const[y,m,d]=ymd.split('-');return`${Number(y)+n}-${m}-${d}`}
function jpDateLabel(ymd){
  const m=String(ymd||'').match(/^(\d{4})-(\d{2})-(\d{2})/);if(!m)return''
  const w='日月火水木金土'[new Date(Date.UTC(+m[1],+m[2]-1,+m[3])).getUTCDay()]
  return`${+m[1]}年${+m[2]}月${+m[3]}日（${w}）`
}
// 手入力の日付（2027/5/3・2027年5月3日・2027-05-03 など、全角数字も可）を YYYY-MM-DD に
function parseTypedDate(s){
  const m=toHalfWidthDigits(s).replace(/\s/g,'').match(/^(\d{4})[\/\-.年](\d{1,2})[\/\-.月](\d{1,2})日?$/)
  return m?normalizeShootDate(`${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}`):null
}
// メールアドレス（全角で入力されても受け付ける）
function normalizeEmail(s){
  const v=String(s||'').normalize('NFKC').replace(/\s/g,'').replace(/。/g,'.').toLowerCase()
  return v.length<=254&&/^[a-z0-9._%+\-]+@[a-z0-9\-]+(\.[a-z0-9\-]+)+$/.test(v)?v:null
}
const quick=labels=>({items:labels.map(l=>({type:'action',action:{type:'message',label:l.slice(0,20),text:l}}))})
function weddingDatePrompt(prefix=''){
  const today=jstToday()
  return{type:'text',text:`${prefix}お客さまの挙式日をお知らせください。\n下の「挙式日を選ぶ」からお選びいただけます。`,
    quickReply:{items:[{type:'action',action:{type:'datetimepicker',label:'挙式日を選ぶ',data:'linec=wedding',mode:'date',initial:today,min:addYears(today,-2),max:addYears(today,3)}}]}}
}
// ご両家名（例：佐藤・鈴木）。例にならって付けられたかっこと、末尾の敬称は外す（文面で「さま」を付けるため）
function cleanFamilyNames(s){
  const t=String(s||'').replace(/\s+/g,' ').trim()
  return(t.replace(/^[（(]\s*(.+?)\s*[）)]$/,'$1').replace(/\s*(様|さま)$/,'')||t).slice(0,40)
}
const namePrompt=d=>`挙式日：${jpDateLabel(d)}\n\n続いて、ご両家名（◯◯・▲▲）をお知らせください。`
const emailPrompt=(prefix='')=>`${prefix}データ納品のご案内をお送りするメールアドレスをお知らせください。`
const confirmPrompt=c=>({type:'text',text:`以下の内容でよろしいですか？\n\n挙式日：${jpDateLabel(c.weddingDate)}\nご両家名：${c.name}さま\nメールアドレス：${c.email}`,quickReply:quick([LINEC_OK,LINEC_REDO])})
const listLineCustomers=env=>kvListAll(env,'linec:cust:')
// SNS掲載の同意。LINEの登録に sns:{v,when,terms,at,log:[{v,when,terms,at}]} として持つ
// （when：掲載タイミング。terms：答えたときに見せていた説明文の版。log：いつどう答えたかの記録）
const SNS_CHOICES={face:'顔出しで掲載OK',hide:'顔を隠して掲載OK',side:'横顔ならOK',back:'後ろ姿ならOK',ng:'掲載NG'}
const validSns=v=>typeof v==='string'&&Object.hasOwn(SNS_CHOICES,v)
const SNS_TIMINGS={mae:'前撮り後から全ての衣裳で掲載可',maeOnly:'当日着用しない衣裳に限り、前撮り後から掲載可',after:'結婚式後から掲載可'}
// お客様に見せる説明文（以前のGoogleフォームの同意書と同じ文章）。文章を変えるときは版（SNS_TERMS_VER）も変える
const SNS_TERMS_VER='2026-12-28'
const SNS_TERMS={title:'SNS掲載同意書',
  lead:'アルシオーネ・コート佐野では、結婚式をお考えのプレ花嫁様へ写真・動画を通して、先輩カップルの挙式事例を発信しております。\nSNSの掲載にご協力いただける場合は下記の項目にご入力をお願いいたします。',
  items:[['公開場所','アルシオーネ・コート佐野および当館関連企業（美容・フォトグラファー等）\nInstagram・Facebook・公式HP'],['公開する情報の種類','ウェディングに関する写真・動画'],['公開する情報の内容','ウェディングに関する全て']],
  note:'※フォームの送信をもって同意の署名に代えさせていただきます\n※ご回答の記録は、お客さま情報の削除後も期限なく保管いたします'}
// 送られてきた回答を {v,when} にそろえる。だめなら {error}
function readSns(body){
  if(!validSns(body.sns))return{error:'SNS掲載のご希望をお選びください。'}
  if(body.sns==='ng')return{v:'ng',when:[]}
  const when=Object.keys(SNS_TIMINGS).filter(k=>Array.isArray(body.snsWhen)&&body.snsWhen.includes(k))
  return when.length?{v:body.sns,when}:{error:'掲載タイミングをお選びください。選択肢が表示されていない場合は、画面を閉じてもう一度開いてください。'}
}
// 顧客マスタで手動入力した回答は、マスタに sns:{…, by:入力した人} として持つ（v が '' なら取り消し）
const SNS_UNDONE='手動入力を取り消し'
// 以前のGoogleフォームから取り込んだ回答の by（at はフォームで回答した日時）
const FORM_BY='以前のフォーム'
// お客様ひと組の、いまの回答。手動入力とお客様ご自身のLINEの回答のうち、新しいほうを使う
const manualSns=(c,customers)=>validSns(c.sns?.v)&&customers.every(r=>!validSns(r.sns?.v)||r.sns.at<c.sns.at)?c.sns:null
const caseSns=(c,customers)=>{const m=manualSns(c,customers);return m?[{...snsView({name:'',sns:m}),by:m.by}]:customers.map(snsView)}
const caseConsent=c=>({userId:`case-${c.id}`,name:c.families,weddingDate:c.weddingDate,sns:c.sns})
const sameSns=(a,b)=>!!a&&a.v===b.v&&(a.when||[]).join()===b.when.join()&&a.terms===b.terms
function withSns(prev,{v,when}){
  const cur={v,when,terms:SNS_TERMS_VER,at:new Date().toISOString()}
  return sameSns(prev,cur)?prev:{...cur,log:[...(prev?.log||[]),cur].slice(-100)}
}
const snsNeedsTiming=s=>validSns(s?.v)&&s.v!=='ng'&&!s.when?.length
const snsTiming=s=>!validSns(s?.v)||s.v==='ng'?'':snsNeedsTiming(s)?'掲載タイミングは未回答':s.when.map(k=>SNS_TIMINGS[k]).filter(Boolean).join('／')
const snsText=s=>[SNS_CHOICES[s?.v],snsTiming(s)].filter(Boolean).join('・')
// 1人分の表示用の内容。掲載の範囲と、掲載タイミングをまとめて label に入れる
const snsView=r=>({name:r.displayName||r.name,answer:validSns(r.sns?.v)?r.sns.v:null,label:snsText(r.sns),at:r.sns?.at||null})
const formCustomer=r=>({weddingDate:r.weddingDate,name:r.name,email:r.email||'',sns:r.sns?.v||'',snsWhen:r.sns?.when||[],snsAsk:!r.sns||snsNeedsTiming(r.sns)})
// 同意の記録は、お客様の情報（挙式から3年で消える）とは別に、期限なく残す。一覧はメタデータだけで作る
const CONSENT='consent:'
async function saveConsent(env,r){
  if(!validSns(r.sns?.v)&&!r.sns?.by)return
  const key=CONSENT+r.userId,old=await env.ALBUMS.get(key,'json')
  const sns=old&&old.sns.at>r.sns.at?old.sns:r.sns,name=String(r.name||'').slice(0,40),displayName=String(r.displayName||'').slice(0,30)
  await withRetry(()=>env.ALBUMS.put(key,JSON.stringify({userId:r.userId,name,displayName,weddingDate:r.weddingDate,sns}),{metadata:consentRow({name,displayName,weddingDate:r.weddingDate,sns})}))
}
const consentRow=r=>({name:r.name,displayName:r.displayName||'',weddingDate:r.weddingDate,v:r.sns.v,when:r.sns.when||[],at:r.sns.at,n:r.sns.log?.length||1,...(r.sns.by?{by:r.sns.by}:{})})
// 記録の一覧 [LINEの利用者ID（手動入力は case-マスタのID）, {name, displayName, weddingDate, v, when, at, n}]
async function consentRows(env){
  const rows=new Map();let cursor
  // まだ記録に移していない、記録の仕組みができる前の回答も出す
  for(const r of await listLineCustomers(env))if(validSns(r.sns?.v))rows.set(r.userId,consentRow(r))
  do{const l=await env.ALBUMS.list({prefix:CONSENT,cursor});for(const k of l.keys)if(k.metadata)rows.set(k.name.slice(CONSENT.length),k.metadata);cursor=l.list_complete?null:l.cursor}while(cursor)
  return[...rows]
}
const listConsents=async env=>(await consentRows(env)).map(([id,r])=>({id,name:r.name,displayName:r.displayName,weddingDate:r.weddingDate,label:snsText(r)||SNS_UNDONE,at:r.at,n:r.n,by:r.by})).sort((a,b)=>String(b.weddingDate).localeCompare(String(a.weddingDate)))
// 記録を、以前のフォームの回答スプレッドシートにも書き出す（書き込むのは受注カレンダーのGAS）。
// シートの行の目印には、LINEの利用者IDそのものではなくハッシュを使う。結果は status に残し、案件一覧・登録ページに出す
const CONSENT_SHEET='consents:sheet'
async function pushConsents(env,rows){
  const st=(await env.ALBUMS.get(CONSENT_SHEET,'json'))||{}
  let next
  try{
    // 以前のフォームから取り込んだ回答は、同じスプレッドシートの元のタブにあるので書き出さない
    const list=await Promise.all(rows.filter(([,r])=>r.by!==FORM_BY).map(async([id,r])=>({id:(await sha256hex(id)).slice(0,16),at:r.at,name:r.name,line:r.by?`（手動入力：${r.by}）`:r.displayName||'',date:r.weddingDate,
      answer:SNS_CHOICES[r.v]||SNS_UNDONE,timing:!r.v||r.v==='ng'?'':(r.when||[]).map(k=>SNS_TIMINGS[k]).filter(Boolean).join('、')||'未回答'})))
    const d=await callCalendar(env,'consents',{list})
    if(!d?.value)throw new Error(d?'受注カレンダーがスプレッドシートに書き込めませんでした':'受注カレンダーとつながっていません')
    next={at:new Date().toISOString(),url:d.value.url,error:null}
  }catch(e){console.error('consent sheet failed',e);next={...st,error:String(e.message||e).slice(0,200)}}
  await env.ALBUMS.put(CONSENT_SHEET,JSON.stringify(next))
  return next
}
async function deleteAllLineCustomers(env){
  for(const r of await listLineCustomers(env))await saveConsent(env,r)
  for(const k of await listKvKeys(env,'linec:'))if(k.name!=='linec:config')await env.ALBUMS.delete(k.name)
  // お客様の登録から作っただけのマスタも一緒に消す（プランナーの登録と、確認・お知らせ済みのものは残す）
  for(const c of await listCases(env))if(c.source==='line'&&!c.confirmed&&!(c.notified||[]).length)await deleteCase(env,c.id)
}
async function handleCustomerEvent(env,cfg,ev){
  const userId=ev.source?.type==='user'?ev.source.userId:null
  if(!userId)return
  const key=lineCustomerKey(userId),convKey=`linec:conv:${userId}`
  const saveConv=c=>env.ALBUMS.put(convKey,JSON.stringify(c),{expirationTtl:LINEC_CONV_TTL})
  if(ev.type==='unfollow'||ev.type==='follow'){
    // ブロック中は送れないので目印を付ける（あいさつは公式アカウント側の設定に任せる）
    const rec=await env.ALBUMS.get(key,'json')
    if(rec&&rec.blocked!==(ev.type==='unfollow')){rec.blocked=ev.type==='unfollow';await env.ALBUMS.put(key,JSON.stringify(rec))}
    if(ev.type==='unfollow')await env.ALBUMS.delete(convKey)
    return
  }
  if(ev.type==='postback'&&ev.postback?.data==='linec=wedding'){
    const d=normalizeShootDate(ev.postback.params?.date)
    if(!d)return lineReply(env,cfg,ev.replyToken,weddingDatePrompt())
    await saveConv({step:'name',weddingDate:d})
    return lineReply(env,cfg,ev.replyToken,namePrompt(d))
  }
  const shoot=ev.type==='postback'&&String(ev.postback?.data||'').match(/^shoot=(\w+)$/)
  if(shoot)return handleShootPostback(env,cfg,ev,userId,shoot[1])
  if(ev.type!=='message')return
  if(['image','video','file'].includes(ev.message?.type))await noteShootPhoto(env,userId).catch(e=>console.error('shoot photo note failed',e))
  const text=ev.message?.type==='text'?String(ev.message.text||'').trim():null
  const compact=text===null?null:text.replace(/\s/g,'')
  if(LINEC_TRIGGERS.includes(compact)){
    const rec=await env.ALBUMS.get(key,'json')
    if(rec)return lineReply(env,cfg,ev.replyToken,{type:'text',
      text:`ご登録いただいております。\n\n挙式日：${jpDateLabel(rec.weddingDate)}\nご両家名：${rec.name}さま${rec.email?`\nメールアドレス：${rec.email}`:''}\n\n${LINEC_READY_MSG}\n内容を変更される場合は「${LINEC_EDIT}」を押してください。`,
      quickReply:quick([LINEC_EDIT])})
    await saveConv({step:'date'})
    return lineReply(env,cfg,ev.replyToken,weddingDatePrompt())
  }
  if(compact===LINEC_EDIT.replace(/\s/g,'')&&await env.ALBUMS.get(key)){
    await saveConv({step:'date'})
    return lineReply(env,cfg,ev.replyToken,weddingDatePrompt())
  }
  const conv=await env.ALBUMS.get(convKey,'json')
  if(!conv)return  // 登録の会話中でなければ反応しない
  if(text!==null&&/^(キャンセル|やめる|中止)$/.test(text)){
    await env.ALBUMS.delete(convKey)
    return lineReply(env,cfg,ev.replyToken,`登録を中止しました。\nあらためて登録される場合は、メニューの「${LINEC_TRIGGER}」を押してください。`)
  }
  if(conv.step==='date'){
    const d=text&&parseTypedDate(text)
    if(!d)return lineReply(env,cfg,ev.replyToken,weddingDatePrompt('日付を読み取れませんでした。\n'))
    await saveConv({step:'name',weddingDate:d})
    return lineReply(env,cfg,ev.replyToken,namePrompt(d))
  }
  if(conv.step==='name'){
    if(!text)return lineReply(env,cfg,ev.replyToken,'ご両家名を文字でお知らせください。')
    await saveConv({...conv,step:'email',name:cleanFamilyNames(text)})
    return lineReply(env,cfg,ev.replyToken,emailPrompt())
  }
  if(conv.step==='email'){
    const email=normalizeEmail(text)
    if(!email)return lineReply(env,cfg,ev.replyToken,emailPrompt('メールアドレスを読み取れませんでした。お手数ですが、もう一度お送りください。\n'))
    const next={...conv,step:'confirm',email}
    await saveConv(next)
    return lineReply(env,cfg,ev.replyToken,confirmPrompt(next))
  }
  if(conv.step!=='confirm')return
  if(compact===LINEC_REDO.replace(/\s/g,'')){
    await saveConv({step:'date'})
    return lineReply(env,cfg,ev.replyToken,weddingDatePrompt())
  }
  if(compact!==LINEC_OK.replace(/\s/g,''))return lineReply(env,cfg,ev.replyToken,confirmPrompt(conv))
  let displayName=''
  try{displayName=(await lineApi(env,cfg,`/v2/bot/profile/${encodeURIComponent(userId)}`,null,'GET')).displayName||''}catch{}
  await saveLineCustomer(env,userId,displayName,conv)
  await lineReply(env,cfg,ev.replyToken,`ご登録ありがとうございます。\n${LINEC_READY_MSG}`)
}
// 登録・変更を保存する（トークと入力フォームで共通）
async function saveLineCustomer(env,userId,displayName,{name,weddingDate,email,sns}){
  const key=lineCustomerKey(userId)
  const prev=await env.ALBUMS.get(key,'json')
  const now=new Date().toISOString()
  // 変更のときは、スタッフが入れた前撮り日・番号・メモとお知らせの記録を引き継ぐ
  const rec={...(prev||{}),userId,displayName:displayName||prev?.displayName||'',name,weddingDate,email,
    createdAt:prev?.createdAt||now,updatedAt:now,blocked:false}
  if(sns)rec.sns=withSns(prev?.sns,sns)
  delete rec.status;delete rec.approvedAt
  delete rec.linkOk
  try{await linkCustomerToCase(env,rec)}catch(e){console.error('case link failed',e)}
  await saveConsent(env,rec)
  await env.ALBUMS.put(key,JSON.stringify(rec))
  await env.ALBUMS.delete(`linec:conv:${userId}`)
  return rec
}
// ─── LINE内の入力フォーム（LIFF） ───
// トークに発言を残さずに登録できるよう、リッチメニューから line-form.html をLINEの中で開いてもらう。
// 本人かどうかは、LINEが発行するIDトークンをLINEに問い合わせて確かめる（送られてきた利用者IDは信用しない）。
const getLiffId=async env=>(await env.ALBUMS.get('linec:liff'))||null
async function handleLineForm(req,env,path,ctx){
  const cfg=await getLineConfig(env,'customer'),liffId=await getLiffId(env)
  if(!lineConfigured(cfg)||!liffId)return errR('ただいまこのページはご利用いただけません。',404)
  if(path==='/api/line/form'&&req.method==='GET')return jsonR({liffId,snsChoices:SNS_CHOICES,snsTimings:SNS_TIMINGS,snsTerms:SNS_TERMS})
  if(req.method!=='POST')return errR('Not found',404)
  const body=await req.json().catch(()=>({}))
  // LIFF IDの「-」より前がLINEログインのチャネルID
  const vr=await fetch(`${LINE_API}/oauth2/v2.1/verify`,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({id_token:String(body.idToken||''),client_id:liffId.split('-')[0]}).toString()})
  const who=await vr.json().catch(()=>({}))
  if(!vr.ok||!/^U[0-9A-Za-z]+$/.test(who.sub||''))return jsonR({error:'確認の有効期限が切れました。お手数ですが、画面を閉じてもう一度開いてください。',code:'login'},401)
  const userId=who.sub
  if(path==='/api/line/form/me'){
    const rec=await env.ALBUMS.get(lineCustomerKey(userId),'json')
    return jsonR({registered:rec?formCustomer(rec):null})
  }
  // 登録済みの方が、SNS掲載だけを答える・変える
  if(path==='/api/line/form/sns'){
    const ans=readSns(body)
    if(ans.error)return errR(ans.error)
    const rec=await env.ALBUMS.get(lineCustomerKey(userId),'json')
    if(!rec)return errR('先にお客さま情報をご登録ください。',409)
    const sns=withSns(rec.sns,ans)
    if(sns!==rec.sns){
      await saveConsent(env,{...rec,sns})
      await env.ALBUMS.put(lineCustomerKey(userId),JSON.stringify({...rec,sns,updatedAt:sns.at}))
      ctx.waitUntil(pushConsents(env,[[userId,consentRow({...rec,sns})]]))
    }
    return jsonR({ok:true,registered:formCustomer({...rec,sns})})
  }
  const weddingDate=normalizeShootDate(body.weddingDate),name=cleanFamilyNames(body.name),email=normalizeEmail(body.email)
  const today=jstToday()
  if(!weddingDate||weddingDate<addYears(today,-2)||weddingDate>addYears(today,3))return errR('挙式日をご確認ください。')
  if(!name)return errR('ご両家名をご入力ください。')
  if(!email)return errR('メールアドレスをご確認ください。')
  const ans=body.sns===undefined?null:readSns(body)
  if(ans?.error)return errR(ans.error)
  // 友だちでない方（ブロック中を含む）にはお知らせを送れないので、先に友だち追加をお願いする
  let displayName=who.name||''
  try{displayName=(await lineApi(env,cfg,`/v2/bot/profile/${encodeURIComponent(userId)}`,null,'GET')).displayName||displayName}
  catch(e){
    if(e.status===404){
      const id=cfg.bot?.basicId
      return jsonR({error:'お知らせをお送りするため、先に公式アカウントを友だち追加してください。追加後に、もう一度「登録する」を押してください。',code:'friend',addUrl:id?`https://line.me/R/ti/p/${encodeURIComponent(id)}`:null},409)
    }
    console.error('line profile failed',e)
  }
  const saved=await saveLineCustomer(env,userId,displayName,{name,weddingDate,email,sns:ans})
  if(validSns(saved.sns?.v))ctx.waitUntil(pushConsents(env,[[userId,consentRow(saved)]]))
  return jsonR({ok:true,message:LINEC_READY_MSG,registered:formCustomer({weddingDate,name,email,sns:ans})})
}
async function handleLineCustomerWebhook(req,env){
  const cfg=await getLineConfig(env,'customer')
  const raw=await req.text()
  if(!lineConfigured(cfg)||!await verifyLineSignature(cfg.channelSecret,raw,req.headers.get('x-line-signature')))return errR('Bad signature',401)
  let body;try{body=JSON.parse(raw)}catch{return errR('Bad request',400)}
  for(const ev of Array.isArray(body.events)?body.events:[]){
    try{await handleCustomerEvent(env,cfg,ev)}catch(e){console.error('line customer event failed',e)}
  }
  return jsonR({ok:true})
}

// ─── お客様マスタ（case:<id>） ─────────────────────────
// TMR受注カレンダーの予約か、お客様登録ページ（customers.html）での登録がマスタになり、あとからお客様のLINE登録
// （linec:cust:…の caseId）と前撮りなどの予約（tmr）が紐づく。どちらもなければ、お客様のLINE登録がマスタになる。
//   source    : 'tmr'（カレンダーの予約から作成）/ 'planner'（登録ページで登録）/ 'line'（お客様の登録から作成）
//   tmr       : 紐づいている予約（最後に読んだ内容ごと）。次に読んだときに同じ内容なら、そのまま紐づけておく
//   confirmed : スタッフかプランナーが内容を確かめた。true のマスタは、お客様が登録を変えても書き換えない
//   planner   : 手で選んだ担当。空ならカレンダーの担当を使う
//   weddingTime: 挙式時間（HH:MM。未定なら null）
//   weddingStyle・venue: 挙式スタイルと会場（選択肢から。未選択なら null。「なし」は、なしと決まっている）
//   maedoriDate: 手で入れた前撮り日。空ならカレンダーの「前撮り」の日付を使う
//   adminMemo と顧客管理番号は管理者だけに見える
const CASE_CATEGORY_CODE='ac'  // この記号の区分の閲覧者（＝会場のプランナー）だけがお客様登録を使える
const caseKey=id=>`case:${id}`
// KVは、書いた内容がほかの場所（カレンダーのGASなど）から見えるまで1分ほどかかることがある。登録してすぐ表示できるように、
// 書いた直後の内容をR2（すぐに見える）にも置き、読むときはそちらを優先する。古くなったものは10分おきのCronで消す
const RECENT_CASE='recent-case/',RECENT_CASE_MS=5*60e3
const isRecent=o=>!!o&&Date.now()-new Date(o.uploaded).getTime()<RECENT_CASE_MS
// 同じお客様を1秒以内に続けて書くと断られることがあるので、少し待って書き直す
async function withRetry(fn){
  for(let i=0;;i++)try{return await fn()}catch(e){if(i>=2)throw e;await new Promise(r=>setTimeout(r,1100))}
}
// 先にR2へ書く（KVだけ新しくなると、R2の古い内容が優先されてしまうため）。KVに書けなかったら、R2の分も取り消す
async function writeCase(env,id,c){
  await withRetry(()=>env.HERO_IMAGES.put(RECENT_CASE+id,JSON.stringify(c)))
  try{await withRetry(()=>c?env.ALBUMS.put(caseKey(id),JSON.stringify(c)):env.ALBUMS.delete(caseKey(id)))}
  catch(e){await env.HERO_IMAGES.delete(RECENT_CASE+id).catch(()=>{});throw e}
}
const putCase=(env,c)=>writeCase(env,c.id,c)
const deleteCase=(env,id)=>writeCase(env,id,null)
async function getCase(env,id){
  const o=await env.HERO_IMAGES.get(RECENT_CASE+id).catch(e=>{console.error('recent case read failed',e);return null})
  if(isRecent(o))return JSON.parse(await o.text())
  o?.body?.cancel?.().catch(()=>{})  // 古い控えは読まずに閉じる
  return env.ALBUMS.get(caseKey(id),'json')
}
async function listRecentObjects(env){
  const objs=[];let cursor
  do{const l=await env.HERO_IMAGES.list({prefix:RECENT_CASE,cursor});objs.push(...l.objects);cursor=l.truncated?l.cursor:null}while(cursor)
  return objs
}
async function sweepRecentCases(env){
  const old=(await listRecentObjects(env)).filter(o=>!isRecent(o)).map(o=>o.key)
  for(let i=0;i<old.length;i+=1000)await env.HERO_IMAGES.delete(old.slice(i,i+1000))
}
// 削除したお客様の控え（LINE登録も一緒に）。間違えて消しても、管理者が30日以内なら元に戻せる。古くなったものはCronで消す
const DELETED_CASE='deleted-case/',DELETED_CASE_MS=30*86400e3
const isRestorable=o=>Date.now()-new Date(o.uploaded).getTime()<DELETED_CASE_MS
async function listDeletedObjects(env){
  const objs=[];let cursor
  do{const l=await env.HERO_IMAGES.list({prefix:DELETED_CASE,cursor});objs.push(...l.objects);cursor=l.truncated?l.cursor:null}while(cursor)
  return objs
}
async function listDeletedCases(env){
  const list=await Promise.all((await listDeletedObjects(env)).filter(isRestorable).map(async o=>{const b=await env.HERO_IMAGES.get(o.key);return b&&JSON.parse(await b.text())}))
  return list.filter(Boolean).sort((a,b)=>b.at.localeCompare(a.at))
}
async function sweepDeletedCases(env){
  const gone=(await listDeletedObjects(env)).filter(o=>!isRestorable(o)),old=gone.map(o=>o.key)
  // 元に戻せる期間が過ぎたら、タスクも消す
  for(const o of gone){const b=await env.HERO_IMAGES.get(o.key);if(b){const{case:c}=JSON.parse(await b.text());await deleteTasks(env,[c.id,...lineage(c)])}}
  for(let i=0;i<old.length;i+=1000)await env.HERO_IMAGES.delete(old.slice(i,i+1000))
}
async function updateIgnoredBookings(env,fn){
  const old=(await env.ALBUMS.get('tmr:ignore','json'))||[],next=fn(old)
  if(JSON.stringify(next)!==JSON.stringify(old))await env.ALBUMS.put('tmr:ignore',JSON.stringify(next))
}
// お客様を削除する（管理者とプランナー）。by：削除した人の表示名
async function removeCase(env,c,by){
  const customers=(await listLineCustomers(env)).filter(r=>r.caseId===c.id)
  await withRetry(()=>env.HERO_IMAGES.put(DELETED_CASE+c.id,JSON.stringify({case:c,customers,by,at:new Date().toISOString()})))
  // 消したお客様が、カレンダーの予約からまた作られないようにする
  await updateIgnoredBookings(env,l=>[...new Set([...l,...(c.tmr||[]).map(bookingKey)])].slice(-500))
  for(const r of customers){await saveConsent(env,r);await env.ALBUMS.delete(lineCustomerKey(r.userId))}
  await deleteCase(env,c.id)
}
// 削除したお客様を元に戻す。問題があればエラーの応答を返す
async function restoreCase(env,id){
  const o=await env.HERO_IMAGES.get(DELETED_CASE+id)
  if(!o||!isRestorable(o))return errR('元に戻せる期間（30日）を過ぎたか、すでに元に戻しています',404)
  const{case:c,customers}=JSON.parse(await o.text()),cases=await listCases(env)
  if(cases.some(x=>x.id===c.id||x.weddingDate===c.weddingDate&&sameFamilies(x.families,c.families,true)))return errR('同じ挙式日・ご両家名のお客さまが、すでに登録されています',409)
  // 消している間に、ほかのお客様に紐づいた予約と、登録し直されたLINE登録は、今のほうを残す
  const taken=new Set(cases.flatMap(x=>(x.tmr||[]).map(b=>b.id)))
  await putCase(env,{...c,tmr:(c.tmr||[]).filter(b=>!taken.has(b.id)),updatedAt:new Date().toISOString()})
  // （消した直後は、KVから古い内容が読めることがある。このお客様のままなら書き直す）
  const now=new Map((await listLineCustomers(env)).map(r=>[r.userId,r.caseId]))
  for(const r of customers)if((now.get(r.userId)||c.id)===c.id)await env.ALBUMS.put(lineCustomerKey(r.userId),JSON.stringify(r))
  const keys=(c.tmr||[]).map(bookingKey)
  await updateIgnoredBookings(env,l=>l.filter(k=>!keys.includes(k)))
  await env.HERO_IMAGES.delete(DELETED_CASE+id)
  return null
}
async function kvListAll(env,prefix){
  const keys=[];let cursor
  do{const l=await env.ALBUMS.list({prefix,cursor});keys.push(...l.keys.map(k=>k.name));cursor=l.list_complete?null:l.cursor}while(cursor)
  return(await Promise.all(keys.map(k=>env.ALBUMS.get(k,'json')))).filter(Boolean)
}
async function listCases(env){
  // 中身は、取り出したその場で読む（読まずにためると、同時に開ける数の上限で切られる）。読めなかった分はKVの内容を使う
  const recent=(async()=>new Map((await Promise.all((await listRecentObjects(env)).filter(isRecent).map(async o=>{
    try{const b=await env.HERO_IMAGES.get(o.key);return b&&[o.key.slice(RECENT_CASE.length),JSON.parse(await b.text())]}
    catch(e){console.error('recent case read failed',e);return null}
  }))).filter(Boolean)))().catch(e=>{console.error('recent cases list failed',e);return new Map()})
  const cases=await kvListAll(env,'case:'),newer=await recent
  if(!newer.size)return cases
  return[...cases.filter(c=>!newer.has(c.id)),...[...newer.values()].filter(Boolean)].sort((a,b)=>a.id<b.id?-1:1)
}
const casePlanner=c=>c.planner||(c.tmr||[]).find(b=>b.planner)?.planner||''
const caseMaedoriDates=c=>c.maedoriDate?[c.maedoriDate]:(c.tmr||[]).filter(b=>b.kind==='前撮り'&&b.date).map(b=>b.date)

// ── ご両家名の照合 ──
// 例：アルバム「261208_佐藤様」「270503_久保・秋元さま」と、登録「佐藤・鈴木」「秋元・久保」は一致。
const HONORIFIC_RE=/(様|さま|サマ|殿|ご両家|両家|家)$/
// 照合のときだけ、よくある異体字をそろえる（濵野と浜野、髙橋と高橋など）
const KANJI_VARIANTS={濵:'浜',濱:'浜',髙:'高',﨑:'崎',嵜:'崎',邊:'辺',邉:'辺',齋:'斉',齊:'斉',斎:'斉',櫻:'桜',澤:'沢',廣:'広',國:'国',嶋:'島',嶌:'島',眞:'真',惠:'恵',瀨:'瀬',德:'徳',舘:'館',栁:'柳',槗:'橋',渕:'淵',𠮷:'吉'}
const splitSurnames=s=>s.split(/[・･,、&＆\/_\s]+/).map(p=>p.replace(HONORIFIC_RE,'')).filter(Boolean)
  .map(p=>Array.from(p).map(ch=>KANJI_VARIANTS[ch]||ch).join(''))
function albumNameSurnames(albumName){
  const core=String(albumName||'').normalize('NFKC').replace(/^\d{6}[_＿]/,'').replace(/^\d[a-z]{1,4}-\d+[_＿]/i,'')
  // 「佐藤様 前撮り」のように敬称の後ろに付く言葉と、撮影の種類を表す言葉は姓として数えない
  const names=core.match(/^.*(?:様|さま|サマ|殿|両家|家)/)?.[0]||core
  return splitSurnames(names).map(p=>p.replace(/^[A-Za-z]{1,4}(?=[^A-Za-z])/,'')).filter(p=>p&&!/^(前撮り?|後撮り?|挙式|結婚式|披露宴|当日|和装|洋装|スナップ|フォト|ポーズ|データ)$/.test(p))
}
const familySurnames=s=>splitSurnames(String(s||'').normalize('NFKC').trim())
// 姓だけ・姓名続き（佐藤花子）のどちらでも比べられるように、2文字以上長い場合だけ前方一致も認める
// （「久保」と「久保田」のように1文字違いの別の姓は一致としない）
const sameSurname=(a,b)=>a===b||(a.length>=2&&b.length>=a.length+2&&b.startsWith(a))||(b.length>=2&&a.length>=b.length+2&&a.startsWith(b))
// 一致した姓の数（1対1で数える。「佐藤・佐藤」と「佐藤・鈴木」は1つ）
function surnameMatches(x,y){
  const rest=[...y];let n=0
  for(const same of[(p,q)=>p===q,sameSurname])x=x.filter(p=>{const i=rest.findIndex(q=>same(p,q));if(i<0)return true;rest.splice(i,1);n++;return false})
  return n
}
// 自動で紐づけてよいか：両家の姓が2つとも一致する場合に限る。
// 姓1つだけの一致（「佐藤」どうし、「佐藤」と「佐藤・鈴木」）は、同じ日の別のお客様かもしれないので、人が見てまとめる。
// single＝true（スタッフが入力するカレンダーとの照合）のときだけ、どちらも姓が1つの完全一致を認める
function sameFamilies(a,b,single){
  const x=familySurnames(a),y=familySurnames(b)
  return surnameMatches(x,y)>=2||!!(single&&x.length===1&&y.length===1&&x[0]===y[0])
}
// 明らかに食い違っていないか（紐づいた後の確認用。「佐藤」と「佐藤・鈴木」は食い違いとしない）
function familiesCompatible(a,b){
  const x=familySurnames(a),y=familySurnames(b)
  return surnameMatches(x,y)>=Math.max(1,Math.min(2,x.length,y.length))
}
// スタッフが「この紐づけで正しい」と確認したときの内容。どちらかが後で変わったら、確認はなかったことになる
const linkSignature=(r,c)=>[c.id,c.weddingDate,c.families,r.weddingDate,r.name].join('|')
// お客様が入力した内容が、紐づいているマスタと食い違っているか（スタッフが確認済みなら false）
const customerMismatch=(r,c)=>r.linkOk!==linkSignature(r,c)&&(r.weddingDate!==c.weddingDate||!familiesCompatible(r.name,c.families))
// 同じ挙式日で、ご両家名が一致するマスタを1件だけ選ぶ（2件以上なら選ばない）
function findMatchingCase(cases,weddingDate,families,exceptId,single){
  const hit=cases.filter(c=>c.id!==exceptId&&c.weddingDate===weddingDate&&sameFamilies(c.families,families,single))
  return hit.length===1?hit[0]:null
}
// お客様の登録から作るマスタのIDは利用者IDから決める（同時に処理されても2件にならないように）
const lineCaseId=async userId=>`l${(await sha256hex(`case:${userId}`)).slice(0,14)}`
// お客様の登録（rec）をマスタに紐づけて rec.caseId を決める。一致するマスタがなければ、この登録からマスタを作る
async function linkCustomerToCase(env,rec){
  const cases=await listCases(env)
  const cur=rec.caseId?cases.find(c=>c.id===rec.caseId)||await getCase(env,rec.caseId):null
  const hit=findMatchingCase(cases,rec.weddingDate,rec.name,cur?.id)
  const now=new Date().toISOString()
  const similar=id=>cases.some(x=>x.id!==id&&x.weddingDate===rec.weddingDate)
  const create=async(id,extra={})=>{
    const c={id,source:'line',confirmed:false,planner:'',tmr:[],notified:[],memo:'',adminMemo:'',createdAt:rec.createdAt||now,...extra,weddingDate:rec.weddingDate,families:rec.name,updatedAt:now}
    await putCase(env,c)
    rec.caseId=id
    return{case:c,linked:false,similar:similar(id)}
  }
  if(cur){
    // この登録だけから作ったマスタなら、お客様の変更に合わせて書き換える（一致するマスタがあれば、そちらへまとめる）
    const own=cur.source==='line'&&!cur.confirmed&&!(await listLineCustomers(env)).some(r=>r.caseId===cur.id&&r.userId!==rec.userId)
    if(own){
      if(!hit)return create(cur.id,cur)
      await putCase(env,mergeCaseInto(hit,cur));await deleteCase(env,cur.id)
      rec.caseId=hit.id
      return{case:hit,linked:true}
    }
    // ほかの人も使うマスタは書き換えない。今の内容に合わなくなったら、合うマスタへ移す
    if(cur.weddingDate===rec.weddingDate&&sameFamilies(cur.families,rec.name))return{case:cur,linked:true}
    if(hit){rec.caseId=hit.id;return{case:hit,linked:true}}
    if(cur.source==='line'&&!cur.confirmed)return create(`c${genToken(12)}`)
    return{case:cur,linked:true,mismatch:customerMismatch(rec,cur)}  // 確認済みのマスタからは外さず、スタッフに知らせる
  }
  // 以前の形式の登録に入っていた、スタッフの入力とお知らせの記録を引き継ぐ
  const legacy={maedoriDate:rec.maedoriDate||null,customerNo:rec.customerNo||null,adminMemo:rec.memo||'',notified:rec.notified||[]}
  for(const k of['maedoriDate','customerNo','memo','notified'])delete rec[k]
  if(hit){
    if(legacy.maedoriDate||legacy.customerNo||legacy.adminMemo||legacy.notified.length)await putCase(env,mergeCaseInto(hit,legacy))
    rec.caseId=hit.id
    return{case:hit,linked:true}
  }
  // 同時に処理された同じ登録なら同じIDを使い、別の内容で使われていれば新しいIDにする
  const id=await lineCaseId(rec.userId),old=await getCase(env,id)
  const reuse=!old||(!old.confirmed&&old.weddingDate===rec.weddingDate&&old.families===rec.name)
  return create(reuse?id:`c${genToken(12)}`,{...(reuse&&old?old:{}),...legacy})
}
// from の情報のうち、into で空の項目とお知らせの記録を引き継ぐ
function mergeCaseInto(into,from){
  const lost=[]
  for(const [k,label] of[['planner','担当'],['weddingTime','挙式時間'],['weddingStyle','挙式スタイル'],['venue','会場'],['maedoriDate','前撮り日'],['customerNo','番号'],['email','メール']]){
    if(!into[k]&&from[k])into[k]=from[k]
    else if(from[k]&&from[k]!==into[k])lost.push(`${label} ${from[k]}`)
  }
  into.tmr=[...(into.tmr||[]),...(from.tmr||[]).filter(b=>!(into.tmr||[]).some(x=>x.id===b.id))]
  // メモは両方残す。片方しか残せない項目の、残らなかった値は社内メモに書いておく
  if(from.memo&&from.memo!==into.memo)into.memo=[into.memo,from.memo].filter(Boolean).join(' / ')
  if(from.adminMemo&&from.adminMemo!==into.adminMemo)into.adminMemo=[into.adminMemo,from.adminMemo].filter(Boolean).join(' / ')
  if(from.sns&&!(into.sns?.at>from.sns.at))into.sns=from.sns
  if(lost.length)into.adminMemo=[into.adminMemo,`まとめる前の登録：${lost.join('、')}`].filter(Boolean).join(' / ')
  into.notified=[...(into.notified||[]).filter(n=>!(from.notified||[]).some(m=>m.token===n.token)),...(from.notified||[])]
  if(from.albums?.length)into.albums=[...(into.albums||[]),...from.albums.filter(a=>!linkedTokens(into).includes(a.token))]
  // まとまって消えるマスタのID（そのお客様に用意したアルバムのURLを、引き続きたどれるように）
  if(from.id)into.absorbed=[...new Set([...(into.absorbed||[]),from.id,...(from.absorbed||[])])]
  into.updatedAt=new Date().toISOString()
  return into
}
// 手動でまとめる。間違えたときに元どおり分けられるよう、まとめる前の内容を残しておく
const NULL_FIELDS=['weddingTime','weddingStyle','venue','maedoriDate','customerNo','email']  // 空のときに null を入れる項目
const MERGE_FIELDS=['planner','weddingTime','weddingStyle','venue','maedoriDate','customerNo','email','memo','adminMemo']
function mergeByHand(into,from,userIds){
  const before=Object.fromEntries(MERGE_FIELDS.map(k=>[k,into[k]||null])),had=(into.notified||[]).map(n=>n.token),hadAlbums=linkedTokens(into),absorbed=into.absorbed
  before.sns=into.sns
  mergeCaseInto(into,{...from,tmr:moveBookings(from.tmr||[],from,into)})
  into.absorbed=absorbed  // 手でまとめたものは merged からたどる（元に戻せるように）
  const after=Object.fromEntries(MERGE_FIELDS.map(k=>[k,into[k]||null]))
  into.merged=[...(into.merged||[]),{from,userIds,before,after,tokens:(from.notified||[]).map(n=>n.token).filter(t=>!had.includes(t)),albums:linkedTokens(from).filter(t=>!hadAlbums.includes(t))}]
  return into
}
// まとめた登録（into.merged の1件）を元どおり分ける。まとめた後に直した項目は、直した内容のまま残す
async function undoMerge(env,into,m){
  const ids=new Set((m.from.tmr||[]).map(b=>b.id)),back={...m.from,confirmed:true,updatedAt:new Date().toISOString()}
  back.tmr=(into.tmr||[]).filter(b=>ids.has(b.id));into.tmr=(into.tmr||[]).filter(b=>!ids.has(b.id))
  for(const k of MERGE_FIELDS)if((into[k]||null)===m.after[k])into[k]=m.before[k]||(NULL_FIELDS.includes(k)?null:'')
  if(m.from.sns&&into.sns?.at===m.from.sns.at)into.sns=m.before.sns
  into.notified=(into.notified||[]).filter(n=>!m.tokens.includes(n.token))
  // まとめた後に外した・別のお客様に移した紐づけは、戻さない
  if(back.albums)back.albums=back.albums.filter(a=>linkedTokens(into).includes(a.token))
  if(m.albums?.length)into.albums=(into.albums||[]).filter(a=>!m.albums.includes(a.token))
  into.merged=into.merged.filter(x=>x!==m)
  if(await getCase(env,back.id))back.id=`c${genToken(12)}`
  back.tmr=moveBookings(back.tmr,into,back)
  await putCase(env,back);await putCase(env,into)
  for(const r of await listLineCustomers(env))if(r.caseId===into.id&&m.userIds.includes(r.userId))await env.ALBUMS.put(lineCustomerKey(r.userId),JSON.stringify({...r,caseId:back.id,linkOk:undefined}))
  return back.id
}
// 以前の形式で登録されたお客様（マスタなし）にマスタを作る
async function ensureCustomerCases(env,customers){
  for(const rec of customers){
    if(rec.caseId)continue
    await linkCustomerToCase(env,rec)
    const cur=await env.ALBUMS.get(lineCustomerKey(rec.userId),'json')
    if(cur){cur.caseId=rec.caseId;for(const k of['maedoriDate','customerNo','memo','notified'])delete cur[k];await env.ALBUMS.put(lineCustomerKey(rec.userId),JSON.stringify(cur))}
  }
}

// ── TMR受注カレンダー（スプレッドシート「予約」シート。読み取りだけ） ──
function parseCsv(text){
  const rows=[];let row=[],cell='',q=false
  const t=String(text||'').replace(/^\ufeff/,'')
  for(let i=0;i<t.length;i++){
    const ch=t[i]
    if(q){if(ch==='"'){if(t[i+1]==='"'){cell+='"';i++}else q=false}else cell+=ch}
    else if(ch==='"')q=true
    else if(ch===','){row.push(cell);cell=''}
    else if(ch==='\n'){row.push(cell.replace(/\r$/,''));rows.push(row);row=[];cell=''}
    else cell+=ch
  }
  if(cell||row.length){row.push(cell);rows.push(row)}
  return rows
}
function sheetDate(v){
  const m=String(v||'').trim().match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/)
  return m?normalizeShootDate(`${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}`):null
}
// スプレッドシートの行と、カレンダーから直接届く予約を、同じ形にそろえる
function makeBooking(r){
  const v=k=>String(r?.[k]||'').replace(/\s+/g,' ').trim()
  return{id:v('id'),date:sheetDate(v('date')),weddingDate:sheetDate(v('wedding')),
    families:[v('groom'),v('bride')].filter(Boolean).join('・').slice(0,40),planner:v('staff').slice(0,20),kind:v('type').slice(0,20)}
}
async function fetchTmrBookings(env,sheetId){
  const at=await getAccessToken(env,true)
  // CSVでの書き出しは先頭のシート（「予約」）だけが対象になる
  const res=await fetch(`https://www.googleapis.com/drive/v3/files/${sheetId}/export?mimeType=${encodeURIComponent('text/csv')}`,{headers:{Authorization:`Bearer ${at}`}})
  if(!res.ok){
    const denied=res.status===404||res.status===403
    throw new Error(denied?'スプレッドシートを読み取れません。システム用アカウントに「閲覧者」で共有されているか確認してください':`スプレッドシートを読み取れませんでした（${res.status}）`)
  }
  const rows=parseCsv(await res.text()),head=(rows.shift()||[]).map(h=>h.trim())
  const col=n=>head.indexOf(n)
  const need=['ID','日付','挙式日','新郎側','新婦側','担当','種別']
  const missing=need.filter(n=>col(n)<0)
  if(missing.length)throw new Error(`先頭のシートに必要な列がありません（${missing.join('・')}）`)
  return rows.map(r=>{
    const v=n=>String(r[col(n)]||'').replace(/\s+/g,' ').trim()
    return makeBooking({id:v('ID'),date:v('日付'),wedding:v('挙式日'),groom:v('新郎側'),bride:v('新婦側'),staff:v('担当'),type:v('種別')})
  }).filter(b=>b.id)
}
const bookingKey=b=>[b.id,b.weddingDate,b.families].join('|')
// 手で紐づけたときの、予約とマスタの内容。どちらかが後で変わったら、もう一度「内容が違います」と知らせる
const bookingLinkSignature=(b,c)=>[bookingKey(b),c.id,c.weddingDate,c.families].join('|')
const bookingDiffers=(b,c)=>b.linkOk!==bookingLinkSignature(b,c)&&!!(b.weddingDate&&b.weddingDate!==c.weddingDate||b.families&&!familiesCompatible(b.families,c.families))  // 空欄は「違い」としない
// 紐づけたまま別のマスタへ移すとき、確認済みの印も移す
const moveBookings=(list,from,to)=>list.map(b=>b.linkOk&&b.linkOk===bookingLinkSignature(b,from)?{...b,linkOk:bookingLinkSignature(b,to)}:b)
const tmrEntry=(b,linkOk)=>({id:b.id,date:b.date,kind:b.kind,planner:b.planner,weddingDate:b.weddingDate,families:b.families,...(linkOk&&{linkOk})})
async function newTmrCase(cases,b,at){
  // IDは予約の内容から決める（同時に処理されても2件にならないように）
  const id=`t${(await sha256hex(`tmr:${bookingKey(b)}`)).slice(0,14)}`
  return{id:cases.some(c=>c.id===id)?`t${genToken(12)}`:id,source:'tmr',confirmed:false,planner:'',tmr:[],notified:[],memo:'',adminMemo:'',
    weddingDate:b.weddingDate,families:b.families,createdAt:at,updatedAt:at}
}
async function syncTmr(env){
  const cfg=await env.ALBUMS.get('tmr:config','json')
  if(!cfg?.sheetId)return null
  const prev=(await env.ALBUMS.get('tmr:status','json'))||{}
  const st={at:new Date().toISOString(),error:null,count:0,unmatched:[],rivals:[],planners:[]}
  try{
    const rows=await fetchTmrBookings(env,cfg.sheetId),bookings=rows.filter(b=>b.weddingDate&&b.families)
    // 一時的に空で読めたときに、紐づけをすべて外してしまわないようにする
    if(!bookings.length&&prev.count)throw new Error('予約が1件も読み取れませんでした。スプレッドシートの内容を確認してください')
    const cases=await listCases(env),customers=await listLineCustomers(env),today=jstToday()
    const ignored=new Set((await env.ALBUMS.get('tmr:ignore','json'))||[])
    const before=new Map(cases.map(c=>[c.id,JSON.stringify(c)])),was=new Map(),follow=new Map()
    for(const c of cases){for(const e of c.tmr||[])if(!was.has(e.id))was.set(e.id,{c,e});c.tmr=[]}
    const attach=(c,b,linkOk)=>c.tmr.push(tmrEntry(b,linkOk))
    // 挙式日やお名前が空欄の行（延期で日程が未定など）は、決まるまで前の内容のまま紐づけておく
    // （手で紐づけたときから空欄だった予約は、空欄のまま日付やお名前の変更を反映する）
    for(const b of rows)if(!bookings.includes(b)&&was.has(b.id)){
      const{c,e}=was.get(b.id)
      const other=e.families&&b.families&&!familiesCompatible(e.families,b.families)&&!familiesCompatible(c.families,b.families)  // 別のご両家に書き換えられた
      c.tmr.push(e.linkOk&&!other&&(!e.weddingDate||!e.families)?tmrEntry({...b,weddingDate:b.weddingDate||e.weddingDate,families:b.families||e.families},e.linkOk):e)
    }
    const rest=[]
    // ① 前から紐づいている予約：内容が同じか、同じご両家の変更（日程変更・表記の修正）なら、そのまま紐づけておく。
    //    別のご両家に書き換えられていたら外して、新しい予約として扱う
    for(const b of bookings){
      const w=was.get(b.id)
      if(!w){rest.push(b);continue}
      if(bookingKey(w.e)===bookingKey(b)){attach(w.c,b,w.e.linkOk);continue}
      const c=w.c,bare=c.source==='tmr'&&!c.confirmed&&!(c.notified||[]).length&&!c.customerNo&&!customers.some(r=>r.caseId===c.id)&&bookings.every(x=>x.id===b.id||was.get(x.id)?.c!==c)
      // 手で紐づけた予約は、お名前の空欄が埋まったときや、お客様のお名前に合わせて直したときも、そのまま紐づけておく
      const keep=w.e.linkOk&&(!w.e.families||familiesCompatible(c.families,b.families))
      if(!bare&&!keep&&!familiesCompatible(w.e.families,b.families)){rest.push(b);continue}
      attach(c,b,w.e.linkOk)
      if(c.source==='tmr'&&!c.confirmed)follow.set(c.id,b)
    }
    // ② 予約から作っただけのマスタは、予約の変更に合わせる。変更後の内容と同じマスタが別にあれば、そちらへまとめる
    for(const [id,b] of follow){
      const c=cases.find(c=>c.id===id)
      Object.assign(c,{weddingDate:b.weddingDate,families:b.families,updatedAt:st.at})
      const same=findMatchingCase(cases,c.weddingDate,c.families,c.id)
      if(!same)continue
      mergeCaseInto(same,c)
      for(const r of customers.filter(r=>r.caseId===c.id)){r.caseId=same.id;await env.ALBUMS.put(lineCustomerKey(r.userId),JSON.stringify(r))}
      cases.splice(cases.indexOf(c),1)
      await deleteCase(env,c.id)
    }
    // ③ 新しい予約：一致するマスタに紐づけるか、マスタを作る
    for(const b of rest){
      let c=findMatchingCase(cases,b.weddingDate,b.families,null,true)
      if(!c){
        // マスタとカレンダーで表記や日付が違っていても、同じ内容の予約がすでに紐づいていれば、同じお客様とみなす
        const known=cases.filter(x=>x.tmr.some(t=>t.weddingDate===b.weddingDate&&sameFamilies(t.families,b.families,true)))
        if(known.length===1)c=known[0]
      }
      if(!c){
        if(b.weddingDate<today){
          // 挙式が過ぎても、同じ日に同じ姓のお客様がいる予約は覚えておく（写真が届いたときに取り違えないように）
          if(b.weddingDate>=addYears(today,-CASE_KEEP_YEARS)&&cases.some(x=>x.weddingDate===b.weddingDate&&surnameMatches(familySurnames(x.families),familySurnames(b.families))))st.rivals.push({weddingDate:b.weddingDate,families:b.families})
          continue
        }
        if(ignored.has(bookingKey(b)))continue
        // 同じ日に、同じお客様かもしれない登録（片方の姓だけの登録など）があるときは、作らずに確認してもらう
        const like=cases.filter(x=>x.weddingDate===b.weddingDate&&familiesCompatible(x.families,b.families))
        if(like.length){st.unmatched.push({...b,similar:like.map(x=>x.families)});continue}
        c=await newTmrCase(cases,b,st.at)
        cases.push(c)
      }
      attach(c,b)
    }
    const created=cases.filter(c=>!before.has(c.id)).length
    for(const c of cases){
      c.tmr.sort((x,y)=>String(x.date).localeCompare(String(y.date))||x.id.localeCompare(y.id))
      const old=before.get(c.id)
      if(old===JSON.stringify(c))continue
      // 初めての連携などで一度に大量に作るときは、すぐに見えるための控え（R2）は作らない（1回の処理で使える通信の数に上限があるため）
      if(!old){await(created>20?withRetry(()=>env.ALBUMS.put(caseKey(c.id),JSON.stringify(c))):putCase(env,c));continue}
      // 読み込みから時間がたっているので、書く直前の内容に、変えた項目だけを反映する
      const cur=await getCase(env,c.id),o=JSON.parse(old)
      if(!cur)continue
      for(const k of Object.keys(c))if(k==='tmr'||JSON.stringify(c[k])!==JSON.stringify(o[k])&&!(cur.confirmed&&!o.confirmed))cur[k]=c[k]
      await putCase(env,cur)
    }
    st.count=bookings.length
    st.planners=[...new Set(bookings.map(b=>b.planner).filter(Boolean))]
    st.unmatched.sort((x,y)=>x.weddingDate.localeCompare(y.weddingDate))
  }catch(e){
    Object.assign(st,{count:prev.count||0,unmatched:prev.unmatched||[],rivals:prev.rivals||[],planners:prev.planners||[],error:String(e.message||e).slice(0,200)})
  }
  await env.ALBUMS.put('tmr:status',JSON.stringify(st))
  return st
}

// ── メール送信（送信用Gmailに置いたGoogle Apps Scriptに頼む） ──
// 担当 [{id,name,email}]。受注カレンダーの担当マスタと同じ一覧を使う（email は空のこともある）。
// 受注カレンダーと管理画面の両方から続けて書き換えるので、書いた直後から最新が読めるR2に置く
const PLANNERS='settings/planners'
// synced：受注カレンダーの担当マスタと、最初の突き合わせが済んだか
const readPlanners=async env=>(await readPlannersEtag(env)).data
async function readPlannersEtag(env){
  const o=await env.HERO_IMAGES.get(PLANNERS)
  if(o)return{data:JSON.parse(await o.text()),etag:o.etag}
  // 前の置き場所。idは保存するまで名前から作る（読むたびに変わらないように）
  const old=(await env.ALBUMS.get('cases-planners','json'))||[]
  return{data:{synced:false,list:await Promise.all(old.map(async p=>({id:(await sha256hex('planner:'+p.name)).slice(0,12),name:p.name,email:p.email||''})))}}
}
// 読んでから書くまでの間にほかの画面が保存していたら、最新の一覧に fn をかけ直す。fn が書く内容を返さなければ、書かない
async function editPlanners(env,fn){
  for(let i=0;i<6;i++){
    if(i)await new Promise(r=>setTimeout(r,60+Math.random()*200*i))
    const{data,etag}=await readPlannersEtag(env),next=fn(data)
    if(!next)return
    try{if(await env.HERO_IMAGES.put(PLANNERS,JSON.stringify(next),{onlyIf:etag?{etagMatches:etag}:new Headers({'If-None-Match':'*'})}))return}
    catch(e){if(i===5)throw e;console.error('planners write failed',e)}
  }
  throw new Error('ほかの変更と重なりました。もう一度お試しください')
}
const getPlanners=async env=>(await readPlanners(env)).list
// 画面を開いたときの一覧（loaded）から変えた分だけを、いまの一覧に反映する（もう一方の画面で後から変えた分を消さないように）
async function savePlanners(env,body){
  const rows=[]
  for(const p of Array.isArray(body.planners)?body.planners.slice(0,60):[]){
    const name=cleanPlannerName(p?.name),raw=String(p?.email||'').trim(),email=raw?normalizeEmail(raw):''
    if(!name&&!raw)continue
    if(!name)return{error:'担当者のお名前を入れてください'}
    if(raw&&!email)return{error:`${name}さんのメールアドレスを確認してください`}
    if(rows.some(x=>x.name===name))return{error:`${name}さんが2回登録されています`}
    rows.push({id:String(p.id||''),name,email})
  }
  const same=(a,b)=>a.id&&b.id?a.id===b.id:a.name===b.name
  let list,gone,error
  await editPlanners(env,data=>{
    error=''
    const before=structuredClone(data.list),loaded=(Array.isArray(body.loaded)?body.loaded:data.list).map(p=>({id:String(p?.id||''),name:cleanPlannerName(p?.name),email:p?.email||''}))
    list=data.list.filter(p=>!loaded.some(l=>same(l,p))||rows.some(x=>same(x,p)))
    for(const x of rows){
      const was=loaded.find(l=>same(l,x)),now=list.find(p=>same(p,x))||(was?null:list.find(p=>p.name===x.name))
      if(now){
        if(!was||was.name!==x.name)now.name=x.name
        if(was?was.email!==x.email:x.email)now.email=x.email
      }else if(!was||was.name!==x.name||was.email!==x.email)list.push({id:genToken(12),name:x.name,email:x.email})
    }
    const twice=list.find((p,i)=>list.findIndex(q=>q.name===p.name)!==i)
    if(twice){error=`${twice.name}さんが2回登録されています。画面を開き直して確認してください`;return}
    if(list.length>30){error='担当は30人まで登録できます';return}
    // 登録から外れた担当（メールアドレスを消した担当も）は、カレンダーから引き継いだログインも切る
    gone=before.filter(p=>p.email&&!list.some(q=>q.id===p.id&&q.email)).map(p=>p.id)
    return{...data,list}
  })
  if(error)return{error}
  // 担当マスタから外した人のLINEには、もう送らない
  await editPlannerLine(env,d=>{
    const out=[...new Set([...Object.keys(d.links),...Object.keys(d.codes)])].filter(id=>id!==TEST_PLANNER_ID&&!list.some(p=>p.id===id))
    if(!out.length)return false
    for(const id of out){delete d.links[id];delete d.codes[id]}
  }).catch(e=>console.error('planner line cleanup failed',e))
  if(gone.length)await dropCalendarSessions(env,who=>gone.includes(who))
  return{list}
}
// 受注カレンダーのパスワード {hash,ver}。ver は変えるたびに変わり、前のログインを無効にする。
// 管理アカウント用（calendar:admin-email のメールアドレスと一緒に使う）と、プランナーアカウント用（担当マスタのメールアドレスと一緒に使う、全員共通のもの）の2つがある
const calendarPasswordKey=partner=>partner?'calendar:partner-password':'calendar:password'
// テスト用プランナーアカウント {email,hash,ver}。担当マスタには入れず、専用のパスワードで受注カレンダーにログインする。
// カレンダー側では、データを本番と別のシートに分ける
const TEST_PLANNER='calendar:test-planner',TEST_PLANNER_ID='test'
const getTestPlanner=async env=>{const t=await env.ALBUMS.get(TEST_PLANNER,'json');return t&&{...t,id:TEST_PLANNER_ID,name:'テスト'}}
// LINEで知らせる相手（担当マスタの人と、テスト用アカウント）
const getLinePlanners=async env=>[...await getPlanners(env),...[await getTestPlanner(env)].filter(Boolean)]
const getCalendarPassword=async(env,partner)=>await env.ALBUMS.get(calendarPasswordKey(partner),'json')
const CALENDAR_ADMIN_EMAIL='calendar:admin-email'
// 管理アカウントのパスワードを変える。管理画面とカレンダーのどちらで変えても、両方を新しいものにする（前のものが片方に残ると、漏れたときに変えても入れてしまうため）。
// カレンダーのパスワードが未設定なら、そちらは未設定のまま。問題があれば文面を返す
async function setAdminPassword(env,password,{calendar}={}){
  const partner=await getCalendarPassword(env,true)
  // 同じにすると、プランナーが管理アカウントの画面も開けてしまう
  if(partner&&await verifySecret(password,partner.hash))return'管理アカウントとプランナーアカウントには、別のパスワードを設定してください'
  const hash=await hashSecret(password)
  if(calendar||await getCalendarPassword(env))await env.ALBUMS.put(calendarPasswordKey(false),JSON.stringify({hash,ver:genToken(16)}))
  await env.ALBUMS.put('admin:password',hash)
}
const getMailConfig=async env=>(await env.ALBUMS.get('mail:config','json'))||{}
const MAIL_SCRIPT_URL=/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/,MAIL_URL_ERROR='ウェブアプリのURLを確認してください（https://script.google.com/macros/s/…/exec）'
const mailConfigured=m=>!!(m.url&&m.secret&&m.account)
async function callMailScript(cfg,payload){
  let res,text
  try{
    res=await fetch(cfg.url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...payload,secret:cfg.secret}),signal:AbortSignal.timeout(30000)})
    text=await res.text()
  }catch(e){throw new Error('送信用スクリプトから応答がありませんでした。送信済みトレイを確認してください')}
  let d;try{d=JSON.parse(text)}catch{throw new Error('送信用スクリプトの応答を読み取れませんでした。デプロイの「アクセスできるユーザー」が「全員」になっているか確認してください')}
  if(!d.ok)throw new Error(String(d.error||'送信に失敗しました').slice(0,200))
  return d
}
const mailScript=secret=>`// Alcyone PhotoShare のお知らせメールを、このGoogleアカウントから送るためのスクリプト
const SECRET = '${secret}';

// 最初に1回だけ「実行」して、メール送信を許可してください
function authorize() {
  Logger.log(Session.getEffectiveUser().getEmail() + ' 残り ' + MailApp.getRemainingDailyQuota() + '通');
}

function doPost(e) {
  let out;
  try {
    const b = JSON.parse(e.postData.contents);
    if (b.secret !== SECRET) throw new Error('認証に失敗しました（スクリプトを貼り直してください）');
    if (b.action === 'send') {
      const m = { to: b.to, subject: b.subject, body: b.body, name: b.name };
      if (b.cc) m.cc = b.cc;
      MailApp.sendEmail(m);
    }
    out = { ok: true, account: Session.getEffectiveUser().getEmail(), quota: MailApp.getRemainingDailyQuota() };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}
`
async function mailSenderName(env,cfg){
  if(cfg.senderName)return cfg.senderName
  const{customerCategories}=await getSystemSettings(env)
  return customerCategories.find(c=>c.code===CASE_CATEGORY_CODE)?.name||'Alcyone PhotoShare'
}
// ── 納品のお知らせ（LINE・メール） ──
async function casesWithCustomers(env){
  const customers=await listLineCustomers(env)
  await ensureCustomerCases(env,customers)
  return(await listCases(env)).map(c=>({...c,customers:customers.filter(r=>r.caseId===c.id)}))
}
const caseEmails=c=>[...new Set([...c.customers.map(r=>r.email),c.email].filter(Boolean))]
// 納品のお知らせの文面テンプレート。設定画面で変えたものは DELIVERY_TEMPLATES に置く（変えていない方は入れない）。
// 【…】は送るときに置き換える。保存した直後のお知らせでも必ず新しい文面を使うため、反映の遅れがあるKVではなくR2に置く
const DELIVERY_TEMPLATES='settings/delivery-templates'
const NOTIFY_NAME='【ご両家名】'
const DEFAULT_TEMPLATES={
  line:{body:`【ご両家名】さま

データ納品の準備が完了いたしました。
下記のURLよりご覧ください。

【URL】

【パスワードのご案内】

公開期限：【公開期限】まで
期限を過ぎるとご覧いただけなくなりますので、お早めに保存をお願いいたします。`},
  mail:{subject:'【アルシオーネ・コート佐野】撮影データ納品のご案内',body:`【ご両家名】さま

この度は撮影のご用命をいただきありがとうございます。
データ納品の準備が整いましたので、下記のURLよりご覧ください。

【URL】
※PC・スマホ両対応

【パスワードのご案内】

公開期限：【公開期限】
期限を過ぎるとご覧いただけなくなりますので、お早めに保存をお願いいたします。
万が一データの破損やオンラインアルバムの不具合などございましたら、お手数ですが公式LINEまたはこちらのメールにご返信にてご連絡ください。

宜しくご査収下さい。

--
◆◆◆◆◆◆◆◆◆◆◆◆◆◆◆◆
アルシオーネ・コート佐野 写真室
K.S.Workers合同会社
327-0822
栃木県佐野市越名町2055-2
0283-23-8400
Mail : 【送信元アドレス】
--`}}
// 読めないときはエラーにする（変えたはずの文面が、元の文面で送られないように）
async function getDeliveryTemplates(env){
  const o=await env.HERO_IMAGES.get(DELIVERY_TEMPLATES)
  return{...DEFAULT_TEMPLATES,...(o?JSON.parse(await o.text()):{})}
}
// お客様区分ごとの、メールの送信元・差出人名・文面 {区分のID:{url,account,senderName,subject,body}}。
// 会場（CASE_CATEGORY_CODE）の区分は、いつもの送信元と文面（mail:config・DELIVERY_TEMPLATES）を使う。url が空なら、いつもの送信元から送る
const MAIL_SENDERS='settings/mail-senders'
// 読めないときはエラーにする（違う送信元から送られないように）
async function readMailSenders(env){
  const o=await env.HERO_IMAGES.get(MAIL_SENDERS)
  const senders=o?JSON.parse(await o.text()):{}
  if(!senders||typeof senders!=='object'||Array.isArray(senders))throw new Error('送信元設定の形式が正しくありません')
  return{senders,etag:o?.etag}
}
const getMailSenders=async env=>(await readMailSenders(env)).senders
// ping は呼び出し元で一度だけ行う。競合時は最新の設定にこの区分の変更だけを適用し直す。
async function updateMailSender(env,id,value){
  for(let i=0;i<6;i++){
    if(i)await new Promise(r=>setTimeout(r,60+Math.random()*200*i))
    const{senders,etag}=await readMailSenders(env)
    const next={...senders,[id]:value}
    if(value===null)delete next[id]
    const onlyIf=etag?{etagMatches:etag}:new Headers({'If-None-Match':'*'})
    const data=JSON.stringify(next)
    if(await withRetry(()=>env.HERO_IMAGES.put(MAIL_SENDERS,data,{onlyIf})))return true
  }
  return false
}
// 会場以外の区分の、最初の文面。会場名・会場の署名・公式LINEの案内を除いたもの
const categoryMailTemplate=name=>({subject:`【${name}】撮影データ納品のご案内`,
  body:DEFAULT_TEMPLATES.mail.body.replace('公式LINEまたはこちらのメールにご返信にて','こちらのメールへのご返信にて').replace(/\n--\n[\s\S]*$/,`\n--\n${name}\nMail : 【送信元アドレス】\n--`)})
// このアルバムのお知らせメールの、送信元 cfg・差出人名 sender・文面 template（nullならいつもの文面）
async function albumMail(env,album){
  const[base,senders,{customerCategories}]=await Promise.all([getMailConfig(env),getMailSenders(env),getSystemSettings(env)])
  const cat=customerCategories.find(c=>c.id===albumCategoryId(album,customerCategories)),s=cat&&cat.code!==CASE_CATEGORY_CODE&&senders[cat.id]
  if(!s)return{cfg:base,sender:await mailSenderName(env,base),template:null}
  return{cfg:s.url?{...base,url:s.url,account:s.account}:base,sender:s.senderName||cat.name,template:{subject:s.subject,body:s.body}}
}
// 画面から送られたテンプレートを確かめる。最初の文面と同じものは保存しない
function cleanTemplates(b){
  const out={}
  for(const [k,label] of[['line','LINE'],['mail','メール']]){
    const t={}
    for(const f of Object.keys(DEFAULT_TEMPLATES[k])){
      const name=`${label}の${f==='subject'?'件名':'本文'}`,v=typeof b?.[k]?.[f]==='string'?b[k][f]:''
      t[f]=f==='subject'?v.replace(/\s+/g,' ').trim():v.replace(/\r\n?/g,'\n').trim()
      if(!t[f])return{error:`${name}が空です`}
      if(t[f].length>(f==='subject'?150:4000))return{error:`${name}が長すぎます`}
    }
    if(!t.body.includes('【URL】'))return{error:`${label}の本文に【URL】を入れてください（アルバムのURLに置き換わります）`}
    if(JSON.stringify(t)!==JSON.stringify(DEFAULT_TEMPLATES[k]))out[k]=t
  }
  return{templates:out}
}
// 本文の【…】を置き換える。値のない【…】を含む行は、行ごと省く（前後の空行が重なったら1つにする）
function fillTemplate(body,values,unlimited){
  const out=[]
  let dropped=false
  for(const line of body.split('\n')){
    if(Object.keys(values).some(k=>!values[k]&&line.includes(`【${k}】`))||(unlimited&&line.includes('期限を過ぎると'))){dropped=true;continue}
    if(dropped&&!line.trim()&&(!out.length||!out[out.length-1].trim()))continue
    dropped=false
    out.push(line.replace(/【([^【】]+)】/g,(m,k)=>values[k]||m))
  }
  return out.join('\n').trim()
}
// このアルバムの文面。お名前の位置は【ご両家名】のまま残し、送るときにお客様ごとに置き換える
const fillName=(s,families)=>s.split(NOTIFY_NAME).join(families)
async function notifyTexts(env,token,album,{cfg,template}){
  const t=await getDeliveryTemplates(env),date=album.expiresAt?jpDateLabel(album.expiresAt.slice(0,10)):''
  const values={URL:`${env.SITE_URL}/a/${token}`,公開期限:date,パスワードのご案内:album.password?'閲覧用のパスワードは別途お知らせいたします。':'',送信元アドレス:cfg.account||''}
  if(template)t.mail=template
  return{
    line:{body:fillTemplate(t.line.body,values,!date)},
    mail:{subject:t.mail.subject,body:fillTemplate(t.mail.body,{...values,公開期限:date.replace('（','(').replace('）',')')},!date)}}
}
// 画面で編集した文面（body.texts）を反映する。編集していないものは元の文面のまま。問題があれば error を返す
function applyNotifyEdits(texts,edits){
  const out={...texts}
  for(const [k,label] of[['line','LINE'],['mail','メール']]){
    const e=edits?.[k]
    if(!e)continue
    // 編集を始めたあとに公開期限などが変わっていたら、古い内容のまま送らない
    if(Object.keys(texts[k]).some(f=>e.base?.[f]!==texts[k][f]))return{error:'アルバムの公開期限や設定が変わったため、文面が古くなっています。画面を開き直して、もう一度編集してください（まだ送っていません）',status:409}
    const t={}
    for(const f of Object.keys(texts[k])){
      const v=typeof e.text?.[f]==='string'?e.text[f].replace(/\r\n?/g,'\n'):''
      t[f]=f==='subject'?v.replace(/\s+/g,' ').trim():v
      if(!t[f].trim())return{error:`${label}の${f==='subject'?'件名':'本文'}が空です`,status:400}
      if(t[f].length>(f==='subject'?200:4500))return{error:`${label}の${f==='subject'?'件名':'本文'}が長すぎます`,status:400}
    }
    out[k]=t
  }
  return{texts:out}
}
// toOf＝お客さまごとのメールの送り先。一覧にない送り先（手入力）は id が null で、お客さまの記録には残さない
async function sendDelivery(env,token,album,cases,{line,mail,noCc,texts,toOf,from,held}){
  const lineCfg=await getLineConfig(env,'customer'),planners=await getPlanners(env),{cfg:mailCfg,sender}=from
  const results=[]
  for(const c of cases){
    const r={caseId:c.id,name:c.families,line:0,mail:false,errors:[]}
    if(line)for(const rec of c.customers){
      if(rec.blocked)continue  // 画面でも送り先から外して見せている
      try{await lineApi(env,lineCfg,'/v2/bot/message/push',{to:rec.userId,messages:[{type:'text',text:fillName(texts.line.body,c.families)}]});r.line++}
      catch(e){r.errors.push(`LINE（${rec.displayName||rec.name}）：${String(e.message||e).slice(0,200)}`)}
    }
    if(mail){
      const to=toOf.get(c),cc=noCc?'':planners.find(p=>p.name===casePlanner(c))?.email||''
      if(to.length){
        try{await callMailScript(mailCfg,{action:'send',to:to.join(','),cc,name:sender,subject:fillName(texts.mail.subject,c.families),body:fillName(texts.mail.body,c.families)});r.mail=true;r.cc=cc}
        catch(e){r.errors.push(`メール：${String(e.message||e)}`)}
      }
    }
    if(r.line||r.mail){
      const at=new Date().toISOString()
      r.at=at
      if(!c.id){results.push(r);continue}
      const cur=(await getCase(env,c.id))||{...c,customers:undefined}
      const old=(cur.notified||[]).find(n=>n.token===token)
      cur.notified=[...(cur.notified||[]).filter(n=>n.token!==token),{token,at,line:r.line>0||!!(old&&old.line!==false),mail:r.mail||!!old?.mail}]
      // 挙式のアルバム（撮影日＝挙式日）を送ったら、その番号を覚えておく（前撮りの番号は挙式と違うことがあるので覚えない）
      if(!cur.customerNo&&album.customerNo&&albumDate(album)===cur.weddingDate)cur.customerNo=album.customerNo
      await putCase(env,cur)
    }
    results.push(r)
  }
  const ok=results.filter(r=>r.at)
  // 予約とは別のURLで挙式の納品をお知らせしたら、画面にはそのアルバムを出す（予約したURLとフォルダは、そのまま使えるように残す）
  for(const r of ok.filter(r=>r.caseId))try{
    const c=cases.find(c=>c.id===r.caseId),sl=albumDate(album)===c.weddingDate?await getSlot(env,c.id):null
    // （用意したURLのアルバムを消して作り直したときも同じ）
    if(sl?.token&&sl.token!==token&&(!sl.filled||!await getAlbum(env,sl.token))&&isCaseCategory(album,(await getSystemSettings(env)).customerCategories))await putSlot(env,c.id,{...sl,linked:token})
  }catch(e){console.error('album relink failed',r.caseId,e)}
  if(ok.length){
    const fresh=(await freshAlbum(env,token))||album
    const before=fresh.lineNotified||[]  // 予約したLINEは、先に送ったメールの記録を残して書く
    fresh.lineNotified=[...(fresh.lineNotified||[]).filter(n=>!ok.some(r=>r.caseId?r.caseId===n.caseId||cases.find(c=>c.id===r.caseId).customers.some(x=>x.userId===n.userId):!n.caseId&&!n.userId&&n.name===r.name)),
      ...ok.map(r=>({caseId:r.caseId,name:r.name,at:r.at,line:r.line>0,mail:r.mail||!!held&&!!before.find(n=>n.caseId===r.caseId)?.mail}))]
    await saveAlbum(env,token,fresh)
  }
  return results
}
// アルバムの日付：撮影日。未入力ならアルバム名の先頭の YYMMDD を使う
function albumDate(album){
  if(album.shootDate)return album.shootDate
  const m=String(album.name||'').normalize('NFKC').match(/^(\d{2})(\d{2})(\d{2})_/)
  return m?normalizeShootDate(`20${m[1]}-${m[2]}-${m[3]}`):null
}
// このアルバムの送り先の候補か：撮影日が挙式日か前撮り日と同じで、番号かご両家名が一致する。
// 2＝候補（最初から選ぶ）、1＝姓が片方だけ一致（表示はするが選ばない）、0＝対象外。
// 挙式のアルバムで番号がどちらにもあって違えば別の方（同じ日の別の挙式）とみなす
function caseAlbumMatch(c,album){
  const date=albumDate(album)
  if(!date)return 0
  const onWedding=c.weddingDate===date
  if(!onWedding&&!caseMaedoriDates(c).includes(date))return 0
  const names=albumNameSurnames(album.name),fam=familySurnames(c.families)
  if(c.customerNo&&album.customerNo){
    // 番号が同じでも、お名前がまったく違えば自動では選ばない
    if(String(c.customerNo).toLowerCase()===String(album.customerNo).toLowerCase())return surnameMatches(names,fam)?2:1
    if(onWedding)return 0
  }
  const n=surnameMatches(names,fam)
  return n?(n>=Math.min(2,names.length)?2:1):0
}
// 強い候補が2件以上あるとき（同じ日の「佐藤さま」が2組など）は、どちらか分からないので選ばない
function albumCandidates(cases,album){
  // 手で紐づけたお客様がいれば、日付やお名前が違っていても、その方を候補にする
  const own=album.token&&cases.find(c=>linkedTokens(c).includes(album.token))
  const m=cases.map(c=>({id:c.id,n:c===own?2:own?Math.min(1,caseAlbumMatch(c,album)):caseAlbumMatch(c,album)})).filter(x=>x.n)
  // お客様の入力と食い違っている登録も、自動では選ばない
  const strong=m.filter(x=>x.n===2).map(x=>x.id),doubt=new Set(cases.filter(c=>(c.customers||[]).some(r=>customerMismatch(r,c))).map(c=>c.id))
  if(strong.length===1&&doubt.has(strong[0]))strong.pop()
  return{candidates:strong.length===1?strong:[],possible:m.map(x=>x.id).filter(id=>strong.length!==1||id!==strong[0])}
}
// お客様の情報を、挙式から3年を過ぎたら消す（毎日のCron）。公開中のアルバムがあれば、公開が終わるまで残す
const CASE_KEEP_YEARS=3
async function cleanupCases(env){
  const limit=addYears(jstToday(),-CASE_KEEP_YEARS)
  for(const c of await casesWithCustomers(env)){
    // お客様の入力した挙式日や前撮り日のうち、いちばん遅い日を基準にする
    const last=[c.weddingDate,...c.customers.map(r=>r.weddingDate),...caseMaedoriDates(c)].filter(Boolean).sort().pop()
    if(!last||last>=limit)continue
    const albums=await Promise.all([...new Set([...(c.notified||[]).map(n=>n.token),...linkedTokens(c)])].map(t=>getAlbum(env,t)))
    if(albums.some(a=>a&&isAlbumActive(a)))continue
    for(const r of c.customers){await saveConsent(env,r);await env.ALBUMS.delete(lineCustomerKey(r.userId))}
    await deleteTasks(env,[c.id,...lineage(c)])
    await deleteCase(env,c.id)
  }
}

// ── お客様情報のバックアップ ──
// Cloudflareが止まっても見られるように、お客様の情報をGoogleの非公開のスプレッドシートに1時間ごとに写す（書き込むのは受注カレンダーのGAS）。
// 結果は BACKUP に残し、案件一覧・登録ページに出す
const BACKUP_CRON='5 * * * *',BACKUP='backup:customers'
const BACKUP_HEAD=['挙式日','挙式時間','ご両家名','担当','撮影の予定','メールアドレス','LINE名','挙式スタイル','披露宴会場','SNS掲載','メモ','管理者メモ','顧客管理番号','記録ID']
function backupRow(c){
  const day=d=>d.replace(/-/g,'/'),lines=l=>[...new Set(l.filter(Boolean))].join('\n'),sns=caseSns(c,c.customers)
  const shoots=(c.tmr||[]).filter(b=>b.date&&!(c.maedoriDate&&b.kind==='前撮り')).map(b=>`${day(b.date)} ${b.kind||''}`.trim())
  return[day(c.weddingDate||''),c.weddingTime||'',c.families||'',casePlanner(c),lines([c.maedoriDate&&`${day(c.maedoriDate)} 前撮り`,...shoots]),lines(caseEmails(c)),
    lines(c.customers.map(r=>r.displayName)),c.weddingStyle||'',c.venue||'',lines(sns.map(s=>s.label&&(sns.length>1&&s.name?`${s.name}：${s.label}`:s.label))),c.memo||'',c.adminMemo||'',c.customerNo||'',c.id]
}
async function pushBackup(env){
  const st=(await env.ALBUMS.get(BACKUP,'json'))||{}
  let next
  try{
    const cases=(await casesWithCustomers(env)).sort((a,b)=>String(a.weddingDate).localeCompare(String(b.weddingDate))),today=jstToday(),at=new Date().toISOString()
    // 不具合で1件も読めなかったときに、バックアップまで空にしない
    if(!cases.length&&st.count)throw new Error('お客さまの情報を1件も読み取れなかったため、前回のバックアップを残しました')
    const past=c=>!!c.weddingDate&&c.weddingDate<today
    const d=await callCalendar(env,'backup',{at,head:BACKUP_HEAD,tabs:[{name:'これから',rows:cases.filter(c=>!past(c)).map(backupRow)},{name:'施行済',rows:cases.filter(past).reverse().map(backupRow)}]})
    if(!d?.value)throw new Error(d?'受注カレンダーがスプレッドシートに書き込めませんでした':'受注カレンダーとつながっていません')
    next={at,url:d.value.url,count:cases.length,error:null}
  }catch(e){console.error('customer backup failed',e);next={...st,error:String(e.message||e).slice(0,200)}}
  await env.ALBUMS.put(BACKUP,JSON.stringify(next))
  return next
}

// ── お客様登録のAPI（管理者と、会場のプランナー＝記号 ac の区分の閲覧者） ──
async function caseRole(req,env){
  const s=await getSession(req,env)
  if(!s)return null
  if(s.role==='admin')return'admin'
  const{customerCategories}=await getSystemSettings(env)
  return customerCategories.find(c=>c.id===s.categoryId)?.code===CASE_CATEGORY_CODE?'planner':null
}
// プランナーの案件一覧に出すのは、自分が担当のお客様と、担当が決まっていないお客様だけ（担当未設定も隠すと、だれも気づけなくなるため）。
// 管理者には全員を出す。返り値の me はログイン中のプランナーの名前
async function caseScope(req,env,role){
  if(role==='admin')return{me:'',mine:()=>true}
  const cal=(await getSession(req,env))?.cal,me=(await getPlanners(env)).find(p=>p.id===cal)?.name||'',n=s=>String(s||'').replace(/\s+/g,'')
  return{me,mine:c=>{const p=n(casePlanner(c));return!p||p===n(me)}}
}
function caseView(c,role,slot,env){
  const v={id:c.id,source:c.source,confirmed:!!c.confirmed,weddingDate:c.weddingDate,families:c.families,planner:casePlanner(c),plannerManual:c.planner||'',
    weddingTime:c.weddingTime||null,weddingStyle:c.weddingStyle||null,venue:c.venue||null,maedoriDate:c.maedoriDate||null,maedoriDates:caseMaedoriDates(c),tmr:(c.tmr||[]).map(b=>({...b,differs:bookingDiffers(b,c)})),memo:c.memo||'',createdAt:c.createdAt,updatedAt:c.updatedAt,
    album:slot?(t=>({token:t,url:`${env.SITE_URL}/a/${t}`,waiting:!slot.filled&&!slot.linked,folderId:slot.filled||slot.linked?null:slot.folderId||null}))(slot.linked||slot.token):null,
    linkedAlbums:(c.albums||[]).map(a=>({token:a.token,date:a.date||null,url:`${env.SITE_URL}/a/${a.token}`})),
    notified:c.notified||[],email:c.email||null,emails:caseEmails(c),
    sns:caseSns(c,c.customers),snsManual:(m=>m&&{v:m.v,when:m.when,at:m.at,by:m.by})(manualSns(c,c.customers)),
    customers:c.customers.map(r=>({userId:r.userId,name:r.name,weddingDate:r.weddingDate,email:r.email||null,displayName:r.displayName,sns:snsView(r),blocked:!!r.blocked,mismatch:customerMismatch(r,c),createdAt:r.createdAt,updatedAt:r.updatedAt||r.createdAt}))}
  return role==='admin'?{...v,customerNo:c.customerNo||null,adminMemo:c.adminMemo||''}:v
}
function normalizeTime(v){
  const m=String(v||'').normalize('NFKC').trim().match(/^(\d{1,2}):(\d{2})$/)
  return m&&+m[1]<24&&+m[2]<60?`${m[1].padStart(2,'0')}:${m[2]}`:null
}
// 挙式時間の選択肢（受注カレンダーの設定画面で変える）
const DEFAULT_WEDDING_TIMES=['11:00','12:30','14:30','16:00']
const getWeddingTimes=async env=>(await env.ALBUMS.get('wedding-times','json'))||DEFAULT_WEDDING_TIMES
// 挙式スタイルと会場の選択肢（同じく、受注カレンダーの設定画面で変える）
const DEFAULT_CASE_OPTIONS={styles:['教会式','人前式','神前式','その他','なし'],venues:['レナ・フェリーチェ','ヴィラ・コリーヌ','カフェ','なし']}
const getCaseOptions=async env=>({...DEFAULT_CASE_OPTIONS,...(await env.ALBUMS.get('case-options','json'))})
const cleanOption=v=>String(v||'').replace(/\s+/g,' ').trim().slice(0,30)
// body の内容をマスタに反映する。問題があればエラーの文面を返す
function applyCaseFields(c,body,role){
  if('weddingDate'in body){const d=normalizeShootDate(body.weddingDate);if(!d)return'挙式日を確認してください';c.weddingDate=d}
  if('families'in body){const n=cleanFamilyNames(body.families);if(!n)return'ご両家名を入れてください';c.families=n}
  if('planner'in body)c.planner=cleanPlannerName(body.planner)
  if('weddingTime'in body){
    if(!body.weddingTime)c.weddingTime=null
    else{const t=normalizeTime(body.weddingTime);if(!t)return'挙式時間を確認してください';c.weddingTime=t}
  }
  for(const k of['weddingStyle','venue'])if(k in body)c[k]=cleanOption(body[k])||null
  if('maedoriDate'in body){
    if(!body.maedoriDate)c.maedoriDate=null
    else{const d=normalizeShootDate(body.maedoriDate);if(!d)return'前撮り日を確認してください';c.maedoriDate=d}
  }
  if('memo'in body)c.memo=String(body.memo||'').slice(0,1000)
  if('email'in body){
    if(!String(body.email||'').trim())c.email=null
    else{const e=normalizeEmail(body.email);if(!e)return'メールアドレスを確認してください';c.email=e}
  }
  if(role!=='admin')return null
  if('customerNo'in body)c.customerNo=body.customerNo?normalizeCustomerNo(body.customerNo):null
  if('adminMemo'in body)c.adminMemo=String(body.adminMemo||'').slice(0,1000)
  return null
}
// 予約 b をお客様 c に紐づける。left：元のお客様の登録が残るときのご両家名、removed：一緒に消したマスタのID
async function attachBooking(env,c,b){
  // 先に紐づけてから、元のお客様から外す（途中で止まっても、予約がどこにも付いていない状態にしない）
  const saved={...c,confirmed:true,updatedAt:new Date().toISOString(),tmr:[...(c.tmr||[]).filter(x=>x.id!==b.id),tmrEntry(b,bookingLinkSignature(b,c))]
    .sort((x,y)=>String(x.date).localeCompare(String(y.date)))}
  await putCase(env,saved)
  const customers=await listLineCustomers(env),removed=[];let left=null
  for(const o of await listCases(env)){
    if(o.id===c.id||!(o.tmr||[]).some(x=>x.id===b.id))continue
    o.tmr=o.tmr.filter(x=>x.id!==b.id)
    // この予約から自動で作っただけのマスタなら、同じお客様が2件にならないように消す
    const bare=o.source==='tmr'&&!o.confirmed&&!o.tmr.length&&!(o.notified||[]).length&&!o.customerNo&&!o.memo&&!o.adminMemo&&!customers.some(r=>r.caseId===o.id)
    if(bare){saved.absorbed=[...new Set([...(saved.absorbed||[]),o.id,...(o.absorbed||[])])];await deleteCase(env,o.id);removed.push(o.id)}else{await putCase(env,o);left=o.families}
  }
  if(removed.length)await putCase(env,saved)
  return{saved,left,removed}
}
// プランナーが消せるのは、LINE登録・お知らせの記録・管理者の入力がないものだけ
// 送られた項目だけを変える。問題があればエラーの文面を返す
async function updateCase(env,c,body,role){
  const err=applyCaseFields(c,body,role)
  if(err)return err
  c.confirmed=true;c.updatedAt=new Date().toISOString()
  if(c.sns&&('sns'in body||'weddingDate'in body||'families'in body))await saveConsent(env,caseConsent(c))
  await putCase(env,c)
  if('weddingDate'in body||'families'in body)await syncTmr(env).catch(e=>console.error('tmr sync failed',e))
  return null
}
// お客様を登録する（案件一覧・登録ページと、受注カレンダーの登録画面から）。登録できないときは res にその応答を返す
async function registerCase(env,body,role){
  const now=new Date().toISOString()
  const c={id:`c${genToken(12)}`,source:'planner',confirmed:true,planner:'',tmr:[],notified:[],memo:'',createdAt:now,updatedAt:now}
  const err=applyCaseFields(c,{weddingDate:body.weddingDate,families:body.families,...body},role)
  if(err)return{res:errR(err)}
  // お客様のLINE登録が先にあれば、それをプランナーの登録で確定する（2件に分かれないように）
  const cases=await listCases(env),hit=findMatchingCase(cases,c.weddingDate,c.families)
  if(hit&&hit.confirmed)return{res:errR(`同じ挙式日・ご両家名のお客さまがすでに登録されています（担当：${casePlanner(hit)||'未設定'}）`,409)}
  const saved=hit?{...mergeCaseInto(c,hit),id:hit.id,createdAt:hit.createdAt}:c
  await putCase(env,saved)
  await syncTmr(env).catch(e=>console.error('tmr sync failed',e))  // 登録はできているので、読み直しの失敗では止めない
  const similar=cases.filter(x=>x.id!==saved.id&&x.weddingDate===saved.weddingDate&&surnameMatches(familySurnames(x.families),familySurnames(saved.families))).map(x=>x.families)
  return{saved,similar,linked:!!hit&&(await listLineCustomers(env)).some(r=>r.caseId===saved.id)}
}
async function handleCases(req,env,path,ctx){
  const role=await caseRole(req,env)
  if(!role)return errR('Unauthorized',401)
  const body=req.method==='POST'||req.method==='PATCH'?await req.json().catch(()=>({})):{}
  if(path==='/api/admin/cases'&&req.method==='GET'){
    const cases=await casesWithCustomers(env),planners=await getPlanners(env)
    const slots=await listSlots(env).catch(e=>{console.error('album slots read failed',e);return new Map()})
    const tmr=(await env.ALBUMS.get('tmr:status','json'))||{}
    const{me,mine}=await caseScope(req,env,role)
    return jsonR({role,me,snsChoices:SNS_CHOICES,snsTimings:SNS_TIMINGS,cases:cases.filter(mine).map(c=>caseView(c,role,slotForCase(c,slots,cases),env)),weddingTimes:await getWeddingTimes(env),caseOptions:await getCaseOptions(env),
      planners:[...new Set([...planners.map(p=>p.name),...(tmr.planners||[])])],plannerColors:(await env.ALBUMS.get('staff-colors','json'))||{},
      tmr:{configured:!!(await env.ALBUMS.get('tmr:config','json'))?.sheetId,at:tmr.at||null,error:tmr.error||null,
        unmatched:(tmr.unmatched||[]).filter(b=>mine(b)&&!cases.some(c=>(c.tmr||[]).some(x=>x.id===b.id)))},  // 前回の読み取りの後に紐づけたものは除く
      ...(role==='admin'?{backup:(await env.ALBUMS.get(BACKUP,'json'))||{},deleted:(await listDeletedCases(env).catch(e=>{console.error('deleted cases read failed',e);return[]})).map(d=>({id:d.case.id,weddingDate:d.case.weddingDate,families:d.case.families,at:d.at,by:d.by})),seenAt:(await env.ALBUMS.get('cases-seenAt'))||null,line:lineConfigured(await getLineConfig(env,'customer')),
        mail:mailConfigured(await getMailConfig(env))||Object.values(await getMailSenders(env)).some(s=>s.url),plannerEmails:planners}:{})})
  }
  if(path==='/api/admin/cases'&&req.method==='POST'){
    const r=await registerCase(env,body,role)
    return r.res||jsonR({ok:true,id:r.saved.id,linked:r.linked,similar:r.similar})
  }
  // 以前からいるお客様などに、手でアルバムのフォルダとURLを用意する
  if(path==='/api/admin/cases/album'&&req.method==='POST'){
    const c=await getCase(env,String(body.id||''))
    if(!c)return errR('見つかりません',404)
    if(!env.DRIVE_ROOT_FOLDER_ID)return errR('アルバム置き場が未設定です')
    const slots=await listSlots(env),old=await getSlot(env,c.id),cases=await listCases(env),shown=slotForCase(c,slots,cases),done=(token,existing)=>jsonR({ok:true,url:`${env.SITE_URL}/a/${token}`,existing})
    if(shown){
      const t=shown.linked||shown.token
      if(!shown.filled&&!shown.linked||await getAlbum(env,t))return done(t,true)
      if(!shown.filled||shown.linked&&await getAlbum(env,shown.token)){await putSlot(env,shown.caseId,{...shown,linked:null});return done(shown.token,true)}
    }
    const{customerCategories}=await getSystemSettings(env),same=existingAlbumOf(c,cases,await listAlbums(env),slots,customerCategories)
    if(same){await putSlot(env,c.id,{at:new Date().toISOString(),token:same.token,filled:true});return done(same.token,true)}
    if(old?.token)await dropSlot(env,old)  // アルバムを消したあとに、もう一度用意する
    const s=await createSlot(env,c,await getAccessToken(env,false))
    return s?done(s.token,false):errR('アルバムを用意しているところです。少し待ってから、もう一度確認してください',409)
  }
  // 作成済みのアルバムから選んで紐づける（通知はしない）。GETは選べるアルバムの一覧
  if(path==='/api/admin/cases/albums'&&req.method==='GET'){
    const c=await getCase(env,new URL(req.url).searchParams.get('id')||'')
    if(!c)return errR('見つかりません',404)
    const[{customerCategories},albums,cases,slots]=await Promise.all([getSystemSettings(env),listAlbums(env),listCases(env),listSlots(env)])
    const slot=slotForCase(c,slots,cases),mine=new Set([...linkedTokens(c),...(slot?[slot.linked||slot.token]:[])]),days=[c.weddingDate,...caseMaedoriDates(c)]
    return jsonR({albums:albums.filter(a=>!mine.has(a.token)&&isLinkableAlbum(a,role,customerCategories)).map(a=>{
      const by=cases.find(x=>x.id!==c.id&&linkedTokens(x).includes(a.token)),fixed=by?null:albumSlotOwner(a.token,c,cases,slots),date=albumDate(a)
      const told=by||fixed?null:cases.find(x=>x.id!==c.id&&(x.notified||[]).some(n=>n.token===a.token))
      return{token:a.token,name:a.name,date,active:isAlbumActive(a),near:days.includes(date)||surnameMatches(albumNameSurnames(a.name),familySurnames(c.families))>0,
        linkedTo:by?.families||null,fixedTo:fixed?.families||null,notifiedTo:told?.families||null}
    }).sort((x,y)=>String(y.date||'').localeCompare(String(x.date||'')))})
  }
  if((path==='/api/admin/cases/album-link'||path==='/api/admin/cases/album-unlink')&&req.method==='POST'){
    const c=await getCase(env,String(body.id||'')),token=String(body.token||''),now=new Date().toISOString()
    if(!c)return errR('見つかりません',404)
    if(path.endsWith('unlink')){
      if(!linkedTokens(c).includes(token))return errR('この紐づけは、すでに外れています',404)
      await putCase(env,{...c,albums:c.albums.filter(a=>a.token!==token),updatedAt:now})
      return jsonR({ok:true})
    }
    const a=token&&await getAlbum(env,token),{customerCategories}=await getSystemSettings(env)
    if(!a||!isLinkableAlbum(a,role,customerCategories))return errR('アルバムが見つかりません。画面を開き直してください',404)
    const[cases,slots]=await Promise.all([listCases(env),listSlots(env)]),fixed=albumSlotOwner(token,c,cases,slots)
    if(fixed)return errR(`このアルバムは「${fixed.families}さま」のアルバムとして登録されているため、紐づけられません`,409)
    // confirmed：カレンダーの行が別のご両家に書き換えられても、このお客様の内容（とアルバム）が別の方に変わらないようにする
    await putCase(env,{...c,confirmed:true,updatedAt:now,albums:[...(c.albums||[]).filter(x=>x.token!==token),{token,date:albumDate(a),at:now,by:role==='admin'?'管理者':'プランナー'}]})
    // 先に紐づけてから、ほかのお客様から外す
    for(const x of cases)if(x.id!==c.id&&linkedTokens(x).includes(token))await putCase(env,{...x,albums:x.albums.filter(y=>y.token!==token),updatedAt:now})
    return jsonR({ok:true})
  }
  if(path==='/api/admin/cases/sync'&&req.method==='POST'){
    const st=await syncTmr(env)
    return st?(st.error?errR(st.error):jsonR({ok:true,at:st.at})):errR('TMR受注カレンダーが未設定です')
  }
  // お客様の詳細に出す、タスク・前撮りのご案内（extra）と、カレンダーにある予定（plan）。どちらも受注カレンダーの「顧客情報の編集」と同じ内容
  const xm=path.match(/^\/api\/admin\/cases\/([a-z0-9]+)\/(extra|plan|tasks|shoot)$/)
  if(xm){
    const c=await getCase(env,xm[1]),origin=new URL(req.url).origin
    if(!c)return errR('お客さまが見つかりません。画面を読み込み直してください',404)
    if(req.method==='GET'&&xm[2]==='plan')return jsonR({plan:await casePlan(env,c).catch(e=>{console.error('calendar plan failed',e);return null})})
    if(req.method==='GET'&&xm[2]==='extra'){
      const[tasks,shoot]=await Promise.all([calendarTasks(env,c),calendarShoot(env,c,origin)].map(p=>p.catch(e=>{console.error('case extra failed',e);return null})))
      return jsonR({tasks,shoot})
    }
    if(req.method==='POST'&&xm[2]==='tasks')return await changeTasks(env,c,body)||jsonR({tasks:await calendarTasks(env,c)})
    if(req.method==='POST'&&xm[2]==='shoot'){
      // 送る日時は、画面の内容ではなく、カレンダーに保存されている案件から取る
      const ask={op:body.op,at:body.at,now:body.now}
      if(body.op==='send'){
        ask.booking=(await casePlan(env,c).catch(e=>{console.error('calendar plan failed',e);return null}))?.bookings.find(b=>b.id===String(body.bookingId))
        if(!ask.booking)return errR('カレンダーの案件を確認できませんでした。画面を開き直して、もう一度お試しください')
      }
      return await changeShoot(env,c,ask)||jsonR({shoot:await calendarShoot(env,c,origin)})
    }
    return errR('Not found',404)
  }
  const m=path.match(/^\/api\/admin\/cases\/([a-z0-9]+)(\/merge)?$/)
  if(m&&!m[2]&&(req.method==='PATCH'||req.method==='DELETE')){
    const c=await getCase(env,m[1])
    if(!c)return errR('見つかりません',404)
    if(req.method==='PATCH'){
      // SNS掲載の同意の手動入力（sns が '' なら取り消して、LINEの回答に戻す）。掲載タイミングは、分からなければ空でもよい
      if('sns'in body){
        const ans=body.sns===''?{v:'',when:[]}:validSns(body.sns)?{v:body.sns,when:body.sns==='ng'?[]:Object.keys(SNS_TIMINGS).filter(k=>Array.isArray(body.snsWhen)&&body.snsWhen.includes(k))}:null
        if(!ans)return errR('SNS掲載の回答を確認してください')
        const cur={...ans,at:new Date().toISOString(),by:role==='admin'?'管理者':'プランナー'}
        c.sns={...cur,log:[...(c.sns?.log||[]),cur].slice(-100)}
      }
      const err=await updateCase(env,c,body,role)
      if(!err&&c.sns&&['sns','weddingDate','families'].some(k=>k in body))ctx.waitUntil(pushConsents(env,[[`case-${c.id}`,consentRow(caseConsent(c))]]))
      return err?errR(err):jsonR({ok:true})
    }
    await removeCase(env,c,role==='admin'?'管理者':'プランナー')
    return jsonR({ok:true})
  }
  // SNS掲載の同意の記録（お客様の情報が消えた後も残る）。idを付けると、回答の履歴
  if(path==='/api/admin/cases/consents'&&req.method==='GET'){
    const id=new URL(req.url).searchParams.get('id')
    if(!id){
      let list=await listConsents(env)
      if(role!=='admin'){
        const{mine}=await caseScope(req,env,role),ids=new Set((await casesWithCustomers(env)).filter(mine).flatMap(c=>[`case-${c.id}`,...c.customers.map(r=>r.userId)]))
        list=list.filter(r=>ids.has(r.id))
      }
      return jsonR({list,...(role==='admin'?{sheet:(await env.ALBUMS.get(CONSENT_SHEET,'json'))||{}}:{})})
    }
    const r=/^(U[0-9A-Za-z]+|case-[a-z0-9]+)$/.test(id)&&(await env.ALBUMS.get(CONSENT+id,'json')||await env.ALBUMS.get(lineCustomerKey(id),'json'))
    return r&&r.sns?jsonR({log:(r.sns.log||[r.sns]).map(x=>({label:snsText(x)||SNS_UNDONE,at:x.at,by:x.by}))}):errR('見つかりません',404)
  }
  // 今すぐスプレッドシートに書き出す（ふだんは回答のたびと、1日1回）
  if(path==='/api/admin/cases/consents/sheet'&&req.method==='POST'){
    if(role!=='admin')return errR('Unauthorized',401)
    const st=await pushConsents(env,await consentRows(env))
    return st.error?errR(st.error,502):jsonR({sheet:st})
  }
  // お客様情報のバックアップを、今すぐ更新する（ふだんは1時間ごと）
  if(path==='/api/admin/cases/backup'&&req.method==='POST'){
    if(role!=='admin')return errR('Unauthorized',401)
    const st=await pushBackup(env)
    return st.error?errR(st.error,502):jsonR({backup:st})
  }
  if(path==='/api/admin/cases/restore'&&req.method==='POST'){
    if(role!=='admin')return errR('Unauthorized',401)
    return await restoreCase(env,String(body.id||''))||jsonR({ok:true})
  }
  if(path==='/api/admin/cases/seen'&&req.method==='POST'){
    if(role!=='admin')return errR('Unauthorized',401)
    const at=new Date().toISOString()
    await env.ALBUMS.put('cases-seenAt',at)
    return jsonR({seenAt:at})
  }
  // 同じお客様が2件に分かれたとき、from を m[1] にまとめる
  if(m&&m[2]&&req.method==='POST'){
    const into=await getCase(env,m[1]),from=await getCase(env,String(body.from||''))
    if(!into||!from||into.id===from.id)return errR('まとめる相手が見つかりません',404)
    const moving=(await listLineCustomers(env)).filter(r=>r.caseId===from.id)
    await putCase(env,{...mergeByHand(into,from,moving.map(r=>r.userId)),confirmed:true})
    for(const r of moving)await env.ALBUMS.put(lineCustomerKey(r.userId),JSON.stringify({...r,caseId:into.id,linkOk:linkSignature(r,into)}))
    await deleteCase(env,from.id)
    await syncTmr(env)
    return jsonR({ok:true})
  }
  // カレンダーの予約の一覧（手で紐づけるときに選ぶ）。今の紐づき先も返す
  if(path==='/api/admin/cases/bookings'&&req.method==='GET'){
    const cfg=await env.ALBUMS.get('tmr:config','json')
    if(!cfg?.sheetId)return errR('TMR受注カレンダーが未設定です')
    let rows;try{rows=await fetchTmrBookings(env,cfg.sheetId)}catch(e){return errR(e.message)}
    const cases=await listCases(env),from=addYears(jstToday(),-1)
    return jsonR({bookings:rows.filter(b=>b.date&&b.date>=from).map(b=>{
      const c=cases.find(c=>(c.tmr||[]).some(x=>x.id===b.id))
      return{...tmrEntry(b),caseId:c?.id||null,caseFamilies:c?.families||null}
    }).sort((x,y)=>x.date.localeCompare(y.date))})
  }
  // 選んだ予約を、このお客様に紐づける
  if(path==='/api/admin/cases/attach'&&req.method==='POST'){
    const cfg=await env.ALBUMS.get('tmr:config','json')
    if(!cfg?.sheetId)return errR('TMR受注カレンダーが未設定です')
    let rows;try{rows=await fetchTmrBookings(env,cfg.sheetId)}catch(e){return errR(e.message)}
    const b=rows.find(b=>b.id===String(body.bookingId||'')),c=await getCase(env,String(body.id||''))
    if(!b||!c)return errR(b?'お客さまが見つかりません':'予約が見つかりません。カレンダーから削除された可能性があります',404)
    return jsonR({ok:true,left:(await attachBooking(env,c,b)).left})
  }
  // 間違って紐づいた予約を外して、予約の内容で別のお客様として登録する
  if(path==='/api/admin/cases/detach'&&req.method==='POST'){
    const c=await getCase(env,String(body.id||'')),b=c?.tmr?.find(b=>b.id===body.bookingId)
    if(!b)return errR('見つかりません',404)
    const m=(c.merged||[]).find(m=>(m.from.tmr||[]).some(x=>x.id===b.id))
    if(m){const id=await undoMerge(env,c,m);await syncTmr(env);return jsonR({ok:true,id})}
    await putCase(env,{...c,tmr:c.tmr.filter(x=>x!==b)})
    if(!b.weddingDate||!b.families)return jsonR({ok:true})  // 挙式日やお名前のない予約からは、お客様を作れない
    const cases=await listCases(env),n=findMatchingCase(cases,b.weddingDate,b.families,c.id)||{...await newTmrCase(cases,b,new Date().toISOString()),confirmed:true}
    await putCase(env,{...n,tmr:[...(n.tmr||[]).filter(x=>x.id!==b.id),tmrEntry(b)]})
    return jsonR({ok:true,id:n.id})
  }
  // 入力の食い違いを確認したうえで、この紐づけで正しいと決める
  if(path==='/api/admin/cases/link-ok'&&req.method==='POST'){
    const r=await env.ALBUMS.get(lineCustomerKey(String(body.userId||'')),'json')
    if(!r)return errR('見つかりません',404)
    const c=r.caseId&&await getCase(env,r.caseId)
    if(!c)return errR('見つかりません',404)
    await env.ALBUMS.put(lineCustomerKey(r.userId),JSON.stringify({...r,linkOk:linkSignature(r,c)}))
    return jsonR({ok:true})
  }
  // 間違って紐づいたLINE登録を、別のお客様として分ける
  if(path==='/api/admin/cases/unlink'&&req.method==='POST'){
    const r=await env.ALBUMS.get(lineCustomerKey(String(body.userId||'')),'json')
    if(!r)return errR('見つかりません',404)
    const on=r.caseId&&await getCase(env,r.caseId),m=(on?.merged||[]).find(m=>m.userIds.includes(r.userId))
    if(m){const id=await undoMerge(env,on,m);await syncTmr(env);return jsonR({ok:true,id})}
    const now=new Date().toISOString(),lid=await lineCaseId(r.userId)
    // 今のマスタがこの登録から作ったものなら、同じIDを使えないので新しいIDにする
    const id=r.caseId===lid||await getCase(env,lid)?`c${genToken(12)}`:lid
    // このお客様の予約が今のマスタに付いていれば、一緒に移す
    const old=r.caseId?await getCase(env,r.caseId):null
    const mine=(old?.tmr||[]).filter(b=>b.weddingDate===r.weddingDate&&sameFamilies(b.families,r.name)&&!sameFamilies(b.families,old.families))
    if(mine.length)await putCase(env,{...old,tmr:old.tmr.filter(b=>!mine.includes(b))})
    await putCase(env,{id,source:'line',confirmed:true,planner:'',tmr:mine,notified:[],memo:'',adminMemo:'',weddingDate:r.weddingDate,families:r.name,createdAt:now,updatedAt:now})
    await env.ALBUMS.put(lineCustomerKey(r.userId),JSON.stringify({...r,caseId:id,linkOk:undefined}))
    await syncTmr(env)
    return jsonR({ok:true,id})
  }
  return errR('Not found',404)
}
// ── 受注カレンダー（GAS）からの読み書き ──
// 連携キーを知っているカレンダーだけに、挙式チップの表示に要る項目と、担当のメールアドレスを渡す
async function getCalendarKey(env,renew){
  let key=renew?null:await env.ALBUMS.get('calendar:key')
  if(!key){key=genSessionToken();await env.ALBUMS.put('calendar:key',key)}
  return key
}
const calendarWedding=c=>({id:c.id,date:c.weddingDate,time:c.weddingTime||null,style:c.weddingStyle||null,venue:c.venue||null,families:c.families,staff:casePlanner(c),bookings:(c.tmr||[]).map(b=>b.id),
  // 手で入れた前撮り日。同じ日の予約がカレンダーにあれば、そちらのチップが出ているので渡さない
  maedori:c.maedoriDate&&!(c.tmr||[]).some(b=>b.date===c.maedoriDate)?c.maedoriDate:null})
// 受注カレンダーで見る・直すお客様のメールアドレス。お客様がLINEで登録したものと、マスタに手で入れたもの。
// LINEの利用者IDはカレンダーに渡さず、代わりの記号（key）で区別する
async function calendarMails(env,c){
  const line=await Promise.all((await listLineCustomers(env)).filter(r=>r.caseId===c.id).map(async r=>({key:(await sha256hex(r.userId)).slice(0,16),userId:r.userId,name:r.name,email:r.email||''})))
  return[...line,...(c.email||!line.length?[{key:'case',userId:null,name:'',email:c.email||''}]:[])]
}
async function setLineCustomerEmail(env,userId,email){
  const key=lineCustomerKey(userId),rec=await env.ALBUMS.get(key,'json')
  if(rec)await env.ALBUMS.put(key,JSON.stringify({...rec,email}))
  return!!rec
}
async function handleCalendar(req,env,path){
  const saved=await env.ALBUMS.get('calendar:key'),given=req.headers.get('x-calendar-key')||''
  // 長さや途中までの一致が応答時間に出ないよう、ハッシュどうしを比べる
  if(!saved||await sha256hex(given)!==await sha256hex(saved))return errR('連携キーが正しくありません（作り直した直後は、1分ほど待ってからお試しください）',401)
  if(path==='/api/calendar/weddings'&&req.method==='GET')
  {
    const p=await readPlanners(env)
    return jsonR({weddings:(await listCases(env)).filter(c=>c.weddingDate).map(calendarWedding),synced:!!p.synced,staff:p.list.map(({id,name})=>({id,name}))})
  }
  // カレンダーは、確かめるときに自分のURLも知らせてくる。管理画面からのリンクに使う（URLを知っていれば閲覧専用の画面を開けるため、公開しているこのコードには書かない）
  // 会社アカウントのURL（/a/ドメイン/macros/ や /a/macros/ドメイン/）で届いても、ほかのアカウントで開ける形にそろえる
  const calId=(req.headers.get('x-calendar-url')||'').match(/^https:\/\/script\.google\.com\/(?:a\/macros\/[a-z0-9.-]+|a\/[a-z0-9.-]+\/macros|macros)\/s\/([A-Za-z0-9_-]+)\/exec$/)?.[1],calUrl=calId?`https://script.google.com/macros/s/${calId}/exec`:''
  if(path==='/api/calendar/auth'&&calUrl&&await env.ALBUMS.get('calendar:url')!==calUrl)await env.ALBUMS.put('calendar:url',calUrl)
  if(path==='/api/calendar/auth'&&req.method==='GET')return jsonR({ver:(await getCalendarPassword(env))?.ver||'',partnerVer:(await getCalendarPassword(env,true))?.ver||'',
    // ログインできるプランナー（担当マスタから外すと、ログイン中でも使えなくなる）
    planners:(await getPlanners(env)).filter(p=>p.email).map(p=>p.id),testVer:(await getTestPlanner(env))?.ver||''})
  if(path==='/api/calendar/login'&&req.method==='POST'){
    const body=await req.json().catch(()=>({})),pw=await getCalendarPassword(env,body.partner===true),mail=normalizeEmail(body.email)
    const real=!!pw&&await verifySecret(String(body.password||''),pw.hash)
    if(!real&&body.partner===true){
      const t=await getTestPlanner(env),m=normalizeEmail(body.email)
      if(t&&m===t.email&&await verifySecret(String(body.password||''),t.hash))return jsonR({ok:true,ver:t.ver,planner:t.id})
    }
    if(!pw)return jsonR({ok:false,unset:true})
    // アドレスが違うときは、パスワードが合っていても知らせない（アドレスを変えながら、パスワードを試し続けられないように）
    if(body.partner!==true){
      // 管理アカウントのメールアドレスがまだ登録されていない間は、締め出さないようにパスワードだけで通す
      const adminMail=await env.ALBUMS.get(CALENDAR_ADMIN_EMAIL)
      return jsonR(real&&(!adminMail||mail===adminMail)?{ok:true,ver:pw.ver,noEmail:!adminMail}:{ok:false})
    }
    // プランナーは、担当マスタのメールアドレスも一致したときだけ
    const planner=real&&mail&&(await getPlanners(env)).find(p=>p.email===mail)
    return jsonR(planner?{ok:true,ver:pw.ver,planner:planner.id}:{ok:false})
  }
  // カレンダーでログアウトしたら、そこから引き継いだ管理画面のログインも切る
  if(path==='/api/calendar/logout'&&req.method==='POST'){
    const sid=String((await req.json().catch(()=>({}))).sid||'')
    if(!/^[a-f0-9]{32}$/.test(sid))return errR('Not found',404)
    const page=await env.ALBUMS.list({prefix:`session:${sid}`})
    await Promise.all(page.keys.map(k=>env.ALBUMS.delete(k.name)))
    return jsonR({ok:true})
  }
  // カレンダーの挙式チップから、お客様の内容を見る・直す
  const cm=path.match(/^\/api\/calendar\/customers\/([a-z0-9]+)$/)
  if(cm&&(req.method==='GET'||req.method==='POST')){
    // メールアドレスは、パスワードを付けたカレンダーが、ログイン済みの人のために頼んだときだけ渡す
    const withMails=new URL(req.url).searchParams.get('mails')==='1'&&!!await getCalendarPassword(env)
    const c=await getCase(env,cm[1])
    if(!c)return errR('お客さまが見つかりません。顧客マスタから削除された可能性があります',404)
    if(req.method==='POST'){
      const b=await req.json().catch(()=>({})),next={}
      for(const [k,to] of Object.entries({date:'weddingDate',time:'weddingTime',style:'weddingStyle',venue:'venue',families:'families',staff:'planner',maedori:'maedoriDate',memo:'memo'}))if(k in b)next[to]=b[k]
      // メールアドレスは { key: 新しいアドレス } で受け取る。すべて確かめてから保存する
      const mails=withMails&&b.mails&&typeof b.mails==='object'?Object.entries(b.mails):[],known=mails.length?await calendarMails(env,c):[],lineMails=[]
      for(const [k,v] of mails){
        const m=known.find(x=>x.key===k),email=String(v||'').trim()?normalizeEmail(v):null
        if(!m)return errR('お客さまの登録が変わりました。画面を開き直してください',409)
        if(String(v||'').trim()&&!email)return errR('メールアドレスを確認してください')
        if(m.userId)lineMails.push([m.userId,email]);else next.email=email
      }
      const err=Object.keys(next).length?await updateCase(env,c,next,'planner'):null
      if(err)return errR(err)
      for(const [userId,email] of lineMails)await setLineCustomerEmail(env,userId,email)
      return jsonR({ok:true,wedding:calendarWedding(await getCase(env,c.id)||c)})
    }
    // 一覧（weddings）には入れていない、メモと手で入れた前撮り日も返す。担当は、手で選んだものと予約のものを分けて返す
    // アルバムが読めなくても、お客様の内容は返す
    const found=await albumsForCase(env,c).catch(e=>{console.error('albums for case failed',e);return{albums:null}})
    return jsonR({customer:{...calendarWedding(c),...found,maedoriDates:caseMaedoriDates(c),staff:c.planner||'',bookedStaff:casePlanner({...c,planner:''}),maedori:c.maedoriDate||null,bookedMaedori:c.maedoriDate?[]:caseMaedoriDates(c),memo:c.memo||'',
      ...(withMails?{mails:(await calendarMails(env,c)).map(({userId,...m})=>m),sns:caseSns(c,(await listLineCustomers(env)).filter(r=>r.caseId===c.id)),tasks:await calendarTasks(env,c).catch(e=>{console.error('tasks read failed',e);return null}),
        shoot:await calendarShoot(env,c,new URL(req.url).origin).catch(e=>{console.error('shoot read failed',e);return null})}:{})}})
  }
  // お客様のタスクと、前撮りのご案内。パスワードを付けたカレンダーが、ログイン済みの人のために頼んだときだけ扱う
  const tm=path.match(/^\/api\/calendar\/customers\/([a-z0-9]+)\/(tasks|shoot)$/)
  if(tm&&req.method==='POST'){
    if(new URL(req.url).searchParams.get('mails')!=='1'||!await getCalendarPassword(env))return errR('受注カレンダーのパスワードを設定すると使えます',403)
    const c=await getCase(env,tm[1])
    if(!c)return errR('お客さまが見つかりません。顧客マスタから削除された可能性があります',404)
    const b=await req.json().catch(()=>({}))
    if(tm[2]==='shoot')return await changeShoot(env,c,b)||jsonR({shoot:await calendarShoot(env,c,new URL(req.url).origin)})
    return await changeTasks(env,c,b)||jsonR({tasks:await calendarTasks(env,c)})
  }
  // タスクの定型リスト（ひな形）。期限は「挙式の◯日前」か、なし
  // 通知のオンオフ（アルバムの自動作成のエラーを除く）。受注カレンダーの設定から変える
  if(path==='/api/calendar/notify-settings'&&(req.method==='GET'||req.method==='POST')){
    const error=req.method==='POST'&&await saveNotify(env,await req.json().catch(()=>({})),true)
    if(error)return errR(error)
    const{mailReady,kinds}=await notifyPage(env,true)
    return jsonR({mailReady,kinds})
  }
  // LINEを送る時間帯。管理画面の「送る時間帯」と同じ設定を、受注カレンダーの設定からも変える。POST は変えた分だけ {customer?,staff?}
  if(path==='/api/calendar/line-hours'&&(req.method==='GET'||req.method==='POST')){
    if(req.method==='POST'){
      const b=await req.json().catch(()=>({})),l=['customer','staff'].filter(who=>Object.hasOwn(b||{},who))
      if(l.some(who=>b[who]!==null&&!validHours(b[who])))return errR('時間帯を確認してください')
      for(const who of l)await saveHours(env,{who,range:b[who]})
    }
    const[customer,staff]=await Promise.all(['customer','staff'].map(w=>readHours(env,w)))
    return jsonR({hours:{customer,staff}})
  }
  if(path==='/api/calendar/task-templates'&&req.method==='GET')return jsonR({templates:await getTaskTemplates(env)})
  if(path==='/api/calendar/task-templates'&&req.method==='POST'){
    const{templates}=await req.json().catch(()=>({})),list=(Array.isArray(templates)?templates:[]).map(t=>readTaskInput({...t,date:null})),bad=list.find(x=>typeof x==='string')
    if(bad||list.length>40)return errR(bad||'定型リストは40件までです')
    await withRetry(()=>env.HERO_IMAGES.put(TASK_TEMPLATES,JSON.stringify(list.map(({title,note,days})=>({title,note,days})))))
    return jsonR({templates:await getTaskTemplates(env)})
  }
  // カレンダーの挙式の編集から、お客様を削除する。who：'admin' か、担当マスタのプランナーのID
  const dm=path.match(/^\/api\/calendar\/customers\/([a-z0-9]+)\/delete$/)
  if(dm&&req.method==='POST'){
    const{who}=await req.json().catch(()=>({})),c=await getCase(env,dm[1])
    if(!c)return errR('お客さまが見つかりません。すでに削除された可能性があります',404)
    await removeCase(env,c,who==='admin'?'管理者':(await getPlanners(env)).find(p=>p.id===who)?.name||'プランナー')
    return jsonR({ok:true})
  }
  // カレンダーの登録画面から、お客様だけを登録する
  if(path==='/api/calendar/customers'&&req.method==='POST'){
    const body=await req.json().catch(()=>({})),b=makeBooking(body)
    const r=await registerCase(env,{weddingDate:b.weddingDate,families:b.families,planner:b.planner,memo:body?.memo,weddingTime:body?.time,weddingStyle:body?.style,venue:body?.venue},'planner')
    return r.res||jsonR({ok:true,linked:r.linked,similar:r.similar,removed:[],left:null,wedding:calendarWedding(await getCase(env,r.saved.id)||r.saved)})
  }
  // 案件の画面で選んだお客様に、その予約を紐づける
  if(path==='/api/calendar/attach'&&req.method==='POST'){
    const body=await req.json().catch(()=>({})),b=makeBooking(body.booking)
    if(!b.id)return errR('予約が見つかりません',404)
    let c=null,similar=[]
    if(body.create){
      // 予約の内容で、新しいお客様を登録する。同じ挙式日・ご両家名の登録がもうあれば、そのお客様に紐づける
      const families=cleanFamilyNames(b.families)
      if(!b.weddingDate||!families)return errR('お客さまを登録するには、挙式日とご両家名が必要です')
      const time=normalizeTime(body.weddingTime)
      if(body.weddingTime&&!time)return errR('挙式時間を確認してください')
      const cases=await listCases(env),now=new Date().toISOString()
      // （この予約がすでに紐づいているお客様を優先する。通信が切れて送り直されても2件にならないように）
      c=cases.find(x=>(x.tmr||[]).some(t=>t.id===b.id)&&x.weddingDate===b.weddingDate&&sameFamilies(x.families,families,true))||findMatchingCase(cases,b.weddingDate,families,null,true)
      if(!c){
        c={id:`c${genToken(12)}`,source:'planner',confirmed:true,planner:'',tmr:[],notified:[],memo:'',weddingDate:b.weddingDate,families,createdAt:now,updatedAt:now}
        similar=cases.filter(x=>x.weddingDate===c.weddingDate&&surnameMatches(familySurnames(x.families),familySurnames(families)))
      }
      // すでにいるお客様の場合は、空いている項目だけを埋める
      for(const [k,v] of Object.entries({weddingTime:time,weddingStyle:cleanOption(body.weddingStyle),venue:cleanOption(body.venue)}))if(v&&!c[k])c[k]=v
    }else c=await getCase(env,String(body.caseId||''))
    if(!c)return errR('お客さまが見つかりません。顧客マスタから削除された可能性があります',404)
    const r=await attachBooking(env,c,b)
    return jsonR({ok:true,left:r.left,removed:r.removed,wedding:calendarWedding(r.saved),similar:similar.filter(x=>!r.removed.includes(x.id)).map(x=>x.families)})
  }
  // 担当の色（{担当名: '#rrggbb'}）。案件一覧・登録ページの色分けに使う
  if(path==='/api/calendar/staff-colors'&&req.method==='POST'){
    const body=await req.json().catch(()=>({})),all=body.colors&&typeof body.colors==='object'?Object.entries(body.colors).slice(0,60):[]
    await env.ALBUMS.put('staff-colors',JSON.stringify(Object.fromEntries(all.map(([n,v])=>[cleanPlannerName(n),v]).filter(([n,v])=>n&&/^#[0-9a-f]{6}$/i.test(v)))))
    return jsonR({ok:true})
  }
  if(path==='/api/calendar/case-options'&&req.method==='POST'){
    const body=await req.json().catch(()=>({})),next={}
    for(const k of['styles','venues']){
      const list=[...new Set((Array.isArray(body[k])?body[k]:[]).map(cleanOption).filter(Boolean))]
      if(list.length>10)return errR('選択肢は10件までです')
      if(list.length)next[k]=list  // 空なら最初の選択肢に戻す
    }
    await env.ALBUMS.put('case-options',JSON.stringify(next))
    return jsonR({ok:true})
  }
  if(path==='/api/calendar/wedding-times'&&req.method==='POST'){
    const body=await req.json().catch(()=>({})),raw=Array.isArray(body.times)?body.times:[],times=raw.map(normalizeTime)
    if(times.includes(null)||times.length>6)return errR('挙式時間の選択肢を確認してください（6件まで）')
    if(times.length)await env.ALBUMS.put('wedding-times',JSON.stringify([...new Set(times)]));else await env.ALBUMS.delete('wedding-times')  // 空なら最初の選択肢に戻す
    return jsonR({ok:true})
  }
  // 受注カレンダーのLINEグループに送る、自動の通知のオンオフ
  if(path==='/api/calendar/notify'&&req.method==='GET'){const{d}=await readNotify(env);return jsonR({...Object.fromEntries(Object.keys(NOTIFY_KINDS).filter(k=>'group'in NOTIFY_KINDS[k]).map(k=>[k,notifyOn(d,'group',k,'line',true)])),hold:!inHours(await readHours(env,'staff'))})}
  // 時間帯の外の通知を預かる。時間帯に入ったら、受注カレンダーに戻して送ってもらう（sendHeldLines）
  if(path==='/api/calendar/notify'&&req.method==='POST'){
    const b=await req.json().catch(()=>({})),text=String(b.text||'').slice(0,4900)
    if(!Object.hasOwn(NOTIFY_KINDS,String(b.kind))||!('group'in NOTIFY_KINDS[b.kind])||!text)return errR('通知の内容を確認してください')
    await holdLine(env,{t:'group',kind:b.kind,text})
    return jsonR({ok:true})
  }
  // 担当マスタ。受注カレンダーとこのシステムで同じ一覧を使う
  if(path==='/api/calendar/staff'&&req.method==='GET'){const p=await readPlanners(env);return jsonR({synced:!!p.synced,planners:p.list})}
  if(path==='/api/calendar/staff'&&req.method==='POST'){
    const body=await req.json().catch(()=>({}))
    // 最初の1回だけ、両方の一覧を合わせる（どちらかにしかいない担当も残す）
    if(Array.isArray(body.join)){
      const names=body.join.map(cleanPlannerName).filter(Boolean);let full=false
      await editPlanners(env,p=>{
        if(p.synced)return
        for(const n of names)if(!p.list.some(x=>x.name===n))p.list.push({id:genToken(12),name:n,email:''})
        full=p.list.length>30
        return full?null:{...p,synced:true}
      })
      if(full)return errR('担当は30人まで登録できます')
      const p=await readPlanners(env)
      return jsonR({synced:true,planners:p.list})
    }
    const{list,error}=await savePlanners(env,body)
    return error?errR(error):jsonR({synced:true,planners:list})
  }
  // 担当マスタを同期する前の受注カレンダー用。カレンダーの更新が済むまでの間も、メールアドレスを読み書きできるように残している
  if(path==='/api/calendar/planners'&&req.method==='GET')return jsonR({planners:(await getPlanners(env)).filter(p=>p.email)})
  if(path==='/api/calendar/planners'&&req.method==='POST'){
    const body=await req.json().catch(()=>({})),old=await getPlanners(env),changes=Array.isArray(body.changes)?body.changes.slice(0,60):[]
    const was=n=>old.find(p=>p.name===cleanPlannerName(n))
    const{list,error}=await savePlanners(env,{planners:changes.filter(c=>c?.email||was(c?.name)).map(c=>({...c,id:was(c?.name)?.id})),loaded:old.filter(p=>changes.some(c=>cleanPlannerName(c?.name)===p.name))})
    return error?errR(error):jsonR({planners:list.filter(p=>p.email)})
  }
  return errR('Not found',404)
}
// ── お客様との日程調整（/schedule のページ） ──
// 内容は受注カレンダー（GAS）にある。カレンダーのURLを知られると、ほかのお客様の予定まで見えてしまうので、
// ページにはURLを出さず、ここから連携キーで署名して問い合わせる
// 回答が届いたことを、担当のプランナーだけに知らせる。手段は設定「通知のオンオフ」のとおり（初期値は、LINEを登録していればLINE、していなければメール）。LINEに送れなかったときはメール。
// 担当が未定・アドレスがないときは、送信用Gmail自身に送る
async function notifyPlanner(env,kind,n){
  const staff=cleanPlannerName(n.staff),planner=n.test?await getTestPlanner(env):n.plannerId||staff?(await getPlanners(env)).find(p=>n.plannerId?p.id===n.plannerId:p.name===staff):null
  if(n.test&&!planner)return
  const[{d},pl,line]=await Promise.all([readNotify(env),readPlannerLine(env),getLineConfig(env)]),acc=planner?.id||'none',linked=!!planner&&lineConfigured(line)&&!!pl.d.links[planner.id]
  let mail=!n.mailed&&notifyOn(d,acc,kind,'mail',linked),sent=false
  if(linked&&notifyOn(d,acc,kind,'line',linked)){
    // 時間帯の外なら、LINEだけ預かる（mailed：メールは先に送ったので、あとでLINEに送れなくてもメールは重ねない）
    try{sent=inHours(await readHours(env,'staff'))?await linePlanner(env,planner,String(n.body||'')):!!await holdLine(env,{t:'planner',kind,n:{plannerId:planner.id,test:!!n.test,subject:n.subject,body:n.body,mailed:!!n.mailed||mail}})}catch(e){console.error('planner line failed',e)}
    if(!sent)mail=!n.mailed
  }
  if(!mail)return
  const cfg=await getMailConfig(env)
  if(!mailConfigured(cfg))return console.warn('schedule notice: mail is not configured')
  try{await callMailScript(cfg,{action:'send',to:planner?.email||cfg.account,name:await mailSenderName(env,cfg),subject:String(n.subject||'').replace(/\s+/g,' ').slice(0,150),body:String(n.body||'')})}
  catch(e){if(!sent)throw e;console.error('planner mail failed',e)}  // LINEで届いていれば、やり直さない（二重に届くため）
}
// LINEを登録していなければ false
async function linePlanner(env,planner,text){
  const cfg=await getLineConfig(env),link=(await readPlannerLine(env)).d.links[planner.id]
  if(!lineConfigured(cfg)||!link)return false
  await lineApi(env,cfg,'/v2/bot/message/push',{to:link.userId,messages:[{type:'text',text:text.slice(0,4900)}]})
  return true
}
// 受注カレンダー（GAS）に依頼を送る。連携キーで署名し、GASは5分以内の正しい署名だけを受け付ける。つながっていなければ null
async function callCalendar(env,kind,ask){
  const[calUrl,calKey]=await Promise.all([env.ALBUMS.get('calendar:url'),env.ALBUMS.get('calendar:key')])
  if(!calUrl||!calKey)return null
  const text=encodeURIComponent(JSON.stringify(ask)),at=Date.now()
  const r=await fetch(calUrl,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({[kind]:text,at,sig:await hmacHex(calKey,`${kind}.${at}.${text}`)})})
  return JSON.parse(await r.text())
}
// お客様の予定を、受注カレンダーから読む {meeting:打合せの種別名, bookings:[案件], schedulings:[日程調整]}。つながっていなければ null
async function casePlan(env,c){
  const v=(await callCalendar(env,'plan',{id:c.id,bookings:(c.tmr||[]).map(b=>b.id),date:c.weddingDate,families:c.families}))?.value
  if(!v)return null
  // 別のお客様に紐づけた日程調整は除く（紐づけた先が削除されていれば、挙式日とお名前が同じものとして残す）
  const other=[...new Set(v.schedulings.map(s=>s.caseId).filter(id=>id&&id!==c.id))],live=new Set()
  await Promise.all(other.map(async id=>{if(await getCase(env,id))live.add(id)}))
  return{...v,schedulings:v.schedulings.filter(s=>!live.has(s.caseId))}
}
async function handleSchedule(req,env,key,ctx){
  if(req.method!=='GET'&&req.method!=='POST')return errR('Not found',404)
  const ask={key}
  if(req.method==='POST'){
    const b=await req.json().catch(()=>({}))
    if(!b.answers||typeof b.answers!=='object'||Array.isArray(b.answers))return errR('回答を確認してください。')
    if(!await countTry(env,req.headers.get('CF-Connecting-IP')||'unknown','schedule',30))return errR('続けて送信されたため、しばらく受け付けできません。15分ほど待ってからお試しください。',429)
    ask.answers=b.answers;ask.comment=String(b.comment||'').slice(0,500)
    ask.replies=Object.fromEntries(Object.entries(b.replies&&typeof b.replies==='object'?b.replies:{}).slice(0,5).map(([q,a])=>[q.slice(0,100),String(a||'').slice(0,500)]))
  }
  let d
  try{d=await callCalendar(env,'schedule',ask)}catch(e){console.error('schedule relay failed',e);d={}}
  if(!d)return errR('ただいまこのページはご利用いただけません。',503)
  if(d.status===404)return errR('この日程調整は見つかりませんでした。お手数ですが、担当プランナーにお問い合わせください。',404)
  if(d.status===409)return jsonR({error:'日程の候補が変わりました。お手数ですが、もう一度ご確認ください。',schedule:d.value},409)
  if(!d.value)return errR('読み込みに失敗しました。時間をおいてもう一度お試しください。',502)
  if(d.notify)ctx.waitUntil(notifyPlanner(env,'schedule',d.notify).catch(e=>console.error('schedule notice failed',e)))
  return jsonR({schedule:d.value})
}
// ── お客様のタスク（/tasks のページ） ──
// プランナーが受注カレンダーでお客様の宿題を登録し、お客様はログイン不要の専用URLで、完了の印と一言を送る。
// 同時に書いても消えないように、お客様ごとに1つのR2オブジェクトを条件付きで書く。URLの鍵は「お客様のID-秘密の文字列」
const TASKS='tasks/',TASK_NOTICE='task-notice/',TASK_TEMPLATES='settings/task-templates',TASK_MAX=60
const cleanText=(v,n)=>String(v??'').replace(/\r\n?/g,'\n').trim().slice(0,n),cleanLine=(v,n)=>cleanText(v,n*2).replace(/\s+/g,' ').slice(0,n)
const readTasks=(env,caseId)=>readCaseDoc(env,TASKS,caseId)
async function readCaseDoc(env,prefix,caseId){
  const o=await env.HERO_IMAGES.get(prefix+caseId)
  return o?{doc:JSON.parse(await o.text()),etag:o.etag}:null
}
// 競合したら最新の内容に fn をかけ直す。fn が false を返したら書かない。create：なければ新しく作る
const updateTasks=(env,caseId,fn,create)=>updateCaseDoc(env,TASKS,caseId,fn,create&&{items:[]})
async function updateCaseDoc(env,prefix,caseId,fn,create){
  for(let i=0;i<6;i++){
    if(i)await new Promise(r=>setTimeout(r,60+Math.random()*200*i))
    const cur=await readCaseDoc(env,prefix,caseId)
    if(!cur&&!create)return null
    const doc=cur?.doc||{caseId,secret:genSessionToken().slice(0,32),noticedAt:'',...structuredClone(create)}
    if(fn(doc)===false)return doc
    if(await env.HERO_IMAGES.put(prefix+caseId,JSON.stringify(doc),{onlyIf:cur?{etagMatches:cur.etag}:new Headers({'If-None-Match':'*'})}))return doc
  }
  throw new Error('ほかの変更と重なりました。もう一度お試しください')
}
// お客様のタスク。登録をまとめたときは、まとめた元の登録の分も一緒に出す（お渡し済みのURLも、そのまま使えるように）
const caseTaskDocs=async(env,c)=>(await Promise.all([c.id,...lineage(c)].map(id=>readTasks(env,id)))).filter(Boolean).map(x=>x.doc)
async function deleteTasks(env,ids){
  const photos=(await Promise.all(ids.map(id=>listKeys(env,`${SHOOT_PHOTO}${id}/`)))).flat().map(o=>o.key)
  const keys=[...ids.flatMap(id=>[TASKS+id,TASK_NOTICE+id,SHOOT+id,SHOOT_NOTICE+id,SHOOT_SEND+id]),...photos]
  for(let i=0;i<keys.length;i+=1000)await env.HERO_IMAGES.delete(keys.slice(i,i+1000))
}
async function listKeys(env,prefix){
  let cursor;const out=[]
  do{const l=await env.HERO_IMAGES.list({prefix,cursor});out.push(...l.objects);cursor=l.truncated?l.cursor:null}while(cursor)
  return out
}
// 期限。「挙式の◯日前」は、挙式日が変わればずれるように、見るたびに計算する
function taskDue(t,c){
  if(t.date)return t.date
  if(t.days==null||!c.weddingDate)return null
  const d=new Date(`${c.weddingDate}T00:00:00Z`);d.setUTCDate(d.getUTCDate()-t.days);return d.toISOString().slice(0,10)
}
const byDue=(a,b)=>(a.due||'9999').localeCompare(b.due||'9999')||a.createdAt.localeCompare(b.createdAt)
const taskItems=(docs,c)=>docs.flatMap(d=>d.items).map(t=>({...t,due:taskDue(t,c)})).sort(byDue)
const tasksUrl=(env,d)=>`${env.SITE_URL}/tasks?k=${d.caseId}-${d.secret}`
async function getTaskTemplates(env){const o=await env.HERO_IMAGES.get(TASK_TEMPLATES);return o?JSON.parse(await o.text()):[]}
async function calendarTasks(env,c){
  const docs=await caseTaskDocs(env,c)
  return{url:docs[0]?tasksUrl(env,docs[0]):'',items:taskItems(docs,c),templates:await getTaskTemplates(env)}
}
// 画面から届いた1件を確かめる。期限は days（挙式の何日前）か date のどちらか。どちらもなければ期限なし。問題があれば文面を返す
function readTaskInput(b){
  const title=cleanLine(b?.title,60),note=cleanText(b?.note,500)
  if(!title)return'タスクの内容を入れてください'
  let days=null,date=null
  if(b.date){date=normalizeShootDate(b.date);if(!date)return'期限の日付を確認してください'}
  else if(b.days!=null&&b.days!==''){days=Number(b.days);if(!Number.isInteger(days)||days<0||days>730)return'期限は、挙式の0〜730日前で入れてください'}
  return{title,note,days,date}
}
// 受注カレンダーからの操作。問題があればエラーの応答を返す
async function changeTasks(env,c,b){
  const at=new Date().toISOString()
  if(b.op==='add'){
    const list=(Array.isArray(b.items)?b.items:[]).slice(0,TASK_MAX).map(readTaskInput),bad=list.find(x=>typeof x==='string')
    if(bad||!list.length)return errR(bad||'追加するタスクを選んでください')
    // すでにURLがあれば、そこに足す（まとめる前の登録のURLをお渡し済みのことがある）
    const home=(await caseTaskDocs(env,c))[0]?.caseId||c.id;let full=false
    await updateTasks(env,home,d=>{full=d.items.length+list.length>TASK_MAX;if(full)return false;d.items.push(...list.map((x,i)=>({id:genToken(10),...x,createdAt:new Date(Date.parse(at)+i).toISOString()})))},true)
    return full?errR(`タスクは${TASK_MAX}件までです`):null
  }
  const doc=(await caseTaskDocs(env,c)).find(d=>d.items.some(t=>t.id===b.id)),input=b.op==='save'?readTaskInput(b):null
  if(typeof input==='string')return errR(input)
  if(!doc||!['save','done','delete'].includes(b.op))return errR('タスクが見つかりません。画面を開き直してください',404)
  await updateTasks(env,doc.caseId,d=>{
    const t=d.items.find(t=>t.id===b.id);if(!t)return false
    if(b.op==='delete')d.items=d.items.filter(x=>x!==t)
    else if(b.op==='save')Object.assign(t,input)
    else if(b.done)Object.assign(t,{doneAt:at,doneBy:'staff'});else{delete t.doneAt;delete t.doneBy}
  })
  return null
}
// お客様のページ。項目はここで決めたものだけを返し、担当・連絡先・社内の内容は入れない
const tasksPage=(docs,c)=>({families:c.families,weddingDate:c.weddingDate,tasks:taskItems(docs,c).map(t=>({id:t.id,title:t.title,note:t.note,due:t.due,done:!!t.doneAt,reply:t.reply||''}))})
async function handleTasks(req,env,caseId,secret){
  const gone=()=>errR('このページは見つかりませんでした。お手数ですが、担当プランナーにお問い合わせください。',404)
  const own=await readTasks(env,caseId)
  if(!own||await sha256hex(own.doc.secret)!==await sha256hex(secret))return gone()
  // まとめた登録は、まとめた先のお客様を探す
  const c=await getCase(env,caseId)||(await listCases(env)).find(x=>lineage(x).includes(caseId))
  if(!c)return gone()
  if(req.method==='GET')return jsonR(tasksPage(await caseTaskDocs(env,c),c))
  if(req.method!=='POST')return errR('Not found',404)
  const b=await req.json().catch(()=>({})),at=new Date().toISOString()
  if(typeof b.done!=='boolean'&&typeof b.reply!=='string')return errR('送信内容を確認してください。')
  if(!await countTry(env,req.headers.get('CF-Connecting-IP')||'unknown','tasks',80))return errR('続けて送信されたため、しばらく受け付けできません。15分ほど待ってからお試しください。',429)
  const doc=(await caseTaskDocs(env,c)).find(d=>d.items.some(t=>t.id===b.id))
  let hit=false,changed=false
  if(doc)await updateTasks(env,doc.caseId,d=>{
    const t=d.items.find(t=>t.id===b.id);hit=!!t;changed=false
    if(!t)return false
    if(typeof b.done==='boolean'&&b.done!==!!t.doneAt){changed=true;if(b.done)Object.assign(t,{doneAt:at,doneBy:'customer'});else{delete t.doneAt;delete t.doneBy}}
    if(typeof b.reply==='string'&&cleanText(b.reply,500)!==(t.reply||'')){changed=true;t.reply=cleanText(b.reply,500);t.replyAt=at}
    return changed
  })
  if(!hit)return jsonR({error:'内容が変わりました。もう一度ご確認ください。',page:tasksPage(await caseTaskDocs(env,c),c)},409)
  // 続けて押されても通知が1通で済むように、ここでは印だけを付け、10分おきのCronでまとめて知らせる
  if(changed)await env.HERO_IMAGES.put(TASK_NOTICE+doc.caseId,JSON.stringify({first:Date.now()})).catch(e=>console.error('task notice mark failed',e))
  return jsonR(tasksPage(await caseTaskDocs(env,c),c))
}
// お客様の操作を、担当のプランナーにまとめて知らせる。操作が3分止まってから送る。送れなければ1日の間はやり直す
async function sendTaskNotices(env){
  for(const o of await listKeys(env,TASK_NOTICE)){
    if(Date.now()-new Date(o.uploaded).getTime()<3*60e3)continue
    const id=o.key.slice(TASK_NOTICE.length)
    try{
      const mark=await env.HERO_IMAGES.get(o.key),first=mark?JSON.parse(await mark.text()).first:0
      // 先に印を消す（送っている間に次の操作があれば、その印は残して次の回で送る）
      await env.HERO_IMAGES.delete(o.key)
      const cur=await readTasks(env,id),c=await getCase(env,id)||(await listCases(env)).find(x=>lineage(x).includes(id))
      if(!cur||!c)continue
      const since=cur.doc.noticedAt||'',done=cur.doc.items.filter(t=>t.doneBy==='customer'&&t.doneAt>since),said=cur.doc.items.filter(t=>t.reply&&t.replyAt>since)
      if(!done.length&&!said.length)continue
      const upTo=[...done.map(t=>t.doneAt),...said.map(t=>t.replyAt)].sort().pop(),who=`${c.families} 様`,url=await env.ALBUMS.get('calendar:url')
      try{
        await notifyPlanner(env,'tasks',{staff:casePlanner(c),subject:`【タスクの更新】${who}`,body:`${who}が、タスクを更新しました。\n挙式日：${c.weddingDate.replace(/-/g,'/')}\n担当：${casePlanner(c)||'未定'}`
          +(done.length?`\n\n■ 完了\n${done.map(t=>`・${t.title}`).join('\n')}`:'')+(said.length?`\n\n■ お客さまからの連絡\n${said.map(t=>`・${t.title}\n${t.reply}`).join('\n')}`:'')+(url?`\n\nカレンダーの挙式のチップから確認できます。\n${url}?mode=user`:'')})
      }catch(e){
        console.error('task notice failed',e)
        if(Date.now()-first<86400e3)await env.HERO_IMAGES.put(o.key,JSON.stringify({first}))
        continue
      }
      await updateTasks(env,id,d=>{d.noticedAt=upTo})
    }catch(e){console.error('task notice failed',e)}
  }
}
// ── 前撮りのご案内（/shoot のページ） ──
// 確定した前撮りの日程を、受注カレンダーのボタンからお客様のLINEに送り、撮影のリクエストを伺う。
// 回答は「参考写真を送る」「カメラマンと打合せ」「おまかせ」の3つで、トークのボタンだけで答えられる。要望の文章と変更は /shoot のページで受ける。
// 参考写真は、お客様がトークに直接送る（写真そのものは保存せず、届いたことだけを記録する）。
// 撮影の7日前までに回答か参考写真がなければ、1回だけ自動でLINEを送る。お客様ごとに1つのR2オブジェクトに持つ
//   booking：お知らせした予約 {id,date,time}。answer：{v,note,at,by}（by は customer か staff）。photoAt：お知らせのあと、トークに写真が届いた日時。
//   reserve：時間帯の外で押したときの、送信の予約 {booking,at,error}（SHOOT_SEND に印を付けて、Cronで送る）。sendError：予約した送信をあきらめた理由
//   photos：[{id,at}]（2027-01-01 にやめたアップロードで、すでに届いていた写真）
const SHOOT='shoot/',SHOOT_NOTICE='shoot-notice/',SHOOT_PHOTO='shoot-photo/',SHOOT_REMIND='shoot-remind/',SHOOT_SEND='shoot-send/',SHOOT_REMIND_DAYS=7
const SHOOT_ANSWERS={omakase:'おまかせでOK',photo:'リクエストあり（参考写真を送る）',meeting:'リクエストあり（カメラマンと打合せ希望）'}
const updateShoot=(env,id,fn,create)=>updateCaseDoc(env,SHOOT,id,fn,create&&{photos:[]})
// 「参考写真を送る」を選んだあと、写真も要望の文章もまだ届いていない
const shootPhotoWait=d=>d.answer?.v==='photo'&&!d.answer.note&&!d.photoAt&&!d.photos.length
// 登録をまとめたお客様は、まとめた元の登録の分も探す
async function shootDoc(env,c){
  for(const id of[c.id,...lineage(c)]){const x=await readCaseDoc(env,SHOOT,id);if(x)return x.doc}
  return null
}
const shiftDay=(ymd,n)=>{const d=new Date(`${ymd}T00:00:00Z`);d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10)}
const shootKey=d=>`${d.caseId}-${d.secret}`,shootUrl=(env,d,a='')=>`${env.SITE_URL}/shoot?k=${shootKey(d)}${a?`&a=${a}`:''}`
// LINEに送るURLは、登録フォームと同じLIFFで開く（line-form.html が /shoot へ移す）。LIFFを設定していなければ、ページのURLをそのまま送る
async function shootLineUrl(env,d,a=''){const id=await getLiffId(env);return id?`https://liff.line.me/${id}?shoot=${shootKey(d)}${a?`&a=${a}`:''}`:shootUrl(env,d,a)}
const shootWhen=b=>jpDateLabel(b.date)+(b.time?` ${b.time}`:'')
const shootRecipients=async(env,c)=>(await listLineCustomers(env)).filter(r=>r.caseId===c.id&&!r.blocked)
// 自動のリマインドを送る日。お知らせがすでに7日前以降だったときは送らない（null）
const shootRemindDay=d=>{const day=shiftDay(d.booking.date,-SHOOT_REMIND_DAYS);return new Date(Date.parse(d.sentAt)+9*3600e3).toISOString().slice(0,10)<day?day:null}
// トークに送るカード。kind：new（確定）/ change（日程の変更）/ remind（未回答のお願い）
async function shootCard(env,c,d,kind){
  const t=(text,o={})=>({type:'text',text,wrap:true,size:'sm',color:'#2b2418',...o})
  const title={new:'前撮りの日程が決まりました',change:'前撮りの日程が変わりました',remind:'前撮りの日が近づいてまいりました'}[kind],asked=!d.answer,wait=shootPhotoWait(d)
  const ask=kind==='remind'?'撮影のリクエストについて、まだご回答をいただいておりません。下のボタンからお知らせください。':'スムーズな撮影に向けて、撮影のリクエストがあるかをお知らせください。'
  const button=action=>({type:'button',height:'sm',style:'secondary',action})
  return{type:'flex',altText:`${title}：${shootWhen(d.booking)}`.slice(0,400),contents:{type:'bubble',
    body:{type:'box',layout:'vertical',spacing:'md',contents:[t(title,{weight:'bold',size:'md'}),t(`${c.families} 様`),
      t(shootWhen(d.booking),{weight:'bold',size:'lg',color:'#74652c'}),t(asked?ask:wait?'参考写真を、まだお預かりしておりません。このトークに、写真をそのままお送りください。':'いただいた撮影のリクエストは、そのまま承っております。変更される場合は、下のボタンからお知らせください。')]},
    footer:{type:'box',layout:'vertical',spacing:'sm',contents:asked?[
      button({type:'postback',label:'参考写真を送る',data:'shoot=photo',displayText:'参考写真を送ります'}),
      button({type:'postback',label:'カメラマンと打合せ希望',data:'shoot=meeting',displayText:'カメラマンとの打合せを希望'}),
      button({type:'postback',label:'おまかせでOK',data:'shoot=omakase',displayText:'撮影はおまかせでOK'})]
      :[button({type:'uri',label:'リクエストを確認・変更',uri:await shootLineUrl(env,d)})]}}}
}
// LINEを登録している方全員に送る。1人にも送れなければエラーにする
async function pushShoot(env,c,d,kind){
  const cfg=await getLineConfig(env,'customer'),to=lineConfigured(cfg)?await shootRecipients(env,c):[]
  if(!to.length)throw new Error('お客さまのLINEが登録されていないため、送れません（未登録か、ブロック中です）')
  const card=await shootCard(env,c,d,kind);let sent=0,error
  for(const r of to)try{await lineApi(env,cfg,'/v2/bot/message/push',{to:r.userId,messages:[card]});sent++}catch(e){error=e;console.error('shoot push failed',e)}
  if(!sent)throw error
  return sent
}
async function calendarShoot(env,c,origin){
  const d=await shootDoc(env,c),hours=await readHours(env,'customer'),x=d?.reserve
  const line=(await shootRecipients(env,c)).length,more={...(hours?{hours}:{}),...(x?{reserve:{...x.booking,at:nextHours(hours),error:x.error||''}}:{}),...(d?.sendError?{sendError:d.sendError}:{})}
  if(!d?.sentAt)return{line,...more}
  return{line,...more,url:shootUrl(env,d),booking:d.booking,sentAt:d.sentAt,answer:d.answer?{...d.answer,label:SHOOT_ANSWERS[d.answer.v]||''}:null,
    photos:d.photos.map(p=>`${origin}/api/shoot/${shootKey(d)}/photos/${p.id}`),photoWait:shootPhotoWait(d),photoAt:d.photoAt||null,remindDay:d.answer&&!shootPhotoWait(d)||d.remindedAt?null:shootRemindDay(d),remindedAt:d.remindedAt||null,remindError:d.remindError||''}
}
// 受注カレンダーからの操作。op：send（お知らせを送る。時間帯の外なら予約する。now なら時間帯の外でもすぐ送る）/ unreserve（予約を取り消す）/ close（回答済みにする）/ reopen（「回答済みにする」を取り消す）
// / reset（お客様の回答と、写真が届いた記録を消して未回答に戻す。at は画面に出ていた回答の日時で、そのあとに届いた回答は消さない）
async function changeShoot(env,c,b){
  const at=new Date().toISOString(),old=await shootDoc(env,c)
  if(b.op==='unreserve'){
    if(old?.reserve){await updateShoot(env,old.caseId,d=>{delete d.reserve});await env.HERO_IMAGES.delete(SHOOT_SEND+old.caseId)}
    return null
  }
  if(b.op==='close'||b.op==='reopen'){
    if(!old?.sentAt)return errR('まだお知らせを送っていません')
    await updateShoot(env,old.caseId,d=>{
      if(b.op==='close'){if(shootPhotoWait(d)){d.photoAt=at;return}if(d.answer)return false;d.answer={v:'staff',note:'',at,by:'staff'}}
      else{if(d.answer?.by!=='staff')return false;d.answer=null}
    })
    return null
  }
  if(b.op==='reset'){
    if(!old?.sentAt)return errR('まだお知らせを送っていません')
    let done=false
    const saved=await updateShoot(env,old.caseId,d=>{
      done=d.answer?.by==='customer'&&d.answer.at===b.at
      if(!done)return false
      d.answer=null;delete d.photoAt
    })
    if(!done)return errR('お客さまの回答が変わっています。画面を開き直して確認してください',409)
    // 回答済みの間に予定日を迎えると、リマインドの印は消えている。未回答に戻したので付け直す
    const day=saved.remindedAt?null:shootRemindDay(saved)
    if(day&&day>=jstToday())await env.HERO_IMAGES.put(`${SHOOT_REMIND}${day}_${saved.caseId}`,'1')
    return null
  }
  const bk=makeBooking(b.booking),time=normalizeTime(b.booking?.arrive)||''
  if(b.op!=='send'||!bk.id||!bk.date)return errR('前撮りの案件が見つかりません。画面を開き直してください')
  if(!/前撮/.test(bk.kind))return errR('お知らせできるのは、種別が「前撮り」の案件だけです')
  if(bk.date<jstToday())return errR('撮影日を過ぎています')
  // 確定した直後は、予約がまだお客様に紐づいていないことがある
  if(!(c.tmr||[]).some(x=>x.id===bk.id&&x.date===bk.date))c=(await attachBooking(env,c,bk)).saved
  const booking={id:bk.id,date:bk.date,time}
  if(b.now!==true&&!inHours(await readHours(env,'customer'))){
    if(!(await shootRecipients(env,c)).length)return errR('お客さまのLINEが登録されていないため、送れません（未登録か、ブロック中です）')
    const d=await updateShoot(env,old?.caseId||c.id,x=>{x.reserve={booking,at};delete x.sendError},true)
    await env.HERO_IMAGES.put(SHOOT_SEND+d.caseId,'1')
    return null
  }
  const changed=old?.sentAt&&(old.booking.date!==booking.date||old.booking.time!==time)
  // 送る前に鍵（URL）だけ作っておく。お知らせの記録は、送れてから書く
  const d=await updateShoot(env,old?.caseId||c.id,()=>old?false:undefined,true)
  try{await pushShoot(env,c,{...d,booking},changed?'change':'new')}catch(e){return errR(String(e.message||e))}
  const saved=await updateShoot(env,d.caseId,x=>{x.booking=booking;x.sentAt=at;delete x.remindError;delete x.reserve;delete x.sendError;if(changed||!old?.sentAt)delete x.remindedAt})
  const day=shootRemindDay(saved)
  if(day)await env.HERO_IMAGES.put(`${SHOOT_REMIND}${day}_${saved.caseId}`,'1')
  return null
}
// 同じミリ秒の更新でも、通知済みの時刻や直前の回答・写真より先に進める。
function nextShootAt(d){
  const last=Math.max(...[d.answer?.at,d.photoAt,d.noticedAt].map(s=>Date.parse(s)||0))
  return new Date(Math.max(Date.now(),last+1)).toISOString()
}
// 送信済みの相手は、この回答と参考写真の組み合わせにだけ有効。要望の本文は印に複製しない。
function shootNoticeState(d){
  const a=d.answer
  if(a?.by!=='customer')return null
  const photo=a.v==='omakase'?'':d.photoAt||''
  return{version:`${a.at}|${a.v}|${photo}`,upTo:photo>a.at?photo:a.at}
}
async function queueShootNotice(env,d){
  const {version}=shootNoticeState(d)
  await env.HERO_IMAGES.put(SHOOT_NOTICE+d.caseId,JSON.stringify({first:Date.now(),version}))
}
// 回答を保存する。fields：{v,note}。撮影日を過ぎていれば 'past'
async function answerShoot(env,d,{v,note}){
  if(d.booking.date<jstToday())return'past'
  let changed=false
  const saved=await updateShoot(env,d.caseId,x=>{
    const old=x.answer,next=v==='omakase'?'':note===undefined?old?.note||'':note
    changed=!old||old.by==='staff'||old.v!==v||old.note!==next
    if(!changed)return false
    x.answer={v,note:next,at:nextShootAt(x),by:'customer'}
  })
  if(changed&&saved)await queueShootNotice(env,saved)
  return null
}
// お知らせのあとで、トークに写真が届いた。届いたことだけを記録し、トークには返事をしない（続けて何枚も届くため）
async function noteShootPhoto(env,userId){
  const rec=await env.ALBUMS.get(lineCustomerKey(userId),'json'),c=rec?.caseId?await getCase(env,rec.caseId):null,d=c&&await shootDoc(env,c)
  if(!d?.sentAt||d.photoAt||d.booking.date<jstToday())return
  let added=false
  const saved=await updateShoot(env,d.caseId,x=>{
    added=!x.photoAt
    if(!added)return false
    x.photoAt=nextShootAt(x)
  })
  if(added&&['photo','meeting'].includes(saved?.answer?.v))await queueShootNotice(env,saved)
}
// トークのカードのボタン
async function handleShootPostback(env,cfg,ev,userId,v){
  const rec=await env.ALBUMS.get(lineCustomerKey(userId),'json'),c=rec?.caseId?await getCase(env,rec.caseId):null,d=c&&await shootDoc(env,c)
  if(!d?.sentAt||!Object.hasOwn(SHOOT_ANSWERS,v))return lineReply(env,cfg,ev.replyToken,'ご案内が見つかりませんでした。お手数ですが、このトークでご連絡ください。')
  if(await answerShoot(env,d,{v})==='past')return lineReply(env,cfg,ev.replyToken,'撮影日を過ぎているため、受け付けできませんでした。')
  return lineReply(env,cfg,ev.replyToken,(v==='omakase'?'承知しました。\n天候や会場の利用状況を考慮して、撮影をプランニングいたします。\n\n撮影当日までにリクエストやお持ち込みのアイテムが出てきた場合は、こちらからお知らせください。'
    :v==='photo'?'ありがとうございます。\nこのトークに、参考写真をそのままお送りください📷\n\n文章でのご要望は、こちらからお送りいただけます。'
    :'承知しました。\nカメラマンとの打合せの日時は、あらためてご連絡いたします。\n\n参考写真があれば、このトークにお送りください。ご希望の日時や内容は、こちらからお知らせいただけます。')+`\n${await shootLineUrl(env,d)}`)
}
// お客様のページ。項目はここで決めたものだけを返す
const shootPage=(c,d)=>({families:c.families,date:d.booking.date,time:d.booking.time,past:d.booking.date<jstToday(),
  answer:d.answer&&SHOOT_ANSWERS[d.answer.v]?{v:d.answer.v,note:d.answer.note}:null})
async function handleShoot(req,env,caseId,secret,photo){
  const gone=()=>errR('このページは見つかりませんでした。お手数ですが、公式LINEのトークでお問い合わせください。',404)
  const own=(await readCaseDoc(env,SHOOT,caseId))?.doc
  if(!own?.sentAt||await sha256hex(own.secret)!==await sha256hex(secret))return gone()
  const c=await getCase(env,caseId)||(await listCases(env)).find(x=>lineage(x).includes(caseId))
  if(!c)return gone()
  const key=id=>`${SHOOT_PHOTO}${caseId}/${id}`,page=async()=>jsonR(shootPage(c,(await readCaseDoc(env,SHOOT,caseId)).doc))
  if(req.method==='GET'){
    if(photo===undefined)return page()
    const o=own.photos.some(p=>p.id===photo)&&await env.HERO_IMAGES.get(key(photo))
    return o?new Response(o.body,{headers:{'Content-Type':'image/jpeg','X-Content-Type-Options':'nosniff','Cache-Control':'private, max-age=86400',...CORS}}):errR('Not found',404)
  }
  if(req.method!=='POST'||photo!==undefined)return errR('Not found',404)
  if(own.booking.date<jstToday())return errR('撮影日を過ぎているため、受け付けできません。')
  if(!await countTry(env,req.headers.get('CF-Connecting-IP')||'unknown','shoot',80))return errR('続けて送信されたため、しばらく受け付けできません。15分ほど待ってからお試しください。',429)
  const b=await req.json().catch(()=>({})),note=cleanText(b.note,1000)
  if(!Object.hasOwn(SHOOT_ANSWERS,String(b.v)))return errR('ご希望をお選びください。')
  await answerShoot(env,own,{v:b.v,note})
  return page()
}
// 回答を、担当のプランナーと、リクエストがあればスタッフ用のLINEに知らせる（どちらも、設定「通知のオンオフ」でオンの相手だけ）。送れなければ、送れなかったほうだけ1日の間はやり直す
async function sendShootNotices(env){
  for(const o of await listKeys(env,SHOOT_NOTICE)){
    if(Date.now()-new Date(o.uploaded).getTime()<3*60e3)continue
    const id=o.key.slice(SHOOT_NOTICE.length)
    const restore=data=>env.HERO_IMAGES.put(o.key,JSON.stringify(data),{onlyIf:{etagDoesNotMatch:'*'}})
    let pending
    try{
      const mark=await env.HERO_IMAGES.get(o.key)
      if(!mark)continue
      const data=JSON.parse(await mark.text())
      if(Date.now()-new Date(mark.uploaded).getTime()<3*60e3)continue
      await env.HERO_IMAGES.delete(o.key)
      pending=data
      const d=(await readCaseDoc(env,SHOOT,id))?.doc,c=await getCase(env,id)||(await listCases(env)).find(x=>lineage(x).includes(id)),a=d?.answer
      if(!c||a?.by!=='customer')continue
      // 回答と、そのあとに届いた写真のうち、まだ知らせていないもの
      const {version,upTo}=shootNoticeState(d)
      if(upTo<=(d.noticedAt||''))continue
      // 読み取りと削除の間に新しい印を消した場合も、最新の版で3分待ち直す。
      // すでに次の印があれば、そちらを優先する。
      if(data.version&&data.version!==version){
        await restore({first:Date.now(),version})
        continue
      }
      // 旧形式ではどの回答への送信か判別できないため、送信済みの扱いも期限も引き継がない。
      const same=data.version===version
      const first=same&&Number.isFinite(data.first)?data.first:Date.now()
      const ok=same&&Array.isArray(data.done)?['planner','staff'].filter(k=>data.done.includes(k)):[]
      pending={first,version,done:ok}
      const who=`${c.families} 様`,url=await env.ALBUMS.get('calendar:url')
      const body=`${who}から、前撮りのリクエストの回答が届きました。\n撮影日：${shootWhen(d.booking)}\n担当：${casePlanner(c)||'未定'}\n\n■ ${SHOOT_ANSWERS[a.v]}`
        +(a.note?`\n${a.note}`:'')+(a.v!=='omakase'&&d.photoAt?'\n参考写真が、公式LINEのトークに届いています。':shootPhotoWait(d)?'\n参考写真は、これから公式LINEのトークに届きます。':'')+(a.v==='meeting'?'\n\n打合せの日時を、お客さまにご連絡ください。':'')
      const send={
        planner:()=>notifyPlanner(env,'shoot',{staff:casePlanner(c),subject:`【前撮りの回答】${who}`,body:body+(url?`\n\nカレンダーの前撮りのチップから確認できます。\n${url}?mode=user`:'')}),
        staff:async()=>{if(a.v==='omakase')return;const r=await notifyLine(env,`📷 ${body}`,'shoot');if(r.skipped)throw new Error(r.skipped)},
      }
      for(const k in send)if(!ok.includes(k))try{await send[k]();ok.push(k)}catch(e){console.error(`shoot ${k} notice failed`,e)}
      if(ok.length<2&&Date.now()-first<86400e3){
        // その間に次の回答が届いていれば、そちらの印で両方に送る
        await restore(pending)
        continue
      }
      await updateShoot(env,id,x=>{
        if(shootNoticeState(x)?.version!==version||upTo<=(x.noticedAt||''))return false
        x.noticedAt=upTo
      })
    }catch(e){
      console.error('shoot notice failed',e)
      if(pending)await restore(pending).catch(err=>console.error('shoot notice restore failed',err))
    }
  }
}
// 予約したお知らせを、時間帯に入ってから送る。日時は、送るときにカレンダーに保存されているもの。送れなければ1日の間はやり直す
async function sendReservedShoots(env){
  const marks=await listKeys(env,SHOOT_SEND)
  if(!marks.length||!inHours(await readHours(env,'customer')))return
  for(const o of marks){
    const id=o.key.slice(SHOOT_SEND.length)
    try{
      const doc=(await readCaseDoc(env,SHOOT,id))?.doc,c=doc?.reserve&&(await getCase(env,id)||(await listCases(env)).find(x=>lineage(x).includes(id)))
      if(!c){await env.HERO_IMAGES.delete(o.key);continue}
      const give=async why=>{
        await updateShoot(env,id,x=>{delete x.reserve;x.sendError=why});await env.HERO_IMAGES.delete(o.key)
        await mailFailure(env,`【LINE未送信】${c.families} 様への前撮りの日程`,`予約していた前撮りの日程のお知らせ（LINE）を送れませんでした。\n${c.families} 様\n理由：${why}\n\n日程を確認して、受注カレンダーの前撮りのチップから、もう一度お送りください。`)
      }
      let why='',booking
      try{
        const plan=await casePlan(env,c)
        if(!plan)throw new Error('受注カレンダーの案件を確認できませんでした')
        booking=plan.bookings.find(b=>b.id===doc.reserve.booking.id)
      }catch(e){console.error('reserved shoot plan failed',e);why='受注カレンダーの案件を確認できませんでした'}
      if(!why&&!booking){await give('この前撮りの案件が、カレンダーから削除されています');continue}
      if(booking&&(booking.date<jstToday()||!/前撮/.test(booking.type))){await give('撮影日を過ぎているか、種別が「前撮り」ではなくなっています');continue}
      // 二重に送らないように、先に予約を外す。送れなければ戻す
      let mine=null
      if(!why){
        await updateShoot(env,id,x=>{mine=x.reserve||null;if(!mine)return false;delete x.reserve})
        if(!mine){await env.HERO_IMAGES.delete(o.key);continue}
        try{const res=await changeShoot(env,c,{op:'send',booking,now:true});if(res)why=(await res.json()).error||'LINEに送れませんでした'}
        catch(e){why=String(e.message||e).slice(0,200)}
        if(!why){await env.HERO_IMAGES.delete(o.key);continue}
      }
      const first=(mine||doc.reserve).first||Date.now()
      if(Date.now()-first>=86400e3)await give(why)
      else await updateShoot(env,id,x=>{const r=x.reserve||mine;if(!r)return false;x.reserve={...r,first,error:why}})
    }catch(e){console.error('reserved shoot failed',e)}
  }
}
// 未回答のリマインド。送るのは、お客さまあての時間帯（設定がなければ朝10時〜夜7時）だけ。予約が取り消されたり日付が変わったりしていれば送らない
async function sendShootReminders(env,now=Date.now()){
  const today=new Date(now+9*3600e3).toISOString().slice(0,10)
  if(!inHours(await readHours(env,'customer')||[10,19],now))return
  for(const o of await listKeys(env,SHOOT_REMIND)){
    const[day,id]=o.key.slice(SHOOT_REMIND.length).split('_')
    if(day>today)continue
    try{
      const d=(await readCaseDoc(env,SHOOT,id))?.doc,c=await getCase(env,id)||(await listCases(env)).find(x=>lineage(x).includes(id))
      const live=d&&c&&(!d.answer||shootPhotoWait(d))&&!d.remindedAt&&d.booking.date>today&&shootRemindDay(d)===day&&(c.tmr||[]).some(b=>b.id===d.booking.id&&b.date===d.booking.date)
      // 送れない状態が続いたら、翌日でやめる（カレンダーに送れなかったことが出る）
      if(!live||shiftDay(day,1)<today){await env.HERO_IMAGES.delete(o.key);continue}
      // 二重に送らないように、先に印を付ける
      let mine=false
      await updateShoot(env,id,x=>{mine=(!x.answer||shootPhotoWait(x))&&!x.remindedAt;if(!mine)return false;x.remindedAt=new Date(now).toISOString();delete x.remindError})
      if(!mine)continue
      try{await pushShoot(env,c,d,'remind')}
      catch(e){await updateShoot(env,id,x=>{delete x.remindedAt;x.remindError=String(e.message||e).slice(0,200)});continue}
      await env.HERO_IMAGES.delete(o.key)
    }catch(e){console.error('shoot reminder failed',e)}
  }
}
async function hmacHex(key,text){
  const k=await crypto.subtle.importKey('raw',new TextEncoder().encode(key),{name:'HMAC',hash:'SHA-256'},false,['sign'])
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',k,new TextEncoder().encode(text)))).map(b=>b.toString(16).padStart(2,'0')).join('')
}
const cleanPlannerName=v=>String(v||'').replace(/\s+/g,' ').trim().slice(0,20)
// 設定画面に出す、会場以外の区分の送信元と文面
async function mailSenderList(env){
  const[senders,{customerCategories}]=await Promise.all([getMailSenders(env),getSystemSettings(env)])
  return customerCategories.filter(c=>c.code!==CASE_CATEGORY_CODE).map(c=>({id:c.id,name:c.name,saved:senders[c.id]||null,template:categoryMailTemplate(c.name)}))
}
// 担当プランナー・カレンダー・メールの設定（管理者のみ）
async function handleCaseSettings(req,env,path){
  if(!await isAdmin(req,env))return errR('Unauthorized',401)
  const body=req.method==='POST'?await req.json().catch(()=>({})):{}
  const sub=path.slice('/api/admin/case-settings'.length)
  if(!sub&&req.method==='GET'){
    let mail=await getMailConfig(env)
    if(!mail.secret){mail={...mail,secret:genSessionToken()};await env.ALBUMS.put('mail:config',JSON.stringify(mail))}
    const tmr=(await env.ALBUMS.get('tmr:config','json'))||{},st=(await env.ALBUMS.get('tmr:status','json'))||{},planners=await readPlanners(env),staffLine=await getLineConfig(env),pl=(await readPlannerLine(env)).d
    return jsonR({plannerLine:{configured:lineConfigured(staffLine),basicId:staffLine.bot?.basicId||'',links:Object.fromEntries(Object.entries(pl.links).map(([id,l])=>[id,{name:l.name,at:l.at}])),codes:pl.codes},testPlanner:{email:(await getTestPlanner(env))?.email||''},templates:await getDeliveryTemplates(env),defaultTemplates:DEFAULT_TEMPLATES,planners:planners.list,plannersSynced:!!planners.synced,calendarPassword:!!await getCalendarPassword(env),calendarEmail:await env.ALBUMS.get(CALENDAR_ADMIN_EMAIL)||'',partnerPassword:!!await getCalendarPassword(env,true),calendarKey:await getCalendarKey(env),serviceAccount:env.GD_CLIENT_EMAIL||'',
      tmr:{sheetId:tmr.sheetId||null,name:tmr.name||'',at:st.at||null,error:st.error||null,count:st.count||0,planners:st.planners||[]},
      mail:{configured:mailConfigured(mail),url:mail.url||'',account:mail.account||'',senderName:mail.senderName||'',defaultSender:await mailSenderName(env,{}),script:mailScript(mail.secret)},
      mailSenders:await mailSenderList(env)})
  }
  if(req.method!=='POST')return errR('Not found',404)
  if(sub==='/calendar-key')return jsonR({calendarKey:await getCalendarKey(env,true)})
  if(sub==='/templates'){
    // 画面を開いたときの文面（loaded）から変えた欄だけを反映する（ほかの画面で後から変えた欄を消さないように）
    for(let i=0;i<6;i++){
      if(i)await new Promise(r=>setTimeout(r,60+Math.random()*200*i))
      const o=await env.HERO_IMAGES.get(DELIVERY_TEMPLATES),now={...DEFAULT_TEMPLATES,...(o?JSON.parse(await o.text()):{})}
      const next=Object.fromEntries(Object.keys(DEFAULT_TEMPLATES).map(k=>[k,Object.fromEntries(Object.keys(DEFAULT_TEMPLATES[k]).map(f=>{
        const v=body[k]?.[f],was=body.loaded?.[k]?.[f];return[f,was!==undefined&&v===was?now[k][f]:v]}))]))
      const{templates,error}=cleanTemplates(next)
      if(error)return errR(error)
      if(await withRetry(()=>env.HERO_IMAGES.put(DELIVERY_TEMPLATES,JSON.stringify(templates),{onlyIf:o?{etagMatches:o.etag}:new Headers({'If-None-Match':'*'})})))return jsonR({templates:{...DEFAULT_TEMPLATES,...templates}})
    }
    return errR('ほかの変更と重なりました。もう一度お試しください',409)
  }
  if(sub==='/planners'){
    const{list,error}=await savePlanners(env,body)
    return error?errR(error):jsonR({planners:list})
  }
  // テスト用プランナーアカウント。password が空なら、いまのパスワードのままアドレスだけ変える
  if(sub==='/test-planner'){
    if(body.off===true){
      await env.ALBUMS.delete(TEST_PLANNER)
      await editPlannerLine(env,d=>{delete d.links[TEST_PLANNER_ID];delete d.codes[TEST_PLANNER_ID]})
      return jsonR({ok:true})
    }
    const old=await env.ALBUMS.get(TEST_PLANNER,'json'),email=normalizeEmail(body.email),password=String(body.password||'').trim()
    if(!email)return errR('メールアドレスを確認してください')
    if(!password&&!old)return errR('パスワードを入力してください')
    if(password&&password.length<8)return errR('パスワードは8文字以上にしてください')
    // 同じにすると、テストのつもりで本番のアカウントに入ってしまう
    if(password)for(const partner of[false,true]){
      const p=await getCalendarPassword(env,partner)
      if(p&&await verifySecret(password,p.hash))return errR('管理アカウント・プランナーアカウントとは別のパスワードにしてください')
    }
    await env.ALBUMS.put(TEST_PLANNER,JSON.stringify({email,...(password?{hash:await hashSecret(password),ver:genToken(16)}:{hash:old.hash,ver:old.ver})}))
    return jsonR({ok:true})
  }
  // 担当ごとのLINE：登録コードの発行（code）・テスト送信（test）・解除（remove）
  if(sub==='/planner-line'){
    const planner=(await getLinePlanners(env)).find(p=>p.id===body.id)
    if(!planner)return errR('担当が見つかりません。画面を開き直してください')
    if(!lineConfigured(await getLineConfig(env)))return errR('先に「LINE通知」→「スタッフ用」でLINEと接続してください')
    try{
      if(body.action==='test')return await linePlanner(env,planner,`🔔 テスト通知です。\n${planner.name}さんが担当のお客さまから日程の回答が届くと、このトークでお知らせします。`)?jsonR({ok:true}):errR('LINEが登録されていません')
      if(body.action==='remove'){await editPlannerLine(env,d=>{delete d.links[planner.id];delete d.codes[planner.id]});return jsonR({ok:true})}
      if(body.action==='code'){
        const n=crypto.getRandomValues(new Uint32Array(1))[0]%100000000,code=String(n).padStart(8,'0')
        await editPlannerLine(env,d=>{d.codes[planner.id]={code,exp:Date.now()+PLANNER_CODE_TTL_MS}})
        return jsonR({code})
      }
    }catch(e){return errR(e.message)}
    return errR('Bad request')
  }
  // 管理アカウントのメールアドレス。変えたら、前のアドレスでログインした端末は入り直してもらう
  if(sub==='/calendar-email'){
    const email=normalizeEmail(body.email)
    if(!email)return errR('メールアドレスを確認してください')
    if(email===await env.ALBUMS.get(CALENDAR_ADMIN_EMAIL))return jsonR({ok:true})
    await env.ALBUMS.put(CALENDAR_ADMIN_EMAIL,email)
    const pw=await getCalendarPassword(env)
    if(pw)await env.ALBUMS.put(calendarPasswordKey(false),JSON.stringify({...pw,ver:genToken(16)}))
    await dropCalendarSessions(env,who=>who==='admin',getSessionToken(req))
    return jsonR({ok:true})
  }
  if(sub==='/calendar-password'){
    const password=String(body.password||'').trim(),partner=body.partner===true,key=calendarPasswordKey(partner)
    const dropOld=()=>dropSessions(env,d=>partner?d.cal&&d.cal!=='admin':d.cal==='admin'||d.role==='admin',getSessionToken(req))
    if(!password){await env.ALBUMS.delete(key);await dropOld();return jsonR({ok:true})}
    if(password.length<8)return errR('パスワードは8文字以上にしてください')
    if(partner){
      const admin=await getCalendarPassword(env),old=await env.ALBUMS.get('admin:password')
      if(admin&&await verifySecret(password,admin.hash)||(old?await verifySecret(password,old):password===env.ADMIN_SECRET))return errR('管理アカウントとプランナーアカウントには、別のパスワードを設定してください')
      await env.ALBUMS.put(key,JSON.stringify({hash:await hashSecret(password),ver:genToken(16)}))
    }else{
      const ng=await setAdminPassword(env,password,{calendar:true})
      if(ng)return errR(ng)
    }
    await dropOld()
    return jsonR({ok:true})
  }
  if(sub==='/tmr'){
    if(!String(body.sheet||'').trim()){await env.ALBUMS.delete('tmr:config');await env.ALBUMS.delete('tmr:status');return jsonR({ok:true})}
    const v=String(body.sheet).trim()
    const id=v.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/)?.[1]||(/^[A-Za-z0-9_-]{20,}$/.test(v)?v:null)
    if(!id)return errR('スプレッドシートのURLを確認してください')
    try{await fetchTmrBookings(env,id)}catch(e){return errR(e.message)}
    let name='';try{name=(await driveReq(`/files/${id}?fields=name&supportsAllDrives=true`,await getAccessToken(env,true))).name||''}catch{}
    await env.ALBUMS.put('tmr:config',JSON.stringify({sheetId:id,name}))
    const st=await syncTmr(env)
    return jsonR({ok:true,count:st.count,unmatched:st.unmatched.length})
  }
  const mail=await getMailConfig(env)
  if(sub==='/mail'){
    const url=String(body.url||'').trim(),senderName=String(body.senderName||'').replace(/\s+/g,' ').trim().slice(0,60)
    if(!url){await env.ALBUMS.put('mail:config',JSON.stringify({secret:mail.secret,senderName}));return jsonR({ok:true,account:''})}
    // Google Apps Script のウェブアプリ以外には送らない
    if(!MAIL_SCRIPT_URL.test(url))return errR(MAIL_URL_ERROR)
    const cfg={...mail,url,senderName}
    try{cfg.account=(await callMailScript(cfg,{action:'ping'})).account||''}catch(e){return errR(e.message)}
    if(!cfg.account)return errR('送信元のアカウントを確認できませんでした。スクリプトの「authorize」を実行して許可してください')
    await env.ALBUMS.put('mail:config',JSON.stringify(cfg))
    return jsonR({ok:true,account:cfg.account})
  }
  if(sub==='/mail-sender'){
    const{customerCategories}=await getSystemSettings(env)
    const cat=customerCategories.find(c=>c.id===body.id&&c.code!==CASE_CATEGORY_CODE)
    if(!cat)return errR('お客様区分が見つかりません。画面を開き直してください',404)
    const save=async value=>{
      try{
        if(!await updateMailSender(env,cat.id,value))return errR('送信元設定の更新が重なりました。画面を開き直してもう一度お試しください',409)
        return jsonR(value===null?{ok:true}:{ok:true,account:value.account})
      }catch(e){console.error('mail sender save failed',e);return errR('送信元設定の保存を確認できませんでした。画面を開き直して確認してください',500)}
    }
    if(body.off===true)return save(null)
    const url=String(body.url||'').trim(),senderName=String(body.senderName||'').replace(/\s+/g,' ').trim().slice(0,60)
    const{templates,error}=cleanTemplates({line:DEFAULT_TEMPLATES.line,mail:body})
    if(error)return errR(error)
    if(url&&!MAIL_SCRIPT_URL.test(url))return errR(MAIL_URL_ERROR)
    let account=''
    if(url)try{account=(await callMailScript({...mail,url},{action:'ping'})).account||''}catch(e){return errR(e.message)}
    if(url&&!account)return errR('送信元のアカウントを確認できませんでした。スクリプトの「authorize」を実行して許可してください')
    return save({url,account,senderName,...(templates.mail||DEFAULT_TEMPLATES.mail)})
  }
  if(sub==='/mail-sender-test'){
    const{cfg,sender}=await albumMail(env,{categoryId:body.id})
    if(!mailConfigured(cfg))return errR('先に送信用スクリプトと接続してください')
    try{await callMailScript(cfg,{action:'send',to:cfg.account,name:sender,subject:`テストメール（${sender}）`,body:'お知らせメールのテスト送信です。\nこのメールが届いていれば、設定は完了です。'})}catch(e){return errR(e.message)}
    return jsonR({ok:true,account:cfg.account})
  }
  if(sub==='/mail-test'){
    if(!mailConfigured(mail))return errR('先に送信用スクリプトと接続してください')
    try{await callMailScript(mail,{action:'send',to:mail.account,name:await mailSenderName(env,mail),subject:'テストメール（Alcyone PhotoShare）',body:'お知らせメールのテスト送信です。\nこのメールが届いていれば、設定は完了です。'})}catch(e){return errR(e.message)}
    return jsonR({ok:true,account:mail.account})
  }
  return errR('Not found',404)
}

// ─── システム設定・フラグ定義 ────────────────────────

const DEFAULT_FLAG_DEFS=[
  {key:'favorite',label:'⭐ お気に入り',max:0},
  {key:'cover',label:'📖 表紙',max:1},
  {key:'page',label:'📄 中ページ',max:10}
]

// 顧客区分。idはアルバムに保存するので変えない（名前は管理画面から変更できる）。
// 「指定なし」（UNASSIGNED）は区分一覧には入らない特別な値で、新規アルバムの初期値と、
// 削除された区分のアルバムの受け皿になる。閲覧者には見えない（管理者だけ）
const OTHER_CATEGORY_ID='other'
const UNASSIGNED_CATEGORY_ID='none'
const DEFAULT_CUSTOMER_CATEGORIES=[{id:'nikko',name:'日光前撮り.jp',code:'nm'},{id:'alcyone',name:'アルシオーネ・コート佐野',code:'ac'},{id:OTHER_CATEGORY_ID,name:'その他'}]
const DEFAULT_SYSTEM_SETTINGS={flagDefs:DEFAULT_FLAG_DEFS,venueName:'ALCYONE COURT. SANO',accentColor:'#8b7a38',wifiSsid:'',wifiPassword:'',selectSubmitOnce:false,selectionPresets:[],customerCategories:DEFAULT_CUSTOMER_CATEGORIES}
function albumCategoryId(album,categories){
  const id=album?.categoryId
  if(id&&categories.some(c=>c.id===id))return id
  // 区分機能より前に作った（区分の項目が無い）アルバムは、これまでどおり「その他」として扱う
  if(!id&&categories.some(c=>c.id===OTHER_CATEGORY_ID))return OTHER_CATEGORY_ID
  return UNASSIGNED_CATEGORY_ID
}
// 管理画面から送られてきた区分一覧を検証・整形する
function sanitizeCategories(list){
  const out=[],seen=new Set()
  for(const c of Array.isArray(list)?list:[]){
    const name=String(c?.name||'').trim().slice(0,40)
    // 顧客管理番号・フォルダ名の記号（例：6ac-12 の ac）。自動作成時の区分の判定に使う
    const code=String(c?.code||'').trim().toLowerCase().replace(/[^a-z]/g,'').slice(0,4)
    let id=String(c?.id||'').trim()
    if(!name)continue
    if(!/^[a-z0-9_-]{1,32}$/.test(id)||id===UNASSIGNED_CATEGORY_ID)id='c'+Math.random().toString(36).slice(2,10)
    if(seen.has(id))continue
    seen.add(id);out.push({id,name,code})
  }
  return out
}
async function getSystemSettings(env){
  const s=await env.ALBUMS.get('system:settings','json')
  const merged={...DEFAULT_SYSTEM_SETTINGS,...s}
  // 記号の項目ができる前に保存された区分には、既定の記号（日光前撮り.jp=nm、アルシオーネ・コート佐野=ac）を補う。
  // 一度でも保存されれば code は必ず入る（空欄も ''）ので、管理画面で消した記号が戻ってくることはない
  merged.customerCategories=(merged.customerCategories||[]).map(c=>{
    if('code'in c)return c
    const d=DEFAULT_CUSTOMER_CATEGORIES.find(x=>x.id===c.id)
    return d?.code?{...c,code:d.code}:c
  })
  return merged
}

async function getEffectiveFlagDefs(env,album){
  if(album?.flagDefs)return album.flagDefs
  const sys=await getSystemSettings(env)
  return sys.flagDefs||DEFAULT_FLAG_DEFS
}

// ─── 商品別の選定プリセット ───────────────────────────
// 商品を複数個ぶん指定すると「商品名 A」「商品名 B」…に分け、各コピーの
// 項目キー（key）を一意にする（同じ写真を複数の商品で選べるようにするため）
function letterOf(i){return i<26?String.fromCharCode(65+i):`${i+1}`}
function cleanSelectionFlags(flags){return(Array.isArray(flags)?flags:[]).map(f=>({key:f.key,label:f.label,max:f.max||0}))}
function buildProductGroups(name,flags,count){
  const n=Math.max(1,parseInt(count)||1)
  const cf=cleanSelectionFlags(flags)
  if(n<=1)return[{name:name||'選定',flags:cf}]
  return Array.from({length:n},(_,i)=>({name:`${name||'選定'} ${letterOf(i)}`,flags:cf.map(f=>({...f,key:`${f.key}__${i}`}))}))
}
// アルバムの選定内容を組み立てる。
// 新形式（album.selectionConfig：商品ごとの構成）があればそれを使い、
// 無ければ従来どおりのフラグ一覧を「選定」という1つの商品として扱う
// （すでに発行済みの、商品の区別が無い選定リンクを壊さないため）
async function resolveSelection(env,album){
  if(Array.isArray(album?.selectionConfig)&&album.selectionConfig.length){
    const groups=album.selectionConfig.flatMap(p=>buildProductGroups(p.name,p.flags,p.count))
    return{presets:groups,flagDefs:groups.flatMap(g=>g.flags)}
  }
  const flagDefs=cleanSelectionFlags(await getEffectiveFlagDefs(env,album))
  return{presets:[{name:'選定',flags:flagDefs}],flagDefs}
}

// ─── ユーティリティ ─────────────────────────────────

function genToken(n=8){const c='abcdefghijkmnpqrstuvwxyz23456789';return Array.from(crypto.getRandomValues(new Uint8Array(n))).map(b=>c[b%c.length]).join('')}
function genSessionToken(){return Array.from(crypto.getRandomValues(new Uint8Array(32))).map(b=>b.toString(16).padStart(2,'0')).join('')}
function genSelectToken(){return'sel_'+Array.from(crypto.getRandomValues(new Uint8Array(12))).map(b=>'abcdefghijkmnpqrstuvwxyz23456789'[b%32]).join('')}
// 復旧コード。0/O・1/I/Lなど見間違えやすい文字は除く。ハイフンは見やすさのためだけに付ける
// （検証時は取り除いて比較するので、入力時に付けても付けなくても、大文字小文字が違っても通る）
function normalizeRecoveryCode(s){return(s||'').replace(/[^a-z0-9]/gi,'').toUpperCase()}
function genRecoveryCode(){
  const c='ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  const raw=Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b=>c[b%c.length]).join('')
  return{raw,display:raw.match(/.{1,4}/g).join('-')}
}
function fmtSize(b){if(!b)return'0 B';if(b>=1e9)return`${(b/1e9).toFixed(1)} GB`;if(b>=1e6)return`${(b/1e6).toFixed(1)} MB`;return`${(b/1e3).toFixed(0)} KB`}
// ─── 同名ファイルの共存（お客様アップロード） ───
// 不特定多数のお客様が同じアルバムにアップロードすると、別の写真が同じ名前（IMG_0001.JPG など）になることがある。
// 上書きはされないが見分けが付かず、ZIPやお客様自身の削除で取り違えるため、重複する名前には (1)(2)… を付けて共存させる
function splitFileName(name){
  const s=String(name||'').replace(/[\/\\]/g,'_').trim()||'file'
  const m=s.match(/^(.*?)(\.[^.]{1,10})?$/)
  return{base:m[1]||'file',ext:m[2]||''}
}
async function driveNameExists(folderId,name,at,exceptId){
  const q=encodeURIComponent(`'${folderId}' in parents and name='${name.replace(/\\/g,'\\\\').replace(/'/g,"\\'")}' and trashed=false`)
  const r=await driveReq(`/files?q=${q}&fields=files(id,createdTime)&pageSize=10`,at)
  return(r.files||[]).filter(f=>f.id!==exceptId)
}
// このフォルダで未使用の名前を返す（同名が無ければそのまま）
async function uniqueNameInFolder(folderId,name,at,exceptId){
  const{base,ext}=splitFileName(name)
  for(let i=0;i<20;i++){
    const cand=i?`${base}(${i})${ext}`:`${base}${ext}`
    if(!(await driveNameExists(folderId,cand,at,exceptId)).length)return cand
  }
  return`${base}_${Date.now().toString(36)}${ext}`
}

// Driveのフォルダ名「YYMMDD_顧客管理番号_アルバム名」。空の項目は省く（例：番号なし → 261208_山田様）
// アルバム名の先頭に日付（YYMMDD_）や顧客管理番号がすでに付いている場合（例：261203_山田様）は、
// それを除いてから組み立て直す。除かないと「261203_261203_山田様」のように重複してしまう
function folderCoreName(name,customerNo,ymd){
  let core=String(name||'').trim()
  for(let i=0;i<4;i++){
    const m=core.match(/^([^_＿]+)[_＿](.+)$/)
    if(!m)break
    const tok=m[1]
    if(ymd&&/^\d{6}$/.test(tok)){core=m[2];continue}
    if(customerNo&&tok.toLowerCase()===String(customerNo).toLowerCase()){core=m[2];continue}
    break
  }
  return core
}
function buildFolderName({name,customerNo,shootDate}){
  const ymd=shootDate?shootDate.replace(/-/g,'').slice(2):''
  return[ymd,customerNo||'',folderCoreName(name,customerNo,ymd)].filter(Boolean).join('_')
}
// 撮影日（YYYY-MM-DD）。形が違えば null
function normalizeShootDate(v){
  const s=String(v??'').trim()
  if(!/^\d{4}-\d{2}-\d{2}$/.test(s))return null
  const d=new Date(`${s}T00:00:00Z`)
  return isNaN(d)||d.toISOString().slice(0,10)!==s?null:s
}
// 顧客管理番号。前後の空白を除き、空なら null（番号なし）
// 「西暦下1桁＋記号＋連番」（例：7ac-05）の連番が1桁なら0を補って2桁にする（7nm-3 → 7nm-03）。それ以外の形はそのまま
function normalizeCustomerNo(v){
  let s=String(v??'').trim().slice(0,40)
  s=s.replace(/^(\d[A-Za-z]{1,4}-)(\d)$/,'$10$2')
  return s||null
}
function normalizeExpiresAt(dateStr){if(!dateStr)return null;if(dateStr.includes('T'))return dateStr;return`${dateStr}T23:59:59+09:00`}
// 新規アルバムの記録（管理画面からの作成と、フォルダからの自動作成で共通。パスワードは呼び出し側で付ける）
function newAlbumRecord({name,customerNo,shootDate,folderId,expiresAt,allowCustomerUpload,allowVideoUpload,lang,siteTitle,categoryId,allowDownload,heroText,heroFont}){
  const now=new Date().toISOString()
  return{name,customerNo:normalizeCustomerNo(customerNo),shootDate:normalizeShootDate(shootDate),folderId,createdAt:now,expiresAt:normalizeExpiresAt(expiresAt),password:null,published:true,heroText:heroText||'Photography',heroFont:heroFont||'josefin',allowCustomerUpload:!!allowCustomerUpload,allowVideoUpload:!!allowVideoUpload,allowDownload:allowDownload!==false,lang:lang||'ja',siteTitle:siteTitle||null,categoryId:categoryId||UNASSIGNED_CATEGORY_ID,photoCount:0,totalSize:0,coverFallbackId:null,countedAt:now}
}
// Google DriveのimageMediaMetadata.timeは、EXIFそのままの「2023:08:01 12:34:56」という
// コロン区切りの日付で返ってくることがある。この形式は new Date() で解釈できず
// Invalid Date（NaN）になり、撮影時間での並び替えが効かなくなるため、日付部分だけ
// ハイフン区切りに直す
function normalizeCaptureTime(s){if(!s)return null;return s.replace(/^(\d{4}):(\d{2}):(\d{2})/,'$1-$2-$3')}
async function sha256hex(str){const buf=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(str));return Array.from(new Uint8Array(buf)).map(b=>b.toString(16).padStart(2,'0')).join('')}
async function hashPassword(password){const salt=Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b=>b.toString(16).padStart(2,'0')).join('');const hash=await sha256hex(salt+password);return`${salt}:${hash}`}
async function verifyPassword(input,stored){if(!stored)return false;if(stored.includes(':')){const[salt,hash]=stored.split(':');return await sha256hex(salt+input)===hash};if(stored.length===64&&/^[0-9a-f]+$/.test(stored))return await sha256hex(input)===stored;return input===stored}

// ─── 管理用の強いハッシュ（PBKDF2） ──────────────────
// 管理パスワードと復旧コードだけに使う。KVの中身が漏れたときに総当たりされにくくするため、
// 1回のSHA-256ではなく PBKDF2 を10万回まわす。
// アルバムのパスワード（hashPassword/verifyPassword）はお客様がギャラリーを開くたびに
// 検証が走る＝毎回この計算をさせるとCPU時間を食うので、あえて据え置いている。
const PBKDF2_ITER=100000
async function pbkdf2Hex(password,saltHex,iter){
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveBits'])
  const salt=Uint8Array.from(saltHex.match(/../g).map(h=>parseInt(h,16)))
  const bits=await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt,iterations:iter},key,256)
  return Array.from(new Uint8Array(bits)).map(b=>b.toString(16).padStart(2,'0')).join('')
}
// 形式: pbkdf2$<繰り返し回数>$<ソルト>$<ハッシュ>
async function hashSecret(secret){
  const salt=Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b=>b.toString(16).padStart(2,'0')).join('')
  return `pbkdf2$${PBKDF2_ITER}$${salt}$${await pbkdf2Hex(secret,salt,PBKDF2_ITER)}`
}
// 旧形式（salt:sha256、または生のSHA-256）で保存されたものも引き続き検証できる
async function verifySecret(input,stored){
  if(!stored)return false
  if(stored.startsWith('pbkdf2$')){
    const[,iter,salt,hash]=stored.split('$')
    return await pbkdf2Hex(input,salt,parseInt(iter,10))===hash
  }
  return await verifyPassword(input,stored)
}
// 旧形式で保存されていたら、正しく認証できた時点で新形式へ静かに作り直す
async function upgradeSecretIfNeeded(env,key,stored,plain){
  if(stored&&!stored.startsWith('pbkdf2$')){
    try{await env.ALBUMS.put(key,await hashSecret(plain))}catch{}
  }
}

// ─── セッション管理 ─────────────────────────────────

const SESSION_TTL=24*60*60
// cal：受注カレンダーから引き継いだログイン（'admin' か担当のID）。sid：カレンダー側のログインの印。カレンダーのログアウトで一緒に切れるよう、キーの先頭に付ける
async function createSession(env,info={role:'admin'}){const t=(info.sid||'')+genSessionToken();await env.ALBUMS.put(`session:${t}`,JSON.stringify({expiresAt:Date.now()+SESSION_TTL*1000,role:info.role,categoryId:info.categoryId||null,...(info.cal?{cal:info.cal}:{})}),{expirationTtl:SESSION_TTL});return t}
// 権限の項目が無いセッションは、閲覧者機能より前にログインした管理者のものなので管理者として扱う
async function getSession(req,env){
  const token=getSessionToken(req)
  if(!token)return null
  const d=await env.ALBUMS.get(`session:${token}`,'json')
  if(!d||Date.now()>d.expiresAt)return null
  return{role:d.role||'admin',categoryId:d.categoryId||null,cal:d.cal||null}
}
function getSessionToken(req){const auth=req.headers.get('Authorization')||'';if(auth.startsWith('Bearer '))return auth.slice(7);return new URL(req.url).searchParams.get('session')||null}
const isAdmin=async(req,env)=>(await getSession(req,env))?.role==='admin'
// 「スタッフの端末」の目印。管理画面にログインした端末（管理者・閲覧者）に配り、お客様用ページが
// X-Staff-Mark として送ってくる。権限は一切なく、閲覧数・ダウンロード数に数えないためだけに使う
const STAFF_MARK_TTL=400*24*60*60
async function isStaffRequest(req,env){
  const m=req.headers.get('X-Staff-Mark')||''
  if(!/^[a-f0-9]{32,128}$/.test(m))return false
  return !!await env.ALBUMS.get(`staffmark:${m}`)
}
// 数える前に、スタッフの端末からのアクセスでないか確かめる（お客様の閲覧・ダウンロードだけを数える）
async function bumpCustomerStat(req,env,t,field){
  try{if(await isStaffRequest(req,env))return}catch{}
  await bumpStat(env,t,field)
}
// 管理者、または担当区分のアルバムを見ている閲覧者ならtrue（閲覧系APIだけで使う）
async function canViewAlbum(session,env,album){
  if(!session||!album)return false
  if(session.role==='admin')return true
  if(session.role!=='viewer')return false
  const{customerCategories}=await getSystemSettings(env)
  return albumCategoryId(album,customerCategories)===session.categoryId
}
// 閲覧者パスワードを変えた・消した・区分を消したときに、その区分の閲覧者だけをログアウトさせる
async function invalidateViewerSessions(env,categoryId){
  let cursor
  do{
    const page=await env.ALBUMS.list({prefix:'session:',cursor})
    for(const k of page.keys){
      const d=await env.ALBUMS.get(k.name,'json')
      if(d?.role==='viewer'&&d.categoryId===categoryId)await env.ALBUMS.delete(k.name)
    }
    cursor=page.list_complete?null:page.cursor
  }while(cursor)
}

// ── 受注カレンダーからのログインの引き継ぎ ──
// カレンダーでログイン中の人がリンクを押すと、カレンダーが連携キーで署名した「引き継ぎ券」を付けてこの管理画面を開く。
// 券は「期限.sid.だれか.1回限りの番号.署名」。だれか：'admin' か担当のID。署名にはカレンダーのパスワードの番号も含まれるので、変更後は使えない
async function redeemCalendarTicket(env,ticket){
  const m=String(ticket||'').match(/^(\d{13})\.([a-f0-9]{32})\.([A-Za-z0-9_-]{1,64})\.([a-f0-9]{32})\.([a-f0-9]{64})$/)
  if(!m)return null
  const[,exp,sid,who,nonce,sig]=m,admin=who==='admin',now=Date.now()
  if(+exp<now||+exp>now+5*60000)return null
  const[key,pw]=await Promise.all([env.ALBUMS.get('calendar:key'),getCalendarPassword(env,!admin)])
  // カレンダーにパスワードが無い間は、だれでもカレンダーを開けるので引き継がない
  if(!key||!pw?.ver)return null
  const k=await crypto.subtle.importKey('raw',new TextEncoder().encode(key),{name:'HMAC',hash:'SHA-256'},false,['verify'])
  if(!await crypto.subtle.verify('HMAC',k,new Uint8Array(sig.match(/../g).map(h=>parseInt(h,16))),new TextEncoder().encode(`album-ticket.${exp}.${sid}.${who}.${nonce}.${pw.ver}`)))return null
  if(await env.ALBUMS.get(`ticket:${nonce}`))return null
  await env.ALBUMS.put(`ticket:${nonce}`,'1',{expirationTtl:600})
  if(admin)return{role:'admin',cal:who,sid}
  if(!(await getPlanners(env)).some(p=>p.id===who&&p.email))return null
  const categoryId=caseCategoryId((await getSystemSettings(env)).customerCategories)
  return categoryId?{role:'viewer',categoryId,cal:who,sid}:null
}
// 管理画面・案件一覧・登録ページのログイン。受注カレンダーと同じ人が、同じメールアドレスとパスワードで入る。
// 返り値は createSession に渡す権限か、合わなければ null（{old:true} は、使えなくなった会場の閲覧者パスワード）
async function checkLogin(env,password,email){
  if(!password)return null
  const planners=(await getPlanners(env)).filter(p=>p.email),planner=email&&planners.find(p=>p.email===email),partnerPw=await getCalendarPassword(env,true)
  const{customerCategories}=await getSystemSettings(env),venue=caseCategoryId(customerCategories)
  if(planner&&venue&&partnerPw&&await verifySecret(password,partnerPw.hash))return{role:'viewer',categoryId:venue,cal:planner.id}
  // 管理アカウント。アドレスが未登録の間は、締め出さないようにパスワードだけで通す
  const adminMail=await env.ALBUMS.get(CALENDAR_ADMIN_EMAIL)
  if(!adminMail||email===adminMail){
    const pw=await getCalendarPassword(env)
    if(pw&&await verifySecret(password,pw.hash))return{role:'admin',cal:'admin'}
    // これまでの管理者パスワードも使える（復旧コードで再設定するのはこちら）。未変更ならWorkerのシークレットで判定する
    const stored=await env.ALBUMS.get('admin:password')
    if(stored?await verifySecret(password,stored):password===env.ADMIN_SECRET){
      if(stored)await upgradeSecretIfNeeded(env,'admin:password',stored,password)
      return{role:'admin'}
    }
  }
  // 区分ごとの閲覧者パスワード。会場の区分は、担当マスタの人が入れるようになっていれば使わない
  for(const c of customerCategories){
    const stored=await env.ALBUMS.get(`viewerpw:${c.id}`)
    if(stored&&await verifyPassword(password,stored))return c.id===venue&&partnerPw&&planners.length?{old:true}:{role:'viewer',categoryId:c.id}
  }
  return null
}
// カレンダーのパスワードを変えた・担当マスタから外したときに、同じアカウントで入っている管理画面のログインを切る。keep：操作中の本人のもの
const dropCalendarSessions=(env,test,keep)=>dropSessions(env,d=>d.cal&&test(d.cal),keep)
async function dropSessions(env,test,keep){
  let cursor
  do{
    const page=await env.ALBUMS.list({prefix:'session:',cursor})
    await Promise.all(page.keys.filter(k=>k.name!==`session:${keep}`).map(async k=>{const d=await env.ALBUMS.get(k.name,'json');if(d&&test(d))await env.ALBUMS.delete(k.name)}))
    cursor=page.list_complete?null:page.cursor
  }while(cursor)
}

// パスワード変更・復旧コード再設定の直後に、他の端末のログインを切るために使う
async function invalidateSessions(env,keepToken){
  const keep=keepToken?`session:${keepToken}`:null
  let cursor
  do{
    const page=await env.ALBUMS.list({prefix:'session:',cursor})
    await Promise.all(page.keys.filter(k=>k.name!==keep).map(k=>env.ALBUMS.delete(k.name)))
    cursor=page.list_complete?null:page.cursor
  }while(cursor)
}

// ─── レート制限 ─────────────────────────────────────

const RATE_MAX=5,RATE_WINDOW=15*60*1000
// 回数はR2に置き、「読んだときから変わっていなければ書く」という条件付きの書き込みで1回ずつ確実に数える
// （KVは同時に届いた分を数えきれず、一斉に試されると制限をすり抜けるため）
const RATE_PREFIX='ratelimit/'
// IPv6は1つの契約で大量のアドレスを使えるので、先頭の64ビット（契約ごとの範囲）でまとめて数える
function rateIp(ip){
  if(!ip.includes(':')||ip.includes('.'))return ip
  const[a,b='']=ip.split('::'),x=a.split(':').filter(Boolean),y=b.split(':').filter(Boolean)
  return[...x,...(ip.includes('::')?Array(Math.max(0,8-x.length-y.length)).fill('0'):[]),...y].slice(0,4).map(h=>h.replace(/^0+(?=.)/,'').toLowerCase()).join(':')
}
const rateKey=(ip,scope)=>`${RATE_PREFIX}${scope}/${rateIp(ip)}`
const rateLive=d=>d&&Date.now()-d.firstAt<=RATE_WINDOW?d:null
async function readRate(env,key){const o=await env.HERO_IMAGES.get(key);return{etag:o?.etag,d:o?rateLive(JSON.parse(await o.text())):null}}
// パスワードを確かめる前に1回分を数える。上限を超えていればfalse。混み合って数えられなかったときも、確かめずにfalseにする
async function countTry(env,ip,scope,max=RATE_MAX){
  const key=rateKey(ip,scope)
  for(let i=0;i<6;i++){
    try{
      const{etag,d}=await readRate(env,key)
      if(d&&d.count>=max)return false
      if(await env.HERO_IMAGES.put(key,JSON.stringify({count:(d?.count||0)+1,firstAt:d?.firstAt||Date.now()}),{onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'}}))return true
    }catch(e){console.error('rate count failed',e)}
    await new Promise(r=>setTimeout(r,60+Math.random()*250*(i+1)))
  }
  return false
}
// 数えた1回分を戻す。0に戻すと、自分の正しいログインをはさみながら、ほかのアカウントのパスワードを試し続けられてしまう
async function refundTry(env,ip,scope){
  const key=rateKey(ip,scope)
  for(let i=0;i<4;i++)try{
    const{etag,d}=await readRate(env,key)
    if(!d?.count||await env.HERO_IMAGES.put(key,JSON.stringify({...d,count:d.count-1}),{onlyIf:{etagMatches:etag}}))return
  }catch(e){console.error('rate refund failed',e)}
}
const clearTries=(env,ip,scope)=>env.HERO_IMAGES.delete(rateKey(ip,scope)).catch(()=>{})
// 期限の過ぎた記録を消す（毎日のCron）
async function sweepRates(env){
  let cursor
  do{
    const l=await env.HERO_IMAGES.list({prefix:RATE_PREFIX,cursor}),old=l.objects.filter(o=>Date.now()-new Date(o.uploaded).getTime()>RATE_WINDOW).map(o=>o.key)
    if(old.length)await env.HERO_IMAGES.delete(old)
    cursor=l.truncated?l.cursor:null
  }while(cursor)
}
// アルバムのパスワードを確かめる。'ok'・'bad'・'limited'。会場のWi-Fiなど同じ回線から大勢が開くので、
// 数えるのは間違えた回数だけにする。上限を超えている間は、正しいパスワードでも通さない
const ALBUM_RATE_MAX=20
async function checkAlbumPw(req,env,t,album){
  if(!album.password)return'ok'
  const pw=new URL(req.url).searchParams.get('pw')
  if(!pw)return'bad'
  const ip=req.headers.get('CF-Connecting-IP')||'unknown',scope=`album-${t}`
  if(!await verifyPassword(pw,album.password))return await countTry(env,ip,scope,ALBUM_RATE_MAX)?'bad':'limited'
  const r=await readRate(env,rateKey(ip,scope)).catch(e=>{console.error('rate read failed',e);return{}})
  return r.d?.count>=ALBUM_RATE_MAX?'limited':'ok'
}
// お客様用の操作（アップロード・自分の写真の削除・ダウンロードなど）を受け付けてよいか。だめならその応答を返す
async function albumRefusal(req,env,t,album,{upload}={}){
  if(!album)return errR('Not found',404)
  if(album.published===false)return errR('Not published',403)
  if(album.expiresAt&&new Date(album.expiresAt)<new Date())return errR('Expired',410)
  if(upload&&!album.allowCustomerUpload)return errR('Upload not allowed',403)
  const r=await checkAlbumPw(req,env,t,album)
  return r==='ok'?null:r==='limited'?errR('Too many attempts. Wait 15 minutes.',429):errR('Unauthorized',401)
}
// お客様がアップロードしたファイルの目印。消せるのは、アップロードのときに渡した鍵を持つ本人だけ
async function newUploadMark(){const key=genSessionToken();return{key,appProperties:{upKey:await sha256hex(key)}}}

// ─── KV ヘルパー ─────────────────────────────────────

const getAlbum=(env,t)=>env.ALBUMS.get(`album:${t}`,'json')
const saveAlbum=(env,t,a)=>env.ALBUMS.put(`album:${t}`,JSON.stringify(a))
async function listAlbums(env){return(await Promise.all((await listKvKeys(env,'album:')).map(async k=>{const d=await env.ALBUMS.get(k.name,'json');return d&&{token:k.name.replace('album:',''),...d}}))).filter(Boolean)}

// 管理者が直したばかりの項目を、自動の書き込みで戻さないための控え。KVは書いた内容がほかの場所から見えるまでに1分ほどかかることがあるので、
// すぐに読めるR2にも置き、10分の間は、読んだ内容に重ねる（freshAlbum）。管理画面からの変更は saveAlbumEdit で書く
const ALBUM_EDIT='album-edit/',ALBUM_EDIT_MS=10*60e3
async function readAlbumEdit(env,t){
  const o=await env.HERO_IMAGES.get(ALBUM_EDIT+t)
  if(!o)return{}
  return{etag:o.etag,fields:Object.fromEntries(Object.entries(JSON.parse(await o.text())).filter(([,v])=>Date.now()-v.at<ALBUM_EDIT_MS))}
}
async function freshAlbum(env,t){
  const a=await getAlbum(env,t)
  if(!a)return a
  const{fields}=await readAlbumEdit(env,t).catch(e=>{console.error('album edit read failed',t,e);return{}})
  for(const[k,v]of Object.entries(fields||{}))a[k]=v.v
  return a
}
// fields：変えた項目。album：全体
async function saveAlbumEdit(env,t,album,fields){
  for(let i=0;i<6;i++){
    if(i)await new Promise(r=>setTimeout(r,60+Math.random()*200*i))
    const{etag,fields:old={}}=await readAlbumEdit(env,t),at=Date.now()
    const next={...old,...Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,{v:v??null,at}]))}
    if(!await env.HERO_IMAGES.put(ALBUM_EDIT+t,JSON.stringify(next),{onlyIf:etag?{etagMatches:etag}:new Headers({'If-None-Match':'*'})}))continue
    // 同時に直されたほかの項目も、ここで重ねる
    const all={...album,...Object.fromEntries(Object.entries(next).map(([k,v])=>[k,v.v]))}
    await saveAlbum(env,t,all)
    return all
  }
  throw new Error('ほかの変更と重なりました。もう一度お試しください')
}

// 保存の直前に読み直して、こちらが持っている項目だけを重ねる。
// 数え直しの最中に別のタブで名前などを編集されると、古い内容で上書きして編集が消えてしまうため。
async function mergeAlbum(env,t,fields){
  const latest=await freshAlbum(env,t)
  if(!latest)return null
  const merged={...latest,...fields}
  await saveAlbum(env,t,merged)
  return merged
}

// 閲覧数・ダウンロード数 {views,downloads,lastAt}。お客様が見るたびに書くので、アルバムの記録とは別のキーに置く
// （同じ記録に書くと、管理者が直したばかりの非公開やパスワードを、古い内容で戻してしまうため）。
// 一覧で1回にまとめて読めるよう、値ではなくメタデータに入れる。以前アルバムの記録に入れた数は、最初の1回で引き継ぐ。
// 記録に失敗しても本体の動作を止めないよう、呼び出し側はctx.waitUntilで待たずに走らせる。
const ALBUM_STATS='stats:'
const oldStats=a=>a?.stats||{views:a?.viewCount||0,downloads:0}
async function bumpStat(env,t,field){
  try{
    const s=(await env.ALBUMS.getWithMetadata(ALBUM_STATS+t)).metadata||oldStats(await getAlbum(env,t))
    await env.ALBUMS.put(ALBUM_STATS+t,'1',{metadata:{views:s.views||0,downloads:s.downloads||0,[field]:(s[field]||0)+1,lastAt:new Date().toISOString()}})
  }catch(e){console.error('統計の記録に失敗',t,field,e)}
}
async function withStats(env,albums){
  const m=new Map((await listKvKeys(env,ALBUM_STATS)).map(k=>[k.name.slice(ALBUM_STATS.length),k.metadata]))
  return albums.map(a=>({...a,stats:m.get(a.token)||a.stats||null}))
}

// アルバム削除の実処理（単体削除・一括削除で共通。以前は同じ処理が2か所に書かれていた）。
// deleteDriveがtrueのときだけDrive側を触る：動画の共有取り消しが「取り消せたと確認できる」まで終わらせ、
// 続けてDriveのフォルダ削除が成功（またはすでに無い＝404）したことを確かめてから、
// アルバムの記録とそれに紐づく他の記録（選定など）を消す。どちらか確認できなければ記録は残し、
// 失敗として返す（控え・記録が残っているので次回また続きから試せる）。
// Driveへの呼び出し回数はatとbudgetを呼び出し元と共有し、単体・一括どちらでも上限を超えないようにする。
async function deleteAlbumFully(env,token,deleteDrive,at,budget){
  const album=await getAlbum(env,token)
  if(!album)return{ok:true} // 既に存在しない場合は成功扱い（べき等）
  if(deleteDrive&&album.folderId){
    const{allClear}=await sweepAlbumVideoGrants(env,token,album.folderId,at,budget)
    if(!allClear)return{ok:false,name:album.name,reason:'動画の共有取り消しを確認できませんでした。もう一度お試しください。'}
    try{
      await deleteFile(album.folderId,at)
    }catch(e){
      if(e.status!==404){
        console.error(`album folder delete failed ${token}`,e)
        return{ok:false,name:album.name,reason:'Driveのフォルダ削除に失敗しました。もう一度お試しください。'}
      }
      // 404 = すでにDrive側に無い。成功として扱う
    }
  }
  if(album.heroImageKey)await env.HERO_IMAGES.delete(album.heroImageKey).catch(()=>{})
  if(album.selectToken)await env.ALBUMS.delete(`select:${album.selectToken}`)
  await env.ALBUMS.delete(`album:${token}`)
  await Promise.all([env.ALBUMS.delete(ALBUM_STATS+token),env.ALBUMS.delete(GV_DONE+token),env.HERO_IMAGES.delete(ALBUM_EDIT+token)]).catch(e=>console.error('album leftovers failed',token,e))
  return{ok:true}
}

// ─── アルバム枚数・容量の記録（Driveへ都度問い合わせずに一覧表示するためのキャッシュ） ───
// 表紙未設定時の1枚目はlistPhotosの並び順（=一覧・管理画面での表示順）で決める
function computeAlbumCounts(photos){
  const totalSize=photos.reduce((s,f)=>s+parseInt(f.size||0),0)
  return{photoCount:photos.length,totalSize,coverFallbackId:photos[0]?.id||null}
}
// 書き戻し直前にアルバムを再読込し、数えた4項目だけを重ねる（他タブでの編集を巻き戻さないため）
// fallback：作ったばかりで、まだ読み出せないことがあるときの内容
async function persistAlbumCounts(env,token,counts,fallback=null){
  const fresh=await freshAlbum(env,token)||fallback
  if(!fresh)return
  await saveAlbum(env,token,{...fresh,photoCount:counts.photoCount,totalSize:counts.totalSize,coverFallbackId:counts.coverFallbackId,countedAt:new Date().toISOString()})
}
// カバー写真の参照切れ自己修復（削除済みファイルを指したままにしない）。カウント項目とは別の独立した書き込みとして行う
async function healDanglingCover(env,token,album,photos){
  const coverValid=!album.coverId||photos.some(p=>p.id===album.coverId)
  const coverMobileValid=!album.coverIdMobile||photos.some(p=>p.id===album.coverIdMobile)
  if(coverValid&&coverMobileValid)return{coverId:album.coverId||null,coverIdMobile:album.coverIdMobile||null}
  const fresh=await freshAlbum(env,token)
  const coverId=coverValid?(fresh?fresh.coverId:album.coverId)||null:null
  const coverIdMobile=coverMobileValid?(fresh?fresh.coverIdMobile:album.coverIdMobile)||null:null
  if(fresh)await saveAlbum(env,token,{...fresh,coverId,coverIdMobile})
  return{coverId,coverIdMobile}
}
// アルバム1件をDriveから数え直して記録を更新する（一覧のstale分・個別オープン時の両方から呼ばれる）
async function recountAlbum(env,token,at){
  const album=await getAlbum(env,token)
  if(!album)return null
  const photos=await listPhotos(album.folderId,at)
  const counts=computeAlbumCounts(photos)
  await persistAlbumCounts(env,token,counts)
  const cover=await healDanglingCover(env,token,album,photos)
  return{...counts,...cover}
}
const getSelect=(env,t)=>env.ALBUMS.get(`select:${t}`,'json')
const saveSelect=(env,t,d)=>env.ALBUMS.put(`select:${t}`,JSON.stringify(d))

// ─── レスポンス ─────────────────────────────────────

const CORS={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET,POST,PATCH,DELETE,OPTIONS','Access-Control-Allow-Headers':'Content-Type,Authorization,X-Session-Uri,X-Content-Range,X-Staff-Mark'}
const jsonR=(d,s=200)=>new Response(JSON.stringify(d),{status:s,headers:{'Content-Type':'application/json',...CORS}})
const errR=(m,s=400)=>jsonR({error:m},s)
// HTMLに直接埋め込む値のエスケープ（アルバム名などに &<>"' が含まれても表示が崩れないように）
const escapeHtml=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
// お客様ページに出すURLの検証。javascript: 等が混ざらないよう、安全なスキームだけ通す
function safePublicUrl(u){
  const v=(u||'').trim()
  if(!v)return ''
  return /^(https?:\/\/|mailto:|tel:)/i.test(v)?v:''
}

// ─── メインハンドラ ──────────────────────────────────

export default {
  async fetch(req,env,ctx){
    const url=new URL(req.url),path=url.pathname
    if(req.method==='OPTIONS')return new Response(null,{headers:CORS})
    const clientIP=req.headers.get('CF-Connecting-IP')||'unknown'
    // お客様の登録・変更のあと、応答を待たせずにアルバムのフォルダとURLを用意する（LINEのトークからの登録などは10分おきのCronで）
    const thenCaseAlbums=res=>{if(req.method!=='GET'&&res.ok)ctx.waitUntil(syncCaseAlbums(env).catch(e=>console.error('case albums failed',e)));return res}

    try{
      // OGP共有URL
      const shareMatch=path.match(/^\/a\/([a-z0-9]+)$/)
      if(shareMatch&&req.method==='GET'){
        const t=shareMatch[1],album=await getAlbum(env,t)
        const active=!!album&&isAlbumActive(album)
        // 期限切れ・非公開なら画像も名前も出さない。パスワード付きアルバムはさらに名前も出さない
        const showName=active&&!album.password
        const albumUrl=escapeHtml(`${env.SITE_URL}/album.html?token=${t}`),title=escapeHtml(showName?album.name:'フォトギャラリー')
        const imageUrl=escapeHtml(active&&(album.heroImageKey||album.coverId)?`${env.SITE_URL}/api/og-image/${t}`:'')
        const ogImage=imageUrl?`<meta property="og:image" content="${imageUrl}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${imageUrl}">`:'<meta name="twitter:card" content="summary">'
        const html=`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${title} | Alcyone PhotoShare</title><meta property="og:title" content="${title}"><meta property="og:type" content="website"><meta property="og:url" content="${albumUrl}"><meta property="og:site_name" content="Alcyone PhotoShare"><meta name="twitter:title" content="${title}">${ogImage}<meta http-equiv="refresh" content="0;url=${albumUrl}"></head><body><script>location.replace("${albumUrl}")</script></body></html>`
        return new Response(html,{headers:{'Content-Type':'text/html;charset=UTF-8','Cache-Control':'no-cache',...CORS}})
      }

      // OGP画像
      const ogImageMatch=path.match(/^\/api\/og-image\/([a-z0-9]+)$/)
      if(ogImageMatch&&req.method==='GET'){
        const t=ogImageMatch[1],album=await getAlbum(env,t)
        if(!album||!isAlbumActive(album))return errR('No image',404)
        if(album.heroImageKey){
          const obj=await env.HERO_IMAGES.get(album.heroImageKey)
          if(obj)return new Response(obj.body,{headers:{'Content-Type':obj.httpMetadata?.contentType||'image/jpeg','Cache-Control':'public, max-age=86400',...CORS}})
        }
        if(!album.coverId)return errR('No image',404)
        const at=await getAccessToken(env,true)
        const meta=await driveReq(`/files/${album.coverId}?fields=thumbnailLink`,at)
        const thumbUrl=meta.thumbnailLink?.replace('=s220','=s1200')
        if(!thumbUrl)return errR('No thumbnail',404)
        return passImage(await fetch(thumbUrl),{'Cache-Control':'public, max-age=86400'})
      }

      // カスタムヒーロー画像（R2にアップロードされた専用画像）の配信。
      // OGP画像と同様、リンクプレビュー等のためパスワード入力前でも表示できるようにする
      const heroImageMatch=path.match(/^\/api\/hero-image\/([a-z0-9]+)$/)
      if(heroImageMatch&&req.method==='GET'){
        const t=heroImageMatch[1],album=await getAlbum(env,t)
        if(!album||!isAlbumActive(album))return errR('No image',404)
        if(!album.heroImageKey)return errR('No image',404)
        const obj=await env.HERO_IMAGES.get(album.heroImageKey)
        if(!obj)return errR('No image',404)
        return new Response(obj.body,{headers:{'Content-Type':obj.httpMetadata?.contentType||'image/jpeg','Cache-Control':'public, max-age=86400',...CORS}})
      }

      // LINE（スタッフ通知用アカウント）からのWebhook。署名で本物のLINEからの通知か確かめる
      if(path==='/api/line/webhook'&&req.method==='POST')return handleLineWebhook(req,env)
      if(path==='/api/line/form')return thenCaseAlbums(await handleLineForm(req,env,path,ctx))
      if(path==='/api/line/form/me'||path==='/api/line/form/sns')return handleLineForm(req,env,path,ctx)
      if(path==='/api/line/customer/webhook'&&req.method==='POST')return handleLineCustomerWebhook(req,env)
      const scheduleMatch=path.match(/^\/api\/schedule\/([0-9a-f]{32})$/)
      if(scheduleMatch)return handleSchedule(req,env,scheduleMatch[1],ctx)
      const tasksMatch=path.match(/^\/api\/tasks\/([a-z0-9]+)-([0-9a-f]{32})$/)
      if(tasksMatch)return handleTasks(req,env,tasksMatch[1],tasksMatch[2])
      const shootMatch=path.match(/^\/api\/shoot\/([a-z0-9]+)-([0-9a-f]{32})(?:\/photos(?:\/([a-z0-9]+))?)?$/i)
      if(shootMatch)return handleShoot(req,env,shootMatch[1],shootMatch[2],path.includes('/photos')?shootMatch[3]||'':undefined)
      // 受注カレンダー（GAS）から。連携キーで確かめる
      if(path.startsWith('/api/calendar/')){const res=await handleCalendar(req,env,path);return/^\/api\/calendar\/(attach|customers)/.test(path)?thenCaseAlbums(res):res}

      // ログイン・ログアウト
      if(path==='/api/admin/login'&&req.method==='POST'){
        if(!await countTry(env,clientIP,'login'))return errR('Too many attempts. Wait 15 minutes.',429)
        const{token,email}=await req.json().catch(()=>({})),info=await checkLogin(env,String(token||'').trim(),normalizeEmail(email))
        if(info?.role){
          await(info.role==='admin'?clearTries:refundTry)(env,clientIP,'login')
          return jsonR({ok:true,session:await createSession(env,info),role:info.role})
        }
        if(info?.old)return errR('この閲覧用パスワードは使えなくなりました。担当マスタのメールアドレスと、受注カレンダーのパスワードでログインしてください',401)
        return errR('Invalid token',401)
      }

      // 受注カレンダーでログイン中の人の引き継ぎ
      if(path==='/api/admin/ticket'&&req.method==='POST'){
        const info=await redeemCalendarTicket(env,(await req.json().catch(()=>({}))).ticket)
        return info?jsonR({ok:true,session:await createSession(env,info),role:info.role}):errR('Invalid ticket',401)
      }

      // ログイン中のアカウントの権限（管理画面が表示を切り替えるために使う）
      if(path==='/api/admin/me'&&req.method==='GET'){
        const session=await getSession(req,env)
        if(!session)return errR('Unauthorized',401)
        const calendarUrl=await env.ALBUMS.get('calendar:url')||''
        if(session.role==='admin')return jsonR({role:'admin',calendarUrl})
        const{customerCategories}=await getSystemSettings(env)
        const cat=customerCategories.find(c=>c.id===session.categoryId)
        if(!cat)return errR('Unauthorized',401) // 区分が削除された
        // カレンダーのプランナー用の画面を使うのは会場のプランナーだけなので、ほかの区分の閲覧者にはURLを渡さない
        const cases=cat.code===CASE_CATEGORY_CODE
        return jsonR({role:'viewer',categoryId:cat.id,categoryName:cat.name,cases,calendarUrl:cases&&calendarUrl?`${calendarUrl}?mode=user`:''})
      }
      // スタッフの端末の目印を発行・延長する（管理者・閲覧者どちらでも）。手元の目印が有効なら期限だけ延ばす
      if(path==='/api/admin/staff-mark'&&req.method==='POST'){
        const session=await getSession(req,env)
        if(!session)return errR('Unauthorized',401)
        const body=await req.json().catch(()=>({}))
        let mark=/^[a-f0-9]{32,128}$/.test(String(body.mark||''))&&await env.ALBUMS.get(`staffmark:${body.mark}`)?body.mark:genSessionToken()
        await env.ALBUMS.put(`staffmark:${mark}`,JSON.stringify({role:session.role,at:new Date().toISOString()}),{expirationTtl:STAFF_MARK_TTL})
        return jsonR({mark})
      }
      if(path==='/api/admin/logout'&&req.method==='POST'){const t=getSessionToken(req);if(t)await env.ALBUMS.delete(`session:${t}`);return jsonR({ok:true})}

      // 管理パスワードの変更（ログイン中のみ）。変更したら今のセッション以外を全部ログアウトさせる
      if(path==='/api/admin/password'&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const{currentPassword,newPassword}=await req.json()
        if(!newPassword||newPassword.length<8)return errR('新しいパスワードは8文字以上にしてください',400)
        const storedPassword=await env.ALBUMS.get('admin:password')
        const calPw=await getCalendarPassword(env)
        const currentOk=(storedPassword?await verifySecret(currentPassword,storedPassword):currentPassword===env.ADMIN_SECRET)||!!calPw&&await verifySecret(String(currentPassword||''),calPw.hash)
        if(!currentOk)return errR('現在のパスワードが違います',401)
        const ng=await setAdminPassword(env,newPassword)
        if(ng)return errR(ng)
        await invalidateSessions(env,getSessionToken(req))
        return jsonR({ok:true})
      }

      // 復旧コードの発行・再発行（ログイン中のみ）。平文はこの応答でだけ返す
      if(path==='/api/admin/recovery'&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const{raw,display}=genRecoveryCode()
        await env.ALBUMS.put('admin:recovery',await hashSecret(raw))
        return jsonR({ok:true,recoveryCode:display})
      }

      // 復旧コードによるパスワード再設定（未ログインでも使える）
      if(path==='/api/admin/recovery/reset'&&req.method==='POST'){
        if(!await countTry(env,clientIP,'recovery'))return errR('Too many attempts. Wait 15 minutes.',429)
        const{code,newPassword}=await req.json()
        if(!newPassword||newPassword.length<8)return errR('新しいパスワードは8文字以上にしてください',400)
        const storedRecovery=await env.ALBUMS.get('admin:recovery')
        if(!storedRecovery)return errR('復旧コードが発行されていません',400)
        const normalized=normalizeRecoveryCode(code)
        if(!normalized||!await verifySecret(normalized,storedRecovery)){
          return errR('復旧コードが正しくありません',401)
        }
        await clearTries(env,clientIP,'recovery')
        const ng=await setAdminPassword(env,newPassword)
        if(ng)return errR(ng)
        await invalidateSessions(env,null)
        const{raw,display}=genRecoveryCode()
        await env.ALBUMS.put('admin:recovery',await hashSecret(raw))
        // メールアドレスを忘れたときにも入れるように、復旧コードを持っている人には知らせる
        return jsonR({ok:true,recoveryCode:display,email:await env.ALBUMS.get(CALENDAR_ADMIN_EMAIL)||''})
      }

      // ══ 顧客区分と閲覧者パスワード ═══════════════════
      if(path==='/api/admin/categories'&&req.method==='GET'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const{customerCategories}=await getSystemSettings(env)
        const list=await Promise.all(customerCategories.map(async c=>({...c,hasViewerPassword:!!await env.ALBUMS.get(`viewerpw:${c.id}`)})))
        return jsonR({categories:list})
      }
      const viewerPwMatch=path.match(/^\/api\/admin\/categories\/([a-z0-9_-]+)\/viewer-password$/)
      if(viewerPwMatch&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const id=viewerPwMatch[1]
        const{customerCategories}=await getSystemSettings(env)
        if(!customerCategories.some(c=>c.id===id))return errR('区分が見つかりません',404)
        const{password}=await req.json()
        if(!password){
          await env.ALBUMS.delete(`viewerpw:${id}`)
          await invalidateViewerSessions(env,id)
          return jsonR({ok:true,hasViewerPassword:false})
        }
        if(password.length<8)return errR('パスワードは8文字以上にしてください',400)
        // 同じパスワードだとログイン時にどの権限か区別できないため、管理パスワード・他の区分と重複させない
        const storedAdmin=await env.ALBUMS.get('admin:password')
        const sameAsAdmin=storedAdmin?await verifySecret(password,storedAdmin):password===env.ADMIN_SECRET
        if(sameAsAdmin)return errR('管理者パスワードと同じパスワードは使えません',400)
        for(const c of customerCategories){
          if(c.id===id)continue
          const other=await env.ALBUMS.get(`viewerpw:${c.id}`)
          if(other&&await verifyPassword(password,other))return errR(`「${c.name}」と同じパスワードは使えません`,400)
        }
        await env.ALBUMS.put(`viewerpw:${id}`,await hashPassword(password))
        await invalidateViewerSessions(env,id)
        return jsonR({ok:true,hasViewerPassword:true})
      }

      // ══ システム設定 ══════════════════════════════

      if(path==='/api/admin/settings'&&req.method==='GET'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        return jsonR(await getSystemSettings(env))
      }
      if(path==='/api/admin/settings'&&req.method==='PATCH'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const body=await req.json()
        const current=await getSystemSettings(env)
        if('customerCategories'in body)body.customerCategories=sanitizeCategories(body.customerCategories)
        const updated={...current,...body}
        await env.ALBUMS.put('system:settings',JSON.stringify(updated))
        if('customerCategories'in body){
          const kept=new Set(updated.customerCategories.map(c=>c.id))
          for(const c of current.customerCategories){
            if(kept.has(c.id))continue
            await env.ALBUMS.delete(`viewerpw:${c.id}`)
            await invalidateViewerSessions(env,c.id)
          }
        }
        return jsonR({ok:true,settings:updated})
      }

      // ══ フォルダからの自動アルバム作成 ═════════════════
      if(path==='/api/admin/auto-import'&&req.method==='GET'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const cfg=await getAutoImportConfig(env)
        const st=(await env.ALBUMS.get('autoimport:status','json'))||{}
        // Drive側でフォルダ名を変えても表示が古いままにならないよう、今の名前を読み直す（失敗しても記録済みの名前で表示）
        let folderMissing=false
        if(cfg.folderId){
          try{
            const f=await driveReq(`/files/${cfg.folderId}?fields=name,trashed`,await getAccessToken(env,true))
            if(f.trashed)folderMissing=true
            else if(f.name&&f.name!==cfg.folderName){cfg.folderName=f.name;await env.ALBUMS.put('autoimport:config',JSON.stringify(cfg))}
          }catch(e){if(/Drive 404/.test(String(e.message)))folderMissing=true}
        }
        return jsonR({folderId:cfg.folderId,folderName:cfg.folderName||null,folderMissing,folderUrl:cfg.folderId?`https://drive.google.com/drive/folders/${cfg.folderId}`:null,last:st.last||null,history:st.history||[]})
      }
      if(path==='/api/admin/auto-import/folder'&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const body=await req.json().catch(()=>({}))
        if(body.folder===null||body.folder===''){await env.ALBUMS.put('autoimport:config',JSON.stringify({folderId:null}));return jsonR({ok:true,folderId:null})}
        const at=await getAccessToken(env,false)
        let folder
        if(body.create){
          if(!env.DRIVE_ROOT_FOLDER_ID)return errR('アルバム置き場のフォルダが未設定です',500)
          folder=await createFolder(AUTO_IMPORT_FOLDER_NAME,env.DRIVE_ROOT_FOLDER_ID,at)
        }else{
          const id=parseDriveFolderId(body.folder)
          if(!id)return errR('フォルダのURLまたはIDを確認してください')
          try{folder=await driveReq(`/files/${id}?fields=id,name,mimeType,trashed`,at)}
          catch{return errR('フォルダにアクセスできません。サービスアカウントに「編集者」で共有されているか確認してください')}
          if(folder.mimeType!==FOLDER_MIME||folder.trashed)return errR('フォルダではないか、ゴミ箱に入っています')
          if(folder.id===env.DRIVE_ROOT_FOLDER_ID)return errR('アルバム置き場そのものは監視フォルダにできません。中に専用のフォルダを作ってください')
        }
        await env.ALBUMS.put('autoimport:config',JSON.stringify({folderId:folder.id,folderName:folder.name}))
        return jsonR({ok:true,folderId:folder.id,folderName:folder.name,folderUrl:`https://drive.google.com/drive/folders/${folder.id}`})
      }
      if(path==='/api/admin/auto-import/run'&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        return jsonR(await runAutoImport(env,{force:true}))
      }

      // ══ 通知のオンオフ ═════════════════════════════
      if(path==='/api/admin/notify'&&['GET','POST'].includes(req.method)){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const b=req.method==='POST'&&await req.json().catch(()=>({})),error=b&&await(b.who?saveHours(env,b):saveNotify(env,b,false))
        return error?errR(error):jsonR(await notifyPage(env,false))
      }
      // ══ スタッフへのLINE通知 ═════════════════════════
      if(path==='/api/admin/line'&&req.method==='GET'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const cfg=await getLineConfig(env)
        const rc=await env.ALBUMS.get('line:regcode','json')
        return jsonR({
          configured:lineConfigured(cfg),channelId:cfg.channelId||'',bot:cfg.bot||null,webhook:cfg.webhook||null,
          webhookUrl:`${url.origin}/api/line/webhook`,
          recipients:(await getLineRecipients(env)).map(r=>({userId:r.userId,name:r.name,addedAt:r.addedAt})),
          code:rc&&rc.exp>Date.now()?{code:rc.code,exp:rc.exp}:null,
          status:(await env.ALBUMS.get('line:status','json'))||{},
        })
      }
      if(path==='/api/admin/line/connect'&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        return connectLineChannel(env,'staff',await req.json().catch(()=>({})),url.origin)
      }
      if(path==='/api/admin/line'&&req.method==='DELETE'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        for(const k of['line:config','line:recipients','line:regcode','line:status'])await env.ALBUMS.delete(k)
        await env.HERO_IMAGES.delete(PLANNER_LINE)
        return jsonR({ok:true})
      }
      if(path==='/api/admin/line/code'&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        if(!lineConfigured(await getLineConfig(env)))return errR('先にLINEと接続してください')
        const n=crypto.getRandomValues(new Uint32Array(1))[0]%1000000
        const rc={code:String(n).padStart(6,'0'),exp:Date.now()+LINE_CODE_TTL_MS,tries:0}
        await env.ALBUMS.put('line:regcode',JSON.stringify(rc),{expirationTtl:Math.ceil(LINE_CODE_TTL_MS/1000)})
        return jsonR({code:rc.code,exp:rc.exp})
      }
      const lineRecipientMatch=path.match(/^\/api\/admin\/line\/recipients\/([A-Za-z0-9]+)$/)
      if(lineRecipientMatch&&req.method==='DELETE'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const list=await getLineRecipients(env)
        await env.ALBUMS.put('line:recipients',JSON.stringify(list.filter(r=>r.userId!==lineRecipientMatch[1])))
        return jsonR({ok:true})
      }
      if(path==='/api/admin/line/test'&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        try{
          const r=await notifyLine(env,'🔔 テスト通知です。\n設定の「通知のオンオフ」でオンになっている通知が、このように届きます。')
          if(r.skipped)return errR(r.skipped)
          return jsonR(r)
        }catch(e){return errR(`送信できませんでした：${e.message}`)}
      }

      // ══ お客様へのLINE通知（既存の公式アカウント） ═══════════════
      if(path==='/api/admin/line-customer'&&req.method==='GET'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const cfg=await getLineConfig(env,'customer')
        const count=lineConfigured(cfg)?(await listLineCustomers(env)).length:0
        return jsonR({configured:lineConfigured(cfg),channelId:cfg.channelId||'',bot:cfg.bot||null,webhook:cfg.webhook||null,
          webhookUrl:`${url.origin}${LINE_WEBHOOK_PATHS.customer}`,trigger:LINEC_TRIGGER,count,
          liffId:await getLiffId(env),formUrl:`${env.SITE_URL}/line-form`})
      }
      // LINE内の入力フォーム（LIFF）のIDを設定・解除する
      if(path==='/api/admin/line-customer/liff'&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const cfg=await getLineConfig(env,'customer')
        if(!lineConfigured(cfg))return errR('先に公式アカウントと接続してください')
        const v=String((await req.json().catch(()=>({}))).liffId||'').trim()
        if(!v){await env.ALBUMS.delete('linec:liff');return jsonR({liffId:null})}
        // LIFF URL（https://liff.line.me/…）をそのまま貼っても受け付ける
        const m=v.match(/^(?:https:\/\/liff\.line\.me\/)?(\d{6,15}-[A-Za-z0-9]{4,20})\/?$/)
        if(!m)return errR('LIFF IDの形式が正しくありません（例：1234567890-AbCdEfGh）')
        await env.ALBUMS.put('linec:liff',m[1])
        return jsonR({liffId:m[1]})
      }
      if(path==='/api/admin/line-customer/connect'&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        return connectLineChannel(env,'customer',await req.json().catch(()=>({})),url.origin)
      }
      if(path==='/api/admin/line-customer'&&req.method==='DELETE'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        await deleteAllLineCustomers(env)
        await env.ALBUMS.delete(LINE_CONFIG_KEYS.customer)
        return jsonR({ok:true})
      }
      // お客様がLINEで登録した内容のうち、メールアドレスの修正と登録の削除
      const lineCustMatch=path.match(/^\/api\/admin\/line-customer\/customers\/([A-Za-z0-9]+)$/)
      if(lineCustMatch&&(req.method==='PATCH'||req.method==='DELETE')){
        const role=await caseRole(req,env)
        if(!role||(role!=='admin'&&req.method==='DELETE'))return errR('Unauthorized',401)
        const key=lineCustomerKey(lineCustMatch[1])
        const rec=await env.ALBUMS.get(key,'json')
        if(!rec)return errR('見つかりません',404)
        if(req.method==='DELETE'){
          await saveConsent(env,rec)
          await env.ALBUMS.delete(key)
          // この登録から作っただけのマスタは、ほかに紐づくものがなければ一緒に消す
          const c=rec.caseId&&await getCase(env,rec.caseId)
          if(c&&c.source==='line'&&!c.confirmed&&!(c.notified||[]).length&&!(await listLineCustomers(env)).some(r=>r.userId!==rec.userId&&r.caseId===c.id))await deleteCase(env,c.id)
          return jsonR({ok:true})
        }
        const body=await req.json().catch(()=>({}))
        const email=String(body.email||'').trim()?normalizeEmail(body.email):null
        if(String(body.email||'').trim()&&!email)return errR('メールアドレスを確認してください')
        await setLineCustomerEmail(env,rec.userId,email)
        return jsonR({ok:true})
      }
      if(path==='/api/admin/cases'||path.startsWith('/api/admin/cases/')){const res=await handleCases(req,env,path,ctx);return/\/cases\/(seen|link-ok|album|backup|consents|consents\/sheet|[a-z0-9]+\/(tasks|shoot))$/.test(path)?res:thenCaseAlbums(res)}
      if(path==='/api/admin/case-settings'||path.startsWith('/api/admin/case-settings/'))return handleCaseSettings(req,env,path)
      // 納品の準備ができたアルバムのカードから、選んだお客様へ手動でお知らせする（LINE・メール）
      const notifyMatch=path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/notify$/)
      if(notifyMatch&&['GET','POST','DELETE'].includes(req.method)){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const t=notifyMatch[1],album=await getAlbum(env,t)
        if(!album)return errR('アルバムが見つかりません',404)
        // LINEの予約を取り消す
        if(req.method==='DELETE'){
          const id=new URL(req.url).searchParams.get('case')||''
          if(!/^[a-z0-9]+$/.test(id))return errR('予約が見つかりません',404)
          await env.HERO_IMAGES.delete(deliveryHeldKey(t,id))
          return jsonR({reserved:await heldDeliveries(env,t)})
        }
        if(req.method==='GET'){
          // 文面の【ご両家名】は、画面側でもお名前に置き換えて見せる
          const from=await albumMail(env,album)
          return jsonR({...albumCandidates(await casesWithCustomers(env),{...album,token:t}),texts:await notifyTexts(env,t,album,from),mailFrom:mailConfigured(from.cfg)?{account:from.cfg.account,name:from.sender}:null,hours:await readHours(env,'customer'),reserved:await heldDeliveries(env,t)})
        }
        if(!isAlbumActive(album))return errR('非公開または期限切れのアルバムはお知らせできません。公開してから送ってください')
        const body=await req.json().catch(()=>({}))
        const line=!!body.line&&lineConfigured(await getLineConfig(env,'customer')),from=await albumMail(env,album),mail=!!body.mail&&mailConfigured(from.cfg)
        const noCc=body.noCc===true  // 担当プランナーをCCに入れない（テスト送信など）
        if(!line&&!mail)return errR('送る方法（LINE・メール）を選んでください')
        if(mail&&body.from!==undefined&&body.from!==from.cfg.account)return errR('メールの送信元が変わりました。画面を開き直して確認してください（まだ送っていません）',409)
        const targets=Array.isArray(body.targets)?body.targets:[]
        if(!targets.length)return errR('送り先を選んでください')
        // 画面で確認した送り先と、今の送り先が1つでも違えば、だれにも送らずに確認し直してもらう
        const all=await casesWithCustomers(env),planners=await getPlanners(env),cases=[],toOf=new Map()
        const key=o=>JSON.stringify([o.families,line?[...(o.userIds||[])].sort():0,mail?[...(o.emails||[])].sort():0,mail&&o.emails?.length?o.cc||'':0])
        for(const x of targets){
          // 画面で手入力した送り先（custom）は、今回の送信だけに使う
          let to=null
          if(mail&&x?.custom){
            to=[...new Set((Array.isArray(x.emails)?x.emails:[]).map(normalizeEmail))]
            if(!to.length||to.length>5||to.includes(null))return errR('指定した送り先のメールアドレスを確認してください（まだ送っていません）')
            x.emails=to
          }
          if(to&&!x.caseId){
            const families=String(x.families||'').replace(/\s+/g,' ').trim().slice(0,100)
            if(!families)return errR('手動で指定する送り先のお名前を入力してください（まだ送っていません）')
            const c={id:null,families,customers:[]}
            cases.push(c);toOf.set(c,to);continue
          }
          const c=all.find(c=>c.id===x?.caseId)
          to=to||(c?caseEmails(c):[])
          if(!c||key(x)!==key({families:c.families,userIds:c.customers.filter(r=>!r.blocked).map(r=>r.userId),emails:to,cc:noCc?'':planners.find(p=>p.name===casePlanner(c))?.email}))
            return errR('お客さまの情報が変わりました。送り先をもう一度確認してください（まだ送っていません）',409)
          if(!cases.includes(c)){cases.push(c);toOf.set(c,to)}
        }
        const edited=applyNotifyEdits(await notifyTexts(env,t,album,from),body.texts)
        if(edited.error)return errR(edited.error,edited.status)
        // 時間帯の外では、LINEだけ予約にする（メールはすぐに送る）。「いますぐ送る」（now）なら、予約があれば消してから送る
        const at=line&&body.now!==true?nextHours(await readHours(env,'customer')):null
        if(line&&!at)await Promise.all(cases.filter(c=>c.id).map(c=>env.HERO_IMAGES.delete(deliveryHeldKey(t,c.id))))
        const results=await sendDelivery(env,t,album,cases,{line:line&&!at,mail,noCc,texts:edited.texts,toOf,from})
        if(at)for(const r of results){
          const userIds=(cases.find(c=>c.id===r.caseId)?.customers||[]).filter(x=>!x.blocked).map(x=>x.userId)
          if(!r.caseId||!userIds.length)continue
          try{await env.HERO_IMAGES.put(deliveryHeldKey(t,r.caseId),JSON.stringify({caseId:r.caseId,name:r.name,userIds,body:edited.texts.line.body}));r.reserved=at}
          catch(e){r.errors.push(`LINEの予約：${String(e.message||e).slice(0,200)}`)}
        }
        return jsonR({results})
      }

      // ══ 管理者アルバムAPI ═════════════════════════

      if(path==='/api/admin/albums'&&req.method==='GET'){
        const session=await getSession(req,env)
        if(!session)return errR('Unauthorized',401)
        const albums=await withStats(env,await listAlbums(env))
        const{customerCategories}=await getSystemSettings(env)
        // 閲覧者には担当区分のアルバムだけを、閲覧に必要な項目に絞って返す。
        // 期限切れの自動非公開や枚数の数え直しといった書き込みは管理者の読み込み時だけ行う
        if(session.role==='viewer'){
          const visible=albums.filter(a=>albumCategoryId(a,customerCategories)===session.categoryId)
          return jsonR({albums:visible.map(a=>({
            token:a.token,name:a.name,customerNo:a.customerNo||null,shootDate:a.shootDate||null,createdAt:a.createdAt,updatedAt:a.updatedAt,expiresAt:a.expiresAt,
            published:a.published,password:!!a.password,categoryId:albumCategoryId(a,customerCategories),
            count:a.photoCount??0,totalSize:a.totalSize??0,totalSizeLabel:fmtSize(a.totalSize??0),
            coverId:a.coverId||a.coverFallbackId||null,heroImageKey:a.heroImageKey?true:null,
            hasSelect:!!a.selectToken,selectSubmitted:!!a.selectSubmitted,stats:a.stats||null,allowDownload:a.allowDownload!==false,
          }))})
        }
        // 一覧表示はDriveへ問い合わせず、各アルバムに記録済みの枚数・容量・表紙候補をそのまま返す。
        // Cloudflareの1リクエストあたりのサブリクエスト上限に当たらないよう、アルバム件数分のDrive呼び出しはしない。
        const STALE_MS=6*60*60*1000,MAX_RECOUNT=8
        const now=Date.now()
        const stale=albums
          .filter(a=>!a.countedAt||now-new Date(a.countedAt).getTime()>STALE_MS)
          .sort((a,b)=>(a.countedAt?new Date(a.countedAt).getTime():0)-(b.countedAt?new Date(b.countedAt).getTime():0))
          .slice(0,MAX_RECOUNT)
        const recounted=new Map()
        if(stale.length){
          let at=null
          try{at=await getAccessToken(env,true)}catch(e){console.error('getAccessToken failed',e)}
          if(at){
            await Promise.all(stale.map(async a=>{
              try{recounted.set(a.token,await recountAlbum(env,a.token,at))}
              catch(e){console.error(`recount album ${a.token} failed`,e)}
            }))
          }
        }
        // ① 期限切れなのにまだ公開中のアルバムを閉じ、動画の公開も取り消す
        // ② 非公開・期限切れなのに動画の公開が残っているアルバムを片付ける（①で予算切れになった分の受け皿）
        // Driveへの呼び出しは①②合わせて上限を設け、上のカウント数え直し分の余地を残す。
        const REVOKE_BUDGET=40
        const budget={remaining:REVOKE_BUDGET}
        const toAutoClose=albums.filter(a=>a.published!==false&&a.expiresAt&&new Date(a.expiresAt)<new Date())
        const alreadyInactive=albums.filter(a=>!toAutoClose.includes(a)&&!isAlbumActive(a))
        const closedTokens=new Set()
        // 動画の取り消しにはDriveの書き込みトークンが要るが、取得に失敗してもアルバムを
        // 閉じる処理（KV書き込みのみ）自体は続行する。取り消しだけをスキップする。
        let videoAt=null
        if(toAutoClose.length||alreadyInactive.length){
          try{videoAt=await getAccessToken(env,false)}catch(e){console.error('getAccessToken (video revoke) failed',e)}
        }
        for(const a of toAutoClose){
          try{
            // 閉じる直前にもう一度読み直し、既に非公開・期限延長されていないか確かめる
            // （読んでいる間に別タブで期限が延ばされていた場合、古い内容で上書きしないため）
            const fresh=await freshAlbum(env,a.token)
            if(!fresh)continue
            const stillExpired=fresh.published!==false&&fresh.expiresAt&&new Date(fresh.expiresAt)<new Date()
            if(!stillExpired)continue
            await saveAlbum(env,a.token,{...fresh,published:false,updatedAt:new Date().toISOString()})
            closedTokens.add(a.token)
          }catch(e){console.error(`auto-close album ${a.token} failed`,e);continue}
          if(videoAt&&budget.remaining>=1)await sweepAlbumVideoGrants(env,a.token,a.folderId,videoAt,budget)
        }
        if(videoAt){
          for(const a of await needVideoSweep(env,alreadyInactive)){
            if(budget.remaining<1)break
            await sweepAlbumVideoGrants(env,a.token,a.folderId,videoAt,budget)
          }
        }
        const enriched=albums.map(a=>{
          const r=recounted.get(a.token)
          const photoCount=r?r.photoCount:(a.photoCount??0)
          const totalSize=r?r.totalSize:(a.totalSize??0)
          const coverFallbackId=r?r.coverFallbackId:(a.coverFallbackId??null)
          const coverId=r?r.coverId:a.coverId
          const coverIdMobile=r?r.coverIdMobile:a.coverIdMobile
          const published=closedTokens.has(a.token)?false:a.published
          return{...a,published,count:photoCount,totalSize,totalSizeLabel:fmtSize(totalSize),coverId:coverId||coverFallbackId||null,coverIdMobile:coverIdMobile||null,categoryId:albumCategoryId(a,customerCategories)}
        })
        return jsonR({albums:enriched})
      }

      if(path==='/api/admin/albums'&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const{name,expiresAt,password,heroText,heroFont,allowCustomerUpload,allowVideoUpload,lang,siteTitle,categoryId,allowDownload,customerNo,shootDate}=await req.json()
        if(!name)return errR('name required')
        const at=await getAccessToken(env,false)
        const no=normalizeCustomerNo(customerNo),date=normalizeShootDate(shootDate),folderName=buildFolderName({name,customerNo:no,shootDate:date})
        // お客様の登録時に予約したURLとフォルダがあれば、それを使う
        const prepared=preparedAlbums(env),{slot,doubt}=await prepared.find({name,customerNo:no,shootDate:date,categoryId:categoryId&&categoryId!==UNASSIGNED_CATEGORY_ID?categoryId:null},at,{reuse:true}).catch(e=>{console.error('prepared album lookup failed',e);return{}})
        const reuse=slot&&await patchDriveFile(slot.folderId,{name:folderName,trashed:false},at).then(()=>true,()=>false)
        const token=slot?slot.token:genToken()
        const folder=reuse?{id:slot.folderId}:await createFolder(folderName,env.DRIVE_ROOT_FOLDER_ID,at)
        const album={...newAlbumRecord({name,customerNo,shootDate,folderId:folder.id,expiresAt,allowCustomerUpload,allowVideoUpload,lang,siteTitle,categoryId,allowDownload,heroText,heroFont}),password:password?await hashPassword(password):null}
        await saveAlbum(env,token,album)
        if(slot)await prepared.use(slot,folder.id,at)
        return jsonR({token,url:`${env.SITE_URL}/album.html?token=${token}`,folderId:folder.id,album,...(slot?{prepared:true}:{}),...(!slot&&doubt?.length?{preparedDoubt:doubt}:{})})
      }

      const albumTokenMatch=path.match(/^\/api\/admin\/albums\/([a-z0-9]+)$/)

      if(albumTokenMatch&&req.method==='PATCH'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const t=albumTokenMatch[1]
        if(!await getAlbum(env,t))return errR('Not found',404)
        const body=await req.json()
        // 重ねる直前にもう一度読み込む。読んでいる間（req.jsonの待ち時間ぶん）に
        // 他の端末が別の項目を先に保存していても、その内容を巻き戻さないようにするため
        const album=await freshAlbum(env,t)
        if(!album)return errR('Not found',404)
        const updated={
          ...album,
          name:body.name??album.name,
          customerNo:'customerNo'in body?normalizeCustomerNo(body.customerNo):(album.customerNo??null),
          shootDate:'shootDate'in body?normalizeShootDate(body.shootDate):(album.shootDate??null),
          expiresAt:'expiresAt'in body?normalizeExpiresAt(body.expiresAt):album.expiresAt,
          password:'password'in body?(body.password?await hashPassword(body.password):null):album.password,
          published:'published'in body?body.published:(album.published??true),
          coverId:'coverId'in body?body.coverId:album.coverId,
          coverIdMobile:'coverIdMobile'in body?body.coverIdMobile:album.coverIdMobile,
          heroText:'heroText'in body?body.heroText:(album.heroText??'Photography'),
          heroFont:'heroFont'in body?body.heroFont:(album.heroFont??'josefin'),
          flagDefs:'flagDefs'in body?body.flagDefs:album.flagDefs,
          selectionConfig:'selectionConfig'in body?body.selectionConfig:album.selectionConfig,
          allowCustomerUpload:'allowCustomerUpload'in body?body.allowCustomerUpload:album.allowCustomerUpload,
          allowVideoUpload:'allowVideoUpload'in body?body.allowVideoUpload:album.allowVideoUpload,
          // 項目が無い既存のアルバムは「許可」扱い
          allowDownload:'allowDownload'in body?body.allowDownload!==false:album.allowDownload!==false,
          siteTitle:'siteTitle'in body?body.siteTitle:(album.siteTitle||null),
          lang:'lang'in body?body.lang:(album.lang||'ja'),
          // 送られてこなければ元の値のまま（区分の項目が無い古いアルバムは無いまま＝「その他」扱いを保つ）
          categoryId:'categoryId'in body?(body.categoryId||UNASSIGNED_CATEGORY_ID):album.categoryId,
          updatedAt:new Date().toISOString(),
        }
        // アルバム名・顧客管理番号・撮影日のどれかが変わったら、Driveフォルダ名を「YYMMDD_番号_名前」に付け直す
        // （期限切れで【公開終了】が付いている間は、その目印を保ったままリネームする）
        const nameChanged=updated.name!==album.name||(updated.customerNo||null)!==(album.customerNo||null)||(updated.shootDate||null)!==(album.shootDate||null)
        if(nameChanged&&updated.name&&album.folderId){
          const base=buildFolderName(updated)
          const newDriveName=album.folderRenamed?expiredFolderName(base):base
          const _r=getAccessToken(env,false).then(at=>patchDriveFile(album.folderId,{name:newDriveName},at)).catch(()=>{})
          ctx.waitUntil(_r)
        }
        // 動画権限: 非公開・期限切れへ変わったときだけ、控え(gv:)を元に個別の公開を取り消す。
        // 公開・期限延長側では何もしない（動画は再生時に個別公開する方式のため、まとめて公開し直す必要は無い）
        const wasActive=isAlbumActive(album),willBeActive=isAlbumActive(updated)
        if(wasActive&&!willBeActive){
          const _p=(async()=>{
            try{
              const at=await getAccessToken(env,false)
              await sweepAlbumVideoGrants(env,t,updated.folderId,at,{remaining:40})
            }catch(e){console.error(`revoke video grants on publish/expiry change failed ${t}`,e)}
          })()
          ctx.waitUntil(_p)
        }
        return jsonR({ok:true,album:await saveAlbumEdit(env,t,updated,Object.fromEntries(Object.keys(body).filter(k=>k in updated).map(k=>[k,updated[k]])))})
      }

      // カスタムヒーロー画像のアップロード／削除（既存写真から選ぶcoverIdとは別に、
      // アルバム内の写真と無関係な専用画像をR2に保存して使えるようにする）
      const heroUploadMatch=path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/hero-image$/)
      if(heroUploadMatch&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const t=heroUploadMatch[1]
        const album=await freshAlbum(env,t)
        if(!album)return errR('Not found',404)
        const form=await req.formData()
        const file=form.get('file')
        if(!file||typeof file==='string')return errR('file required')
        if(!file.type?.startsWith('image/'))return errR('Invalid file type')
        if(file.size>10*1024*1024)return errR('File too large (max 10MB)')
        const ext=(file.type.split('/')[1]||'jpg').replace('jpeg','jpg')
        const key=`hero/${t}/${Date.now()}.${ext}`
        await env.HERO_IMAGES.put(key,file,{httpMetadata:{contentType:file.type}})
        if(album.heroImageKey)await env.HERO_IMAGES.delete(album.heroImageKey).catch(()=>{})
        return jsonR({ok:true,album:await saveAlbumEdit(env,t,{...album,updatedAt:new Date().toISOString()},{heroImageKey:key})})
      }

      if(heroUploadMatch&&req.method==='DELETE'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const t=heroUploadMatch[1]
        const album=await freshAlbum(env,t)
        if(!album)return errR('Not found',404)
        if(album.heroImageKey)await env.HERO_IMAGES.delete(album.heroImageKey).catch(()=>{})
        return jsonR({ok:true,album:await saveAlbumEdit(env,t,{...album,updatedAt:new Date().toISOString()},{heroImageKey:null})})
      }

      if(albumTokenMatch&&req.method==='DELETE'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const t=albumTokenMatch[1]
        const deleteDrive=url.searchParams.get('deleteDrive')==='true'
        const at=deleteDrive?await getAccessToken(env,false):null
        const result=await deleteAlbumFully(env,t,deleteDrive,at,{remaining:40})
        return jsonR(result)
      }

      if(path==='/api/admin/albums'&&req.method==='DELETE'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const{tokens,deleteDrive}=await req.json()
        const at=deleteDrive?await getAccessToken(env,false):null
        const budget={remaining:40}
        const failed=[]
        let deletedCount=0
        // budgetを共有するため、1件ずつ順番に処理する（並行だと呼び出し回数の管理が競合する）
        for(const t of tokens){
          const result=await deleteAlbumFully(env,t,deleteDrive,at,budget)
          if(result.ok)deletedCount++
          else failed.push({token:t,name:result.name,reason:result.reason})
        }
        return jsonR({ok:failed.length===0,deleted:deletedCount,failed})
      }

      // ログ追記（ダウンロード記録など）
      const selectLogMatch = path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/select\/log$/)
      if (selectLogMatch && req.method === 'POST') {
        if (!await isAdmin(req, env)) return errR('Unauthorized', 401)
        const t = selectLogMatch[1]
        const album = await getAlbum(env, t)
        if (!album?.selectToken) return errR('No select', 404)
        const body = await req.json()
        const selectData = await getSelect(env, album.selectToken)
        if (!selectData) return errR('Not found', 404)
        const log = selectData.activityLog || []
        log.push({...body, at: new Date().toISOString()})
        await saveSelect(env, album.selectToken, {...selectData, activityLog: log})
        return jsonR({ok: true})
      }

      // 選定の受付を再開（送信済みの印を外し、選ばれた内容はそのまま残す）
      const selectReopenMatch = path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/select\/reopen$/)
      if (selectReopenMatch && req.method === 'POST') {
        if (!await isAdmin(req, env)) return errR('Unauthorized', 401)
        const t = selectReopenMatch[1]
        const album = await getAlbum(env, t)
        if (!album?.selectToken) return errR('No select', 404)
        // 書き込む直前にもう一度読み直し、他の変更を上書きしないようにする
        const selectData = await getSelect(env, album.selectToken)
        if (!selectData) return errR('Not found', 404)
        const log = selectData.activityLog || []
        log.push({type: 'reopened', at: new Date().toISOString()})
        await saveSelect(env, album.selectToken, {...selectData, submitted: false, submittedAt: null, activityLog: log})
        await mergeAlbum(env, t, {selectSubmitted: false, updatedAt: new Date().toISOString()})
        return jsonR({ok: true})
      }

      // ══ 選定URL管理 ══════════════════════════════

      const albumSelectMatch=path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/select$/)
      if(albumSelectMatch&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const t=albumSelectMatch[1],album=await getAlbum(env,t)
        if(!album)return errR('Not found',404)
        // 商品・項目が0件だと、お客様が何も選べない選定URLになってしまう
        const hasSelectionConfig=Array.isArray(album.selectionConfig)&&album.selectionConfig.length
        if(Array.isArray(album.flagDefs)&&album.flagDefs.length===0&&!hasSelectionConfig)
          return errR('商品・項目を1つ以上設定してください',400)
        if(hasSelectionConfig&&!album.selectionConfig.some(p=>Array.isArray(p.flags)&&p.flags.length))
          return errR('商品・項目を1つ以上設定してください',400)
        const{presets,flagDefs}=await resolveSelection(env,album)
        if(album.selectToken){
          // 既に発行済みなら、商品構成だけ最新に更新する（選定内容・送信状態は保持）。
          // 商品構成を変えると、お客様がすでに選んだ項目のキーが新しい構成から外れることがある。
          // 選んだ内容そのもの（selections）は消さないが、見出しは新しい構成にしか無いので、
          // そのままだと確認画面から見えなくなる＝届いていた選定が消えたように見える。
          // 使われなくなった項目のうち、実際に選ばれているものだけをretiredFlagDefsに残しておく
          const sd=await getSelect(env,album.selectToken)||{}
          const oldDefs=Array.isArray(sd.flagDefs)?sd.flagDefs:[]
          const newKeys=new Set(flagDefs.map(f=>f.key))
          const usedKeys=new Set()
          for(const flags of Object.values(sd.selections||{}))for(const f of(Array.isArray(flags)?flags:[]))usedKeys.add(f)
          const retiredFlagDefs=[...(Array.isArray(sd.retiredFlagDefs)?sd.retiredFlagDefs:[]),...oldDefs]
            .filter(f=>f&&f.key&&!newKeys.has(f.key)&&usedKeys.has(f.key))
            .filter((f,i,arr)=>arr.findIndex(x=>x.key===f.key)===i)
          await saveSelect(env,album.selectToken,{...sd,albumToken:t,createdAt:sd.createdAt||new Date().toISOString(),presets,flagDefs,retiredFlagDefs,selections:sd.selections||{},rev:sd.rev||0})
          return jsonR({selectToken:album.selectToken,url:`${env.SITE_URL}/select.html?token=${album.selectToken}`})
        }
        const selectToken=genSelectToken()
        await saveSelect(env,selectToken,{albumToken:t,createdAt:new Date().toISOString(),submitted:false,submittedAt:null,presets,flagDefs,retiredFlagDefs:[],selections:{},rev:0})
        await saveAlbumEdit(env,t,{...await freshAlbum(env,t)||album,updatedAt:new Date().toISOString()},{selectToken})
        return jsonR({selectToken,url:`${env.SITE_URL}/select.html?token=${selectToken}`})
      }

      if(albumSelectMatch&&req.method==='GET'){
        const t=albumSelectMatch[1],album=await getAlbum(env,t)
        if(!await canViewAlbum(await getSession(req,env),env,album))return errR(album?'Unauthorized':'Not found',album?401:404)
        if(!album.selectToken)return jsonR({hasSelect:false})
        const selectData=await getSelect(env,album.selectToken)
        if(!selectData)return jsonR({hasSelect:false})
        // 写真情報を付与
        const at=await getAccessToken(env,true)
        const photos=await listPhotos(album.folderId,at)
        const photoMap=Object.fromEntries(photos.map(p=>[p.id,p]))
        const selections=selectData.selections||{}
        const byFlag={}
        for(const[photoId,flags]of Object.entries(selections)){
          for(const flag of flags){if(!byFlag[flag])byFlag[flag]=[];byFlag[flag].push({...photoMap[photoId]||{id:photoId}})}
        }
        const presets=Array.isArray(selectData.presets)&&selectData.presets.length?selectData.presets:[{name:'選定',flags:selectData.flagDefs||[]}]
        return jsonR({hasSelect:true,submitted:selectData.submitted,submittedAt:selectData.submittedAt,flagDefs:selectData.flagDefs,presets,retiredFlagDefs:selectData.retiredFlagDefs||[],selections,byFlag,activityLog:selectData.activityLog||[],photoMap:Object.fromEntries(Object.entries(photoMap).map(([k,v])=>([k,{id:v.id,name:v.name,thumb:v.thumbnailLink?.replace('=s220','=s400')||null}])))})
      }

      // 写真一覧（サムネイル選択用）
      const adminPhotosMatch=path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/photos$/)
      if(adminPhotosMatch&&req.method==='GET'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const t=adminPhotosMatch[1],album=await getAlbum(env,t)
        if(!album)return errR('Not found',404)
        const at=await getAccessToken(env,true)
        const files=await listPhotos(album.folderId,at)
        // アルバムを個別に開いたタイミングで必ず数え直す（一覧はDriveに問い合わせないため、ここで記録を最新化する）
        ctx.waitUntil((async()=>{
          try{await persistAlbumCounts(env,t,computeAlbumCounts(files));await healDanglingCover(env,t,album,files)}
          catch(e){console.error(`recount on open (photos) ${t} failed`,e)}
        })())
        return jsonR({photos:files.map(f=>({id:f.id,name:f.name,thumb:f.thumbnailLink?.replace('=s220','=s400')||null,width:f.imageMediaMetadata?.width||1200,height:f.imageMediaMetadata?.height||800}))})
      }

      // サムネイルプロキシ
      const thumbMatch=path.match(/^\/api\/admin\/thumb\/([^/]+)$/)
      if(thumbMatch&&req.method==='GET'){
        const session=await getSession(req,env)
        if(!session)return errR('Unauthorized',401)
        let viewerAlbum=null
        if(session.role!=='admin'){
          viewerAlbum=await getAlbum(env,url.searchParams.get('album')||'')
          if(!await canViewAlbum(session,env,viewerAlbum))return errR('Unauthorized',401)
        }
        const at=await getAccessToken(env,true)
        const meta=await driveReq(`/files/${thumbMatch[1]}?fields=thumbnailLink,parents`,at)
        if(viewerAlbum&&!(meta.parents||[]).includes(viewerAlbum.folderId))return errR('Unauthorized',401)
        const thumbUrl=meta.thumbnailLink?.replace('=s220','=s400')
        if(!thumbUrl)return errR('No thumbnail',404)
        return passImage(await fetch(thumbUrl),{'Cache-Control':'private, max-age=3600'})
      }

      if(path==='/api/test'&&req.method==='GET'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const at=await getAccessToken(env,true)
        const d=await driveReq(`/files?q=${encodeURIComponent(`'${env.DRIVE_ROOT_FOLDER_ID}' in parents and trashed=false`)}&fields=files(id,name,mimeType)&pageSize=5`,at)
        return jsonR({ok:true,files:d.files})
      }

      // ══ 選定ページAPI（公開）══════════════════════

      const selectMatch=path.match(/^\/api\/select\/([a-z0-9_]+)$/)
      if(selectMatch&&req.method==='GET'){
        const st=selectMatch[1]
        const selectData=await getSelect(env,st)
        if(!selectData)return errR('Not found',404)
        const album=await getAlbum(env,selectData.albumToken)
        if(!album)return errR('Not found',404)
        if(album.published===false)return errR('Not published',403)
        if(album.expiresAt&&new Date(album.expiresAt)<new Date())return errR('Expired',410)
        const at=await getAccessToken(env,true)
        const files=await listPhotos(album.folderId,at)
        const photos=files.map(f=>({id:f.id,name:f.name,thumb:f.thumbnailLink?.replace('=s220','=s800')||null,width:f.imageMediaMetadata?.width||1200,height:f.imageMediaMetadata?.height||800}))
        const{selectSubmitOnce}=await getSystemSettings(env)
        const presets=Array.isArray(selectData.presets)&&selectData.presets.length?selectData.presets:[{name:'選定',flags:selectData.flagDefs||[]}]
        return jsonR({name:album.name,expiresAt:album.expiresAt,flagDefs:selectData.flagDefs,presets,retiredFlagDefs:selectData.retiredFlagDefs||[],submitted:selectData.submitted,submittedAt:selectData.submittedAt,selections:selectData.selections||{},rev:selectData.rev||0,photos,locked:!!(selectSubmitOnce&&selectData.submitted)})
      }

      if(selectMatch&&req.method==='POST'){
        const st=selectMatch[1]
        const selectData=await getSelect(env,st)
        if(!selectData)return errR('Not found',404)
        const album=await getAlbum(env,selectData.albumToken)
        if(!album||album.published===false)return errR('Unauthorized',403)
        if(album.expiresAt&&new Date(album.expiresAt)<new Date())return errR('Expired',410)
        // 「送信は1回だけ」がONのときは、すでに送信済みの選定を変更・再送信させない。
        // 「選定の受付を再開する」（submitted=falseに戻す）を通してだけ、また送れるようにする
        if(selectData.submitted){
          const{selectSubmitOnce}=await getSystemSettings(env)
          if(selectSubmitOnce)return errR('この選定はすでに送信済みです。変更するには写真館・スタジオへご連絡ください。',403)
        }
        const body=await req.json()
        const currentRev=selectData.rev||0
        // 別端末との食い違い検出：forceが無ければ、送られてきたrevと保存済みrevが一致することを確認してから上書きする
        if(!body.force&&(body.rev??0)!==currentRev){
          return jsonR({error:'Conflict',rev:currentRev,selections:selectData.selections||{},submitted:selectData.submitted,submittedAt:selectData.submittedAt},409)
        }
        const updated={...selectData,selections:body.selections??selectData.selections,rev:currentRev+1}
        if(body.submitted){
          updated.submitted=true;updated.submittedAt=new Date().toISOString()
          const log = updated.activityLog || []
          log.push({type:'submitted', at:updated.submittedAt})
          updated.activityLog = log
          // アルバムに送信通知フラグを立てる
          await mergeAlbum(env,selectData.albumToken,{selectSubmitted:true,updatedAt:new Date().toISOString()})
        }
        await saveSelect(env,st,updated)
        return jsonR({ok:true,submitted:updated.submitted,rev:updated.rev})
      }

      // ══ 公開アルバムAPI ════════════════════════════

      const pubAlbumMatch=path.match(/^\/api\/album\/([a-z0-9]+)$/)
      if(pubAlbumMatch&&req.method==='GET'){
        const t=pubAlbumMatch[1],album=await getAlbum(env,t)
        if(!album)return await isReservedUrl(env,t)?errR('Not published',403):errR('Not found',404)  // 写真を待っているURLは「非公開」と出す
        if(album.published===false)return errR('Not published',403)
        if(album.expiresAt&&new Date(album.expiresAt)<new Date()){
          // 期限切れ時は動画の公開を取り消す（控えを元に、失敗はログに残す）
          const _p=(async()=>{
            try{
              const at=await getAccessToken(env,false)
              await sweepAlbumVideoGrants(env,t,album.folderId,at,{remaining:40})
            }catch(e){console.error(`revoke video grants on expired view failed ${t}`,e)}
          })()
          ctx.waitUntil(_p)
          return errR('Expired',410)
        }
        const pwOk=await checkAlbumPw(req,env,t,album)
        if(pwOk!=='ok')return jsonR({requirePassword:true,name:album.name,...(pwOk==='limited'?{limited:true}:{})})
        // 共有用のURL（/a/）がカードを作るために読む分は数えない（続けて開くアルバムのページと、二重になるため）
        if(!url.searchParams.has('preview'))ctx.waitUntil(bumpCustomerStat(req,env,t,'views'))
        const at=await getAccessToken(env,true)
        const files=await listPhotos(album.folderId,at)
        const totalSize=files.reduce((s,f)=>s+parseInt(f.size||0),0)
        const photos=files.map(f=>({id:f.id,name:f.name,thumb:f.thumbnailLink?.replace('=s220','=s800')||null,width:f.imageMediaMetadata?.width||1200,height:f.imageMediaMetadata?.height||800,size:parseInt(f.size||0),createdTime:f.createdTime||null,captureTime:normalizeCaptureTime(f.imageMediaMetadata?.time)}))
        // 動画一覧はサムネイル・名前・サイズの表示のみ。公開設定は写真と同様に不要（再生時に/api/video-openで個別に公開する）
        const videoFiles=await listVideos(album.folderId,at)
        const videos=videoFiles.map(v=>({id:v.id,name:v.name,thumb:v.thumbnailLink?.replace('=s220','=s400')||null,viewLink:v.webViewLink,size:parseInt(v.size||0)}))
        return jsonR({name:album.name,expiresAt:album.expiresAt,count:photos.length,totalSize,totalSizeLabel:fmtSize(totalSize),heroText:album.heroText||'Photography',heroFont:album.heroFont||'josefin',hasHeroImage:!!album.heroImageKey,coverId:album.coverId||null,coverIdMobile:album.coverIdMobile||null,selectToken:album.selectToken||null,allowCustomerUpload:album.allowCustomerUpload||false,allowVideoUpload:album.allowVideoUpload||false,allowDownload:album.allowDownload!==false,lang:album.lang||'ja',siteTitle:album.siteTitle||null,photos,videos})
      }

      // 動画の個別公開（再生ボタンが押されたときだけ、その動画1本をDrive上で公開する）
      const videoOpenMatch=path.match(/^\/api\/video-open\/([^/]+)$/)
      if(videoOpenMatch&&req.method==='POST'){
        const fileId=videoOpenMatch[1]
        const t=url.searchParams.get('token')
        if(!t)return errR('token required',400)
        const album=await getAlbum(env,t)
        if(!album)return errR('Not found',404)
        const no=await albumRefusal(req,env,t,album)
        if(no)return no
        const at=await getAccessToken(env,false)
        // 指定ファイルが本当にこのアルバムのフォルダに属し、かつ動画であることを確認する
        // （所属確認が無いと、有効なアルバムURLを1つ持っているだけで別アルバムの動画を公開させられてしまう）
        let meta
        try{meta=await driveReq(`/files/${fileId}?fields=parents,mimeType`,at)}
        catch(e){return errR('Not found',404)}
        if(!meta.parents?.includes(album.folderId))return errR('Forbidden',403)
        if(!meta.mimeType?.startsWith('video/'))return errR('Not a video',400)

        const kvKey=`gv:${t}:${fileId}`
        // 控えがあっても素通りさせず、毎回Driveに直接聞く（Drive側の設定はこちらを介さず変更され得るため）
        let alreadyPublic=false
        try{
          const permData=await driveReq(`/files/${fileId}/permissions?fields=permissions(id,type)`,at)
          alreadyPublic=(permData.permissions||[]).some(p=>p.type==='anyone')
        }catch(e){console.error(`video-open permission check failed ${t}:${fileId}`,e);return errR('Failed to open video',502)}

        if(!alreadyPublic){
          try{
            const res=await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions?supportsAllDrives=true`,{method:'POST',headers:{Authorization:`Bearer ${at}`,'Content-Type':'application/json'},body:JSON.stringify({type:'anyone',role:'reader'})})
            if(!res.ok)throw new Error(`grant failed: ${res.status} ${await res.text()}`)
          }catch(e){console.error(`video-open grant failed ${t}:${fileId}`,e);return errR('Failed to open video',502)}
        }

        // 公開できたら控えを書く。動画1本ごとに独立したKVキーにする
        // （アルバムの記録内に配列で持つと、複数動画を同時に開いたときに読み込み-追加-書き戻しの競合で片方の控えが消える）
        try{
          await env.ALBUMS.put(kvKey,JSON.stringify({grantedAt:new Date().toISOString()}))
        }catch(e){
          // 控えを書けなかった場合は公開したままにしない。その場で公開を取り消す
          console.error(`video-open record failed ${t}:${fileId}`,e)
          await revokeAnyoneRead(fileId,at).catch(()=>{})
          return errR('Failed to open video',502)
        }
        return jsonR({ok:true})
      }

      // 写真DL（認証付き）
      const photoMatch=path.match(/^\/api\/photo\/([^/]+)$/)
      if(photoMatch&&req.method==='GET'){
        const fileId=photoMatch[1],size=url.searchParams.get('size')||'full',fname=url.searchParams.get('name')||`${fileId}.jpg`
        const albumToken=url.searchParams.get('token')
        if(!albumToken)return errR('Album token required',401)
        const album=await getAlbum(env,albumToken)
        if(!album)return errR('Invalid album token',403)
        const no=await albumRefusal(req,env,albumToken,album)
        if(no)return no
        // ダウンロード不許可のアルバムでは元データ（フルサイズ）を出さない。中・小サイズは拡大表示に
        // 使うので止めない。管理画面からの選定写真のダウンロード（管理者・担当区分の閲覧者）は通す
        if(size==='full'&&album.allowDownload===false&&!await canViewAlbum(await getSession(req,env),env,album))return errR('Download not allowed',403)
        const at=await getAccessToken(env,size!=='full')
        // このファイルが本当にこのアルバムのフォルダに入っているかを確認する。
        // これが無いと、有効なアルバムトークンさえあれば、fileIdを知るだけで
        // 別のアルバム（期限切れにしたものも含む）の写真を取得できてしまう。
        // サムネイル用のthumbnailLinkも同じ1回の問い合わせで受け取り、Drive呼び出しを増やさない。
        // ここはKVでキャッシュしない：写真の出し入れはドライブ側で直接行われるため、
        // キャッシュを捨てるきっかけが無く、アルバムから外した写真がキャッシュ時間分だけ
        // 取得できてしまう状態になる
        const meta=await driveReq(`/files/${fileId}?fields=parents,trashed${size!=='full'?',thumbnailLink':''}`,at).catch(()=>null)
        if(!meta||meta.trashed||!Array.isArray(meta.parents)||!meta.parents.includes(album.folderId))return errR('Not in this album',403)
        let imgRes
        if(size==='full'){imgRes=await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,{headers:{Authorization:`Bearer ${at}`}})}
        else{const s=size==='medium'?'s2400':'s1200';const thumbUrl=meta.thumbnailLink?.replace('=s220',`=${s}`);if(!thumbUrl)return errR('No thumbnail',404);imgRes=await fetch(thumbUrl)}
        const disp=size==='full'?`inline; filename="${fname}"`:`inline; filename="${size}_${fname}"`
        return passImage(imgRes,{'Content-Disposition':disp,'Cache-Control':'private, max-age=3600'})
      }

      // ダウンロードを1回として記録する（認証付き）。
      // 写真1枚ごとに数えると、ZIPでまとめてダウンロードしたときに同じ記録への
      // 書き込みが連発し、数え損ねる・書き込み回数を無駄に消費するため、
      // 1回のダウンロード操作につき1回だけ呼んでもらう想定
      if(path==='/api/download-log'&&req.method==='POST'){
        const albumToken=url.searchParams.get('token')
        if(!albumToken)return errR('Album token required',401)
        const album=await getAlbum(env,albumToken)
        if(!album)return errR('Invalid album token',403)
        const no=await albumRefusal(req,env,albumToken,album)
        if(no)return no
        ctx.waitUntil(bumpCustomerStat(req,env,albumToken,'downloads'))
        return jsonR({ok:true})
      }

      // ══ お客さんアップロード チャンク転送（大容量動画用）══
      const pubChunkMatch=path.match(/^\/api\/album\/([a-z0-9]+)\/upload\/chunk$/)
      if(pubChunkMatch&&req.method==='POST'){
        const t=pubChunkMatch[1],album=await getAlbum(env,t)
        const no=await albumRefusal(req,env,t,album,{upload:true})
        if(no)return no
        const sessionUri=req.headers.get('X-Session-Uri')
        const contentRange=req.headers.get('X-Content-Range')
        const mimeType=req.headers.get('Content-Type')||'application/octet-stream'
        if(!sessionUri||!contentRange)return errR('Missing headers',400)
        if(!isUploadUri(sessionUri))return errR('Invalid upload address',400)
        const contentLength=req.headers.get('Content-Length')||'0'
        const chunkRes=await fetch(sessionUri,{method:'PUT',headers:{'Content-Range':contentRange,'Content-Type':mimeType,'Content-Length':contentLength},body:req.body,duplex:'half'})
        if(chunkRes.status===308)return jsonR({status:'continue'})
        if(chunkRes.status===200||chunkRes.status===201){const r=await chunkRes.json();return jsonR({status:'complete',id:r.id,name:r.name})}
        throw new Error(`Chunk: ${chunkRes.status} ${await chunkRes.text()}`)
      }

      // ══ お客さんアップロード セッション開始 ══
      const pubSessionMatch2=path.match(/^\/api\/album\/([a-z0-9]+)\/upload\/session$/)
      if(pubSessionMatch2&&req.method==='POST'){
        const t=pubSessionMatch2[1],album=await getAlbum(env,t)
        const no=await albumRefusal(req,env,t,album,{upload:true})
        if(no)return no
        const{name,mimeType,size}=await req.json()
        if(mimeType&&mimeType.startsWith('video/')&&!album.allowVideoUpload)return errR('Video upload not allowed',403)
        const at=await getAccessToken(env,false)
        // 既に同じ名前の写真があれば (1)(2)… を付けた名前で保存する（上書きはしない）
        const saveName=await uniqueNameInFolder(album.folderId,name,at)
        const mark=await newUploadMark()
        const sesRes=await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true',{
          method:'POST',
          headers:{Authorization:`Bearer ${at}`,'Content-Type':'application/json; charset=UTF-8','X-Upload-Content-Type':mimeType,'X-Upload-Content-Length':String(size)},
          body:JSON.stringify({name:saveName,parents:[album.folderId],appProperties:mark.appProperties})
        })
        if(!sesRes.ok)throw new Error(`Session: ${await sesRes.text()}`)
        return jsonR({sessionUri:sesRes.headers.get('Location'),name:saveName,deleteKey:mark.key})
      }

      // ══ お客さんファイル削除 ══
      // ══ アップロード後ファイルID照合 ══
      const pubLookupMatch=path.match(/^\/api\/album\/([a-z0-9]+)\/upload\/lookup$/)
      if(pubLookupMatch&&req.method==='POST'){
        const t=pubLookupMatch[1],album=await getAlbum(env,t)
        const no=await albumRefusal(req,env,t,album,{upload:true})
        if(no)return no
        const{name,size}=await req.json()
        if(!name)return errR('name required',400)
        const at=await getAccessToken(env,false)
        // 複数人が同時にアップロードすると同名だが別内容のファイルが並ぶことがあるため、
        // 直近の候補を複数取得しファイルサイズが一致するものを優先して特定する（誤って他人のファイルIDを掴まないように）
        const q=encodeURIComponent(`'${album.folderId}' in parents and name='${String(name).replace(/\\/g,'\\\\').replace(/'/g,"\\'")}' and trashed=false`)
        const r=await driveReq(`/files?q=${q}&fields=files(id,name,size)&supportsAllDrives=true&includeItemsFromAllDrives=true&orderBy=createdTime desc&pageSize=5`,at)
        const files=r.files||[]
        const file=(size!=null?files.find(f=>String(f.size)===String(size)):null)||files[0]
        if(!file)return errR('Not found',404)
        return jsonR({id:file.id,name:file.name})
      }

      // ══ お客さんアップロード完了後の名前の確認 ══
      // 複数人がほぼ同時に同じ名前で送ると、開始時の確認をすり抜けて同名が並ぶことがある。
      // 完了後に同名の先客がいれば、後から入った側（このファイル）を (1)(2)… 付きの名前に直す
      const pubFinalizeMatch=path.match(/^\/api\/album\/([a-z0-9]+)\/upload\/finalize$/)
      if(pubFinalizeMatch&&req.method==='POST'){
        const t=pubFinalizeMatch[1],album=await getAlbum(env,t)
        const no=await albumRefusal(req,env,t,album,{upload:true})
        if(no)return no
        const{id}=await req.json().catch(()=>({}))
        if(!id||!/^[A-Za-z0-9_-]{10,}$/.test(id))return errR('id required',400)
        const at=await getAccessToken(env,false)
        const info=await driveReq(`/files/${id}?fields=id,name,parents,createdTime,trashed`,at).catch(()=>null)
        if(!info||info.trashed||!info.parents?.includes(album.folderId))return errR('Not in this album',403)
        const others=await driveNameExists(album.folderId,info.name,at,id)
        const earlier=others.filter(f=>f.createdTime<info.createdTime||(f.createdTime===info.createdTime&&f.id<id))
        if(!earlier.length)return jsonR({id,name:info.name})
        const newName=await uniqueNameInFolder(album.folderId,info.name,at,id)
        await patchDriveFile(id,{name:newName},at)
        return jsonR({id,name:newName,renamed:true})
      }

      const pubDelFileMatch=path.match(/^\/api\/album\/([a-z0-9]+)\/files\/([^/]+)$/)
      if(pubDelFileMatch&&req.method==='DELETE'){
        const t=pubDelFileMatch[1],fileId=pubDelFileMatch[2]
        const album=await getAlbum(env,t)
        const no=await albumRefusal(req,env,t,album,{upload:true})
        if(no)return no
        // アルバムのURLは大勢に配られるので、消せるのはアップロードした本人だけにする。間違いに備えて、完全には消さずゴミ箱へ移す
        const key=url.searchParams.get('key')||''
        if(!/^[a-f0-9]{64}$/.test(key)||!/^[A-Za-z0-9_-]{10,}$/.test(fileId))return errR('Forbidden',403)
        const at=await getAccessToken(env,false)
        const info=await driveReq(`/files/${fileId}?fields=parents,trashed,appProperties`,at).catch(()=>null)
        if(!info?.parents?.includes(album.folderId)||info.appProperties?.upKey!==await sha256hex(key))return errR('Forbidden',403)
        if(!info.trashed)await patchDriveFile(fileId,{trashed:true},at)
        if(album.coverId===fileId||album.coverIdMobile===fileId){
          await mergeAlbum(env,t,{...(album.coverId===fileId?{coverId:null}:{}),...(album.coverIdMobile===fileId?{coverIdMobile:null}:{})})
        }
        return jsonR({ok:true})
      }

      // ══ 管理者アップロード チャンク転送 ══
      const adminChunkMatch=path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/upload\/chunk$/)
      if(adminChunkMatch&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const sessionUri=req.headers.get('X-Session-Uri')
        const contentRange=req.headers.get('X-Content-Range')
        const mimeType=req.headers.get('Content-Type')||'application/octet-stream'
        if(!sessionUri||!contentRange)return errR('Missing headers',400)
        if(!isUploadUri(sessionUri))return errR('Invalid upload address',400)
        const contentLength=req.headers.get('Content-Length')||'0'
        const chunkRes=await fetch(sessionUri,{method:'PUT',headers:{'Content-Range':contentRange,'Content-Type':mimeType,'Content-Length':contentLength},body:req.body,duplex:'half'})
        if(chunkRes.status===308)return jsonR({status:'continue'})
        if(chunkRes.status===200||chunkRes.status===201){const r=await chunkRes.json();return jsonR({status:'complete',id:r.id,name:r.name})}
        throw new Error(`Chunk: ${chunkRes.status} ${await chunkRes.text()}`)
      }

      // ══ 管理者アップロード セッション開始 ══
      const adminSessionMatch2=path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/upload\/session$/)
      if(adminSessionMatch2&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const t=adminSessionMatch2[1],album=await getAlbum(env,t)
        if(!album)return errR('Not found',404)
        const{name,mimeType,size,replaceFileId}=await req.json()
        const at=await getAccessToken(env,false)
        // 差し替え：同じファイル（ID）の中身だけを新しい版にする。IDが変わらないので、
        // お客様の選定・表紙の設定・閲覧中のURLはそのまま使える。このアルバムのファイルに限る
        if(replaceFileId){
          if(!/^[A-Za-z0-9_-]{10,}$/.test(String(replaceFileId)))return errR('Invalid file',400)
          const info=await driveReq(`/files/${replaceFileId}?fields=id,parents,trashed`,at).catch(()=>null)
          if(!info||info.trashed||!info.parents?.includes(album.folderId))return errR('Not in this album',403)
          const rs=await fetch(`https://www.googleapis.com/upload/drive/v3/files/${replaceFileId}?uploadType=resumable&supportsAllDrives=true`,{
            method:'PATCH',
            headers:{Authorization:`Bearer ${at}`,'Content-Type':'application/json; charset=UTF-8','X-Upload-Content-Type':mimeType,'X-Upload-Content-Length':String(size)},
            body:'{}'
          })
          if(!rs.ok)throw new Error(`Replace session: ${await rs.text()}`)
          return jsonR({sessionUri:rs.headers.get('Location'),replaced:true})
        }
        const sesRes=await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true',{
          method:'POST',
          headers:{Authorization:`Bearer ${at}`,'Content-Type':'application/json; charset=UTF-8','X-Upload-Content-Type':mimeType,'X-Upload-Content-Length':String(size)},
          body:JSON.stringify({name,parents:[album.folderId]})
        })
        if(!sesRes.ok)throw new Error(`Session: ${await sesRes.text()}`)
        return jsonR({sessionUri:sesRes.headers.get('Location')})
      }

      // ══ 管理者ファイル一覧 ══
      const adminFilesMatch=path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/files$/)
      if(adminFilesMatch&&req.method==='GET'){
        const t=adminFilesMatch[1],album=await getAlbum(env,t)
        if(!await canViewAlbum(await getSession(req,env),env,album))return errR(album?'Unauthorized':'Not found',album?401:404)
        const at=await getAccessToken(env,false)
        const[photos,videos]=await Promise.all([listPhotos(album.folderId,at),listVideos(album.folderId,at)])
        // アルバムを個別に開いたタイミングで必ず数え直す（一覧はDriveに問い合わせないため、ここで記録を最新化する）
        ctx.waitUntil((async()=>{
          try{await persistAlbumCounts(env,t,computeAlbumCounts(photos));await healDanglingCover(env,t,album,photos)}
          catch(e){console.error(`recount on open (files) ${t} failed`,e)}
        })())
        return jsonR({photos,videos})
      }

      // ══ 管理画面からのファイル個別ダウンロード（管理者・担当区分の閲覧者） ══
      // 元データ（フルサイズ）をそのまま流す。閲覧数・ダウンロード数には数えない。
      // ブラウザの通常のダウンロードで受け取れるよう、セッションは ?session= でも受け付ける
      const adminDlMatch=path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/files\/([^/]+)\/download$/)
      if(adminDlMatch&&req.method==='GET'){
        const t=adminDlMatch[1],fileId=adminDlMatch[2],album=await getAlbum(env,t)
        if(!await canViewAlbum(await getSession(req,env),env,album))return errR(album?'Unauthorized':'Not found',album?401:404)
        const at=await getAccessToken(env,true)
        // そのアルバムのフォルダに入っているファイルだけ（別アルバムのファイルIDを指定されても出さない）
        const meta=await driveReq(`/files/${encodeURIComponent(fileId)}?fields=name,mimeType,size,parents,trashed`,at).catch(()=>null)
        if(!meta||meta.trashed||!Array.isArray(meta.parents)||!meta.parents.includes(album.folderId))return errR('Not in this album',403)
        const fr=await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,{headers:{Authorization:`Bearer ${at}`}})
        if(!fr.ok)return errR('Download failed',502)
        const name=String(meta.name||fileId).replace(/[\r\n"]/g,'_')
        const ascii=name.replace(/[^\x20-\x7e]/g,'_')
        const h={'Content-Type':meta.mimeType||'application/octet-stream','Content-Disposition':`attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,'Cache-Control':'private, no-store',...CORS}
        if(meta.size)h['Content-Length']=String(meta.size)
        return new Response(fr.body,{headers:h})
      }

      // ══ 管理者ファイル削除 ══
      const adminDelFileMatch=path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/files\/([^/]+)$/)
      if(adminDelFileMatch&&req.method==='DELETE'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const t=adminDelFileMatch[1],fileId=adminDelFileMatch[2]
        const at=await getAccessToken(env,false)
        await deleteFile(fileId,at)
        const album=await getAlbum(env,t)
        if(album&&(album.coverId===fileId||album.coverIdMobile===fileId)){
          await mergeAlbum(env,t,{...(album.coverId===fileId?{coverId:null}:{}),...(album.coverIdMobile===fileId?{coverIdMobile:null}:{})})
        }
        return jsonR({ok:true})
      }

      // ══ お客さんアップロード（公開）══════════════════
      const pubUploadMatch=path.match(/^\/api\/album\/([a-z0-9]+)\/upload$/)
      if(pubUploadMatch&&req.method==='POST'){
        const t=pubUploadMatch[1],album=await getAlbum(env,t)
        const no=await albumRefusal(req,env,t,album,{upload:true})
        if(no)return no
        const fd=await req.formData()
        const file=fd.get('file')
        if(!file)return errR('No file',400)
        if(file.type&&file.type.startsWith('video/')&&!album.allowVideoUpload)return errR('Video upload not allowed',403)
        const at=await getAccessToken(env,false)
        const boundary='-------314159265358979323846'
        const mark=await newUploadMark()
        const meta=JSON.stringify({name:file.name,parents:[album.folderId],appProperties:mark.appProperties})
        const buf=await file.arrayBuffer()
        const enc=new TextEncoder()
        const head=enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${file.type||'application/octet-stream'}\r\n\r\n`)
        const foot=enc.encode(`\r\n--${boundary}--`)
        const body=new Uint8Array(head.length+buf.byteLength+foot.length)
        body.set(head,0);body.set(new Uint8Array(buf),head.length);body.set(foot,head.length+buf.byteLength)
        const res=await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true',{method:'POST',headers:{Authorization:`Bearer ${at}`,'Content-Type':`multipart/related; boundary="${boundary}"`},body})
        if(!res.ok)throw new Error(`Drive upload: ${await res.text()}`)
        const r=await res.json()
        return jsonR({ok:true,id:r.id,name:r.name,deleteKey:mark.key})
      }

      // ══ アップロード ══════════════════════════════════
      const uploadMatch=path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/upload$/)
      if(uploadMatch&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const t=uploadMatch[1],album=await getAlbum(env,t)
        if(!album)return errR('Not found',404)
        const fd=await req.formData()
        const file=fd.get('file')
        if(!file)return errR('No file',400)
        const at=await getAccessToken(env,false)
        const boundary='-------314159265358979323846'
        const meta=JSON.stringify({name:file.name,parents:[album.folderId]})
        const buf=await file.arrayBuffer()
        const enc=new TextEncoder()
        const head=enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${file.type||'application/octet-stream'}\r\n\r\n`)
        const foot=enc.encode(`\r\n--${boundary}--`)
        const body=new Uint8Array(head.length+buf.byteLength+foot.length)
        body.set(head,0);body.set(new Uint8Array(buf),head.length);body.set(foot,head.length+buf.byteLength)
        const res=await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true',{method:'POST',headers:{Authorization:`Bearer ${at}`,'Content-Type':`multipart/related; boundary="${boundary}"`},body})
        if(!res.ok)throw new Error(`Drive upload: ${await res.text()}`)
        const r=await res.json()
        return jsonR({ok:true,id:r.id,name:r.name})
      }

      // ══ 管理者アップロード Resumableセッション開始 ══
      const adminSessionMatch=path.match(/^\/api\/admin\/albums\/([a-z0-9]+)\/upload\/session$/)
      if(adminSessionMatch&&req.method==='POST'){
        if(!await isAdmin(req,env))return errR('Unauthorized',401)
        const t=adminSessionMatch[1],album=await getAlbum(env,t)
        if(!album)return errR('Not found',404)
        const{name,mimeType,size}=await req.json()
        const at=await getAccessToken(env,false)
        const res=await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true',{
          method:'POST',
          headers:{Authorization:`Bearer ${at}`,'Content-Type':'application/json; charset=UTF-8','X-Upload-Content-Type':mimeType,'X-Upload-Content-Length':String(size)},
          body:JSON.stringify({name,parents:[album.folderId]})
        })
        if(!res.ok)throw new Error(`Session: ${await res.text()}`)
        return jsonR({sessionUri:res.headers.get('Location')})
      }

      return errR('Not found',404)
    }catch(e){console.error(e);return errR(`Error: ${e.message}`,500)}
  },

  async scheduled(event,env,ctx){
    // バックアップは、1回の処理で使える通信の数を分けるため、ほかの定期処理とは別に動かす
    if(event.cron===BACKUP_CRON){ctx.waitUntil(pushBackup(env));return}
    // 10分おきのCronでは自動アルバム作成だけを行い、それ以外（毎日のCron）では期限切れの整理もあわせて行う
    if(event.cron!==AUTO_IMPORT_CRON){
      ctx.waitUntil(sweepRates(env).catch(e=>console.error('rate sweep failed',e)))
      ctx.waitUntil(runExpirySweep(env).catch(e=>console.error('expiry sweep failed',e)))
      ctx.waitUntil(cleanupCases(env).catch(e=>console.error('case cleanup failed',e)))
      ctx.waitUntil(consentRows(env).then(rows=>pushConsents(env,rows)).catch(e=>console.error('consent sheet failed',e)))
    }
    const imported=runAutoImport(env).catch(e=>console.error('auto import failed',e))
    ctx.waitUntil(imported)
    ctx.waitUntil(sweepRecentCases(env).catch(e=>console.error('recent case sweep failed',e)))
    ctx.waitUntil(sendTaskNotices(env).catch(e=>console.error('task notices failed',e)))
    ctx.waitUntil(sendShootNotices(env).catch(e=>console.error('shoot notices failed',e)))
    ctx.waitUntil(sendReservedShoots(env).catch(e=>console.error('reserved shoots failed',e)))
    ctx.waitUntil(sendHeldLines(env).catch(e=>console.error('held lines failed',e)))
    ctx.waitUntil(sendHeldDeliveries(env).catch(e=>console.error('held deliveries failed',e)))
    ctx.waitUntil(sendShootReminders(env).catch(e=>console.error('shoot reminders failed',e)))
    ctx.waitUntil(sweepDeletedCases(env).catch(e=>console.error('deleted case sweep failed',e)))
    // アルバムの用意は、写真の取り込みとカレンダーの読み取りが終わってから
    ctx.waitUntil(Promise.all([imported,syncTmr(env).catch(e=>console.error('tmr sync failed',e))]).then(()=>syncCaseAlbums(env,{full:true})).catch(e=>console.error('case albums failed',e)))
    ctx.waitUntil(repairDuplicatedFolderNames(env).catch(e=>console.error('folder name repair failed',e)))
  }
}
