"""Read local JPEGs, then deliver a verified folder within a shared Drive."""
import argparse
from dataclasses import dataclass
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import unicodedata

INBOX = '1wTksem1Qg3m2t0ySFtcboj3-G2n1mku1'
DRIVE = '0AM6pPYCZGAXjUk9PVA'
FOLDER = 'application/vnd.google-apps.folder'
HOME = Path.home()/'Library/Application Support/LightroomDriveBridge'
SCOPES = ['https://www.googleapis.com/auth/drive']
FIELDS = 'id,name,parents,mimeType,driveId,size,md5Checksum,appProperties,trashed,capabilities(canAddChildren,canMoveItemWithinDrive)'

@dataclass(frozen=True)
class File:
    path: Path
    name: str
    size: int
    md5: str

@dataclass(frozen=True)
class Batch:
    album: str
    files: tuple
    key: str
    job: str

def expand_folder(paths):
    """案件フォルダーを1つ渡されたときは、その中のJPEGだけを対象にする（サブフォルダー・隠しファイル・
    レタッチ途中のPSD/TIFFなどは含めない）。JPEGを直接渡されたときはそのまま。"""
    inputs = [Path(p).expanduser() for p in paths]
    if len(inputs) == 1 and inputs[0].is_dir() and not inputs[0].is_symlink():
        found = [c for c in inputs[0].iterdir()
                 if not c.name.startswith('.') and c.is_file() and not c.is_symlink() and c.suffix.lower() in ('.jpg','.jpeg')]
        if not found:
            raise ValueError('フォルダーの中に送信するJPEGがありません。')
        return found
    if any(p.is_dir() for p in inputs):
        raise ValueError('案件フォルダーは1つずつドロップしてください。')
    return inputs

def build_batch(paths):
    inputs = expand_folder(paths)
    if not inputs or any(p.is_symlink() or not p.is_file() or p.suffix.lower() not in ('.jpg','.jpeg') for p in inputs):
        raise ValueError('書き出したJPEGファイルだけを指定してください。')
    ps = [p.resolve() for p in inputs]
    if len({p.parent for p in ps}) != 1:
        raise ValueError('複数の案件フォルダーが混在しています。送信しません。')
    album = unicodedata.normalize('NFC', ps[0].parent.name)
    # 「.」「_」で始まるフォルダーは既存の自動アルバム作成が無視するため、Inboxに渡しても処理されない。
    # 【公開終了】は期限切れアルバムの目印なので、新しい案件には使わない
    if (not album.strip() or album.startswith(('.', '_', '公開終了', '【公開終了】'))
            or album.casefold() in ('inbox','00_inbox','ac_photoshare')):
        raise ValueError('納品専用の有効な案件フォルダー名が必要です（「.」「_」「【公開終了】」で始まる名前は使えません）。')
    files = []
    seen = set()
    for p in sorted(ps):
        name = unicodedata.normalize('NFC',p.name)
        if name.casefold() in seen:
            raise ValueError('写真のファイル名が重複しています。')
        seen.add(name.casefold())
        before = p.stat()
        with p.open('rb') as f:
            if f.read(3) != b'\xff\xd8\xff':
                raise ValueError('JPEGではないファイルが含まれています。')
            f.seek(0)
            checksum = hashlib.file_digest(f,'md5').hexdigest()
        after = p.stat()
        if (before.st_size,before.st_mtime_ns)!=(after.st_size,after.st_mtime_ns):
            raise ValueError('まだ書き出し中のファイルがあります。')
        files.append(File(p,name,before.st_size,checksum))
    files.sort(key=lambda x:x.name)
    job = hashlib.sha256(album.casefold().encode()).hexdigest()
    key = hashlib.sha256(json.dumps([job,[(f.name,f.size,f.md5) for f in files]],ensure_ascii=False).encode()).hexdigest()
    return Batch(album,tuple(files),key,job)

