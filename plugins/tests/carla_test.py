"""Loads VST3 plugins in Carla's engine, plays them and reports the level. usage: carla_test.py in.wav file.vst3 ... (needs the carla package)
In Carla's rack each plugin feeds the next one, so in.wav plays in the first slot and goes through the effects."""
import sys, time, os
sys.path.insert(0, '/usr/share/carla'); from carla_backend import *
h = CarlaHostDLL('/usr/lib/carla/libcarla_standalone2.so', False); bad = 0
h.set_engine_option(ENGINE_OPTION_PATH_BINARIES, 0, '/usr/lib/carla'); h.set_engine_option(ENGINE_OPTION_PROCESS_MODE, ENGINE_PROCESS_MODE_CONTINUOUS_RACK, ''); h.set_engine_option(ENGINE_OPTION_AUDIO_BUFFER_SIZE, 512, ''); h.set_engine_option(ENGINE_OPTION_AUDIO_SAMPLE_RATE, 48000, '')
if not h.engine_init('Dummy', 'w2p'): sys.exit('engine: ' + h.get_last_error())
def wait(s, i=None):
    peak = 0
    for _ in range(int(s * 20)):
        h.engine_idle(); time.sleep(.05)
        if i is not None: peak = max(peak, h.get_output_peak_value(i, True), h.get_output_peak_value(i, False))
    return peak
if not h.add_plugin(BINARY_NATIVE, PLUGIN_INTERNAL, '', '', 'audiofile', 0, None, 0): sys.exit('audiofile: ' + h.get_last_error())
h.set_custom_data(0, 'http://kxstudio.sf.net/ns/carla/path', 'file', os.path.abspath(sys.argv[1])); h.set_active(0, True)
for f in sys.argv[2:]:
    if not h.add_plugin(BINARY_NATIVE, PLUGIN_VST3, os.path.abspath(f), '', '', 0, None, 0): print('NOT LOADED', f, h.get_last_error()); bad += 1; continue
    i = h.get_current_plugin_count() - 1; name = h.get_plugin_info(i)['name']; fx = h.get_audio_port_count_info(i)['ins'] > 0; h.set_active(i, True)
    wait(1)                                                             # Carla restarts a plugin once, just after it learns its delay
    if fx: h.transport_play(); peak = wait(3, i); h.transport_pause(); print('loaded', name, '| peak with audio in %.3f' % peak, flush=True)
    else:
        for n in (40, 47, 52): h.send_midi_note(i, 0, n, 100)
        peak = wait(2, i)
        for n in (40, 47, 52): h.send_midi_note(i, 0, n, 0)
        wait(6); after = wait(.5, i); print('loaded', name, '| peak with 3 notes held %.3f | 6 s after note-off %.5f' % (peak, after), flush=True)
    bad += peak < .001; h.set_active(i, False); h.remove_plugin(i); wait(.2)
h.engine_close(); sys.exit(bad)
