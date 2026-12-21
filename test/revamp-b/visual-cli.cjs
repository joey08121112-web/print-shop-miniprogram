const cp=require('node:child_process'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../..'),base=path.join(root,'协作计划/2026-10-23-一页快印/交付/B'),project=path.join(base,'ui-project-final');
function cli(tool,args={}){const argv=['-c','Codex',tool,'--project',project];for(const[k,v]of Object.entries(args)){argv.push('--'+k,typeof v==='object'?JSON.stringify(v):String(v));}const r=cp.spawnSync('wechatide',argv,{encoding:'utf8',timeout:45000});let data;try{data=JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));}catch(e){throw Error(r.stdout+'\n'+r.stderr);}fs.appendFileSync(path.join(base,'visual-operations.jsonl'),JSON.stringify({tool,args,result:data})+'\n');if(!data.ok||data.result?.success===false)throw Error(JSON.stringify(data));return data.result;}
function ev(code){return cli('automation_evaluate',{'fn-source':'function(){if(getApp().globalData.openid!=="synthetic-user")throw Error("test-project guard");'+code+'}'});}
function page(action,opts={}){return cli('automation_page_action',{action,...opts});}
function snap(name){return cli('simulator_screenshot',{path:path.join(base,'screenshots',name+'.png'),optimize:false,wait:1});}
module.exports={cli,page,snap,ev,base,project};
if(require.main===module){const cmd=process.argv[2];if(cmd==='file'){
 page('setData',{patch:{files:[{id:'visual-f1',name:'本地合成测试文档.pdf',pages:21,copies:1,color:false,doubleSided:true,printRange:'',uploadId:'synthetic-ui-upload',fileID:'synthetic-ui-file',pageCountSource:'content',pageCountVerified:true,detectStatus:'ready'}],activeFileId:'visual-f1'}});page('callMethod',{method:'recalculateTotal'});console.log(snap('02-single-375-candidate'));
}else if(cmd==='call'){console.log(page('callMethod',{method:process.argv[3],args:JSON.parse(process.argv[4]||'[]')}));}else if(cmd==='snap'){console.log(snap(process.argv[3]));}else if(cmd==='nav'){console.log(cli('automation_navigate',{action:process.argv[3],url:process.argv[4]}));}}