def validate_destinations(inbox, stage):
    if any(x.get('mimeType')!=FOLDER or x.get('trashed') for x in (inbox,stage)):
        raise ValueError('宛先が有効なフォルダーではありません。')
    if (not inbox.get('driveId') or inbox.get('driveId')!=stage.get('driveId')
        or inbox['id']==stage['id'] or inbox.get('parents')!=stage.get('parents')
        or not stage.get('parents') or stage['id'] in stage['parents']):
        raise ValueError('仮置きは、Inboxと同じ階層の独立したフォルダーにしてください。')

def deliver(store, batch, staging, inbox, commit=True):
    found = store.find_batch(batch.key)
    if found and found.get('parents') != [staging]:
        return 'already-handoff'  # Inbox or existing automation already moved it; never touch it.
    if not found:
        if store.collision(batch, staging, inbox):
            raise ValueError('同じ案件名のフォルダーが仮置き・Inboxにあるか、この案件名で以前に納品済みです。上書きしません。'
                             '途中で写真を差し替えた場合は、仮置きの同名フォルダーを削除してから同じ書き出しで再実行してください。'
                             '納品済みのアルバムへの追加は、管理画面のアップロードを使ってください。')
        found = store.new_batch(batch.key,batch.album,staging)
    folder = found['id']
    expected = {x.name:x for x in batch.files}
    def check(rows):
        matched = set()
        for row in rows:
            name=row.get('name')
            if name not in expected or name in matched:
                raise ValueError('クラウドの仮置きに予定外または重複のファイルがあります。')
            f=expected[name]
            if row.get('size')!=str(f.size) or row.get('md5Checksum')!=f.md5 or row.get('mimeType')!='image/jpeg':
                raise ValueError('クラウドの仮置きと元ファイルが一致しません。Inboxへ移しません。')
            matched.add(name)
        return matched
    existing=check(store.children(folder))
    for f in batch.files:
        if f.name not in existing:
            store.upload(folder,f)
    if check(store.children(folder)) != set(expected):
        raise ValueError('全枚数の確認ができません。Inboxへ移しません。')
    if not commit:
        return 'staged-only'
    if store.get(folder).get('parents')!=[staging]:
        return 'already-handoff'
    store.move(folder,staging,inbox)
    return 'moved'

def qstr(s):
    return "'" + s.replace(chr(92),chr(92)*2).replace("'",chr(92)+"'") + "'"

class Drive:
    def __init__(self, svc, batch):
        self.f=svc.files()
        self.batch=batch
    def get(self,id):
        return self.f.get(fileId=id,supportsAllDrives=True,fields=FIELDS).execute(num_retries=3)
    def ls(self,q):
        token=None
        while True:
            response=self.f.list(q='trashed = false and ('+q+')',corpora='drive',driveId=DRIVE,includeItemsFromAllDrives=True,
                                 supportsAllDrives=True,pageSize=1000,pageToken=token,fields='nextPageToken,files('+FIELDS+')').execute(num_retries=3)
            yield from response.get('files',[])
            token=response.get('nextPageToken')
            if not token:return
    def find_batch(self,key):
        rows=list(self.ls("mimeType = '"+FOLDER+"' and appProperties has { key='bridgeBatch' and value="+qstr(key)+" }"))
        if len(rows)>1: raise ValueError('重複するクラウドバッチを検出しました。')
        return rows[0] if rows else None
    def collision(self,batch,staging,inbox):
        q="mimeType = '"+FOLDER+"' and (appProperties has { key='bridgeJob' and value="+qstr(batch.job)+" } or (name = "+qstr(batch.album)+" and ("+qstr(staging)+" in parents or "+qstr(inbox)+" in parents)))"
        return any(self.ls(q))
    def new_batch(self,key,album,staging):
        return self.f.create(supportsAllDrives=True,fields=FIELDS,body={'name':album,'mimeType':FOLDER,
                    'parents':[staging],'appProperties':{'bridgeBatch':key,'bridgeJob':self.batch.job}}).execute()
    def children(self,id):
        return list(self.ls(qstr(id)+' in parents'))
    def upload(self,id,f):
        from googleapiclient.http import MediaFileUpload
        media=MediaFileUpload(str(f.path),mimetype='image/jpeg',resumable=True,chunksize=8*1024*1024)
        try:
            req=self.f.create(supportsAllDrives=True,fields=FIELDS,body={'name':f.name,'parents':[id]},media_body=media)
            result=None
            while result is None:
                _,result=req.next_chunk(num_retries=4)
        finally:
            media.stream().close()
    def move(self,id,staging,inbox):
        self.f.update(fileId=id,addParents=inbox,removeParents=staging,
                      supportsAllDrives=True,fields='id,parents',body={}).execute()

