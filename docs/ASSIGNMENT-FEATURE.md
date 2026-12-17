# Conversation Assignment Feature

This document explains everything that was built for the conversation assignment/reassignment flow and how to run the project.

---

## What Was Built

### 1. System Message Text (Backend)

**File:** `backend/src/conversations/conversations.service.ts` — `assign()` method

Every time a conversation is assigned, reassigned, or unassigned, a system message is written into the conversation's message history so it appears inline in the chat thread.

The message text was updated to match the intended UI format:

| Action | Old text | New text |
|---|---|---|
| Assign to agent | `Assigned to Demo Admin` | `Chat assigned to Demo Admin` |
| Reassign | `Assigned to Demo Supervisor` | `Chat assigned to Demo Supervisor` |
| Unassign | `Conversation unassigned` | `Chat unassigned` |

These messages are stored in the `messages` table with `senderType = 'system'` and `messageType = 'system_event'`, so they render as the thin centered pill in the chat thread rather than a normal bubble.

---

### 2. Mine / All Inbox Toggle (Frontend)

**File:** `frontend/app/(app)/inbox/page.tsx`

Previously the inbox always showed every conversation in the organisation regardless of who it was assigned to. There was no way for an agent to see only their own conversations.

A **Mine / All** pill toggle was added to the filter bar, sitting to the left of the existing status pills (All, Open, Pending, Resolved, Closed).

- **All** (default) — shows every conversation in the org, same as before.
- **Mine** — shows only conversations where `assignedAgentId` equals the currently logged-in user's id.

How it works:

- A `mineOnly` boolean state was added.
- When `mineOnly` is `true`, `loadConvs()` appends `?agent=<currentUserId>` to the API request.
- The backend `GET /conversations` endpoint already accepts an `agent` query param and filters by `assignedAgentId` — no backend change was needed for this.

---

### 3. Surgical Reassignment — True Cut-and-Paste Transfer (Frontend)

**File:** `frontend/app/(app)/inbox/page.tsx` — `handleConvUpdated`, `assignAgent`, socket listener

The assignment is a **true cut-and-paste transfer**: one conversation, one owner at a time. No duplication. The exact behavior depends on which view the agent is in:

#### Mine view (mineOnly = true)

| Who | What happens |
|---|---|
| **Assigning agent** | Conversation removed from list immediately (`filter`). Chat panel closes. |
| **Receiving agent** | Conversation appears at top of Mine list immediately via socket `conversation:updated`. Skeleton shown first, full record (contact, last message, labels) fetched and swapped in within milliseconds. |
| **Any other agent** | No change to their list. |

#### All view (mineOnly = false)

| Who | What happens |
|---|---|
| **Assigning agent** | Conversation stays in list (All = all org convs). `assignedAgentId` badge updates in-place to show new owner. Chat panel closes so Admin isn't staring at a chat they no longer own. |
| **Receiving agent** | Conversation's assignee badge updates in-place if already visible. If in Mine view, the paste logic fires. |
| **Backend `message:new` → `refreshAll`** | Re-fetches with `?agent=currentUserId` if Mine, or no filter if All — result is always consistent with DB. |

#### `assignAgent()` logic

```
if mineOnly:
  if moving away from me → filter() remove + close panel
  if self-assign      → map() patch assignedAgentId in-place
else (All view):
  always map() patch assignedAgentId in-place
  if moving away from me → close panel (conv stays in list)
```

#### `handleConvUpdated()` socket logic (Mine view)

```
newAssigneeId === currentUserId?
  YES + in list  → patch in-place (still mine)
  YES + not in list → add at top (paste) + fetch full record
  NO  + in list  → remove (cut, moved away)
  NO  + not in list → ignore
```

#### Unassigned queue

When a conversation is unassigned (`agentId = null`/`0`):
- Mine view: removed from list (no longer belongs to anyone, goes to Unassigned queue)
- All view: badge updates to "Unassigned", conv stays visible
- Backend: `assignedAgentId` set to `null` in DB

#### Backend fact

The DB update is one atomic `UPDATE conversations SET assigned_agent = X WHERE id = Y`. There is exactly one `assignedAgentId` at any time. The `GET /conversations` endpoint with `?agent=X` uses `WHERE assigned_agent = X` — after reassignment it will never return the conversation for the old agent's mine query.

---

### 4. System Event Pill Icon Fix (Frontend)

**File:** `frontend/app/(app)/inbox/page.tsx` — message render loop

The inline system event pills (the thin centered labels in the chat thread) were updated to correctly detect and display the right icon for each event type:

| Text contains | Icon shown |
|---|---|
| `status updated` | ✅ Green check circle |
| `unassigned` | 👤✕ Grey user-x icon |
| `assigned to` / `chat assigned` | 👤✓ Green user-check icon |
| Anything else | ✅ Green check circle (fallback) |

Previously `"status"` was matched too broadly, which would accidentally catch any message that happened to contain the word "status". It now matches only the exact phrase `"status updated"`.

---

## How the Full Flow Works

