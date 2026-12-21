const {PDFDocument,StandardFonts,rgb}=require('pdf-lib');const fs=require('node:fs'),path=require('node:path');const {ev,snap,base}=require('./visual-cli.cjs');
(async()=>{const pdf=await PDFDocument.create();const font=await pdf.embedFont(StandardFonts.Helvetica);for(let n=1;n<=2;n++){const page=pdf.addPage([595,842]);page.drawText('LOCAL TEST DOCUMENT - NO CUSTOMER DATA',{x:45,y:770,size:16,font,color:rgb(.1,.1,.1)});page.drawText('Page '+n+' / 2',{x:45,y:735,size:12,font});}const bytes=await pdf.save();fs.mkdirSync(path.join(base,'fixtures'),{recursive:true});fs.writeFileSync(path.join(base,'fixtures','actual-local-preview.pdf'),bytes);
 console.log(ev('const f=wx.env.USER_DATA_PATH+"/b-actual-preview.pdf";wx.getFileSystemManager().writeFileSync(f,'+JSON.stringify(Buffer.from(bytes).toString('base64'))+',"base64");getApp().globalData.printPreviewFile={name:"actual-local-preview.pdf",path:f};wx.navigateTo({url:"/pages/print-preview/print-preview"});return true;'));
 console.log(snap('28-preview-native-entry-390'));
 console.log(ev('const p=getCurrentPages().slice(-1)[0];p.openPreview();return true;'));
 console.log(snap('29-preview-native-result-390'));
})();