def private_write(p,data):
    temp=p.with_suffix('.tmp')
    fd=os.open(temp,os.O_CREAT|os.O_TRUNC|os.O_WRONLY,0o600)
    with os.fdopen(fd,'w') as f:f.write(data)
    os.chmod(temp,0o600)
    os.replace(temp,p)

def connect():
    from google_auth_oauthlib.flow import InstalledAppFlow
    from google.oauth2.credentials import Credentials
    from google.auth.transport.requests import Request
    from googleapiclient.discovery import build
    saved=HOME/'token.json'
    creds=Credentials.from_authorized_user_file(str(saved),SCOPES) if saved.exists() else None
    if creds and creds.expired and creds.refresh_token:
        creds.refresh(Request())
    if not creds or not creds.valid:
        client=HOME/'client.json'
        if not client.exists(): raise ValueError('先にGoogle OAuthクライアントを設定してください。')
        creds=InstalledAppFlow.from_client_secrets_file(str(client),SCOPES).run_local_server(port=0)
    private_write(saved,creds.to_json())
    return build('drive','v3',credentials=creds,cache_discovery=False)

def main():
    p=argparse.ArgumentParser()
    p.add_argument('--check',action='store_true',help='Only inspect authorized Drive folder metadata')
    p.add_argument('--stage-only',action='store_true',help='Upload to staging but never move into Inbox')
    p.add_argument('photos',nargs='*')
    args=p.parse_args()
    batch=None if args.check else build_batch(args.photos)
    HOME.mkdir(parents=True,exist_ok=True,mode=0o700)
    with (HOME/'run.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        cfg=json.loads((HOME/'config.json').read_text())
        staging=cfg.get('staging_folder_id','')
        if not re.fullmatch('[A-Za-z0-9_-]{10,}',staging):raise ValueError('仮置きフォルダーのIDを設定してください。')
        store=Drive(connect(),batch)
        inbox=store.get(INBOX)
        stage=store.get(staging)
        validate_destinations(inbox,stage)
        if inbox.get('driveId')!=DRIVE or inbox.get('name') not in ('00_Inbox','Inbox'):
            raise ValueError('登録された本番Inboxを確認できません。')
        if any(x.get('capabilities',{}).get('canAddChildren') is not True for x in (inbox,stage)):
            raise ValueError('共有ドライブの追加権限を確認できません。')
        if args.check:
            print('接続・フォルダー・追加権限を確認しました。書き込みはしていません。')
            return
        result=deliver(store,batch,staging,INBOX,commit=cfg.get('live_enabled') is True and not args.stage_only)
        print({'moved':'Inboxに引き渡しました。アルバムの生成完了は別途確認してください。',
               'already-handoff':'同じバッチはすでに仮置きから引き渡されています。再送していません。',
               'staged-only':'仮置きで全枚数を確認しました。Inboxには入れていません。'}[result])

if __name__=='__main__':
    try: main()
    except (ValueError,OSError) as e:
        print(e,file=sys.stderr)
        sys.exit(1)
    except Exception as e:
        # Do not display HTTP session URLs, tokens, or customer filenames in a notification.
        print('Google Drive連携を停止しました。Inboxの状態を確認し、同じJPEGで再実行してください。エラー種別: '+type(e).__name__,file=sys.stderr)
        sys.exit(1)
