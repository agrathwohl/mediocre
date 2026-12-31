/** MEDIOCRE Studio — what this computer lacks for `<stem>_sc3.sh`. The script checks the same things, but only after you press Record. */
import { execFile } from 'child_process';

const run = (cmd, args) => new Promise((ok) => { execFile(cmd, args, { timeout: 3000 }, (err) => ok(err)); });
const TOOLS = ['sclang', 'supernova', 'jack_lsp', 'jack_connect', 'jack_disconnect', 'jack_capture', 'python3'];

/** Is there the program that listens? The audio critic always uses agy */
export const canListen = async () => !(await run('bash', ['-c', 'command -v "$0" >/dev/null', process.env.MEDIOCRE_AGY_BIN || 'agy']));

/** Names of missing programs, and 'JACK' when the programs are there but the sound server JACK does not run */
export async function lacks() {
  const gone = (await Promise.all(TOOLS.map(async (t) => ((await run('bash', ['-c', 'command -v "$0" >/dev/null', t])) ? t : null)))).filter(Boolean);
  return gone.length ? gone : (await run('jack_lsp', [])) ? ['JACK'] : [];
}
