import { connection } from "next/server";

import { listChatPeople } from "@/lib/chat/archive";
import type { ChatPersonView } from "@/lib/chat/types";

// Current employees (name, email, groups) for the "Asking as" picker on /chat.
// The chat server still validates the person on every question.
export async function GET() {
  await connection();
  try {
    const people: ChatPersonView[] = (await listChatPeople()).map((p) => ({
      name: p.name,
      email: p.email,
      groups: p.groups,
    }));
    return Response.json({ people }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "the list of people could not be read from the database" }, { status: 500 });
  }
}
