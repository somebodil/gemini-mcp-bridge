import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NEW_CHAT, NEW_CHAT_ID } from "./page.ts";

describe("the names of a New chat button", () => {
  it("takes what pages call it, with a sign before it and a shortcut after it", () => {
    for (const name of ["New chat", "new conversation", "+ New chat", "Start a new chat", "New session", "Open new thread", "New chat (Ctrl+Shift+O)", "New chat ⌘⇧O", "New chat Ctrl+J", "새 채팅", "새로운 대화", "새 대화 시작", "+ 새 채팅 시작하기", "새 세션"])
      assert.match(name, NEW_CHAT);
  });

  it("does not take what only has the words in it: a chat's title, another button", () => {
    for (const name of ["New chat with Kim", "New chat 2", "My new chat", "Rename new chat", "New", "Chat", "New project", "newchat", "새 채팅 이름 바꾸기", "지난 새 채팅", "새 프로젝트", "새로 고침"]) assert.doesNotMatch(name, NEW_CHAT);
  });

  it("knows its ids and classes", () => {
    for (const id of ["new-chat", "new-chat-button", "create-new-chat-button", "newChatButton", "btn new_conversation", "sidebar-new-chat-link"]) assert.match(id, NEW_CHAT_ID);
    for (const id of ["new-chat-list", "renew-chat", "chat-new", "new-message"]) assert.doesNotMatch(id, NEW_CHAT_ID);
  });
});
