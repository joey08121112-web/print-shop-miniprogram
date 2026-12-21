"""Write C's local handoff only after positive C checks have completed."""
from pathlib import Path
import hashlib,json,subprocess,datetime,struct
root=Path(__file__).resolve().parents[2]
base=root/'协作计划/2026-10-23-一页快印'; out=base/'交付/C'
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def save(name,obj):(out/name).write_text(json.dumps(obj,ensure_ascii=False,indent=2)+'\n')
checks=[];dependency={}
for marker in ['契约/CONTRACT_V2_READY.json','契约/v2-r1_READY.json','交付/A/A_BACKEND_READY.json','交付/B/UI_SHARED_READY.json']:
 m=json.loads((base/marker).read_text());bad=[];n=0
 for key in ['filesSha256','contractSha256','sourceSha256']:
  for name,h in m.get(key,{}).items():
   p=root/name if (root/name).exists() else base/name;n+=1
   if not p.exists() or sha(p)!=h:bad.append(name)
   dependency[str(p.relative_to(root))]=h
 assert not bad,(marker,bad)
 checks.append({'marker':marker,'status':m['status'],'checked':n,'mismatches':bad,'markerSha256':sha(base/marker)})
save('契约实现核对-冻结.json',checks)
contract={str(p.relative_to(root)):sha(p) for p in sorted((base/'契约').glob('*')) if p.name in ['v2.json','v2.md','CONTRACT_V2_READY.json','v2-r1.json','v2-r1.md','v2-r1_READY.json']}
files=[]
for d in ['pages/admin','admin-web','print-helper','test/revamp-c']:
 files += [p for p in (root/d).rglob('*') if p.is_file() and '__pycache__' not in p.parts and not (d=='admin-web' and p.name=='quote.js')]
files.append(root/'test/parallel-a/web.cjs')
source={str(p.relative_to(root)):sha(p) for p in sorted(files)}
save('最终源码哈希.json',source)
old=json.loads((out/'开工源码哈希.json').read_text())
save('修改清单.json',{'modified':[f for f,h in source.items() if f in old and h!=old[f]],'addedOrOwnedTestFiles':[f for f in source if f not in old], 'excludedReadOnly':['admin-web/quote.js','app.js/json/wxss','shared/**','cloudfunctions/**','customer pages','common components'],'note':'C only; concurrent A/B work is present and preserved; this is not a whole-workspace diff'})
manifest=json.loads((base/'baseline/files.sha256.json').read_text())
protected={f:h for f,h in manifest.items() if f.startswith('协作计划/2026-10-22/交付/B/ui-project/')}
bad=[f for f,h in protected.items() if not (root/f).exists() or sha(root/f)!=h]
summary=json.loads((base/'baseline/summary.json').read_text())
assert sha(base/summary['archive'])==summary['archiveSha256']
assert not bad,('historical user export changed',bad)
save('路径保护核对.json',{'historicalUiFilesChecked':len(protected),'historicalUiMismatches':bad,'baselineArchivePreserved':True,'head':subprocess.check_output(['git','rev-parse','HEAD'],cwd=root,text=True).strip(),'policy':'no git mutations; C source paths only; read-only A/B dependencies verified by hashes'})
shots=[]
for p in sorted((out/'screenshots').glob('*.png')):
 w,h=struct.unpack('>II',p.read_bytes()[16:24]);shots.append({'path':str(p.relative_to(root)),'sha256':sha(p),'pixels':[w,h],'evidence':'U actual HTML/JS/CSS or actual WXML/WXSS synthetic browser rendering; not W/D/F/P'})
save('截图索引.json',shots)
assert len(shots)==5
log=(out/'final-green/c-all.log').read_text();assert 'C_LOCAL_CHECKS_PASSED: 7 suites' in log and 'failed: 1' not in log and '"failed":1' not in log
save('测试清单.json',{'positive':{'command':'node test/revamp-c/run.cjs','exitCode':0,'suites':7,'passedCases':33,'log':str((out/'final-green/c-all.log').relative_to(root))},'diagnostics':[{'command':'npm test','exitCode':1,'log':str((out/'final-green/root-diagnostic.log').relative_to(root)),'result':'quoteApproval 122 passed,10 failed; A-owned legacy fixtures, see requests'},{'command':'node test/parallel-b/run.cjs','exitCode':1,'log':str((out/'final-green/legacy-b-diagnostic.log').relative_to(root)),'result':'29 passed,4 failed; admin default partition fixture migration pending'},{'command':'node test/revamp-c/devtools.cjs','exitCode':1,'evidence':'W not accepted; no valid app/page context; logs under 未验证诊断'}]})
# All production source copied into the optional isolated simulator project stays identical.
ui=json.loads((out/'wechat-ui-project/SOURCE-MANIFEST.json').read_text())
for f,h in ui['sourceSha256'].items():assert sha(root/f)==h,(f,'rebuild isolated export before freezing')
evidence={}
for p in sorted(out.rglob('*')):
 if not p.is_file() or p.name in ['C_LOCAL_READY.json','证据哈希.json'] or p.name.endswith('.tar.gz') or p.name=='project.private.config.json':continue
 evidence[str(p.relative_to(root))]=sha(p)
save('证据哈希.json',evidence)
ready={'status':'C_LOCAL_READY_DEVICE_CONFIGURATION_PENDING','owner':'C','sourceFreeze':True,'finalIntegrationReady':False,'capturedAt':datetime.datetime.now(datetime.timezone.utc).astimezone(datetime.timezone(datetime.timedelta(hours=8))).isoformat(),'actualBranch':subprocess.check_output(['git','branch','--show-current'],cwd=root,text=True).strip(),'actualHead':subprocess.check_output(['git','rev-parse','HEAD'],cwd=root,text=True).strip(),'contractSha256':contract,'sourceSha256':source,'dependencySha256':dependency,'evidenceSha256':evidence,'tests':[{'command':'node test/revamp-c/run.cjs','exitCode':0,'suites':7,'passedCases':33,'log':str((out/'final-green/c-all.log').relative_to(root)),'evidence':'R/H/U: actual scripts, isolated real handlers, loopback helper injection and headless Chromium'}],'screenshots':shots,'integrationPending':['A-owned quoteApproval and parallel-b integration fixture migration; root npm test currently fails','A must recalculate C source/contract hashes and complete B/C final integration'],'unverified':['W: CLI started but isolated project did not yield valid app/page context; no accepted simulator success','C: real cloud deployment/CORS/ACL/runtime/transactions','D: physical WeChat device/weak network/keyboard','F: real receipt/offline refund','P: Windows HP model/driver/connection/color/duplex/physical samples; no silent printing implementation'],'operationFacts':{'actualReceiptAutofill':False,'receiptAndFulfillment':'two explicit steps with stable unknown-result recovery','openMeansPrinted':False,'autoReplayUnknownOpen':False},'stopLine':'C frozen; await documented A integration repair; no commit/push/merge/deploy'}
save('C_LOCAL_READY.json',ready)
print(json.dumps({'status':ready['status'],'sourceFiles':len(source),'contractFiles':len(contract),'screenshots':len(shots),'positiveCases':33,'rootTests':'failed; owner requests recorded','frozen':True},ensure_ascii=False))
