/**
 * #8368: how both grant signing pages (the one-grant and the selection page) name a grant's holder in their "Held by" row.
 *
 * The holder's id is the value the signed payload binds the holder by (grantPayload's `holderKind`/`holderId`); its name can
 * change, so it is shown only beside the id, and "(unnamed)" stands in when the holder has no name or is gone. One copy of the
 * page code, embedded in both scripts, so the two pages cannot drift. The pages pass the result to `el(...)`, which sets
 * `textContent`: the line is text, never markup.
 *
 * The string is interpolated into the template-literal page script of each signing route, so it must stay free of
 * backticks, `${` and backslashes: any of them would break or change both scripts.
 */
export const HOLDER_LINE_JS = "const holderLine=(h)=>(h.name||'(unnamed)')+' ('+h.kind+', id '+h.id+')';";
