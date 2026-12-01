// Nothing the rig starts may outlive it: every browser and server is a process group leader, and the
// groups are killed when the process exits, is interrupted or is asked to terminate.
import fs from 'node:fs';

const live = new Set();
const dirs = new Set();
let installed = false;

export function killGroup(child, signal = 'SIGKILL') {
  try { process.kill(-child.pid, signal); } catch { /* already gone */ }
}

/** Registers a child started with `detached: true`. */
export function track(child) {
  live.add(child);
  child.once('exit', () => live.delete(child));
  install();
  return child;
}

/** A scratch folder to delete on the way out, however that happens. */
export function trackDir(dir) {
  dirs.add(dir);
  install();
  return dir;
}

export function forgetDir(dir) { dirs.delete(dir); }

function install() {
  if (installed) return;
  installed = true;
  const sweep = () => {
    for (const c of live) killGroup(c);
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  };
  process.on('exit', sweep);
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) {
    process.on(signal, () => { sweep(); process.exit(code); });
  }
}

/** Kills the group and waits for the leader to be gone. */
export async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) { killGroup(child); return; }
  const exited = new Promise((resolve) => child.once('exit', resolve));
  killGroup(child);
  await exited;
}
