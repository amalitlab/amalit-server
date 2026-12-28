/**
 * #9155 (cor:dmo:060:01, QAKO = memory): the per-memory switch for authored remote images.
 *
 * READ: `Memory.authoredRemoteImages` answers the value in effect and whether anyone set it. It carries no secret and is
 * readable wherever the memory's content is readable: the parent Memory object was admitted by the record gate, and a
 * metadata-only record (#8700) answers null here by the schema guard. The class default is in
 * `lib/memory/authoredRemoteImages.ts`, the one place that knows it.
 *
 * WRITE: `setMemoryAuthoredRemoteImages`. The memory's other settings' gate (`canManageMemoryConfig`, which answers
 * "not found" to someone who cannot manage the memory) PLUS only a person acting as themselves: a worker or agent session,
 * an App key, a run and an impersonation are refused, because an agent that has read hostile text could otherwise turn images
 * on and send out what it reads through an image address. Both are asked again inside the write transaction, on the memory
 * row locked (an ownership transfer cannot commit between the check and the write). One audit row (who, when, old, new)
 * is written in the same transaction when the stored value changes.
 */
import { GraphQLError } from 'graphql';
import { requirePersonAsThemselves } from '../../../../auth/lib/auth/personAsThemselves.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { forbiddenError } from '../../../../../shared/lib/refusals.js';
import { MemoryNotFoundError } from '../../../lib/asset/gate.js';
import { authoredRemoteImagesView, REMOTE_IMAGES_SELECT } from '../../../lib/memory/authoredRemoteImages.js';
import { loadReadableMemoryRecord, requireCallerIdentity, type Context } from './resolvers.helpers.js';
import { managedMemory, reassertManage } from './resolvers.memoryConfig.js';

/** Only a person acting as themselves: no user, an impersonation, a run, a worker session, or an App key is refused. */
async function requireInPerson(ctx: Context, db: Parameters<typeof requirePersonAsThemselves>[0]['db'] = ctx.db): Promise<string> {
  const refuse = () => forbiddenError('Only a person acting as themselves can change this setting.');
  if (ctx.appKeyId) throw refuse();
  return requirePersonAsThemselves({ ...ctx, db }, refuse);
}

type Parent = { id: string } & Partial<Record<keyof typeof REMOTE_IMAGES_SELECT, unknown>>;

export const memoryRemoteImagesFieldResolvers = {
  Memory: {
    authoredRemoteImages: async (m: Parent, _: unknown, ctx: Context) => {
      const complete = 'class' in m && 'appId' in m && 'userMemoryOfAgentId' in m && 'authoredRemoteImages' in m;
      const row = complete ? m : await loadReadableMemoryRecord(ctx, m.id);
      return row ? authoredRemoteImagesView(row as Parameters<typeof authoredRemoteImagesView>[0]) : null;
    },
  },
};

export const memoryRemoteImagesMutations = {
    setMemoryAuthoredRemoteImages: async (_: unknown, args: { ref: string; enabled?: boolean | null }, ctx: Context) => {
      requireCallerIdentity(ctx);
      const { ref } = args;
      // An omitted `enabled` is not a reset: only an explicit null puts the class default back (a client that forgets the argument clears nothing).
      if (!('enabled' in args) || args.enabled === undefined) throw new GraphQLError('enabled is required: true, false, or null to put the class default back.', { extensions: { code: 'BAD_USER_INPUT' } });
      const memory = await managedMemory(ctx, ref);
      const actor = await requireInPerson(ctx);
      const value = args.enabled ?? null;
      return ctx.db.$transaction(async (tx) => {
        await reassertManage(ctx, tx, memory.id, () => new MemoryNotFoundError(ref));
        await requireInPerson(ctx, tx);
        const before = await tx.memory.findFirst({ where: { id: memory.id, deletedAt: null }, select: { id: true, ...REMOTE_IMAGES_SELECT } });
        if (!before) throw new MemoryNotFoundError(ref);
        if (before.authoredRemoteImages === value) return tx.memory.findUniqueOrThrow({ where: { id: memory.id } });
        const updated = await tx.memory.update({ where: { id: memory.id }, data: { authoredRemoteImages: value } });
        await tx.memoryRemoteImagesAudit.create({
          data: { id: generateId(), memoryId: memory.id, actorUserId: actor, previousValue: before.authoredRemoteImages, newValue: value },
        });
        return updated;
      });
    },
};

