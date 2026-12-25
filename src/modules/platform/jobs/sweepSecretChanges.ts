/** #3999 R23; cor:sec:070:02. Clear expired staged bytes independently of polling; #5333: then delete ended requests past retention. Never log request data. */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { drainEndedSecretChanges, drainExpiredSecretChanges } from '../lib/secrets/changeRequests.js';
import { jobStep, runJobPass } from '../../../shared/lib/telemetry/jobLine.js';
/** #7100: the name of this job's `job.pass` line and pass span (jobLine.ts). */
export const SECRET_CHANGE_SWEEP_JOB = 'secret-change-sweep';

export function startSecretChangeSweepLoop(db: PrismaClient): { stop: () => Promise<void> } | null {
 if (process.env.NODE_ENV === 'test') return null;
 let stopped=false, timer:NodeJS.Timeout, running:Promise<void>|null=null;
 const tick=()=>{
  const warn=()=>{console.warn('secret.change_sweep.failed');};
  // #7100: one pass, a step per drain; each drain's failure is warned and the next still runs, as before.
  running=runJobPass(SECRET_CHANGE_SWEEP_JOB,async()=>{
   await jobStep('expired-changes',()=>drainExpiredSecretChanges(db,{shouldStop:()=>stopped})).then(()=>undefined).catch(warn);
   if(!stopped)await jobStep('ended-changes',()=>drainEndedSecretChanges(db,{shouldStop:()=>stopped})).then(()=>undefined).catch(warn);
  }).catch(warn).finally(()=>{
   running=null;if(!stopped){timer=setTimeout(tick,60_000);timer.unref();}
  });
 };
 timer=setTimeout(tick,60_000);timer.unref();
 return {stop:async()=>{stopped=true;clearTimeout(timer);await running;}};
}
