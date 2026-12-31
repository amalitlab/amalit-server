/** amalit-server#8938 (S14, item 1) — the name of an account this server held, kept when its receipt is removed. */
import { decodeJwt } from 'jose';
import type { Prisma } from '../../../generated/prisma/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';

export interface HeldReceipt {
  receipt: string;
  hops: Prisma.JsonValue;
  holderServer: string;
  principal: { name: string };
}

/**
 * Whether this server is the receipt's holder. A server that lost its settings does not know its own id; only a holder
 * stores a receipt with no hops, so that answers for it.
 */
function heldHere({ holderServer, hops }: HeldReceipt): boolean {
  const here = activeRegistryConfig()?.serverId;
  return here ? holderServer === here : Array.isArray(hops) && hops.length === 0;
}

/**
 * The receipt's own name; the principal's when it cannot be read, so that a bad receipt never stops a deletion. In lower case
 * (#9757): `principals.name` is stored lower case (`chk_principals_name_lower`, #4400), and so are the seeded rows, which come from
 * it; a receipt that spells the name another way still names the same root, and keeps one row. When this was added (#9757) no
 * code read these rows but the tests, so no reader compared the raw value; one that does compares in lower case.
 */
function nameOf({ receipt, principal }: HeldReceipt): string {
  try {
    const { name } = decodeJwt(receipt);
    if (typeof name === 'string' && name.length > 0) return name.toLowerCase();
  } catch {
    // Not a readable token: the principal's name is the one the receipt was stored for.
  }
  return principal.name.toLowerCase();
}

/** Records the name in the caller's transaction, if this server held it. Safe to run again. */
export async function recordGoneName(tx: Prisma.TransactionClient, held: HeldReceipt): Promise<void> {
  if (!heldHere(held)) return;
  await tx.registryGoneName.createMany({ data: [{ name: nameOf(held) }], skipDuplicates: true });
}
