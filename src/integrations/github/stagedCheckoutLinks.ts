import { execGit } from './execGit.js';
import { UnsafeCheckoutPathError } from '../localFs/confinedCheckoutPath.js';
/** Never let a mirror commit author a link, including a checkout materialized
 * under a pre-existing core.symlinks=false configuration. No target/path leaks. */
export async function refuseStagedCheckoutLinks(localPath:string):Promise<void> {
  const {stdout}=await execGit(['diff','--cached','--raw','-z','--no-abbrev','--diff-filter=AMT'],{cwd:localPath});
  if(/(?:^|\0):[0-7]{6} 120000 /.test(stdout))throw new UnsafeCheckoutPathError();
}
