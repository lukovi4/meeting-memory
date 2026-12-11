import { connection, type NextRequest } from "next/server";

import { lineContextResponse } from "@/lib/chat/line-context";

// A transcript line with its neighbours, for the Sources panel:
// GET /api/chat/line?conversation=…&line=L…&before=3&after=3[&person=…]
// Access is checked for the person the conversation belongs to; a line that
// does not exist and a line the person cannot see both return the same 404.
export async function GET(request: NextRequest) {
  await connection();
  return lineContextResponse(request.nextUrl.searchParams);
}
