/**
 * amalit-server#6332 A4 (item 12, acceptance 14): what a chat's or an App's delete removes of the values its chatbot
 * saved, for the GraphQL doors that delete them. They name no value and no table: the store (`chatbotValues/store.ts`) is
 * the only door to it, and no GraphQL or MCP file names it (the door inventory pin, acceptance 13).
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { deleteChatbotValuesOfApp, deleteChatbotValuesOfChat } from './chatbotValues/store.js';

/** A chat (its Channel `channelId`) is deleted: its own `channel.` values go for good, in the delete's transaction. */
export async function removeValuesOfDeletedChat(tx: Prisma.TransactionClient, channelId: string): Promise<void> {
  await deleteChatbotValuesOfChat(tx, channelId);
}

/** An App is deleted: every value its chatbots saved goes for good, in the delete's transaction. */
export async function removeValuesOfDeletedApp(tx: Prisma.TransactionClient, appId: string): Promise<void> {
  await deleteChatbotValuesOfApp(tx, appId);
}
