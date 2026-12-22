# Incidents & Root Cause Analysis

## 1. Late-night leads missing from next morning's summary
- **How found**: Inspected `digestWindow()` in `server/lib/digest.js`.
- **Root cause**: `start` was constructed as `new Date(\`${ymd}T00:00:00\`)` without an explicit `+05:30` timezone offset, assuming the server's local timezone is IST. On AWS Lambda (`ap-south-1`), the Node.js runtime `TZ` defaults to `UTC`, so `start` evaluated to `00:00:00 UTC` (`05:30:00 IST`), excluding leads created between `00:00` and `05:30` IST.
- **Fix**: Updated `start` in `server/lib/digest.js` to `new Date(\`${ymd}T00:00:00.000+05:30\`)` so the IST day boundary is explicit and independent of the host timezone.

## 2. "Leads today" counter sometimes drops to zero on live vs. laptop
- **How found**: Inspected `leadsToday`, `counterDay`, `POST /api/leads`, and `GET /api/stats` in `server/app.js`.
- **Root cause**: `leadsToday` was stored in process memory (`let leadsToday = 0`) and reset using `clock().toDateString()` (host local timezone). On AWS Lambda, multiple concurrent instances have separate memory and cold starts/idle freezes reset the counter to `0`, while `toDateString()` uses UTC on Lambda instead of IST.
- **Fix**: Removed the in-memory counter and updated `GET /api/stats` in `server/app.js` to query SQLite directly (`SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at < ?`) using explicit IST (`+05:30`) day boundaries.

## 3. Leads list takes several seconds with a few hundred leads
- **How found**: Inspected `GET /api/leads` in `server/app.js` and table schemas in `server/migrations/`.
- **Root cause**: `GET /api/leads` executed `1 + 2N` sequential SQLite queries (1 query for leads, plus per-lead queries for `owner_name` and `notes_count`). With ~400 leads and ~10 ms per hosted SQLite round trip, this caused ~670 round trips (~6.7 seconds). Additionally, `leads(created_at)`, `leads(team, owner_id)`, and `notes(lead_id)` lacked indexes.
- **Fix**: Replaced the N+1 loop in `GET /api/leads` with a single `LEFT JOIN users` + `LEFT JOIN notes` + `GROUP BY leads.id` query, and added `server/migrations/004_indexes.sql` to index `leads(created_at DESC)`, `leads(team, owner_id)`, and `notes(lead_id)`.

## 4. Sales manager can see leads belonging to Accounts team
- **How found**: Inspected `leadScope()` in `server/lib/access.js` and detail/note routes in `server/app.js`.
- **Root cause**: `leadScope()` treated `manager` identically to `admin` (`if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1', params: [] }`), and `GET /api/leads/:id` and `POST /api/leads/:id/notes` did not apply `leadScope()` at all.
- **Fix**: Scoped `manager` in `server/lib/access.js` to `leads.team = ?` with `[user.team]`, and enforced `leadScope(req.user)` via `findScopedLead()` in both `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js`.

## 5. Notes on every lead show up empty after latest DB migration
- **How found**: Inspected `server/migrations/003_notes_content.sql`, `server/seed.js`, and `GET /api/leads/:id` in `server/app.js`.
- **Root cause**: Migration `003_notes_content.sql` added `content TEXT` (defaulting to `NULL`) and ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`, which matched zero rows (a typo for `WHERE content IS NULL`). Additionally, `server/seed.js` still inserts into `body` only, while `GET /api/leads/:id` selected `notes.content AS text`.
- **Fix**: Left `001`–`003` untouched, added `server/migrations/005_notes_content_backfill.sql` to run `UPDATE notes SET content = body WHERE content IS NULL;`, and updated `GET /api/leads/:id` in `server/app.js` to select `COALESCE(notes.content, notes.body) AS text`.

## 6. Duplicate thank-you messages and duplicate leads
- **How found**: Inspected `POST /api/leads` in `server/app.js`, `server/migrations/001_init.sql`, and `web/src/EnquiryForm.jsx`.
- **Root cause**: `leads.submission_id` had no uniqueness constraint, and `POST /api/leads` called `await mailer.send(...)` *before* inserting into `leads`. Double-taps or network retries (especially across concurrent Lambda instances) bypassed any pre-check, sending duplicate emails and inserting duplicate leads.
- **Fix**: Added `server/migrations/006_unique_submission_id.sql` with a partial unique index `idx_leads_submission_id` on `leads(submission_id) WHERE submission_id IS NOT NULL`, and updated `POST /api/leads` in `server/app.js` to insert first with `ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`, only calling `mailer.send()` when `result.changes === 1` and returning `200 { id: existing.id }` on duplicate `submission_id`.
