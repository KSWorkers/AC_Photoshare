import tempfile
import unittest
from pathlib import Path
from bridge import build_batch, deliver, validate_destinations, FOLDER

class Fake:
    def __init__(self):
        self.folders = {}
        self.uploaded = {}
        self.moves = []
        self.fail = False
    def find_batch(self, key):
        return self.folders.get(key)
    def new_batch(self, key, album, staging):
        self.folders[key] = {'id':'batch123', 'parents':[staging], 'name':album}
        return self.folders[key]
    def get(self, id):
        return next(x for x in self.folders.values() if x['id']==id)
    def children(self, id):
        return list(self.uploaded.values())
    def upload(self, id, f):
        if self.fail and f.name=='b.jpg':
            raise ValueError('test upload failure')
        self.uploaded[f.name]={'name':f.name,'size':str(f.size),'md5Checksum':f.md5,'mimeType':'image/jpeg'}
    def collision(self,*args):
        return False
    def move(self,id,staging,inbox):
        self.moves.append((id,staging,inbox))
        self.get(id)['parents']=['renamed-by-existing-process']
        self.get(id)['name']='公開終了 processed'

class TestBridge(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.album=Path(self.tmp.name)/'test album'
        self.album.mkdir()
        self.paths=[self.album/n for n in ['a.jpg','b.jpg']]
        for p in self.paths:p.write_bytes(b'\xff\xd8\xff'+p.name.encode()+b'\xff\xd9')
        self.batch=build_batch(self.paths)
    def test_no_move_after_partial_failure_and_safe_retry(self):
        store=Fake()
        store.fail=True
        with self.assertRaises(ValueError):deliver(store,self.batch,'stage','inbox')
        self.assertEqual(store.moves,[])
        self.assertEqual(list(store.uploaded),['a.jpg'])
        store.fail=False
        self.assertEqual(deliver(store,self.batch,'stage','inbox'),'moved')
        self.assertEqual(deliver(store,self.batch,'stage','inbox'),'already-handoff')
        self.assertEqual(len(store.moves),1)
        self.assertEqual(sorted(p.name for p in self.album.iterdir()),['a.jpg','b.jpg'])
    def test_mixed_parent_rejected(self):
        with self.assertRaises(ValueError):build_batch([self.paths[0],Path(self.tmp.name)/'missing.jpg'])
    def test_bad_checksum_does_not_commit(self):
        store=Fake()
        store.fail=True
        with self.assertRaises(ValueError):deliver(store,self.batch,'stage','inbox')
        store.uploaded['a.jpg']['md5Checksum']='bad'
        store.fail=False
        with self.assertRaises(ValueError):deliver(store,self.batch,'stage','inbox')
        self.assertEqual(store.moves,[])
    def test_staging_guard(self):
        inbox={'id':'I','driveId':'D','mimeType':FOLDER,'parents':['D']}
        stage={'id':'S','driveId':'D','mimeType':FOLDER,'parents':['D']}
        validate_destinations(inbox,stage)
        with self.assertRaises(ValueError):validate_destinations(inbox,dict(stage,parents=['I']))
        with self.assertRaises(ValueError):validate_destinations(inbox,dict(stage,driveId='E'))
    def test_album_names_ignored_by_existing_import_rejected(self):
        for bad in ['_draft','.hidden','【公開終了】261208_山田様','公開終了 old','00_Inbox']:
            d=Path(self.tmp.name)/bad
            d.mkdir()
            p=d/'a.jpg'
            p.write_bytes(b'\xff\xd8\xffx\xff\xd9')
            with self.assertRaises(ValueError):build_batch([p])
    def test_normal_album_name_accepted(self):
        d=Path(self.tmp.name)/'261208_6ac-12_佐藤様'
        d.mkdir()
        p=d/'a.jpg'
        p.write_bytes(b'\xff\xd8\xffx\xff\xd9')
        self.assertEqual(build_batch([p]).album,'261208_6ac-12_佐藤様')
    def test_folder_drop_collects_only_jpegs(self):
        (self.album/'retouch.psd').write_bytes(b'8BPS')
        (self.album/'.DS_Store').write_bytes(b'x')
        (self.album/'sub').mkdir()
        (self.album/'sub'/'c.jpg').write_bytes(b'\xff\xd8\xffc\xff\xd9')
        b=build_batch([self.album])
        self.assertEqual([f.name for f in b.files],['a.jpg','b.jpg'])
        self.assertEqual(b.album,'test album')
        self.assertEqual(b.key,self.batch.key)
    def test_folder_without_jpeg_rejected(self):
        d=Path(self.tmp.name)/'empty'
        d.mkdir()
        with self.assertRaises(ValueError):build_batch([d])
    def test_two_folders_rejected(self):
        d=Path(self.tmp.name)/'other'
        d.mkdir()
        with self.assertRaises(ValueError):build_batch([self.album,d])
    def test_duplicate_input_rejected(self):
        with self.assertRaises(ValueError):build_batch([self.paths[0],self.paths[0]])
if __name__=='__main__': unittest.main()
