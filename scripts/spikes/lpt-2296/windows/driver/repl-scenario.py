
exec(open(r'C:\Users\user\.tmp\lpt-2296\win\runs\e6\repl\helpers.py').read(),globals())
def hover():
    cw,ch=H.window.client(); sc=H.window.scale
    for p in [(100,150),(min(900,cw/sc-60),min(540,ch/sc-60)),(300,120),(min(1200,cw/sc-60),min(810,ch/sc-30))]:
        H.window.move(*p); time.sleep(0.35)
def settle_state():
    hover(); return S()
def scenario(tag, shots=True):
    res={}
    for k in ['sheet','context','answer']:
        if W(k): closeb(k)
    H.window.resize_to(1942,1301); time.sleep(2.0); hover()
    H.window.click(*rc('dbg-clear')); H.window.click(*rc('dbg-forget')); time.sleep(0.5)
    H.window.click(*rc('open-context')); time.sleep(1.2); H.window.click(*rc('open-answer')); time.sleep(1.5)
    hover(); res['open']=W(); res['form']=S()['formOrigin']; res['formSize']=S()['formSize']
    if shots: print(H.shot(tag+'-open'))
    a=W('answer')
    H.window.drag((a['x']+200,a['y']+18),(1170,420)); time.sleep(1.6); hover()
    res['edge']=W('answer'); 
    if shots: print(H.shot(tag+'-edge'))
    a=W('answer'); H.window.drag((a['x']+3,a['y']+3),(a['x']-120,a['y']-90),steps=10,step_ms=40); time.sleep(1); hover()
    res['resized']=W('answer')
    if shots: print(H.shot(tag+'-resized'))
    H.window.resize_to(1400,1000); time.sleep(2.0); hover(); time.sleep(1.0)
    res['shrunk']=W(); res['viewport']=S()['viewport']; res['inside']={k:v['inside'] for k,v in S()['kit']['wins'].items() if v.get('open')}
    if shots: print(H.shot(tag+'-shrunk'))
    H.window.resize_to(1942,1301); time.sleep(2.0); hover()
    res['regrown']=W(); res['viewport2']=S()['viewport']
    print(json.dumps(res))
    return res
