"""Copy named SynthDefs, unchanged, out of a patch. usage: extract.py patch.scd outdir name [name ...]"""
import re,sys,pathlib
src=open(sys.argv[1]).read(); out=pathlib.Path(sys.argv[2]); out.mkdir(exist_ok=True,parents=True)
def block(s,i,o,c):
    d=0; q=None; k=i
    while k<len(s):
        ch=s[k]
        if q: 
            if ch=='\\': k+=1
            elif ch==q: q=None
        elif ch=='"': q=ch
        elif s.startswith('//',k): k=s.index('\n',k)
        elif ch==o: d+=1
        elif ch==c:
            d-=1
            if d==0: return k+1
        k+=1
funcs=[]
for m in re.finditer(r'^\tvar (\w+) = \{ \|',src,re.M):
    e=block(src,src.index('{',m.start()),'{','}'); funcs.append(src[m.start():e]+';')
names=sys.argv[3:] or re.findall(r'SynthDef\(\\(\w+)',src)
defs=[]
for n in names:
    i=re.search(r'SynthDef\(\\'+n+r'\b',src).start(); e=block(src,src.index('(',i),'(',')'); defs.append(src[i:e])
gate=r'''SynthDef(\voiceGate, { |in = 32, out = 16, gate = 1, relBus = 63|
	var r = In.kr(relBus).max(0.02);
	Out.ar(out, In.ar(in, 2) * EnvGen.kr(Env.asr(0.003, 1, r, -4), gate, doneAction: 14));
})'''
o='(\nvar dir = "%s";\n'%out.resolve()+'\n'.join(f.strip('\t') for f in funcs)+'\n'+'\n'.join('try { %s.writeDefFile(dir); ("OK %s").postln } { |e| ("BAD %s " ++ e.errorString).postln };'%(d,n,n) for d,n in zip(defs+[gate],names+['voiceGate']))+'\n0.exit;\n)\n'
(out/'..'/'synths.scd').write_text(o); print(len(funcs),'helpers',len(names),'synths')