1. **Agent A** opens a conversation in the inbox.
2. Agent A selects a different agent from the **assign dropdown** in the chat header.
3. The frontend calls `POST /conversations/:id/assign` with the new `agentId`.
4. The backend:
   - Updates `conversations.assigned_agent` in the database.
   - Forces the conversation `status` back to `open`.
   - Creates a `messages` row: `senderType='system'`, `messageType='system_event'`, `messageText='Chat assigned to Agent B'`.
   - Emits `message:new` (the system message) over the Socket.IO org room.
   - Emits `conversation:updated` (the updated conversation record) over the org room.
5. **Agent A's inbox** — only the reassigned conversation is removed. Every other chat stays unchanged. The chat panel closes and `activeId` is cleared.
6. **Agent B** (on any browser session in the same org) receives the `conversation:updated` socket event. The `handleConvUpdated` handler patches that conversation in-place in their list (or adds it if they are in "All" view and it was already visible). Full message history is preserved — it loads when Agent B opens the chat.
7. Anyone who opens that conversation sees the `Chat assigned to Agent B` pill inline in the message history, in chronological order.
8. If reassigned again, a new `Chat assigned to Agent C` pill is appended.
9. If unassigned, a `Chat unassigned` pill appears instead.

---

## Project Structure

```
waba-work-updated/
├── backend/                      # NestJS API
│   ├── src/
│   │   ├── conversations/
│   │   │   ├── conversations.service.ts   ← assign() logic + system messages
│   │   │   └── conversations.controller.ts ← POST /conversations/:id/assign
│   │   └── realtime/
│   │       └── realtime.gateway.ts        ← Socket.IO emitToOrg()
│   └── prisma/
│       └── schema.prisma                  ← Conversation + Message models
└── frontend/                     # Next.js app
    └── app/(app)/inbox/
        └── page.tsx                       ← Mine/All toggle, assignAgent(), system pill render
```

---

## How to Run

### Prerequisites

- Node.js 18+
- MySQL database
- A `.env` file in `backend/` (copy from `backend/.env.example`)

### Backend

```bash
cd backend
npm install
npx prisma migrate deploy   # apply all DB migrations
npm run start:dev           # starts NestJS on http://localhost:3000
```

The backend uses NestJS with Prisma ORM. The Socket.IO gateway starts automatically alongside the HTTP server on the same port.

### Frontend

```bash
cd frontend
npm install
npm run dev                 # starts Next.js on http://localhost:3001
```

Make sure `NEXT_PUBLIC_API_URL` in `frontend/.env.local` points to the running backend (e.g. `http://localhost:3000`).

### Database Migrations

If you make changes to `backend/prisma/schema.prisma`:

```bash
cd backend
npx prisma migrate dev --name describe_your_change
```

### Build for Production

```bash
# Backend
cd backend && npm run build && node dist/main

# Frontend
cd frontend && npm run build && npm start
```

---

## Key Files Changed in This Feature

| File | What changed |
|---|---|
| `backend/src/conversations/conversations.service.ts` | System message text; `GET /conversations/:id` now includes `messages: { take: 1 }` for sidebar preview |
| `frontend/app/(app)/inbox/page.tsx` | Added `mineOnly`/`mineOnlyRef` state; Mine/All toggle UI; `?agent=` param in `loadConvs`; surgical single-conversation removal in `assignAgent`; new `handleConvUpdated` with cut-and-paste transfer logic (remove from old owner, add to new owner); `botStatesRef`/`activeIdRef`/`loadConvsRef`/`loadMsgsRef` refs to break infinite render loop; socket `useEffect` with `[]` deps |
| `frontend/lib/socket.ts` | `getSocket()` reuses any existing socket instance (not just `.connected` ones) to prevent duplicate WebSocket connections |

---

## Demo Accounts

These accounts are seeded by `backend/prisma/seed.ts` and are ready to use:

| Role | Email | Password |
|---|---|---|
| Admin | `admin@demo.com` | `Admin@123` |
| Supervisor | `supervisor@demo.com` | `Supervisor@123` |
| Agent | `agent@demo.com` | `Agent@123` |
| Reseller | `reseller@demo.com` | `Reseller@123` |

### Testing assignment transfer between two accounts

1. Open two browser windows (or use incognito for the second).
2. Log in as **`admin@demo.com` / `Admin@123`** in window 1.
3. Log in as **`agent@demo.com` / `Agent@123`** in window 2.
4. In both windows, open Inbox and switch to **Mine** view.
5. In window 1 (Admin): open any conversation and assign it to **Demo Agent** from the assign dropdown.
6. **Expected result:**
   - Window 1 (Admin): the conversation disappears from the chat panel and sidebar immediately.
   - Window 2 (Agent): the conversation appears at the top of their Mine inbox in real time without any page refresh.
7. In window 2 (Agent): reassign the same conversation back to **Demo Admin**.
8. **Expected result:** reverses — Agent's inbox loses it, Admin's inbox gains it.

To run the seed (creates the accounts if they don't exist):
```bash
cd backend
npx prisma db seed
```
