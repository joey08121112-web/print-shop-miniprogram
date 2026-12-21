// Explicit local Docker acceptance, synthetic fixtures only. Removes only its own resources.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const { PDFDocument } = require('pdf-lib');
const { passwordHash } = require('../server.cjs');
const run = (...args) => execFileSync('docker', args, { encoding:'utf8', timeout:120000, stdio:['pipe','pipe','pipe'] }).trim();
const prefix='milo-synthetic-'+crypto.randomBytes(5).toString('hex');
const work=fs.mkdtempSync(path.join(os.tmpdir(),prefix));
const web=process.env.MILO_TEST_WEB_IMAGE || 'milo-web-preview:20261029', office=process.env.MILO_TEST_OFFICE_IMAGE || 'milo-office-preview:20261029';
(async()=>{
  try {
    for(const [name,pages] of [['course.docx',2],['table.xlsx',2],['slides.pptx',3]]) {
      const program="(async()=>{const chunks=[];for await(const c of process.stdin)chunks.push(c);process.stdout.write(await require('./convert.cjs').convert(Buffer.concat(chunks),process.argv[1]));})().catch(()=>process.exit(1))";
      const bytes=execFileSync('docker',['run','--rm','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','768m','--pids-limit','128','--tmpfs','/tmp:size=512m,mode=1777','-e','HOME=/tmp','--entrypoint','node','-i',office,'-e',program,name.split('.').pop()],{input:fs.readFileSync(path.join(__dirname,'../../test/print-pdf/fixtures',name)),timeout:90000,maxBuffer:25*1024*1024});
      assert.equal((await PDFDocument.load(bytes)).getPageCount(),pages,name);console.log('PASS isolated Office container',name,pages,'pages');
    }
    const env=path.join(work,'runtime.env');fs.writeFileSync(env,'MILO_ORIGIN=https://synthetic.example\nMILO_ADMIN_HASH='+passwordHash(crypto.randomBytes(32).toString('hex'))+'\n',{mode:0o600});
    run('volume','create',prefix);
    run('run','--rm','--user','0','--entrypoint','sh','-v',prefix+':/data',web,'-c','chown 1000:1000 /data');
    run('run','-d','--name',prefix,'--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','384m','--pids-limit','128','--tmpfs','/tmp:size=128m,mode=1777','--env-file',env,'-v',prefix+':/data','-p','127.0.0.1::8092',web);
    const port=run('port',prefix,'8092/tcp').split(':').pop(),base='http://127.0.0.1:'+port;
    let response;
    for(let i=0;i<50;i++){try{response=await fetch(base+'/healthz');if(response.ok)break;}catch(_){}await new Promise(r=>setTimeout(r,100));}
    assert(response?.ok,'container health');
    assert.equal((await fetch(base+'/')).status,200);assert.equal((await fetch(base+'/admin')).status,200);assert.equal((await fetch(base+'/admin-preview.html')).status,404);
    const s=await fetch(base+'/api/session'),cookie=s.headers.get('set-cookie').split(';')[0],csrf=(await s.json()).csrfToken;
    const pdf=await PDFDocument.create();for(let i=0;i<5;i++)pdf.addPage();const form=new FormData();form.set('file',new Blob([await pdf.save()]),'synthetic.pdf');
    const upload=await fetch(base+'/api/uploads',{method:'POST',body:form,headers:{Cookie:cookie,Origin:'https://synthetic.example','X-CSRF-Token':csrf}});
    assert.equal(upload.status,200,await upload.clone().text());assert.equal((await upload.json()).pages,5);
    run('restart',prefix);
    for(let i=0;i<50;i++){try{const r=await fetch(base+'/api/session',{headers:{Cookie:cookie}});if(r.ok){assert.equal((await r.json()).csrfToken,csrf);break;}}catch(_){}await new Promise(r=>setTimeout(r,100));}
    console.log('PASS read-only web container, private upload, durable session after restart, local port only');
  } finally {
    try{run('rm','-f',prefix);}catch(_){}
    try{run('volume','rm',prefix);}catch(_){}
    fs.rmSync(work,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e.message);process.exitCode=1;});
