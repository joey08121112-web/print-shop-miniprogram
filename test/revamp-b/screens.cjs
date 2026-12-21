const {cli,ev,snap}=require('./visual-cli.cjs');const assert=require('node:assert/strict');
const read=r=>r.result.result;
const stage=process.argv[2];
function run(code){return read(ev(code));}
function home(code){return run('const p=getCurrentPages().slice(-1)[0];if(p.route!=="pages/home/home")throw Error("expected home");'+code);}
if(stage==='home'){
 console.log(snap('10-home-single-320'));
 assert.equal(home('p.updateFileCopies({currentTarget:{dataset:{id:p.data.files[0].id,action:"plus"}}});return p.data.totalPriceStr;'),'8.50');console.log(snap('11-home-two-copies-320'));
 home('p.inputPrintRange({currentTarget:{dataset:{id:p.data.files[0].id}},detail:{value:"1-25"}});wx.pageScrollTo({scrollTop:260});return p.data.files[0].rangeError;');console.log(snap('12-range-error-320'));
 home('p.inputPrintRange({currentTarget:{dataset:{id:p.data.files[0].id}},detail:{value:""}});wx.pageScrollTo({scrollTop:0});wx.chooseMessageFile=o=>o.success({tempFiles:[{name:"合成_很长的课程文件名_用于小屏完整显示与失败重试检查_请勿作为真实订单.pdf",path:"/synthetic-failed.pdf",size:1}]});p.chooseFile();return p.data.files.length;');console.log(snap('13-multiple-failed-320'));
 home('p.removeFile({currentTarget:{dataset:{id:p.data.files[1].id}}});p.selectFile({currentTarget:{dataset:{id:p.data.files[0].id}}});return p.data.files.length;');
 cli('simulator_set_device',{device:'iPhone 12/13 mini'});
 console.log(snap('14-home-single-375'));
 cli('simulator_set_device',{device:'iPhone 12/13 (Pro)'});
 console.log(snap('15-home-single-390'));
 console.log(run('const w=wx.getWindowInfo();return {screenWidth:w.screenWidth,screenHeight:w.screenHeight,windowWidth:w.windowWidth,windowHeight:w.windowHeight};'));
}else if(stage==='confirm'){
 home('p.goToConfirm();return true;');console.log(snap('16-confirm-390'));
 run('const p=getCurrentPages().slice(-1)[0];p.selectPickupMode({currentTarget:{dataset:{mode:"delivery"}}});p.inputAddress({detail:{value:"合成测试楼栋 101，非真实地址"}});p.inputPhone({detail:{value:"13800000000"}});p.generateTimeSlots();p.selectTime({currentTarget:{dataset:{value:p.data.timeSlots[0].value}}});wx.pageScrollTo({scrollTop:250});return p.data.selectedTime;');console.log(snap('17-confirm-delivery-390'));
 run('wx.navigateBack();return true;');
 run('wx.switchTab({url:"/pages/mine/mine"});return true;');console.log(snap('18-mine-nonadmin-390'));
 run('const p=getCurrentPages().slice(-1)[0];p.openShopContact();return true;');console.log(snap('19-contact-unconfigured-390'));
 run('getCurrentPages().slice(-1)[0].closeShopContact();wx.switchTab({url:"/pages/orders/orders"});return true;');console.log(snap('20-orders-390'));
}else if(stage==='orders'){
 run('wx.navigateTo({url:"/pages/order-payment/order-payment?id=synthetic_auto_0004"});return true;');console.log(snap('21-payment-unconfigured-390'));
 run('const p=getCurrentPages().slice(-1)[0];p.setData({"orders[0].capabilities.canReportTransfer":true});p.openAction({currentTarget:{dataset:{id:p.data.orders[0]._id,action:"reportTransfer"}}});return !!p.data.actionDraft;');console.log(snap('22-transfer-form-390'));
 run('getCurrentPages().slice(-1)[0].closeAction();wx.redirectTo({url:"/pages/order-detail/order-detail?id=synthetic_report_0001"});return true;');console.log(snap('23-transfer-pending-390'));
 run('wx.redirectTo({url:"/pages/order-detail/order-detail?id=synthetic_ready_0005"});return true;');console.log(snap('24-ready-detail-390'));
 run('wx.redirectTo({url:"/pages/order-detail/order-detail?id=synthetic_refund_0006"});return true;');console.log(snap('25-refund-detail-390'));
 run('wx.pageScrollTo({scrollTop:850});return true;');console.log(snap('26-refund-facts-390'));
 run('wx.navigateBack();wx.switchTab({url:"/pages/home/home"});return true;');
}else if(stage==='empty'){
 home('while(p.data.files.length)p.removeFile({currentTarget:{dataset:{id:p.data.files[0].id}}});return p.data.files.length;');console.log(snap('27-empty-390'));
}
