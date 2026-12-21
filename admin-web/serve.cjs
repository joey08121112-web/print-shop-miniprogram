// Local static workbench; no credentials or customer files are served.
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
function createServer(){return http.createServer((req,res)=>{
 const file=new URL(req.url,'http://127.0.0.1:8080').pathname.slice(1)||'index.html';
 const types={'index.html':'text/html; charset=utf-8','quote.js':'text/javascript; charset=utf-8','utility.css':'text/css; charset=utf-8','workbench.css':'text/css; charset=utf-8'};
 if(req.method!=='GET'||!types[file]){res.writeHead(404);return res.end('Not found');}
 res.writeHead(200,{'Content-Type':types[file],'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});fs.createReadStream(path.join(__dirname,file)).pipe(res);
});}
if(require.main===module)createServer().listen(8080,'127.0.0.1',()=>console.log('milo 店主后台：http://127.0.0.1:8080/（Ctrl+C 停止）'));
module.exports={createServer};
