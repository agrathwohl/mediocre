#!/usr/bin/env python3
"""Turns compiled SuperCollider SynthDefs (.scsyndef) into standalone C++ headers.  compile.py OUTDIR file..."""
import sys,os,struct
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
BIN={0:'({a}+{b})',1:'({a}-{b})',2:'({a}*{b})',4:'({a}/{b})',6:'float({a}=={b})',7:'float({a}!={b})',8:'float({a}<{b})',9:'float({a}>{b})',10:'float({a}<={b})',11:'float({a}>={b})',
 12:'mn({a},{b})',13:'mx({a},{b})',19:'rnd({a},{b})',21:'trunc({a},{b})',25:'powsgn({a},{b})',38:'std::fabs({a}-{b})',42:'clip({a},-({b}),{b})',44:'fold2({a},{b})'}
UN={0:'(-{a})',1:'float({a}<=0.f)',5:'std::fabs({a})',8:'std::ceil({a})',9:'std::floor({a})',12:'({a}*{a})',13:'({a}*{a}*{a})',14:'(std::sqrt({a}))',15:'std::exp({a})',16:'(1.f/{a})',17:'midicps({a})',19:'ratio({a})',
 21:'std::pow(10.f,{a}*0.05f)',28:'{s}({a})',36:'{t}({a})'}
def lit(x):
    r=repr(float(struct.unpack('f',struct.pack('f',x))[0])); return ('(%sf)' if x<0 else '%sf')%r
