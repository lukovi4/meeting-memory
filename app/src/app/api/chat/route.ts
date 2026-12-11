import { ChatInputError, prepareTurn, runPreparedTurn } from "@/lib/chat/turn";
import type { ChatEvent } from "@/lib/chat/types";

// POST {conversationId, person, message[, customer]} → a stream of turn events,
// one JSON line per event (see ChatEvent).
// conversationId: null starts a new conversation owned by that person.
// customer (company id) marks a conversation started from a customer page: it
// adds one line of context to the prompt and is only read when the
// conversation is created.
// Bad input, someone else's conversation or a busy one is rejected with an
// error code before Claude is called.
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: "the request body is not JSON", code: "bad_request" },
      { status: 400 },
    );
  }
  const { conversationId, person, message, customer } = (body ?? {}) as {
    conversationId?: unknown;
    person?: unknown;
    message?: unknown;
    customer?: unknown;
  };

  let prepared;
  try {
    prepared = await prepareTurn({ conversationId, person, message, customer });
  } catch (e) {
    if (e instanceof ChatInputError) {
      return Response.json(
        { error: e.message, code: e.code },
        { status: e.status },
      );
    }
    return Response.json({ error: "unexpected error" }, { status: 500 });
  }

  // The browser went away: abort the Claude request; the turn is not saved.
  const abort = new AbortController();
  request.signal.addEventListener("abort", () => abort.abort(), { once: true });

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      const emit = (event: ChatEvent) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          open = false;
        }
      };
      runPreparedTurn(prepared, emit, abort.signal)
        .catch(() => emit({ type: "error", message: "unexpected error" }))
        .finally(() => {
          if (!open) return;
          open = false;
          try {
            controller.close();
          } catch {
            // already closed
          }
        });
    },
    cancel() {
      abort.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
