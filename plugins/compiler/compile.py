#!/usr/bin/env python3
"""Turns compiled SuperCollider SynthDefs (.scsyndef) into standalone C++ headers.  compile.py OUTDIR file..."""
import re,sys,os,struct
def read(path):
    d=open(path,'rb').read(); p=[4]
    def g(f):
        v=struct.unpack_from('>'+f,d,p[0]); p[0]+=struct.calcsize('>'+f); return v[0]
    def s():
        n=g('B'); r=d[p[0]:p[0]+n].decode(); p[0]+=n; return r
    if d[:4]!=b'SCgf' or g('i')!=2: raise ValueError('need SCgf version 2')
    g('h'); name=s(); C=[g('f') for _ in range(g('i'))]; P=[g('f') for _ in range(g('i'))]; PN=[(s(),g('i')) for _ in range(g('i'))]; U=[]
    for _ in range(g('i')):
        c=s(); r=g('b'); ni=g('i'); no=g('i'); sp=g('h'); U.append((c,r,sp,[(g('i'),g('i')) for _ in range(ni)],[g('b') for _ in range(no)]))
    return name,C,P,PN,U
class No(Exception): pass
KEYWORDS='default double float int char bool long short signed unsigned void auto const static struct class union enum new delete this if else for while do switch case break continue return goto try catch throw namespace template typename operator private public protected friend virtual inline using export extern register volatile mutable and or not xor true false'.split()
BIN={0:'({a}+{b})',1:'({a}-{b})',2:'({a}*{b})',4:'({a}/{b})',6:'float({a}=={b})',7:'float({a}!={b})',8:'float({a}<{b})',9:'float({a}>{b})',10:'float({a}<={b})',11:'float({a}>={b})',
 3:'std::floor({a}/{b})',5:'modulo({a},{b})',14:'float((int){a}&(int){b})',15:'float((int){a}|(int){b})',16:'float((int){a}^(int){b})',20:'ceilTo({a},{b})',22:'std::atan2({a},{b})',23:'std::hypot({a},{b})',24:'hypotx({a},{b})',
 30:'({a}*{b}+{a})',31:'({a}*{b}+{a}+{b})',32:'({a}*{a}*{b})',33:'({a}*{a}*{b}-{a}*{b}*{b})',34:'({a}*{a}-{b}*{b})',35:'({a}*{a}+{b}*{b})',36:'(({a}+{b})*({a}+{b}))',37:'(({a}-{b})*({a}-{b}))',39:'({a}<{b}?0.f:{a})',
 40:'({b}<0.f?0.f:{a}*{b})',41:'({a}>=0.f?{a}:{a}*{b})',43:'({a}-clip({a},-({b}),{b}))',45:'wrap({a},-({b}),{b})',46:'{a}',12:'mn({a},{b})',13:'mx({a},{b})',19:'rnd({a},{b})',21:'trunc({a},{b})',25:'powsgn({a},{b})',38:'std::fabs({a}-{b})',42:'clip({a},-({b}),{b})',44:'fold2({a},{b})'}
UN={0:'(-{a})',1:'float({a}<=0.f)',6:'{a}',7:'std::trunc({a})',10:'({a}-std::floor({a}))',11:'float(({a}>0.f)-({a}<0.f))',18:'(std::log2({a}*0.0022727272727f)*12.f+69.f)',20:'(12.f*std::log2({a}))',22:'(std::log10({a})*20.f)',
 23:'(440.f*std::pow(2.f,{a}-4.75f))',24:'(std::log2({a}*0.0022727272727f)+4.75f)',25:'std::log({a})',26:'std::log2(std::fabs({a}))',27:'std::log10({a})',29:'std::cos({a})',30:'std::tan({a})',31:'std::asin({a})',32:'std::acos({a})',33:'std::atan({a})',34:'std::sinh({a})',35:'std::cosh({a})',
 42:'({a}/(1.f+std::fabs({a})))',43:'soft({a})',46:'({a}*0.f)',47:'{a}',48:'float({a}>=0.f&&{a}<=1.f)',49:'({a}<0.f||{a}>1.f?0.f:.5f-.5f*std::cos({a}*6.2831853f))',50:'({a}<0.f||{a}>1.f?0.f:std::sin({a}*3.14159265f))',51:'({a}<0.f||{a}>1.f?0.f:1.f-std::fabs(2.f*{a}-1.f))',52:'clip({a},0.f,1.f)',53:'scurve({a})',
 5:'std::fabs({a})',8:'std::ceil({a})',9:'std::floor({a})',12:'({a}*{a})',13:'({a}*{a}*{a})',14:'(std::sqrt({a}))',15:'std::exp({a})',16:'(1.f/{a})',17:'midicps({a})',19:'ratio({a})',
 21:'std::pow(10.f,{a}*0.05f)',28:'{s}({a})',36:'{t}({a})'}
