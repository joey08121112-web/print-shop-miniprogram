from pathlib import Path
import json,hashlib,subprocess,tarfile,difflib,struct,datetime
root=Path.cwd();base=Path('协作计划/2026-10-23-一页快印');out=base/'交付/B'
sha=lambda p:hashlib.sha256(Path(p).read_bytes()).hexdigest()
head=subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip()
verified=subprocess.check_output(['node','test/revamp-a/readiness.cjs'],text=True)
(out/'final-green/A契约与实现哈希复算.log').write_text(verified)
a=json.loads((base/'交付/A/A_BACKEND_READY.json').read_text());contracts={p:sha(p) for p in a['contractSha256']}
assert contracts==a['contractSha256']
(out/'契约确认.json').write_text(json.dumps({'owner':'B','actualHead':head,'version':2,'revision':1,'contractSha256':contracts,'backendMarkerSha256':sha(base/'交付/A/A_BACKEND_READY.json'),'backendSourceFilesChecked':len(a['sourceSha256']),'backendSourceSha256':a['sourceSha256'],'verification':'all current bytes verified by readiness.cjs; H real handlers + isolated SDK, no cloud deployment','log':str(out/'final-green/A契约与实现哈希复算.log')},ensure_ascii=False,indent=2))
ownership=json.loads((base/'ownership.json').read_text());paths=set()
for pattern in ownership['owners']['B']['include']:
 if pattern.startswith('协作计划/'):continue
 for p in Path('.').glob(pattern.replace('/**','/**/*')):
  if p.is_file() and '__pycache__' not in str(p):paths.add(p)
hashes={str(p):sha(p) for p in sorted(paths)}
(out/'最终源码哈希.json').write_text(json.dumps(hashes,ensure_ascii=False,indent=2))
# Ensure visual bundle contains current production page/component bytes.
ui=json.loads((out/'ui-project-final/UI-SOURCE-MANIFEST.json').read_text())
for p,h in hashes.items():
 if p in ui['sourceSha256']:assert h==ui['sourceSha256'][p],p
old=json.loads((out/'开工源码哈希.json').read_text());changes=[{'path':p,'beforeSha256':old.get(p),'afterSha256':h} for p,h in hashes.items() if old.get(p)!=h]
(out/'源码变化清单.json').write_text(json.dumps(changes,ensure_ascii=False,indent=2))
patch=[]
with tarfile.open(out/'开工B源码.tar.gz','r:gz') as t:
 for row in changes:
  p=row['path'];prior=t.extractfile(p).read().decode() if p in t.getnames() else ''
  patch.extend(difflib.unified_diff(prior.splitlines(True),Path(p).read_text().splitlines(True),fromfile='a/'+p,tofile='b/'+p))
(out/'B-only.patch').write_text(''.join(patch))
with tarfile.open(out/'B-frozen-source.tar.gz','w:gz') as t:
 for p in sorted(paths):t.add(p)
shared=json.loads((out/'UI_SHARED_READY.json').read_text());shared['sourceSha256']={p:sha(p) for p in shared['sourceSha256']};(out/'UI_SHARED_READY.json').write_text(json.dumps(shared,ensure_ascii=False,indent=2))
shots=[]
labels={'10':'320首页单文件','11':'320两份/22张/8.50元','12':'320范围越界保留原文','13':'320多文件含失败项','13b':'390失败文件下部操作','14':'375首页','15':'390首页','16':'确认页','17':'配送与绝对北京时间预约','18':'我的/非管理员无管理入口','19':'联系未配置','20':'真实列表模板+合成查询','21':'收款资产缺失/失败','22':'转账表单，不默认金额','23':'转账待核/长文件名','24':'待取详情/订单号短码','25':'取消待退款详情','26':'取消与人工退款事实','27':'空白上传首页','28':'实际本地PDF预览入口','29':'原生预览调用后页面','31':'识别失败与重试（合成错误状态）','32':'三位金额与长文件名（合成100份）'}
for key,label in labels.items():
 found=list((out/'screenshots').glob(key+'-*.png'))
 if not found:continue
 p=found[0];data=p.read_bytes();w,h=struct.unpack('>II',data[16:24])
 if w<300 or h<500:continue
 shots.append({'path':str(p),'label':label,'imageWidth':w,'imageHeight':h,'evidence':'W/U: actual product source + synthetic App/API; no cloud writes','sha256':sha(p),'uiProject':str(out/('ui-project-failure' if key=='31' else 'ui-project-large' if key=='32' else 'ui-project-final'))})
(out/'截图索引.json').write_text(json.dumps({'sourceManifest':str(out/'ui-project-final/UI-SOURCE-MANIFEST.json'),'sourceManifestSha256':sha(out/'ui-project-final/UI-SOURCE-MANIFEST.json'),'viewports':[[320,568],[375,812],[390,844]],'limitations':'Device CSS viewports; PNG physical pixels vary by display zoom. Excludes blank, tiny and diagnostic captures. Preview call is not proof of document rendering on a real phone.','screenshots':shots},ensure_ascii=False,indent=2))
records=json.loads((out/'测试命令结果.json').read_text());assert all(t['exitCode']==0 for t in records[:3])
marker={'status':'B_LOCAL_READY_CONFIGURATION_PENDING','owner':'B','actualHead':head,'branch':subprocess.check_output(['git','branch','--show-current'],text=True).strip(),'frozenAt':datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).isoformat(),'contractSha256':contracts,'sourceSha256':hashes,'tests':records[:3],'integrationTests':records[3:],'integrationStatus':'A_FINAL_INTEGRATION_PENDING; root npm test currently fails on legacy A/C-owned fixtures/assertions; see requests/02','firstRed':{'log':str(out/'first-red/顾客改版.log'),'result':'0/9 passed before implementation; missing routes/new defaults/summary/draft behavior'},'screenshots':shots,'uiProject':str(out/'ui-project-final'),'uiSharedReady':str(out/'UI_SHARED_READY.json'),'contractConfirmation':str(out/'契约确认.json'),'sourceArchive':str(out/'B-frozen-source.tar.gz'),'sourceArchiveSha256':sha(out/'B-frozen-source.tar.gz'),'report':str(out/'实施与验收.md'),'configurationTodo':str(out/'配置待办.md'),'notVerified':['C deployed cloud/ACL/storage/platform timeout/notification','D physical WeChat device, actual keyboard and weak network, native document content/WPS layout','F real receipt/refund','P Windows HP hardware/driver/physical print','A final three-window whole-repository acceptance'],'prohibitedActionsPerformed':False,'stopLine':'B source frozen; wait for explicit integration repair from A; no commit/push/merge/deploy'}
(out/'B_LOCAL_READY.json').write_text(json.dumps(marker,ensure_ascii=False,indent=2))
print('B frozen:',len(hashes),'source hashes;',len(changes),'changes;',len(shots),'accepted screenshots')
