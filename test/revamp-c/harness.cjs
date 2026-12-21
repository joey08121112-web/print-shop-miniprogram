const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
function web(){
 const elements=new Map(),storage=new Map();
 function el(id){if(!elements.has(id))elements.set(id,{value:'',textContent:'',innerHTML:'',disabled:false,checked:false,classList:{add(){},remove(){},toggle(){},contains(){return true}}});return elements.get(id)}
 const ctx=vm.createContext({console,Date,URL,AbortController,structuredClone,Uint8Array,crypto:require('crypto').webcrypto,window:{},navigator:{clipboard:{writeText:async()=>{}}},document:{getElementById:el,addEventListener(){},querySelectorAll:()=>[]},sessionStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},localStorage:{getItem:()=>null,setItem(){}},setTimeout:()=>0,clearTimeout(){},setInterval:()=>0,clearInterval(){},confirm:()=>true});
 for(const f of ['quote.js','workflow.js'])if(fs.existsSync(path.join(__dirname,'../../admin-web',f)))vm.runInContext(fs.readFileSync(path.join(__dirname,'../../admin-web',f),'utf8'),ctx);
 for(const [,code]of fs.readFileSync(path.join(__dirname,'../../admin-web/index.html'),'utf8').matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g))if(code.trim())vm.runInContext(code,ctx);
 vm.runInContext('showToast=()=>{}',ctx);
 return {ctx,el,storage,ev:s=>vm.runInContext(s,ctx)};
}
module.exports={web};
