// Captures everything a patch would send in real time as a timed score.
NRTAddr : NetAddr {
	classvar <>now = 0.0, <>list;
	*reset { now = 0.0; list = List.new(200000) }
	add { |t, msgs| list.add([now + (t ? 0.0)] ++ msgs) }
	sendMsg { |... a| this.add(0.0, [a]) }
	sendBundle { |t ... msgs| this.add(t, msgs) }
	sendClumpedBundles { |t ... msgs| this.add(t, msgs) }
	sendRaw { |raw| "sendRaw ignored".warn }
	sendStatusMsg {}
	sync { |cond, bundles, latency| if(bundles.notNil) { this.add(latency, bundles) } }
}
NRTServer : Server { var live;
	nrtInit { live = true; addr = NRTAddr("127.0.0.1", 57999); this.sendMsg("/g_new", 1, 0, 0) }
	hasBooted { ^live == true }
	serverRunning { ^live == true }
	waitForBoot { |f| Routine({ f.value }).play(AppClock) }
	sync {}
}
NRTClock {
	var <routines;
	*new { ^super.new.init }
	init { routines = List.new }
	play { |r| routines.add(r) }
	stop {}
	// run each voice routine to its end on logical time
	run { routines.do { |r| var t = 0.0, d; NRTAddr.now = 0.0; r.reset;
		while { NRTAddr.now = t; d = r.next(t); d.isNumber } { t = t + d } } }
}
// discrete-event tempo clock: runs a live patch's routines on logical time, as fast as possible
NRTTempoClock {
	var <beat = 0.0, <sec = 0.0, <tempo, q, seq = 0;
	*new { |tempo = 1.0| ^super.new.init(tempo) }
	init { |t| tempo = t; q = PriorityQueue.new; NRTAddr.now = 0.0 }
	tempo_ { |t| tempo = t }
	beats { ^beat }
	seconds { ^sec }
	prAdd { |b, item| seq = seq + 1; q.put(b + (seq * 1e-9), [b, item]) }
	play { |task, quant| this.prAdd(beat, task) }
	sched { |d, item| this.prAdd(beat + d, item) }
	schedSec { |d, item| this.prAdd(beat + (d * tempo), item) }
	clear { q.clear }
	stop {}
	run { var e, r;
		while { q.notEmpty } { e = q.pop;
			if(e[0] > beat) { sec = sec + ((e[0] - beat) / tempo); beat = e[0] };
			NRTAddr.now = sec;
			r = if(e[1].isKindOf(Routine)) { e[1].next(beat) } { e[1].value(beat, sec, this) };
			if(r.isNumber) { this.prAdd(beat + r, e[1]) } } }
}
