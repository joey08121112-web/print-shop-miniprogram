"""Recheck the repaired UI lifecycles in an isolated, write-disabled WeChat export."""
from pathlib import Path
import json,subprocess
root=Path(__file__).resolve().parents[2];out=root/'交付/本地UI-A布局B配色-2026-10-26-自检';project=root/'交付/本地UI-A布局B配色-2026-10-26/wechat-ui-self-check';shots=out/'screenshots/wechat';shots.mkdir(parents=True,exist_ok=True);records=[]
def cli(tool,**args):
 argv=['wechatide','-c','Codex',tool,'--project',str(project)]
 for key,value in args.items():argv.extend(['--'+key.replace('_','-'),str(value).lower() if isinstance(value,bool) else str(value)])
 r=subprocess.run(argv,capture_output=True,text=True,timeout=55);j=json.loads(r.stdout[r.stdout.index('{'):])
 with (out/'logs/wechat-operations.jsonl').open('a') as f:f.write(json.dumps({'tool':tool,'args':args,'result':j},ensure_ascii=False,default=str)+'\n')
 assert j.get('ok') and (not isinstance(j.get('result'),dict) or j['result'].get('success') is not False),j
 return j['result']
def ev(code):return cli('automation_evaluate',fn_source='function(){if(getApp().globalData.openid!=="synthetic-user")throw Error("isolated App required");const p=getCurrentPages().slice(-1)[0];'+code+'}')['result']['result']
def snap(name):
 info=ev('return wx.getWindowInfo();');r=cli('simulator_screenshot',path=shots/(name+'.png'),optimize=False,wait=.5)
 records.append({'name':name,'path':str(Path(r['path']).relative_to(root)),'viewport':[info['windowWidth'],info['windowHeight']],'pixels':[r['imageWidth'],r['imageHeight']],'evidence':'W compiled product source; isolated synthetic query/UI responses, no real cloud writes'})
 print('PASS W',name,flush=True)
for width,device in [(320,'B-QA-320x568'),(390,'iPhone 12/13 (Pro)')]:
 cli('simulator_set_device',device=device);cli('open_project_window');cli('simulator_open_page',page='pages/home/home');cli('simulator_screenshot',path=shots/('startup-'+str(width)+'.png'),optimize=False,wait=1)
 assert ev('return p.data.shopStatusKnown;') is True
 ev('getApp().qaCloud=wx.cloud.callFunction;wx.cloud.callFunction=o=>o.name==="getShopStatus"?Promise.reject(Error("synthetic offline")):getApp().qaCloud(o);p.checkShopStatus();return true;')
 assert ev('return p.data.shopStatusKnown;') is False;snap('营业失败待确认-'+str(width))
 if width==320:continue
 ev('wx.cloud.callFunction=getApp().qaCloud;wx.switchTab({url:"/pages/mine/mine"});return true;')
 ev('p.showHelp();p.onHide();p.onShow();return true;');assert ev('return p.getTabBar().data.hidden;') is True;snap('帮助返回前台-390')
 ev('p.closeInfo();p.openProfileModal();return true;');assert ev('return p.getTabBar().data.hidden && !p.data.infoSheet && p.data.showProfileModal;') is True;snap('切换窗口导航仍隐藏-390')
 ev('const prior=wx.cloud.callFunction;wx.cloud.callFunction=o=>o.name==="getUserProfile"?Promise.resolve({result:{code:0,data:{nickname:"自检合成用户"}}}):prior(o);p.setData({nicknameInput:"自检合成用户",phoneInput:"13800138000",authAgreed:true});p.saveProfile();return true;')
 assert ev('return !p.data.showProfileModal && !p.getTabBar().data.hidden && p.data.profile.nickname==="自检合成用户";') is True;snap('资料保存恢复导航-390')
 ev('p.showPrivacy();p.onShow();return true;');assert ev('return p.getTabBar().data.hidden;') is True;snap('隐私窗口返回前台-390')
 ev('p.closeInfo();return true;');ev('wx.switchTab({url:"/pages/orders/orders"});return true;')
 ev('const prior=wx.cloud.callFunction;wx.cloud.callFunction=o=>o.data && o.data.action==="requestCancellation"?Promise.resolve({result:{code:0}}):prior(o);p.openAction({currentTarget:{dataset:{id:p.data.orders[0]._id,action:"requestCancellation"}}});return true;')
 assert ev('return p.getTabBar().data.hidden;') is True
 ev('p.onShow();return true;');assert ev('return p.getTabBar().data.hidden;') is True;snap('订单表单返回前台-390')
 ev('p.discardAction();return true;');assert ev('return !p.data.actionDraft && !p.getTabBar().data.hidden;') is True
 ev('p.openAction({currentTarget:{dataset:{id:p.data.orders[0]._id,action:"requestCancellation"}}});p.onActionInput({currentTarget:{dataset:{field:"reason"}},detail:{value:"隔离合成测试，不发送真实取消"}});p.submitAction();return true;')
 assert ev('return !p.data.actionDraft && !p.getTabBar().data.hidden;') is True;snap('操作成功恢复导航-390')
(out/'wechat-self-check.json').write_text(json.dumps({'passed':True,'records':records,'project':str(project),'profileSuccessResponse':'synthetic UI response only; no real profile update','actionSuccessResponse':'synthetic UI response only; real business handlers verified separately'},ensure_ascii=False,indent=2))
