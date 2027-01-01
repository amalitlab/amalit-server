/**
 * #9155 (cor:dmo:060:01, QAKO = memory; slice 1 of portal#3723): whether authored remote images in a memory's content are
 * shown as images or as the text written.
 *
 * The setting is stored on the memory (`Memory.authoredRemoteImages`), NULL until someone sets it. NULL means "the class
 * default decides", and the default is worked out HERE, in one place, from the memory's own columns, never from live write
 * grants: adding a share or a member must not change what a reader's browser does, and a class change is then right by
 * itself. A cloned memory starts NULL, so it takes its own class default.
 *
 * The default (Victor's FIT 8142495679, Proposed beyond the QAKO answer; Holger may still rule it narrower, so this is the
 * only place that knows it):
 *
 *   | memory                                                  | default |
 *   |---------------------------------------------------------|---------|
 *   | `private`, with no App and no Agent                     | ON      |
 *   | `private`, made in an App or for an Agent               | off     |
 *   | `personal`                                              | off     |
 *   | `knowledge`, `group`, `app`, `system`                   | off     |
 *
 * Only a private memory that nothing but its owner can write defaults on.
 */

/** The Memory columns the default and the view read. */
export type RemoteImagesMemory = {
  class: string;
  appId: string | null;
  userMemoryOfAgentId: string | null;
  authoredRemoteImages: boolean | null;
};

/** What the class says when nobody has set the switch. The ONE default table. */
export function authoredRemoteImagesClassDefault(memory: Pick<RemoteImagesMemory, 'class' | 'appId' | 'userMemoryOfAgentId'>): boolean {
  return memory.class === 'private' && memory.appId === null && memory.userMemoryOfAgentId === null;
}

/** The value in effect (`enabled`) and whether anyone set it (`isSet`; false means the class default is in effect). */
export function authoredRemoteImagesView(memory: RemoteImagesMemory): { enabled: boolean; isSet: boolean } {
  const stored = memory.authoredRemoteImages;
  return stored === null || stored === undefined
    ? { enabled: authoredRemoteImagesClassDefault(memory), isSet: false }
    : { enabled: stored, isSet: true };
}

/** The Memory columns {@link authoredRemoteImagesView} reads, for a select. */
export const REMOTE_IMAGES_SELECT = { class: true, appId: true, userMemoryOfAgentId: true, authoredRemoteImages: true } as const;
