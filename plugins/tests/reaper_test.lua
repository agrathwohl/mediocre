-- Loads every plugin in Reaper as VST3 and as CLAP, plays it, and saves one project per plugin for rendering. Paths come from the environment.
local out = os.getenv("W2P_OUT"); local log = io.open(out .. "/reaper.log", "w")
for line in io.lines(out .. "/plugins.txt") do
  local name, kind = line:match("^(.-)|(.*)$")
  for _, fmt in ipairs({ "VST3", "CLAP" }) do
    reaper.Main_OnCommand(40859, 0)                                                -- new project tab
    reaper.InsertTrackAtIndex(0, true); local t = reaper.GetTrack(0, 0)
    if kind == "fx" then reaper.InsertMedia(out .. "/in.wav", 0) end
    local prefix = fmt == "VST3" and (kind == "fx" and "VST3: " or "VST3i: ") or (kind == "fx" and "CLAP: " or "CLAPi: ")
    local i = reaper.TrackFX_AddByName(t, prefix .. name, false, 1); local ok, got = reaper.TrackFX_GetFXName(t, i, "")
    if i >= 0 then
      reaper.TrackFX_Show(t, i, 3)                                                 -- open its window
      if kind ~= "fx" then
        local item = reaper.CreateNewMIDIItemInProj(t, 0, 8); local take = reaper.GetActiveTake(item)
        for n, k in ipairs({ 40, 47, 52 }) do reaper.MIDI_InsertNote(take, false, false, reaper.MIDI_GetPPQPosFromProjTime(take, (n - 1) * 0.5), reaper.MIDI_GetPPQPosFromProjTime(take, 4 + n * 0.5), 0, k, 100, true) end
        reaper.MIDI_Sort(take)
      end
      reaper.GetSetProjectInfo(0, "RENDER_BOUNDSFLAG", 0, true); reaper.GetSetProjectInfo(0, "RENDER_STARTPOS", 0, true); reaper.GetSetProjectInfo(0, "RENDER_ENDPOS", 9, true); reaper.GetSetProjectInfo(0, "RENDER_SRATE", 48000, true); reaper.GetSetProjectInfo(0, "RENDER_CHANNELS", 2, true); reaper.GetSetProjectInfo(0, "RENDER_TAILFLAG", 0, true)
      reaper.GetSetProjectInfo_String(0, "RENDER_FILE", out .. "/audio", true); reaper.GetSetProjectInfo_String(0, "RENDER_PATTERN", fmt .. "-" .. name:gsub(" ", "_"), true); reaper.GetSetProjectInfo_String(0, "RENDER_FORMAT", "ZXZhdxgAAQ==", true)
      reaper.Main_OnCommand(42230, 0)                                              -- render with these settings, close the dialog by itself
    end
    log:write(string.format("%s | %s | %s | %d parameters\n", fmt, name, i >= 0 and got or "NOT FOUND", i >= 0 and reaper.TrackFX_GetNumParams(t, i) or 0)); log:flush()
  end
end
log:write("done\n"); log:close()
