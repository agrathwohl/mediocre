/**
 * Runtime control of a Ghostty terminal for --ghostty choreography playback.
 *
 * Ghostty reloads its config when it gets SIGUSR2 (GTK). Playback rewrites one include file that the
 * user's Ghostty config loads, then signals Ghostty; the include file selects the custom shader and colors.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const CONFIG_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'ghostty');
export const GHOSTTY_STATE_FILE = path.join(CONFIG_DIR, 'mediocre-choreography.conf');
export const GHOSTTY_INCLUDE_LINE = `config-file = ?${GHOSTTY_STATE_FILE}`;

const parentOf = (pid) => {
  try {
    return Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^\d+ \(.*\) \S+ /, '').split(' ')[0]);
  } catch {
    return 0;
  }
};

const commOf = (pid) => {
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
  } catch {
    return '';
  }
};

/** PID of the Ghostty process this command runs under, or null when it does not run in Ghostty. */
export function findGhosttyPid() {
  let pid = process.pid;
  if (process.env.TMUX) {
    // A tmux pane descends from the tmux server; the attached client descends from the real terminal.
    const client = Number(spawnSync('tmux', ['display-message', '-p', '#{client_pid}'], { encoding: 'utf8' }).stdout.trim());
    if (client) pid = client;
  }
  for (; pid > 1; pid = parentOf(pid)) {
    if (/ghostty/i.test(commOf(pid))) return pid;
  }
  return null;
}

/** True when the user's Ghostty config loads the state file. */
export function isStateFileIncluded() {
  return ['config', 'config.ghostty'].some((name) => {
    try {
      return fs.readFileSync(path.join(CONFIG_DIR, name), 'utf8').includes(path.basename(GHOSTTY_STATE_FILE));
    } catch {
      return false;
    }
  });
}

const stateText = (e) => [
  `# mediocre choreography @ ${e.at}s: ${e.label}`,
  ...e.shaderPaths.map((p) => `custom-shader = ${p}`),
  e.background && `background = ${e.background}`,
  e.foreground && `foreground = ${e.foreground}`,
  e.cursor && `cursor-color = ${e.cursor}`,
  ...(e.palette || []).map((p) => `palette = ${p.index}=${p.color}`),
].filter(Boolean).join('\n') + '\n';

/**
 * Read a *.ghostty.json plan written by generate-choreography --ghostty. Each event gets absolute shaderPaths:
 * the text shader first (it sees the plain terminal), then the background shader. Version 1 plans have one `shader`.
 */
export function loadGhosttyPlan(planPath) {
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const dir = path.dirname(path.resolve(planPath));
  return plan.timeline.map((e) => ({
    ...e,
    shaderPaths: [e.textShader, e.backgroundShader ?? e.shader].filter(Boolean).map((id) => path.resolve(dir, plan.shaders[id])),
  }));
}

/** Applies the plan's events as playback time passes. tick() is cheap and is called every frame. */
export function createGhosttyController(pid, events) {
  let next = 0;
  let activeIndex = -1;
  const write = (text) => {
    fs.writeFileSync(GHOSTTY_STATE_FILE, text);
    process.kill(pid, 'SIGUSR2');
  };
  return {
    tick(elapsed) {
      let due = null;
      while (next < events.length && events[next].at <= elapsed) {
        activeIndex = next;
        due = events[next++];
      }
      if (due) write(stateText(due));
    },
    seek(target) {
      let idx = -1;
      for (let i = 0; i < events.length; i++) {
        if (events[i].at <= target) idx = i;
        else break;
      }
      next = idx + 1;
      if (idx === activeIndex) return;
      activeIndex = idx;
      if (idx >= 0) write(stateText(events[idx]));
      else write('# idle\n');
    },
    getActiveLabel() {
      return activeIndex >= 0 && events[activeIndex] ? (events[activeIndex].label || null) : null;
    },
    stop() {
      activeIndex = -1;
      next = 0;
      write('# idle\n');
    },
  };
}
