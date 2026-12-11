# Meeting memory

A take-home prototype for Smartcat. It takes meeting recordings from Google Meet, Zoom and Microsoft Teams, decides who may see each one, merges duplicate recordings of the same meeting, and lets a sales team ask questions about customers in plain language. Every answer cites the transcript lines it is based on.

All data in `data/` is synthetic: a fictional company with 125 recordings of 100 meetings.

`board.html` (open it in a browser) is a visual overview of the three recording formats and the database schema.

## What it does

- **Loads recordings** from three platforms (`.vtt` and `.txt` transcripts plus platform metadata) into one common shape: meeting, participants, transcript lines.
- **Access rules.** The rules are applied in this order:
  1. An executive alone with one other person: only the participants.
  2. A candidate's email: the hiring team of that vacancy.
  3. A customer's email or domain: the whole Sales team.
  4. Anything else: the participants.

  When a recording can't be decided automatically, a person is asked.
- **Customer linking.** A customer is matched by a contact's email, then by email domain. A name match in the title or in a participant name only creates a question for a person.
- **Duplicates.** Two recordings are treated as one meeting when they overlap in time, have the same employees and contain the same text.
  - Above a 0.70 text match they are merged automatically.
  - Between 0.45 and 0.70 a person is asked.
  - The most complete recording becomes the main one.
  - Nothing is deleted, and every merge can be undone.
  - Access stays per recording.
- **Statements.** Claude Haiku turns each recording into short dated statements (prices, objections, deadlines, decisions), each linked to its source lines.
- **Search.** Transcripts are cut into fragments and searched both by keywords and by meaning (Voyage embeddings and rerank, stored in PostgreSQL with pgvector).
- **Chat.** Claude Sonnet answers using four tools: `find_meetings`, `search_transcripts`, `open_meeting` and `collect_statements`. Every tool filters by what the asking employee is allowed to see. The chat database user can only read.

## Pages

| Path | What it is |
|---|---|
| `/customers` | Customer list |
| `/customers/[id]` | Customer page with key points and an "ask about this customer" bar |
| `/customers/[id]/meetings` | The customer's meetings |
| `/meetings` | All meetings visible to the current employee |
| `/c` | A conversation with the assistant |
| `/chat` | Chat with an employee picker, used to show that access rules work |

There is no login. The employee picker stands in for the signed-in user.

## Run it

Requirements: Node.js 20+, Docker, an Anthropic API key and a Voyage AI API key.

```bash
cp .env.example .env            # fill in ANTHROPIC_API_KEY and VOYAGE_API_KEY
docker compose up -d            # PostgreSQL 18 + pgvector on 127.0.0.1:5433

cd app
npm ci
npm run db:setup                # schema "mm" and a read-only user for the chat
npm run db:load-lists           # employees, customers, contacts, vacancies (data/world)
npm run db:load-recordings      # 125 recordings (data/recordings)
npm run db:compute-access       # access rules and customer linking
npm run db:dedup                # merge duplicate recordings into meetings
npm run fixtures:answer-questions  # people's answers to the open questions, from tests/fixtures
npm run db:extract-statements   # statements by Claude Haiku (calls the API)
npm run db:build-fragments      # search fragments and Voyage vectors (calls the API)
npm run dev                     # http://127.0.0.1:3000/customers
```

## Checks

The checks are in `app/tests`, with the expected answers in `app/tests/fixtures`. They run against the loaded database, call no model and make their test writes inside a transaction that is rolled back.

```bash
npm test                        # all of the below, in order
npm run test:db                 # schema and lists
npm run test:recordings         # loaded recordings against the source files
npm run test:access             # access rules against the expected answers
npm run test:dedup              # duplicate merging against the expected answers
npm run test:statements         # statements table
npm run test:chat-tools         # chat tools and access filters, without the model
npm run test:line-context       # source panel
```

Unlike the checks, `npm run fixtures:answer-questions` writes: it records people's answers to the open questions as given in the expected answers, bringing the database to the reviewed state. It runs right after `db:dedup` in "Run it".

On a fresh clone, run `npx next typegen` (or `npm run build`) once before `npx tsc --noEmit`, because some types are generated into `.next/types`.

## Layout

```
app/src/lib/ingest      reading Meet, Zoom and Teams recordings
app/src/lib/access      access rules and customer linking
app/src/lib/dedup       duplicate detection and merging
app/src/lib/statements  statement extraction
app/src/lib/search      fragments, Voyage embeddings and rerank
app/src/lib/chat        chat loop, tools, prompt, conversation store
app/src/lib/sales       data for the sales pages
app/src/app             pages and API routes
app/db/schema.sql       database schema
app/scripts             loading pipeline
app/tests               checks
app/tests/fixtures      expected answers and reference schema used by the checks
data/world              customer systems export: employees, companies, contacts, vacancies, settings
data/recordings         synthetic recordings in each platform's format
```
