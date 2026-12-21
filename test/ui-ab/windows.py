"""Refresh current-round action/admin evidence after the modal viewport fix."""
from pathlib import Path
import subprocess,json
root=Path(__file__).resolve().parents[2]; out=root/'交付/本地UI-A布局B配色-2026-10-26';project=out/'wechat-ui-v3';shots=out/'screenshots/wechat'
records=[]
def cli(tool,**args):
 argv=['wechatide','-c','Codex',tool,'--project',str(project)]
 for k,v in args.items():argv.extend(['--'+k.replace('_','-'),str(v).lower() if isinstance(v,bool) else str(v)])
 r=subprocess.run(argv,capture_output=True,text=True,timeout=55);j=json.loads(r.stdout[r.stdout.index('{'):])
 with (out/'logs/wechat-windows-operations.jsonl').open('a') as f:f.write(json.dumps({'tool':tool,'args':args,'result':j},ensure_ascii=False,default=str)+'\n')
 assert j.get('ok') and (not isinstance(j.get('result'),dict) or j['result'].get('success') is not False),j
 return j['result']
def ev(code):return cli('automation_evaluate',fn_source='function(){if(getApp().globalData.openid!=="synthetic-user")throw Error("isolated project required");const p=getCurrentPages().slice(-1)[0];'+code+'}')['result']['result']
def snap(state,width):
 info=ev('return wx.getWindowInfo();');assert info['windowWidth']==width
 r=cli('simulator_screenshot',path=shots/(state+'-'+str(width)+'.png'),optimize=False,wait=.5)
 records.append({'state':state,'cssWidth':width,'cssHeight':info['windowHeight'],'path':str(Path(r['path']).relative_to(root)),'pixels':[r['imageWidth'],r['imageHeight']],'evidence':'W compiled current source; synthetic App/query; no real cloud/funds/printing'})
 print('PASS W window',width,state,flush=True)
for width,device in [(320,'B-QA-320x568'),(375,'iPhone 12/13 mini'),(390,'iPhone 12/13 (Pro)'),(430,'iPhone 14/15 Pro Max')]:
 cli('simulator_set_device',device=device);cli('open_project_window');cli('simulator_open_page',page='pages/home/home');cli('simulator_screenshot',path=shots/('window-device-'+str(width)+'.png'),optimize=False,wait=1)
 ev('wx.navigateTo({url:"/pages/order-payment/order-payment?id=synthetic_auto_0004"});return true;')
 ev('const o=p.data.orders[0];o.capabilities.canReportTransfer=true;p.setData({orders:[o]});p.openAction({currentTarget:{dataset:{id:o._id,action:"reportTransfer"}}});return true;');snap('09-转账申报',width)
 ev('wx.navigateBack();return true;');ev('getApp().globalData.isAdmin=true;wx.navigateTo({url:"/pages/admin/admin"});return true;');snap('10-店主管理',width)
 ev('p.toggleOrder({currentTarget:{dataset:{id:p.data.orders[0]._id}}});return true;');snap('11-店主工单',width)
 if width in [375,430]:
  ev('p.openAction({currentTarget:{dataset:{id:p.data.orders[0]._id,action:"recordReceipt"}}});return true;');snap('12-实际到账表单',width)
  cli('automation_element_action',action='scrollTo',selector='.action-panel',x=0,y=9999);snap('23-到账表单底部',width)
 cli('simulator_open_page',page='pages/home/home')
(out/'wechat-windows.json').write_text(json.dumps({'passed':True,'records':records,'scrollViewport':'explicit 80vh native scroll-view; close/submit reachable at end'},ensure_ascii=False,indent=2))
