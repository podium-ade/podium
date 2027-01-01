import { agent } from "./client";

/**
 * MY_CHATS is how many of the viewer's chats the app keeps in hand at all times. The conductor
 * pages by creation, fifty unless asked for more, while the sidebar orders by what was said
 * last: an older chat somebody just wrote in has to be within reach to come to the top.
 */
export const MY_CHATS = 200;

/**
 * myChats is the one read of the viewer's chats the whole app shares: the sidebar's list, the
 * inbox's replies, and what an open conversation knows about itself before its stream speaks.
 * Every reader uses this key and this request, so they are asked for once. All chats
 * asks for a page at a time instead (browseChats).
 */
export const myChats = {
  queryKey: ["agent", "chats", "inbox"] as const,
  queryFn: () => agent.listChats({ page: { limit: MY_CHATS, cursor: "" } }),
};