def compile_def(path):
    name,C,P,PN,U=read(path); last={}
    for i,u in enumerate(U):
        for a,b in u[3]:
            if a>=0: last[(a,b)]=i
    free=[]; nbuf=0; wire={}; mem=[]; ini=[]; run=[]; nk=0; lines=ini
    for i,(cl,rate,sp,I,O) in enumerate(U):
        if cl=='Control':
            for j in range(len(O)): wire[(i,j)]=('p[%d]'%(sp+j),'k')
            continue
        if cl in('LagControl','TrigControl','AudioControl'): raise No(cl)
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
        def el(expr,idx):       # elementwise op; control inputs of audio ops glide over the block
            if not oa:
                e=expr(*[sv(k) for k in idx]); ini.append('%s=%s;'%(o,e)); run.append('%s=%s;'%(o,e)) if rate else None; return
            v=[];pre='';post=''
            for k in idx:
                if kind(k)=='a': v.append(sv(k)[:-3]+'[i]')
                elif rt_(k)=='i': v.append(sv(k))
                else:
                    m='%s_%d'%(u,k); mem.append('rt::Ramp %s;'%m); ini.append('%s.ctor(%s);'%(m,sv(k))); pre+='%s.go(%s);'%(m,sv(k)); post+='%s.end(%s);'%(m,sv(k)); v.append(m+'.at(i)')
            ini.append('%s[0]=%s;'%(o,expr(*[sv(k) for k in idx]))); run.append('{%sfor(int i=0;i<64;++i)%s[i]=%s;%s}'%(pre,o,expr(*v),post))
        def obj(t,c,r): mem.append('rt::%s %s;'%(t,u)); ini.append('%s.ctor(%s);'%(u,c)); run.append('%s.next(%s);'%(u,r)) if rate else None
        S=lambda *k:','.join(sv(q) for q in k)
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
            if kind(0)=='a': raise No('Select.ar with audio index')
            if oa:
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
        elif cl in('Out','ReplaceOut'):
            for j in range(1,n): run.append('x.aout(%s,%d,%s,%s);'%(sv(0),j-1,pa(j),'true' if cl[0]=='R' else 'false') if rate==2 else 'x.kout(%s,%d,%s);'%(sv(0),j-1,sv(j)))
        elif cl=='SinOsc':
            if kind(0)=='a' or kind(1)=='a': raise No('SinOsc audio modulation')
            obj('Sine','%s,%s,%s'%(sr,S(0,1),po),'%s,%s,%d'%(S(0,1),po,64 if oa else 1))
        elif cl in('LFNoise0','LFNoise2'): obj('Noise'+cl[-1],'x,%s,%s,%s'%(sr,sv(0),po),'x,%s,%s,%s,%d'%(sr,sv(0),po,64 if oa else 1))
        elif cl=='PinkNoise' and oa: obj('Pink','x,'+o,'x,%s,64'%o)
        elif cl=='Lag' and not oa: obj('LagK','x.kr,%s,%s'%(S(0,1),po),'x.kr,%s,%s'%(S(0,1),po))
        elif cl=='LagUD' and not oa: obj('LagUDK','x.kr,%s,%s'%(S(0,1,2),po),'x.kr,%s,%s'%(S(0,1,2),po))
        elif cl=='Line' and not oa: obj('LineK','x.kr,%s,%s'%(S(0,1,2),po),'x,(int)%s,%s'%(sv(3),po))
        elif cl=='EnvGen' and not oa:
            mem.append('rt::EnvK %s;'%u); e='const float e[]={%s};'%S(*range(n)); ini.append('{%s%s.ctor(x,e,%s);}'%(e,u,po)); run.append('{%s%s.next(x,e,%s);}'%(e,u,po))
        elif cl in('LPF','HPF') and oa: obj({'L':'LoPass','H':'HiPass'}[cl[0]],*['x.sr,%s,%s,%s'%(pa(0),sv(1),o)]*2)
        elif cl in('BPeakEQ','BHiShelf'): obj({'BPeakEQ':'Peak','BHiShelf':'HiShelf'}[cl],*['x.sr,%s,%s,%s'%(pa(0),S(1,2,3),o)]*2)
        elif cl=='LeakDC' and oa: obj('DcBlock',*['%s,%s,%s'%(pa(0),sv(1),o)]*2)
        elif cl=='Compander':
            mem.append('rt::Comp %s;'%u)
            for L,f in((ini,'ctor'),(run,'next')): L.append('{const float e[]={%s};%s.%s(x.sr,%s,%s,e,%s);}'%(S(2,3,4,5,6),u,f,pa(0),pa(1),o))
        elif cl=='Pan2': obj('Pan',*['%s,%s,%s,%s,%s'%(pa(0),pa(0),S(1,2),out[0],out[1])]*2)
        elif cl=='Balance2': obj('Pan',*['%s,%s,%s,%s,%s'%(pa(0),pa(1),S(2,3),out[0],out[1])]*2)
        elif cl=='PlayBuf' and kind(2)!='a' and kind(1)!='a':
            mem.append('rt::Player<%d> %s;'%(len(O),u)); ini.append('{%s%s.ctor(%s,o%d);}'%(arr,u,sv(3),i)); run.append('{%s%s.next(x,%s,(int)%s,o%d);}'%(arr,u,S(0,1,2,3,4),sv(5),i))
        elif cl=='BufRd' and I[3][0]<0 and C[I[3][1]]!=1:
            mem.append('rt::Reader<%d,%d> %s;'%(len(O),2 if C[I[3][1]]==2 else 4,u))
            for L,f in((ini,'ctor'),(run,'next')): L.append('{%s%s.%s(x,%s,%s,%s,o%d);}'%(arr,u,f,sv(0),pa(1),sv(2),i))
        elif cl=='Phasor' and oa and all(kind(k)!='a' for k in range(5)): obj('Phase','%s,%s'%(S(0,2),o),'%s,%s'%(S(0,1,2,3,4),o))
        elif cl in('DelayC','DelayN') and oa and kind(2)!='a': obj('Delay<%d>'%(4 if cl[-1]=='C' else 1),'x.sr,%s,%s'%(S(1,2),o),'x.sr,%s,%s,%s'%(pa(0),sv(2),o))
        elif cl=='RLPF' and oa: obj('Reso',*['x.sr,%s,%s,%s'%(pa(0),S(1,2),o)]*2)
        elif cl=='Amplitude' and not oa and kind(0)=='a' and rt_(1)==rt_(2)=='i': obj('AmpK','x.kr,%s,%s,%s'%(pa(0),S(1,2),po),'%s,%s'%(pa(0),po))
        elif cl=='Limiter' and oa: obj('Limit','x.sr,%s,%s,%s'%(pa(0),S(1,2),o),'%s,%s,%s'%(pa(0),sv(1),o))
        elif cl=='XFade2' and kind(2)!='a': obj('Fade',*['%s,%s,%s,%s'%(pa(0),pa(1),S(2,3),o)]*2)
        elif cl=='AllpassC' and kind(2)!='a': obj('AllpassH','x.sr,%s,%s'%(S(1,2,3),o),'x.sr,%s,%s,%s'%(pa(0),S(2,3),o))
        elif cl=='FreeVerb2': obj('Verb',*['%s,%s,%s,%s,%s'%(pa(0),pa(1),S(2,3,4),out[0],out[1])]*2)
        elif cl=='PitchShift': obj('Shift','x.sr,%s,%s,%s'%(pa(0),sv(1),o),'x,%s,%s,%s'%(pa(0),S(1,2,3,4),o))
        elif cl=='LocalIn' and oa:
            mem.append('rt::Local<%d> local;'%len(O)); ini.append('local.full=false;')
            for L,q in((ini,1),(run,64)): L.append('{%sconst float d[]={%s};local.read(d,o%d,%d);}'%(arr,S(*range(n)),i,q))
        elif cl=='LocalOut' and rate==2: run.append('{const float* t[]={%s};local.write(t);}'%','.join(pa(k) for k in range(n)))
        else: raise No('%s rate %d inputs %s'%(cl,rate,''.join(rt_(k) for k in range(n))))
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
