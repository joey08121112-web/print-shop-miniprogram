#!/usr/bin/env python3
"""Create a minimal source archive, excluding unrelated work and all credentials."""
import hashlib, json, pathlib, sys, tarfile
root = pathlib.Path(__file__).resolve().parents[2]
out = pathlib.Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else root / '交付/香港网页体验-2026-10-29'
paths = [
    'web-backend/package.json','web-backend/package-lock.json','web-backend/server.cjs','web-backend/wechat.cjs','web-backend/printer.cjs','web-backend/schema.sql','web-backend/Dockerfile','web-backend/Dockerfile.dockerignore',
    'shared/quote.js','shared/orderLifecycle.js','shared/printPdf.js','shared/printPdfWorker.js',
    'office-converter/Dockerfile','office-converter/fonts-local.conf','office-converter/convert.cjs','office-converter/server.cjs',
    *['customer-web/'+p for p in ['index.html','styles.css','app.js','core.js','quote.js','service.js','local-retention.js','pdf-worker.js','paper-mark.png','vendor/pdf-lib.min.js','vendor/pdf-lib.LICENSE.md']],
]
for pattern in ['web-backend/public/*','web-backend/deploy/*','customer-web/fonts/*.woff2','customer-web/fonts/*-OFL.txt','customer-web/icons/*.png']:
    paths.extend(str(p.relative_to(root)) for p in root.glob(pattern) if p.is_file())
paths = sorted(set(paths))
assert all(not any(part in {'.env','node_modules','data','.git','admin-preview.html','admin-preview.js'} for part in pathlib.Path(p).parts) for p in paths)
manifest = {p:hashlib.sha256((root/p).read_bytes()).hexdigest() for p in paths}
out.mkdir(parents=True,exist_ok=True)
(out/'部署包文件哈希.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+'\n')
archive=out/'milo-hk-preview-source.tar.gz'
with tarfile.open(archive,'w:gz') as tar:
    for p in paths:tar.add(root/p,arcname=p,recursive=False)
print(f'{len(paths)} files; {archive.stat().st_size} bytes; SHA-256 {hashlib.sha256(archive.read_bytes()).hexdigest()}')
