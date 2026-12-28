import type { GraphQLResolveInfo, SelectionSetNode } from 'graphql';

/**
 * #2980 — does this resolver's selection ask for the direct child field `name` of the value it returns?
 *
 * It errs toward YES: no `info` (an internal caller such as an MCP tool or a run tool) and a fragment spread it
 * cannot resolve count as selected, and directives are not evaluated, so `total @skip(if: true)` counts too. A
 * caller uses a NO only to skip work for a field nobody will see, so a false YES costs time and a false NO would
 * cost correctness. Aliases do not matter: the field's own name is what is matched.
 */
export function selectsField(info: GraphQLResolveInfo | undefined | null, name: string): boolean {
  if (!info?.fieldNodes?.length) return true;
  const seen = new Set<string>();
  const walk = (set: SelectionSetNode | undefined): boolean => {
    if (!set) return false;
    for (const sel of set.selections) {
      if (sel.kind === 'Field') {
        if (sel.name.value === name) return true;
      } else if (sel.kind === 'InlineFragment') {
        if (walk(sel.selectionSet)) return true;
      } else if (sel.kind === 'FragmentSpread') {
        const frag = info.fragments?.[sel.name.value];
        if (!frag) return true;
        if (seen.has(sel.name.value)) continue;
        seen.add(sel.name.value);
        if (walk(frag.selectionSet)) return true;
      }
    }
    return false;
  };
  return info.fieldNodes.some((f) => (f.selectionSet ? walk(f.selectionSet) : true));
}

/**
 * #7093 — does this resolver's selection ask for a field named `name` ANYWHERE below the value it returns (`hits { node {
 * outgoingEdges } }`, through any depth, inline fragment or named fragment)?
 *
 * It errs toward YES exactly as {@link selectsField} does: no `info` (an internal caller such as an MCP tool, which
 * reads the rows itself), a field with no selection set, a fragment spread it cannot resolve and a skipped field (`@skip`
 * and `@include` are not read) all count as selected, and the name is
 * matched on whatever type it sits (so a field of that name on another type below counts too). A caller uses a NO only
 * to leave out rows nobody will see.
 */
export function selectsFieldBelow(info: GraphQLResolveInfo | undefined | null, name: string): boolean {
  if (!info?.fieldNodes?.length) return true;
  const seen = new Set<string>();
  const walk = (set: SelectionSetNode | undefined): boolean => {
    if (!set) return false;
    for (const sel of set.selections) {
      if (sel.kind === 'Field') {
        if (sel.name.value === name || walk(sel.selectionSet)) return true;
      } else if (sel.kind === 'InlineFragment') {
        if (walk(sel.selectionSet)) return true;
      } else {
        const frag = info.fragments?.[sel.name.value];
        if (!frag) return true;
        if (seen.has(sel.name.value)) continue;
        seen.add(sel.name.value);
        if (walk(frag.selectionSet)) return true;
      }
    }
    return false;
  };
  // A field with no selection set has nothing below it to judge: yes, as selectsField answers.
  return info.fieldNodes.some((f) => (f.selectionSet ? walk(f.selectionSet) : true));
}

/**
 * amalit-server#8942 — does this resolver's selection ask for NOTHING but fields from `allowed`, directly on the value it
 * returns? A YES lets the resolver read a narrow row (no heavy column, no relation), so every doubt answers NO: no `info` (an
 * internal caller reads the whole row), a field with no selection set, a fragment spread it cannot resolve, and any field
 * outside `allowed` (an aliased one too, judged by its own name; `@skip` and `@include` are not read, so a skipped field still
 * counts). Inline and named fragments are followed. Only scalar fields belong in `allowed`: a field of `allowed` that has a
 * selection set below it answers NO.
 */
export function selectsOnlyFields(info: GraphQLResolveInfo | undefined | null, allowed: ReadonlySet<string>): boolean {
  if (!info?.fieldNodes?.length) return false;
  const seen = new Set<string>();
  const walk = (set: SelectionSetNode): boolean => {
    for (const sel of set.selections) {
      if (sel.kind === 'Field') {
        if (!allowed.has(sel.name.value) || sel.selectionSet) return false;
      } else if (sel.kind === 'InlineFragment') {
        if (!walk(sel.selectionSet)) return false;
      } else {
        const frag = info.fragments?.[sel.name.value];
        if (!frag) return false;
        if (seen.has(sel.name.value)) continue;
        seen.add(sel.name.value);
        if (!walk(frag.selectionSet)) return false;
      }
    }
    return true;
  };
  return info.fieldNodes.every((f) => (f.selectionSet ? walk(f.selectionSet) : false));
}
