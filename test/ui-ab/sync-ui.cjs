// Refresh only this round's development export; historical export directories are refused.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../..'),out=path.resolve(process.argv[2]||'');
assert(out.startsWith(path.join(root,'交付/本地UI-A布局B配色-2026-10-26/wechat-ui-')),'explicit current-round export required');
assert(!fs.existsSync(path.join(out,'FROZEN.json')),'export frozen; create another output');
assert(fs.readFileSync(path.join(out,'app.js'),'utf8').includes('合成界面包禁止上传'));
const name=path.join(out,'UI-SOURCE-MANIFEST.json'),m=JSON.parse(fs.readFileSync(name));
for(const f of Object.keys(m.sourceSha256)) {
 if(f!=='app.json')fs.copyFileSync(path.join(root,f),path.join(out,f));
 else { const app=JSON.parse(fs.readFileSync(path.join(root,f)));app.window.navigationBarTitleText='合成测试 · 云写入禁用';fs.writeFileSync(path.join(out,f),JSON.stringify(app,null,2)); }
 m.sourceSha256[f]=crypto.createHash('sha256').update(fs.readFileSync(path.join(root,f))).digest('hex');
}
fs.writeFileSync(name,JSON.stringify(m,null,2));console.log('SYNC current UI sources',Object.keys(m.sourceSha256).length);
