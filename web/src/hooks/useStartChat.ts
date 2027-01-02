import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Code, ConnectError } from "@connectrpc/connect";
import { useToast } from "../components/Toast";
import type { AgentChoice } from "../lib/agents";
import { agent, errorMessage } from "../lib/client";

/** startedChatPath is where a chat is opened: under its assistant when it has one of its own. */
export function startedChatPath(personalityId: string, chatId: string): string {
  return personalityId === "" ? `/agent/chat/${chatId}` : `/agent/chat/a/${personalityId}/${chatId}`;
}

export type StartedChat = {
  id: string;
  text: string;
  path: string;
  /** sent is false when the chat was opened and its first message was refused. */
  sent: boolean;
};

/**
 * useStartChat opens a chat with its first message: the chat is created, then the message is
 * sent to it. A chat whose message was refused still exists, so the caller is told where it is
 * and that nothing was sent, and the refusal is toasted.
 *
 * `answering` says whose chat it is: a personal assistant's id, or empty for the house
 * assistant. It is asked when the message is sent.
 *
 * `onOpened` is the caller's navigation. It is the caller's because Home moves its box to the
 * conversation on the way (lib/viewTransition), and that is not this hook's business.
 */
export function useStartChat(answering: () => Promise<string>, onOpened: (chat: StartedChat) => void) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: async (v: { text: string; choice: AgentChoice }): Promise<StartedChat> => {
      const personalityId = await answering();
      const res = await agent.createChat(personalityId === "" ? { title: "" } : { title: "", personalityId });
      const id = res.chat?.id ?? "";
      if (id === "") throw new ConnectError("the conductor did not open a chat", Code.Internal);
      const path = startedChatPath(personalityId, id);
      try {
        await agent.sendChatMessage({
          chatId: id,
          text: v.text,
          agent: v.choice.agent,
          model: v.choice.model,
          effort: v.choice.effort,
        });
      } catch (err) {
        toast(errorMessage(err));
        return { id, text: v.text, path, sent: false };
      }
      return { id, text: v.text, path, sent: true };
    },
    onSuccess: async (chat) => {
      await qc.invalidateQueries({ queryKey: ["agent", "chats"] });
      onOpened(chat);
    },
    onError: (err) => toast(errorMessage(err)),
  });
}
