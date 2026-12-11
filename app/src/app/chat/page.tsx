import type { Metadata } from "next";

import { Chat } from "./chat";

export const metadata: Metadata = {
  title: "Meeting memory",
  description: "Chat with Claude about the test meeting archive",
};

export default function ChatPage() {
  return <Chat />;
}
