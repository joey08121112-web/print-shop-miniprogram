from pathlib import Path
import json,hashlib,subprocess
root=Path(__file__).resolve().parents[2];out=root/'交付/本地UI-A布局B配色-2026-10-26';baseline=json.loads((out/'baseline/source-sha256.json').read_text());sha=lambda p:hashlib.sha256(Path(p).read_bytes()).hexdigest()
paths=[]
for d in ['pages','components','custom-tab-bar','utils','admin-web','test/ui-ab','images/ui']:
 paths += [p for p in (root/d).rglob('*') if p.is_file() and '__pycache__' not in p.parts]
paths += [root/f for f in ['app.json','app.wxss','test/revamp-a/readiness.cjs','test/revamp-integration/run.cjs','test/revamp-integration/output-isolation.cjs','test/revamp-c/browser.cjs','test/revamp-c/mini-render.cjs','test/revamp-b/run.cjs','test/parallel-b/experience.cjs','test/parallel-b/build-ui-project.cjs']]
current={str(p.relative_to(root)):sha(p) for p in paths};changes={f:{'beforeSha256':baseline.get(f),'afterSha256':h} for f,h in current.items() if baseline.get(f)!=h}
markers=[root/'协作计划/2026-10-23-一页快印/交付'/f for f in ['A/A_BACKEND_READY.json','B/B_LOCAL_READY.json','B/UI_SHARED_READY.json','C/C_LOCAL_READY.json']];contracts=[p for p in (root/'协作计划/2026-10-23-一页快印/契约').glob('*') if p.is_file()]
m={'kind':'LOCAL_UI_OVERLAY_VALIDATION','actualHead':subprocess.check_output(['git','rev-parse','HEAD'],cwd=root,text=True).strip(),'baseline':str((out/'baseline/source-sha256.json').relative_to(root)),'sourceSha256':current,'changes':changes,'protectedSha256':{str(p.relative_to(root)):sha(p) for p in markers+contracts+[out/'baseline/source-sha256.json']},'note':'Historical READY is preserved. Explicit baseline-to-current UI/tool overlay; test results and final review are separate, not a readiness claim.'}
(out/'UI-OVERLAY.json').write_text(json.dumps(m,ensure_ascii=False,indent=2)+'\n');print('Overlay:',len(current),'hashes;',len(changes),'changes')
