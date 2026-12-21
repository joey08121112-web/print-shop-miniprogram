# Candidate hashes are explicit validation input, never a READY substitute.
import pathlib,json,hashlib,subprocess,fnmatch,sys
root=pathlib.Path.cwd();base=pathlib.Path('协作计划/2026-10-23-一页快印');out=base/'交付/A'
own=json.loads((base/'ownership.json').read_text())
def owner_a(p):
 return any(fnmatch.fnmatchcase(p,x) for x in own['owners']['A']['include']) and not any(fnmatch.fnmatchcase(p,x) for x in own['readOnly'])
def sha(p):return hashlib.sha256(pathlib.Path(p).read_bytes()).hexdigest()
paths=set(subprocess.check_output(['git','ls-files','-z','--cached','--others','--exclude-standard']).decode().strip('\0').split('\0'))
source={p:sha(p) for p in sorted(paths) if pathlib.Path(p).is_file() and owner_a(p) and not p.startswith(str(base)+'/')}
contract={str(base/'契约'/p):sha(base/'契约'/p) for p in ['v2.json','v2.md','CONTRACT_V2_READY.json','v2-r1.json','v2-r1.md','v2-r1_READY.json']}
candidate='--candidate' in sys.argv
marker={'status':'A_VALIDATION_CANDIDATE_NOT_READY' if candidate else 'A_BACKEND_LOCAL_READY_PRODUCTION_PENDING','owner':'A','actualHead':subprocess.check_output(['git','rev-parse','HEAD']).decode().strip(),'branch':subprocess.check_output(['git','branch','--show-current']).decode().strip(),'contractVersion':2,'contractSha256':contract,'sourceSha256':source,'sourceFreeze':not candidate,'evidenceScope':['R pure rules/parser','H actual handlers + isolated database/storage/SDK','U historical actual page VM checks only; not revamp B/C acceptance'],'productionPending':['C real cloud deployment/ACL/transaction/runtime/index and timeout','W WeChat Developer Tools compilation','D WeChat phone/network/keyboard','F real receipt/offline refund reconciliation','P Windows HP model/driver/samples/physical printing'],'integrationStatus':'A本地就绪，最终集成待B/C冻结与哈希核验' if not candidate else 'NOT_READY'}
if not candidate:
 receipts=json.loads((out/'final-green/validation-receipts.json').read_text());assert receipts and all(t['exitCode']==0 for t in receipts)
 marker['tests']=receipts
 logs=[p for p in out.rglob('*') if p.is_file() and (p.suffix in ['.log','.md'] or p.name in ['v2-exit.json','基线核对.json','validation-receipts.json'])]
 marker['evidenceSha256']={str(p):sha(p) for p in sorted(logs)}
 (out/'最终源码哈希.json').write_text(json.dumps(source,ensure_ascii=False,indent=2)+'\n')
 baseline=json.loads((out/'开工文件哈希.json').read_text())
 changes=[{'path':p,'before':baseline.get(p),'after':h} for p,h in source.items() if baseline.get(p)!=h]
 (out/'相对开工差异.json').write_text(json.dumps(changes,ensure_ascii=False,indent=2)+'\n')
name='validation-candidate.json' if candidate else 'A_BACKEND_READY.json'
(out/name).write_text(json.dumps(marker,ensure_ascii=False,indent=2)+'\n')
print(name,len(source),'source hashes',len(contract),'contract hashes')