# Block: C++ name, then one letter per input (a audio only in an audio block, * audio or one value, k one value) and fixed text for extra arguments
BLOCKS={
 'Saw':('Saw','k'),'Pulse':('Pulse','kk'),'Blip':('Blip','kk'),'Formant':('Formant','kkk'),'FSinOsc':('FastSine','kk'),'SinOscFB':('SineFB','kk'),'Impulse':('Impulse','**'),'LFSaw':('LFSaw','*k'),'LFTri':('LFTri','*k'),'LFPar':('LFPar','*k'),'LFCub':('LFCub','*k'),
 'LFPulse':('LFPulse','*kk'),'VarSaw':('VarSaw','*kk'),'SyncSaw':('SyncSaw','**'),'WhiteNoise':('White',''),'ClipNoise':('ClipN',''),'GrayNoise':('Gray',''),'BrownNoise':('Brown',''),'Crackle':('Crackle','k'),'Dust':('DustN<0>','k'),'Dust2':('DustN<1>','k'),
 'LFNoise1':('Noise1','k'),'LFClipNoise':('NoiseC','k'),'XLine':('XLine','kkkk'),'Linen':('Linen','kkkkk'),
 'Trig':('Trig','*k'),'Trig1':('Trig1','*k'),'TDelay':('TDelay','*k'),'Latch':('Latch','**'),'Gate':('Gate','**'),'Schmidt':('Schmidt','*kk'),'PulseCount':('Count<0>','**','0.f','0.f','0.f','0.f'),'SetResetFF':('Count<1>','**','0.f','0.f','0.f','0.f'),
 'Stepper':('Count<2>','**kkkk'),'ToggleFF':('Count<3>','*','0.f','0.f','0.f','0.f','0.f'),'PulseDivider':('Divide','*kk'),'Timer':('Cross<false>','*'),'ZeroCrossing':('Cross<true>','*'),'Sweep':('Sweep','**'),'Phasor':('PhaseA','**kkk'),
 'TRand':('TRnd<0>','***'),'TExpRand':('TRnd<1>','***'),'TIRand':('TRnd<2>','***'),'CoinGate':('CoinGate','k*'),'Peak':('Hold<0>','P*'),'RunningMax':('Hold<1>','**'),'RunningMin':('Hold<-1>','**'),'PeakFollower':('Follow','*k'),'MostChange':('Changed','**'),
 'Resonz':('Resonz','*kk','0.f'),'Ringz':('Ringz','*kk','0.f'),'BPF':('BPF','*kk','0.f'),'BRF':('BRF','*kk','0.f'),'RHPF':('RHPF','*kk','0.f'),'RLPF':('RLPFk','*kk','0.f'),'TwoPole':('TwoPole','*kk','0.f'),'LPF':('LPFk','*k','0.f','0.f'),'HPF':('HPFk','*k','0.f','0.f'),'MidEQ':('MidEQ','*kkk'),
 'SOS':('SOS','*kkkkk'),'Formlet':('Formlet','*kkk'),'LPZ1':('Fir','*','.5f','.5f','0.f'),'HPZ1':('Fir','*','.5f','-.5f','0.f'),'Slope':('Fir','*','(float)SR','-(float)SR','0.f'),'LPZ2':('Fir','*','.25f','.5f','.25f'),'HPZ2':('Fir','*','.25f','-.5f','.25f'),'BPZ2':('Fir','*','.5f','0.f','-.5f'),'BRZ2':('Fir','*','.5f','0.f','.5f'),
 'OnePole':('OnePole','*k'),'OneZero':('OneZero','*k'),'Integrator':('Integrator','*k'),'Decay':('Decay','*k'),'LeakDC':('LeakDCk','*k'),'Decay2':('Decay2','*kk'),'Lag':('Lag','*k'),'Lag2':('Lag2','*k'),'Lag3':('Lag3','*k'),'LagUD':('LagUD','*kk'),'Ramp':('RampTo','*k'),
 'Slew':('Slew','*kk'),'MoogFF':('Moog','*kkk'),'DFM1':('Dfm','*kkkkk'),'Amplitude':('AmpA','Pkk'),**{n+c:('Echo<%d,%d>'%(i,k),'*k*'+('k' if k else '')) + (() if k else ('0.f',)) for k,n in enumerate(('Delay','Comb','Allpass')) for i,c in((1,'N'),(2,'L'),(4,'C'))}}
