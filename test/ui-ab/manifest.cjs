// Explicit UI overlay: historical READY bytes stay immutable, every changed byte is audited.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../..');
const hash=f=>crypto.createHash('sha256').update(fs.readFileSync(path.resolve(root,f))).digest('hex');
function overlay() {
  const filename=path.resolve(root,process.env.MILO_UI_MANIFEST||'交付/本地UI-A布局B配色-2026-10-26/UI-OVERLAY.json');
  if(!fs.existsSync(filename))return null;
  const m=JSON.parse(fs.readFileSync(filename));
  assert.equal(m.kind,'LOCAL_UI_OVERLAY_VALIDATION');
  assert.equal(m.actualHead,require('node:child_process').execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim());
  for(const [f,h]of Object.entries(m.protectedSha256))assert.equal(hash(f),h,'protected '+f);
  for(const [f,h]of Object.entries(m.sourceSha256))assert.equal(hash(f),h,'UI overlay '+f);
  const baseline=JSON.parse(fs.readFileSync(path.resolve(root,m.baseline)));
  for(const [f,d]of Object.entries(m.changes)) {
    assert(/^(pages\/|components\/|custom-tab-bar\/|utils\/|images\/ui\/|admin-web\/(index.html|workbench.css)$|app\.(json|wxss)$|test\/)/.test(f),'outside UI/tool scope '+f);
    assert.equal(d.beforeSha256,baseline[f]||null,'baseline '+f);
    assert.equal(d.afterSha256,m.sourceSha256[f],'current '+f);
  }
  return m;
}
function verifySource(f,expected) {
  const actual=hash(f);
  if(actual===expected)return;
  const m=overlay(),d=m?.changes[f];
  assert(d,'unrecorded change '+f);assert.equal(d.beforeSha256,expected,'historical marker '+f);assert.equal(d.afterSha256,actual,'overlay '+f);
}
module.exports={overlay,verifySource};
