// #8728 (#8720's helper, moved out of boundedRun8353.test.mjs and runner4448.test.mjs, which each kept a copy): the one
// liveness check the diagnose tests share. A killed process is a zombie until its parent reaps it, and a container may have
// no reaping init, so `kill(pid, 0)` still succeeds on it: a zombie (Z) or a dead entry (X) is dead. Linux only (/proc), like
// the CI that runs these files.
import { readFileSync } from 'node:fs';

/** True when the text of /proc/<pid>/stat names the Z or the X state (the command name sits in parentheses and may hold anything). */
export const deadStat = (stat) => /^\d+ \(.*\) [ZX] /.test(stat);

export const isAlive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !deadStat(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
};
