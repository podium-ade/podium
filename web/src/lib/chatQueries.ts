import type { Chat } from "../gen/podium/agent/v1/agent_pb";
import { agent } from "./client";

/** CHAT_PAGE is the most chats the conductor gives in one page (store.MaxPageLimit). */
export const CHAT_PAGE = 500;

/** CHAT_PAGES bounds the read: a list this long is not one anybody scrolls, and the loop must end. */
export const CHAT_PAGES = 20;

/**
 * everyChat reads a chat list to its end. The conductor pages it, fifty at a time unless asked
 * for more and oldest last, so one call is only the newest chats: a page that says it lists
 * every conversation, and searches them, has to follow the cursor. `partial` is true when the
 * list was longer than CHAT_PAGES pages and the read stopped there.
 */
export async function everyChat(section = ""): Promise<{ chats: Chat[]; partial: boolean }> {
  const chats: Chat[] = [];
  let cursor = "";
  for (let page = 0; page < CHAT_PAGES; page++) {
    const res = await agent.listChats({ ...(section ? { section } : {}), page: { limit: CHAT_PAGE, cursor } });
    chats.push(...res.chats);
    cursor = res.nextCursor ?? "";
    if (cursor === "") return { chats, partial: false };
  }
  return { chats, partial: true };
}