SR0={'SampleRate':'x.sr','SampleDur':'1/x.sr','RadiansPerSample':'6.283185307179586/x.sr','ControlRate':'x.kr','ControlDur':'1/x.kr','SubsampleOffset':'0','NumOutputBuses':'2','NumInputBuses':'0'}
BEQ={'BLowPass':2,'BHiPass':2,'BBandPass':2,'BBandStop':2,'BAllPass':2,'BLowShelf':3}
FLAT={'Fold':('fold(%s,%s,%s)',0),'InRange':('inside(%s,%s,%s)',1),'LinExp':('linexp(%s,%s,%s,%s,%s)',1),'AmpComp':('powsgn(%s,%s,%s)',1),'AmpCompA':('ampa(%s,%s,%s,%s)',1),'K2A':('%s',0),'DC':('%s',0),'A2K':('%s',0)}
def lit(x):
    r=repr(float(struct.unpack('f',struct.pack('f',x))[0]))
    if 'n' in r: return {'inf':'INFINITY','-inf':'(-INFINITY)'}.get(r,'NAN')
    return ('(%sf)' if x<0 else '%sf')%r
def compile_def(path):
    name,C,P,PN,U=read(path); name=re.sub(r'\W','_',name); last={}
    if name[0].isdigit() or name in KEYWORDS: name='_'+name
    for i,u in enumerate(U):
        for a,b in u[3]:
            if a>=0: last[(a,b)]=i
    ends={u[3][0][0] for u in U if u[0]=='FreeSelfWhenDone' and u[3][0][0]>=0 and U[u[3][0][0]][0] in('EnvGen','Line','XLine','Linen','PlayBuf')}
    free=[]; nbuf=0; wire={}; mem=[]; ini=[]; run=[]; nk=0; lines=ini
    for i,(cl,rate,sp,I,O) in enumerate(U):
        if cl=='Control':
            for j in range(len(O)): wire[(i,j)]=('p[%d]'%(sp+j),'k')
            continue
        if cl=='AudioControl': raise No(cl)
        if cl in('LagControl','TrigControl'):
            for j in range(len(O)):
                w=wire[(i,j)]=('k[%d]'%nk,'k'); nk+=1; q='p[%d]'%(sp+j); m='u%d_%d'%(i,j)
                if cl[0]=='T': ini.append('%s=0;'%w[0]); run.append('%s=%s;%s=0;'%(w[0],q,q))
                else: mem.append('rt::LagK %s;'%m); lag=lit(C[I[j][1]]) if I[j][0]<0 else wire[I[j]][0]; ini.append('%s.ctor(x.kr,%s,%s,&%s);'%(m,q,lag,w[0])); run.append('%s.next(x.kr,%s,%s,&%s);'%(m,q,lag,w[0]))
            continue
        def kind(n): a,b=I[n]; return 'c' if a<0 else wire[(a,b)][1]
        def rt_(n): a,b=I[n]; return 'i' if a<0 else 'ikad'[U[a][4][b]]
        def sv(n):              # one value: constant, control value, or first audio sample
            a,b=I[n]
            if a<0: return lit(C[b])
            w,k=wire[(a,b)]; return w+'[0]' if k=='a' else w
        out=[]
        for j,r in enumerate(O):
            if r==2:
                if free: w=free.pop()
                else: w=nbuf; nbuf+=1
                wire[(i,j)]=('a[%d]'%w,'a')
            else: wire[(i,j)]=('k[%d]'%nk,'k'); nk+=1
            out.append(wire[(i,j)][0])
        o=out[0] if out else ''; oa=bool(O) and O[0]==2; po=o if oa else '&'+o; sr='x.sr' if rate==2 else 'x.kr'; n=N=len(I); u='u%d'%i
        def pa(k):
            if kind(k)!='a': raise No('%s with non-audio input %d'%(cl,k))
            return sv(k)[:-3]
        def el(expr,idx,flat=0): # elementwise op; control inputs of audio ops glide over the block
            if not oa:
                e=expr(*[sv(k) for k in idx]); ini.append('%s=%s;'%(o,e)); run.append('%s=%s;'%(o,e)) if rate else None; return
            v=[];pre='';post=''
            for k in idx:
                if kind(k)=='a': v.append(sv(k)[:-3]+'[i]')
                elif flat or rt_(k)=='i': v.append(sv(k))
                else:
                    m='%s_%d'%(u,k); mem.append('rt::Ramp %s;'%m); ini.append('%s.ctor(%s);'%(m,sv(k))); pre+='%s.go(%s);'%(m,sv(k)); post+='%s.end(%s);'%(m,sv(k)); v.append(m+'.at(i)')
            ini.append('%s[0]=%s;'%(o,expr(*[sv(k) for k in idx]))); run.append('{%sfor(int i=0;i<64;++i)%s[i]=%s;%s}'%(pre,o,expr(*v),post))
        def obj(t,c,r): mem.append('rt::%s %s;'%(t,u)); ini.append('%s.ctor(%s);'%(u,c)); run.append('%s.next(%s);'%(u,r)) if rate else None
        S=lambda *k:','.join(sv(q) for q in k)
        def general(t,sig,*extra,pre=()):
            if len(sig)!=n: raise No('%s with %d inputs'%(cl,n))
            a=[(sv(k)[:-3] if kind(k)=='a' and c!='k' and (oa or c=='P') else sv(k)) for k,c in enumerate(sig)]; a=','.join(['x',sr,*pre,*a,*(e.replace('SR',sr) for e in extra),po]); obj(t,a,a+(',64' if oa else ',1'))
        arr='float* o%d[]={%s};'%(i,','.join(out))
        if cl=='BinaryOpUGen':
            if sp not in BIN: raise No('BinaryOp %d'%sp)
            el(lambda a,b:BIN[sp].format(a=a,b=b),[0,1])
        elif cl=='UnaryOpUGen':
            if sp not in UN: raise No('UnaryOp %d'%sp)
            el(lambda a:UN[sp].format(a=a,s='fsin' if oa else 'std::sin',t='ftanh' if oa else 'std::tanh'),[0])
        elif cl=='MulAdd': el(lambda a,b,c:'(%s*%s+%s)'%(a,b,c),[0,1,2])
        elif cl in('Sum3','Sum4'): el(lambda *a:'('+'+'.join(a)+')',range(n))
        elif cl=='Sanitize': el(lambda a,b:'clean(%s,%s)'%(a,b),[0,1])
        elif cl=='Clip': el(lambda a,b,c:'clip(%s,%s,%s)'%(a,b,c),[0,1,2])
        elif cl=='Wrap': el(lambda a,b,c:'wrap(%s,%s,%s)'%(a,b,c),[0,1,2])
        elif cl=='LinExp' and not oa: el(lambda *a:'linexp(%s)'%','.join(a),range(5))
        elif cl=='Rand': ini.append('{float lo=%s,hi=%s;%s=x.uni()*(hi-lo)+lo;}'%(sv(0),sv(1),o))
        elif cl=='Select':
            if kind(0)=='a' and oa:
                e='{const float* t[]={%s};for(int i=0;i<%%s;++i)%s[i]=t[sel(%s[i],%d)][i];}'%(','.join(pa(k) for k in range(1,n)),o,pa(0),n-1); ini.append(e%1); run.append(e%64)
            elif oa:
                ini.append('{const float* t[]={%s};%s[0]=t[sel(%s,%d)][0];}'%(','.join(pa(k) for k in range(1,n)),o,sv(0),n-1))
                run.append('{const float* t[]={%s};memcpy(%s,t[sel(%s,%d)],256);}'%(','.join(pa(k) for k in range(1,n)),o,sv(0),n-1))
            else:
                e='{const float t[]={%s};%s=t[sel(%s,%d)];}'%(S(*range(1,n)),o,sv(0),n-1); ini.append(e); run.append(e) if rate else None
        elif cl in('BufRateScale','BufSampleRate','BufFrames','BufDur'):
            e={'BufRateScale':'b.sr*(1.0/x.sr)','BufSampleRate':'b.sr','BufFrames':'b.frames','BufDur':'b.sr>0?b.frames/b.sr:0'}[cl]
            e='{auto b=x.buf(%s);%s=float(%s);}'%(sv(0),o,e); ini.append(e); run.append(e) if rate else None
        elif cl=='In':
            for j,w in enumerate(out):
                if oa: ini.append('x.ain(%s,%d,%s,1);'%(sv(0),j,w)); run.append('x.ain(%s,%d,%s,64);'%(sv(0),j,w))
                else: e='%s=x.kin(%s+%d);'%(w,sv(0),j); ini.append(e); run.append(e)
        elif cl in('Out','ReplaceOut','OffsetOut'):
            for j in range(1,n): run.append('x.aout(%s,%d,%s,%s);'%(sv(0),j-1,pa(j),'true' if cl[0]=='R' else 'false') if rate==2 else 'x.kout(%s,%d,%s);'%(sv(0),j-1,sv(j)))
        elif cl=='SinOsc':
            if oa and 'a' in kind(0)+kind(1): general('Wave','**',pre=['tab.w','8192'])
            else: obj('Sine','%s,%s,%s'%(sr,S(0,1),po),'%s,%s,%d'%(S(0,1),po,64 if oa else 1))
        elif cl in('LFNoise0','LFNoise2'): obj('Noise'+cl[-1],'x,%s,%s,%s'%(sr,sv(0),po),'x,%s,%s,%s,%d'%(sr,sv(0),po,64 if oa else 1))
        elif cl=='PinkNoise' and rate: obj('Pink','x,'+po,'x,%s,%d'%(po,64 if oa else 1))
        elif cl=='Lag' and not oa: obj('LagK','x.kr,%s,%s'%(S(0,1),po),'x.kr,%s,%s'%(S(0,1),po))
        elif cl=='LagUD' and not oa: obj('LagUDK','x.kr,%s,%s'%(S(0,1,2),po),'x.kr,%s,%s'%(S(0,1,2),po))
        elif cl=='Line' and not oa: obj('LineK','x.kr,%s,%s'%(S(0,1,2),po),'x,(int)%s,%s'%(sv(3),po))
        elif cl=='EnvGen' and not oa:
            mem.append('rt::EnvK %s;'%u); e='const float e[]={%s};'%S(*range(n)); ini.append('{%s%s.ctor(x,e,%s);}'%(e,u,po)); run.append('{%s%s.next(x,e,%s);}'%(e,u,po))
        elif cl in('LPF','HPF') and oa: obj({'L':'LoPass','H':'HiPass'}[cl[0]],*['x.sr,%s,%s,%s'%(pa(0),sv(1),o)]*2)
        elif cl in('BPeakEQ','BHiShelf'): obj({'BPeakEQ':'Peak','BHiShelf':'HiShelf'}[cl],*['x.sr,%s,%s,%s'%(pa(0),S(1,2,3),o)]*2)
        elif cl=='LeakDC' and oa and rt_(1)=='i': obj('DcBlock',*['%s,%s,%s'%(pa(0),sv(1),o)]*2)
        elif cl=='Compander':
            mem.append('rt::Comp %s;'%u)
            for L,f in((ini,'ctor'),(run,'next')): L.append('{const float e[]={%s};%s.%s(x.sr,%s,%s,e,%s);}'%(S(2,3,4,5,6),u,f,pa(0),pa(1),o))
        elif cl in('Pan2','LinPan2') and kind(1)=='a': obj('Pan2A<%d>'%(cl=='LinPan2'),*['%s,%s,%s,%s,%s'%(pa(0),pa(1),sv(2),out[0],out[1])]*2)
        elif cl=='LinPan2': obj('LinPan',*['%s,%s,%s,%s'%(pa(0),S(1,2),out[0],out[1])]*2)
        elif cl=='Rotate2': obj('Rotate',*['%s,%s,%s,%s,%s'%(pa(0),pa(1),sv(2),out[0],out[1])]*2)
        elif cl=='Pan2': obj('Pan',*['%s,%s,%s,%s,%s'%(pa(0),pa(0),S(1,2),out[0],out[1])]*2)
        elif cl=='Balance2': obj('Pan',*['%s,%s,%s,%s,%s'%(pa(0),pa(1),S(2,3),out[0],out[1])]*2)
        elif cl=='PlayBuf':
            mem.append('rt::Player<%d> %s;'%(len(O),u)); ini.append('{%s%s.ctor(%s,o%d);}'%(arr,u,sv(3),i)); run.append('{%s%s.next(x,%s,%s,%s,%s,(int)%s,o%d);}'%(arr,u,sv(0),*[(pa if kind(k)=='a' else sv)(k) for k in (1,2)],S(3,4),sv(5),i))
        elif cl=='BufRd' and I[3][0]<0 and C[I[3][1]]!=1:
            mem.append('rt::Reader<%d,%d> %s;'%(len(O),2 if C[I[3][1]]==2 else 4,u))
            for L,f in((ini,'ctor'),(run,'next')): L.append('{%s%s.%s(x,%s,%s,%s,o%d);}'%(arr,u,f,sv(0),pa(1),sv(2),i))
        elif cl=='Phasor' and oa and kind(0)!='a': obj('Phase','%s,%s'%(S(0,2),o),'%s,%s'%(S(0,1,2,3,4),o))
        elif cl in('DelayC','DelayL','DelayN') and I[2][0]<0 and C[I[2][1]]==0: el(lambda a:a,[0])
        elif cl in('DelayC','DelayN') and oa and kind(2)!='a': obj('Delay<%d>'%(4 if cl[-1]=='C' else 1),'x.sr,%s,%s'%(S(1,2),o),'x.sr,%s,%s,%s'%(pa(0),sv(2),o))
        elif cl=='RLPF' and oa: obj('Reso',*['x.sr,%s,%s,%s'%(pa(0),S(1,2),o)]*2)
        elif cl=='Amplitude' and not oa and kind(0)=='a' and rt_(1)==rt_(2)=='i': obj('AmpK','x.kr,%s,%s,%s'%(pa(0),S(1,2),po),'%s,%s'%(pa(0),po))
        elif cl=='Limiter' and oa: obj('Limit','x.sr,%s,%s,%s'%(pa(0),S(1,2),o),'%s,%s,%s'%(pa(0),sv(1),o))
        elif cl in('XFade2','LinXFade2') and not oa: obj('FadeK<%d>'%(cl[0]=='L'),*['%s,%s,%s'%(S(0,1,2),sv(3) if n>3 else '1.f',po)]*2)
        elif cl=='XFade2' and kind(2)!='a': obj('Fade',*['%s,%s,%s,%s'%(pa(0),pa(1),S(2,3),o)]*2)
        elif cl=='AllpassC' and oa and kind(2)!='a': obj('AllpassH','x.sr,%s,%s'%(S(1,2,3),o),'x.sr,%s,%s,%s'%(pa(0),S(2,3),o))
        elif cl=='FreeVerb2': obj('Verb',*['%s,%s,%s,%s,%s'%(pa(0),pa(1),S(2,3,4),out[0],out[1])]*2)
        elif cl=='PitchShift': obj('Shift','x.sr,%s,%s,%s'%(pa(0),sv(1),o),'x,%s,%s,%s'%(pa(0),S(1,2,3,4),o))
        elif cl=='LocalIn' and oa:
            mem.append('rt::Local<%d> local;'%len(O)); ini.append('local.full=false;')
            for L,q in((ini,1),(run,64)): L.append('{%sconst float d[]={%s};local.read(d,o%d,%d);}'%(arr,S(*range(n)),i,q))
        elif cl=='LocalIn' and rate==1:                                     # one block late, and the default values until something was written
            mem.append('float loopK[%d]; bool looped;'%len(out)); ini.append('looped=false;')
            for j,w in enumerate(out): ini.append('%s=%s;'%(w,sv(j))); run.append('%s=looped?loopK[%d]:%s;'%(w,j,sv(j)))
        elif cl=='LocalOut' and rate==1: run.append(''.join('loopK[%d]=%s;'%(j,sv(j)) for j in range(n))+'looped=true;')
        elif cl=='LocalOut' and rate==2: run.append('{const float* t[]={%s};local.write(t);}'%','.join(pa(k) for k in range(n)))
        elif cl in SR0: ini.append('%s=float(%s);'%(o,SR0[cl]))
        elif cl in('ExpRand','IRand'): ini.append('%s=%s(x,%s);'%(o,{'E':'exprnd','I':'whole'}[cl[0]],S(0,1)))
        elif cl in('LinRand','NRand'): ini.append('%s=%s(x,%s);'%(o,cl.lower(),S(0,1,2)))
        elif cl in FLAT:
            if cl=='K2A' and kind(0)=='a': raise No('K2A with audio input')
            if cl=='AmpComp': el(lambda f,r,e:'powsgn(%s/%s,%s)'%(r,f,e),range(3),1)
            else: el(lambda *a:FLAT[cl][0]%a,range(n),FLAT[cl][1])
        elif cl=='EnvGen': mem.append('rt::EnvA %s;'%u); e='float e[]={%s};'%S(*range(n)); ini.append('{%s%s.ctor(x,e,%s);}'%(e,u,po)); run.append('{%s%s.next(x,e,%s,%s);}'%(e,u,sv(0)[:-3] if kind(0)=='a' else sv(0),po))
        elif cl=='Line': obj('LineA','x.sr,%s,%s'%(S(0,1,2),po),'x,(int)%s,%s'%(sv(3),po))
        elif cl in BEQ: obj(cl,*['x.sr,%s,%s%s,%s'%(pa(0),S(*range(1,n)),',0.f'*(4-n),o)]*2)
        elif cl in('Klank','Klang') and oa:
            q=n-(4 if cl=='Klank' else 2); s='%s,'%pa(0) if cl=='Klank' else ''; mem.append('rt::%s<%d> %s;'%(cl,q//3,u)); ini.append('{const float e[]={%s};%s.ctor(x.sr,%se,%s);}'%(S(*range(n-q-(3 if cl=='Klank' else 2),n)),u,s,o)); run.append('%s.next(%s%s);'%(u,s,o))
        elif cl=='FreeVerb': obj('Verb1',*['%s,%s,%s'%(pa(0),S(1,2,3),o)]*2)
        elif cl=='LinXFade2' and kind(2)!='a' and n==3: obj('LinX',*['%s,%s,%s,%s'%(pa(0),pa(1),sv(2),o)]*2)
        elif cl in('XFade2','LinXFade2'): obj('FadeA<%d>'%(cl[0]=='L'),*['%s,%s,%s,%s,%s'%(pa(0),pa(1),sv(2)[:-3] if kind(2)=='a' else sv(2),sv(3) if n>3 else '1.f',o)]*2)
        elif cl=='XOut' and rate==2: mem.append('rt::XMix %s;'%u); ini.append('%s.ctor(%s);'%(u,sv(1))); run.append('{const float* t[]={%s};%s.next(x,%s,t,%d);}'%(','.join(pa(k) for k in range(2,n)),u,S(0,1),n-2))
        elif cl=='T2A': obj('T2A','%s,%s'%(sv(0),po),'%s,%s'%(S(0,1),po))
        elif cl=='T2K' and kind(0)=='a': ini.append('%s=%s;'%(o,sv(0))); run.append('%s=peakOf(%s);'%(o,sv(0)[:-3]))
        elif cl=='DetectSilence': obj('Quiet','','x,%s,%s,(int)%s,%s'%(sr,','.join([sv(0)[:-3] if kind(0)=='a' and oa else sv(0),S(1,2)]),sv(3),po+(',64' if oa else ',1')))
        elif cl=='FreeSelf': obj('Once','','x,%s'%sv(0)); ini.append('%s=0;'%o)
        elif cl=='FreeSelfWhenDone': ini.append('%s=%s;'%(o,sv(0))); run.append('%s=%s;'%(o,sv(0))+('if(f%d)x.done=true;'%I[0][0] if (I[0][0]) in ends else ''))
        elif cl in('Poll','SendTrig','SendReply'):                             # messages to a server: nothing to hear
            if oa: ini.append('memset(%s,0,256);'%o); run.append('memset(%s,0,256);'%o)
            elif O: ini.append('%s=0;'%o)
        elif cl in BLOCKS and rate: general(*BLOCKS[cl])
        else: raise No('%s rate %d inputs %s'%(cl,rate,''.join(rt_(k) for k in range(n))))
        if i in ends: mem.append('bool f%d=false;'%i); run[-1]='x.fin=false;%sf%d|=x.fin;'%(run[-1],i)
        # an audio buffer can be reused once its last reader has run (outputs were chosen first, so never in place)
        for a,b in {(a,b) for a,b in I if a>=0 and last[(a,b)]==i}|{(i,j) for j in range(len(O)) if (i,j) not in last}:
            if wire[(a,b)][1]=='a': free.append(int(wire[(a,b)][0][2:-1]))
    return name,TEMPLATE.format(name=name,src=os.path.basename(path),nu=len(U),np=max(1,len(P)),pd=','.join(lit(v) for v in P) or '0',
        pn=','.join('{"%s",%d}'%(a,b) for a,b in PN) or '{"",0}',npn=max(1,len(PN)),nb=max(1,nbuf),nk=max(1,nk),mem='\n    '.join(mem),ini='\n        '.join(ini),run='\n        '.join(run))
TEMPLATE='''// Generated by compile.py from {src} ({nu} blocks). Do not edit.
#pragma once
#include "../rt.h"
struct {name} {{
    static constexpr int numParams = {np};
    struct Name {{ const char* name; int index; }};
    static constexpr Name names[{npn}] = {{{pn}}};
    static constexpr float defaults[{np}] = {{{pd}}};
    float p[{np}];
    rt::Ctx x;
    alignas(16) float a[{nb}][64]; float k[{nk}];
    {mem}
    static int sel(float v, int n) {{ int i = (int)v; return i < 0 ? 0 : i >= n ? n - 1 : i; }}
    static int find(const char* s) {{ for (auto& n : names) if (!strcmp(n.name, s)) return n.index; return -1; }}
    void set(const char* s, float v) {{ int i = find(s); if (i >= 0) p[i] = v; }}
    bool done() const {{ return x.done; }}
    // Call at the start of the block in which the note begins; args is numParams values, or null for the defaults.
    void init(double sampleRate, int seed, const float* args, const rt::Host& h) {{
        using namespace rt; memcpy(p, args ? args : defaults, sizeof p); x = rt::Ctx(); x.sr = sampleRate; x.kr = sampleRate / 64; x.h = &h; x.seed(seed);
        {ini}
    }}
    // Adds one block to outL/outR (audio buses 0 and 1).
    void process(const rt::Host& h, float* outL, float* outR, int) {{
        using namespace rt; if (x.done) return; x.h = &h; x.L = outL; x.R = outR;
        {run}
    }}
}};
'''
if __name__=='__main__':
    out=sys.argv[1]; os.makedirs(out,exist_ok=True); ok=[]; bad=[]
    for f in sys.argv[2:]:
        try: n,t=compile_def(f); open(os.path.join(out,n+'.h'),'w').write(t); ok.append(n)
        except No as e: bad.append((os.path.basename(f)[:-9],str(e)))
    open(os.path.join(out,'all.h'),'w').write(''.join('#include "%s.h"\n'%n for n in ok)+'#define ALL_SYNTHS(X) '+' '.join('X(%s)'%n for n in ok)+'\n')
    print('generated %d of %d'%(len(ok),len(ok)+len(bad))); [print('  not supported: %s: %s'%b) for b in bad]
