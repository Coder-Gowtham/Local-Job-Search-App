# Technical document: Job Search Assistant

How this app is built, why it works this way, and what has and hasn't been tested. Update this document whenever the app changes.

- **Last checked against the code:** 1 December 2026, after migration 008 (Ashby job boards).
- **Other documents:** the [README](../README.md) covers setup and everyday use.
- **About this project:** a personal project, built with AI help. The running app doesn't use AI.
- **Never add** passwords, keys, tokens, email addresses, email content or personal details to this document.

## Contents

1. [What it does](#1-what-it-does)
2. [Architecture](#2-architecture)
3. [Database](#3-database)
4. [Job syncing](#4-job-syncing)
5. [Matching](#5-matching)
6. [Tracking applications](#6-tracking-applications)
7. [To-do list, profile and résumés](#7-to-do-list-profile-and-résumés)
8. [Security](#8-security)
9. [Gmail: accounts and reading](#9-gmail-accounts-and-reading)
10. [Gmail: replies](#10-gmail-replies)
11. [Frontend](#11-frontend)
12. [API routes](#12-api-routes)
13. [Testing](#13-testing)
14. [Trade-offs and limitations](#14-trade-offs-and-limitations)
15. [Keeping this document up to date](#15-keeping-this-document-up-to-date)

## 1. What it does

The app runs on one laptop for one user. It:

- collects jobs from companies' public Greenhouse, Lever and Ashby feeds, and lets you add other jobs by URL
- scores each job against your profile using fixed rules, and shows its reasons
- tracks applications. **You submit each one yourself** on the official form, and a job can't become **Applied** until you've confirmed that you submitted it
- keeps a to-do list, optionally linked to jobs and emails
- optionally shows email from several Gmail accounts and sends replies that you've reviewed

## 2. Architecture

```text
Browser (React)
   |  http://localhost:8080   (published only on 127.0.0.1)
   v
app container: one Node.js process
   |- serves the built React files
   |- Express API
   |- sync scheduler ---------> Greenhouse, Lever and Ashby public feeds
   |- Gmail service ----------> Google sign-in and Gmail API
   |                  files --> ./data/resumes
   v
db container: PostgreSQL 16   (no published port)
```

It's a **modular monolith**: one deployable app, with separate modules for each area. One user and one machine don't need microservices. Those would add network failures, more to deploy, and data changes spread across services.

| Part | Technology | Why |
| --- | --- | --- |
| Backend | Node.js 22, Express 4, TypeScript | Serves the API and runs the scheduler in one process |
| Database | PostgreSQL 16, using `pg` and hand-written SQL | Uses PostgreSQL features directly: upserts, row locks, partial indexes and JSONB |
| Input checks | Zod 3 | Checks request bodies, queries and the saved profile. It also gives TypeScript the profile's type. |
| Frontend | React 18, TypeScript, Vite 6 | Uses React state, hash routing and plain CSS, with no UI or state library |
| Tests | Vitest 2 | Real PostgreSQL, with fake job feeds and a fake Google |
| Running it | Docker Compose | Starts the app and database together |
| Automatic checks | GitHub Actions | Runs the tests and builds for pushes to `main` and pull requests |

The versions above are the main ones in use. `package.json` gives the allowed ranges, and the lock files give the exact versions.

### Code layout

| Location | Purpose |
| --- | --- |
| [index.ts](../backend/src/index.ts) | Startup and shutdown |
| [app.ts](../backend/src/app.ts) | Builds the Express app and sets the order of its checks |
| [config.ts](../backend/src/config.ts) | Reads the settings. The default database and files are for development, never your real data. |
| [db.ts](../backend/src/db.ts) | Connection pool, `withTransaction` and `migrate` |
| [routes/](../backend/src/routes/) | API routes for each area. Login routes are in [auth.ts](../backend/src/auth.ts). |
| [providers/](../backend/src/providers/) | Reads job feeds and converts them to one format |
| [sync.ts](../backend/src/sync.ts), [matching.ts](../backend/src/matching.ts) | Syncing, scheduling and scoring |
| [submission/](../backend/src/submission/) | Submission providers. Only manual submission exists today. |
| [auth.ts](../backend/src/auth.ts), [security.ts](../backend/src/security.ts) | Login, request checks and security headers |
| [gmail/](../backend/src/gmail/) | Google sign-in, accounts, reading email and replies |
| [migrations/](../backend/migrations/) | Numbered SQL files |
| [frontend/src/](../frontend/src/) | Pages and components |
| [.github/workflows/tests.yml](../.github/workflows/tests.yml) | Automatic checks on GitHub |

### Startup and shutdown

1. Create the connection pool and apply any new migrations.
2. On first start, add the profile and saved answers. They come from `data/profile.seed.json` if it exists, or from the defaults.
3. Start the web server, then the scheduler. The scheduler syncs straight away unless `SYNC_ON_STARTUP` is `false`.
4. On `SIGTERM` or `SIGINT`, stop the timer, stop accepting connections, close the pool and exit. If that takes longer than 5 seconds, exit anyway.

The [Dockerfile](../Dockerfile) builds the frontend and backend in separate stages. The final image contains the compiled code, production packages, migrations and built frontend, but no source code or development tools. Compose waits for the database's health check before starting the app.

### How a request is handled

For example, when saving a job's status:

1. If the method isn't `GET`, the **access log** records the method, path, status and time when the request finishes. It never records queries or bodies.
2. **Security headers** are added, and the **Host check** accepts only names for this computer.
3. **API checks** stop responses being cached and refuse requests from other sites.
4. The **login check** looks up a hash of the session token. This happens **before the app reads the request body**. Only the health check and login routes work without a login.
5. The **body is read as JSON**, up to 1 MB. Login routes allow 5 KB. Résumé uploads have their own 10 MB limit.
6. The **route** checks the input with Zod and runs its SQL, using a transaction where several changes must be saved together.
7. If something fails, the **error handler** returns JSON. Invalid input returns 400, and expected problems (`HttpError`) return their own status. Anything unexpected returns a generic 500 message. Errors about reading a body use fixed messages, because the original message can quote the body.

## 3. Database

### Tables

| Table | What it holds |
| --- | --- |
| `boards` | Companies to check, with their latest result, latest error and empty-feed count |
| `jobs` | Job details, whether the posting is open, when it was first and last seen, and its score |
| `applications` | Your status, notes and applied date. At most one row per job. |
| `application_events` | History of status changes |
| `submissions` | Application approvals, confirmations, cancellations and failures |
| `todos` | Tasks, optionally linked to a job and an email conversation |
| `profile`, `answers`, `resumes` | Your profile, saved answers and résumé details. Résumé files are stored on disk. |
| `settings`, `sync_runs` | Saved settings and sync history |
| `auth`, `sessions` | The password hash and hashes of session tokens |
| `gmail_accounts` | Each account's encrypted connection, address hash, label and reply permission |
| `gmail_thread_jobs` | The job linked to each email conversation |
| `gmail_replies` | Each attempt to send a reply, without its recipient, subject or text |
| `schema_migrations` | Migrations that have been applied |

### Relationships

| From | To | If the linked row is deleted |
| --- | --- | --- |
| `jobs.board_id` | `boards` | The job stays, but its link is cleared |
| `applications`, `application_events`, `submissions` | `jobs` | They're deleted too |
| `gmail_thread_jobs.job_id` | `jobs` | The link is deleted |
| `todos.job_id` | `jobs` | The task stays, but its link is cleared |
| `sessions.auth_id` | `auth` | Every session is deleted. Password resets rely on this. |

These are database foreign keys, so the rules apply whatever the app does. Removing a company from the app first deletes its untouched jobs. It keeps jobs whose status isn't New, or that have notes, tasks or linked email, and marks them as closed.

**Gmail links and reply records don't use foreign keys to `gmail_accounts`.** They use `account_hash`, a SHA-256 hash of the email address in lower case, so links survive when an account is removed and added again. The hash isn't secret: someone with a copy of the database could guess an address and compare its hash.

### Important rules in the database

| Rule | What it prevents |
| --- | --- |
| `jobs` is unique on `(provider, board_token, external_id)` | Duplicate jobs. External IDs aren't assumed to be unique across boards. |
| `applications.job_id` is the primary key | Two statuses for the same job |
| `profile` and `auth` only allow `id = 1` | More than one profile or password |
| `gmail_accounts.account_hash` is unique | The same address being saved twice |
| `gmail_thread_jobs` uses `(account_hash, thread_id)` as its key | Mixing up accounts that share a conversation ID |
| A **partial unique index** on `gmail_replies` covers only `pending` rows | Two unresolved replies in the same conversation, even after a restart |
| `CHECK` rules on statuses and reply results | Invalid values, or a settled reply with no record of how or when it was settled |

### Migrations

`migrate` in [db.ts](../backend/src/db.ts) applies new SQL files in name order when the app starts. A PostgreSQL **advisory lock** stops two copies of the app from migrating at the same time. Each file and its record are saved in **one transaction**, so a failed migration isn't left half-applied. **Never edit a migration that has been applied.** Add a new one instead.

| Migration | What it added |
| --- | --- |
| 001 | Jobs, applications, profile, answers, résumés, settings and sync history |
| 002 | The empty-feed count, and when the latest error was resolved |
| 003 | The to-do list |
| 004 | Login and sessions |
| 005 | One Gmail account, plus job and task links |
| 006 | Several Gmail accounts, keeping the existing connection and label |
| 007 | Optional replies and a record of each attempt to send one |
| 008 | Ashby as an allowed source for companies and jobs |

### Transactions and locks

Use a transaction when a partly saved change would be wrong. `withTransaction` saves everything or nothing. For example:

- **Feed results:** job changes, closures and the board's result are saved together.
- **Application changes:** `withApplication` in [jobs.ts](../backend/src/routes/jobs.ts) locks the job with `FOR KEY SHARE`, then its application with `FOR UPDATE`. The first lock stops the job being deleted, but still lets a sync update it. The second makes changes to the same application take turns. Locks are taken in the same order as when a job is deleted, which helps avoid deadlocks.
- **Password changes:** the new hash, the removal of old sessions and the new session are saved together.

**Transactions don't cover calls to other services.** PostgreSQL can't undo a sent email, and waiting for a network reply would hold locks for longer. That's why application approvals and reply attempts are saved **before** their provider or Google is called.

## 4. Job syncing

### When it runs

`Scheduler` in [sync.ts](../backend/src/sync.ts) uses `setTimeout`, and sets the next timer after each run finishes. The interval is 10 minutes by default and can be changed in the app. Scheduled runs can't pile up on each other.

Syncs can also start from **Sync now**, when a company is added, or when one company is checked. They all use `syncAll`, whose in-memory `running` flag allows **one sync at a time**. It checks up to **three boards at once**. If one board fails, the others still sync. Each request has a time limit, 20 seconds by default, and failed feed requests aren't retried until the next sync.

### Reading feeds

All three feeds are public and don't need a login. Code for each provider converts its data to the same `NormalizedJob` format, so the rest of the app doesn't need to know where a job came from. Links are accepted only if they use `http` or `https`.

Each result includes **`complete`**, which says whether the feed appears to list every open job. The app closes missing jobs only if this is true.

- **Greenhouse** returns one list. It's complete if no jobs are malformed and, when `meta.total` is given, the total matches.
- **Ashby** ([ashby.ts](../backend/src/providers/ashby.ts)) returns one list, with no total. It's complete if every listed job has a title, a safe link and an ID that isn't repeated. Jobs with `isListed: false` aren't added. Without a total, the app **can't detect a list that looks valid but was cut short**.
- **Lever** returns pages of up to 100 jobs, with no total. Each page **starts with the last job from the previous page** (`fetchAllPages`). If that job isn't there, the list changed while it was being read, so it's incomplete. Repeated or malformed jobs also make it incomplete. If any page fails, nothing from that check is applied.

### Checking what real feeds contain

Before adding Ashby, 1,453 real jobs from 8 boards were checked. They showed details that the documentation didn't make clear:

| What the real feeds showed | What the app does |
| --- | --- |
| `isRemote` was also `true` for **830 hybrid jobs** | Uses `workplaceType`, and only uses `isRemote` if that's missing |
| Countries are names, and can vary (`United States` and `USA`) | Converts India's country name to `IN`, which matching expects. Without this, a remote job in India could be marked as outside India. |
| 401 jobs had extra locations | Includes them, so a job open in India is found even if its main location is elsewhere. If an Indian office's name doesn't include its city or country, they're added. |
| Every job had an `id`, but the documentation doesn't list one | Uses it. Jobs without one are skipped, and no jobs are closed in that check. Using another field instead could create duplicates. |

A separate check showed that **board names ignore letter case**. The app saves them in lowercase, so the same board can't be added twice with different capital letters.

### Saving results

`applyFeed` saves a board's results in one transaction:

1. **Add or update jobs** with `INSERT ... ON CONFLICT DO UPDATE`, using the unique key above. This prevents duplicates when syncs are repeated. It updates the job's details, score and `last_seen_at`, but **never changes** `first_seen_at`, whether you've opened the job, or whether it came from the first import. Syncing doesn't change your application status either. `(xmax = 0)`, a PostgreSQL internal detail, shows whether a row was added.
2. **Close missing jobs** if the feed is complete. If it's empty, the app waits for a **second empty result in a row**, because the first could be a temporary problem. A failed, incomplete or non-empty check resets the count. Closed jobs reopen if they appear again.
3. **Record the result.** The latest error is kept after the board recovers, along with when it was resolved.

If fetching a board fails, its jobs stay as they are and the error is saved. **A failed request doesn't mean that no jobs are open.**

Jobs found after a board's first import appear under **Just discovered** for 72 hours. The first import is left out, so adding a large company doesn't fill the list.

## 5. Matching

`scoreJob` in [matching.ts](../backend/src/matching.ts) is **deterministic**: the same job, profile and code always give the same result. It uses keyword rules, not AI, and gives a score from 0 to 100:

| Part | Maximum | Based on |
| --- | --- | --- |
| Role | 30 | The job title. Node.js and backend roles score highest. |
| Seniority | 15 | The title and years of experience in the description |
| Location | 25 | Preferred cities, remote roles open to India, and your preferences |
| Skills | 30 | Keywords for each skill, with different weights |
| Industry | 5 | Industries in your profile, such as fintech |

- **Personal-project skills count for half** and are labelled as such. If both skill lists are empty, every recognised skill counts in full. If a skill is in both lists, it counts as professional experience.
- **Other technologies lower the skills score.** If Node.js isn't mentioned anywhere, the app takes off 15 points for a different technology in the title. Otherwise, it takes off 6 if one appears in the description. The skills score can't go below 0.
- **Score limits** stop a strong area from hiding a serious mismatch. Non-engineering titles are limited to 10, other off-target roles to 15 and jobs outside India to 30. Titles that are too senior are limited to 35, and jobs asking for too much experience to 45.
- **Reasons and flags** explain the score and show what needs checking, such as a remote job that doesn't name a country.
- **Location** is one of seven groups: preferred city, remote in India, another Indian city, remote with no country, remote in another country, outside India, or unclear. Common alternative city names, such as Bengaluru and Bangalore, are treated as the same place.
- It also suggests the **backend or full-stack résumé**.

Scores are saved with jobs, so lists can be filtered and sorted in SQL. New or updated feed jobs are scored during a sync, and jobs added by URL are scored when saved. Saving your profile rescores every job (`rescoreAll`), one update at a time rather than in one transaction. If that stops partway through, saving the profile again rescores every job.

## 6. Tracking applications

There are two separate questions:

- **Is the job still open?** `jobs.is_active`, which syncing updates.
- **What have I done about it?** `applications.status`: New, Shortlisted, Ready, Applied, Interview, Rejected or Skipped. Syncing never changes this.

A closed job can still be one you've applied to, so its history isn't lost.

### From approval to Applied

```text
Review and approve --> approval saved --> provider called --> official form link shown
                                                                      |
                                                    you submit the form yourself
                                                                      |
                                              you confirm --> status becomes Applied
```

1. **Approve:** the request must include `reviewed: true`. The app cancels any earlier unused approval, saves the new one and changes New or Shortlisted to Ready, all in one transaction.
2. **Call the provider after the approval is saved.** The only provider, `manualProvider`, returns the link to the official form. It doesn't submit anything. If a provider fails, the approval is marked as failed.
3. **Confirm:** the request must include `confirmed: true`, and there must be an unused approval. The confirmation, status, history and applied date are saved together.

The status route can't change another status to Applied, so calling the API directly doesn't skip confirmation. The app **relies on you to confirm accurately**; it can't check whether the form was submitted.

`SubmissionProvider` in [providers.ts](../backend/src/submission/providers.ts) allows other providers to be added later. **Before adding one that submits automatically, change how unclear results are handled.** At the moment, every provider error is marked as failed. With automatic submission, a lost connection could mean that the application went through. Replies (section 10) show a safer approach.

## 7. To-do list, profile and résumés

- **Due dates** are stored as PostgreSQL `DATE` values and returned as `YYYY-MM-DD` text. Converting them to a JavaScript `Date` could move them to another day in a different timezone.
- **Task updates** tell the difference between a missing field, which stays the same, and `null`, which clears the due date or job link. Completing a task again keeps its original completion time.
- **Email tasks** use the account hash and conversation ID. Once the task is created, its email link can't be changed. If the account isn't saved, the task stays but its email link is hidden.
- **The profile** is one JSONB value checked by `ProfileSchema`. It's always loaded and saved as a whole, so it doesn't need separate tables. Professional and personal-project skills are in **separate lists**.
- **Résumés** must be `.pdf`, `.doc` or `.docx`. This checks only the file extension, **not what's inside**. Files are stored in `DATA_DIR/resumes` under fixed names, so an uploaded name can't change where the file is saved. Updating a file and its database record isn't one transaction, so a failure could leave them out of step.

## 8. Security

The app is designed for **one person on one laptop**. Local apps still need protection: websites can try to send requests to `localhost`, and so can other programs on the laptop.

### Network and database

- The app's port is published only on `127.0.0.1`.
- The database has **no published port**. Its password is in `.env`, which Git ignores. The README explains how to generate a random one. Compose won't start the project if `POSTGRES_PASSWORD` is missing or blank.
- Values used in SQL are passed as **parameters** (`$1`, `$2` and so on), not added to the query text. When a query is built dynamically, column names and sort orders come from fixed options in the code.

### Request checks

These are in [security.ts](../backend/src/security.ts):

| Protection | How it works |
| --- | --- |
| **DNS rebinding:** a malicious site points its own domain at this computer | Only `localhost`, `127.0.0.1` and `[::1]` are accepted as the Host |
| **Cross-site request forgery (CSRF):** another site sends a request using your login | If present, `Origin` must exactly match the app's address and port, and `Sec-Fetch-Site` must be `same-origin` or `none`. Changes must include `Origin` and `X-App-Request: 1`. |
| **Cross-site scripting (XSS)** | React escapes text, and the Content Security Policy (CSP) limits what pages can load and run. Job links must use `http` or `https`. |
| **Clickjacking:** another site hides the app inside a frame | `frame-ancestors 'none'` on all responses, plus `X-Frame-Options: DENY` |
| **Private data left in the browser cache** | API responses use `Cache-Control: no-store` |

**A `SameSite=Strict` cookie isn't enough on its own.** Browsers treat different ports on `localhost` as the same site and share cookies between them. That's why the app checks the exact origin, including its port.

Programs that aren't browsers can fake headers, so these checks don't stop them. **Private data is protected by the login.** Before a password is created, though, another local program could create it first.

### Login and sessions

These are in [auth.ts](../backend/src/auth.ts):

- **Passwords** are hashed with **scrypt** (`N=2^15`, `r=8`, `p=3`) and a random salt. Scrypt deliberately uses a lot of memory, which makes large numbers of guesses more expensive. The settings are saved with each hash, so they can be raised later. Hashes are compared using `timingSafeEqual`.
- **Wrong passwords:** the fifth wrong password in a row causes a 30-second wait. Each wrong password after that doubles it, up to 15 minutes. Password checks **run one at a time**, so sending many at once doesn't get around the limit. Restarting the app clears the wait.
- **Sessions** use a random 32-byte token. Only its **SHA-256 hash** is stored, so a database copy doesn't contain usable session tokens. A fast hash is enough here because the token is random, unlike a password.
- **The cookie** is `HttpOnly` and `SameSite=Strict`, and lasts 7 days. It isn't marked `Secure` because the app uses local HTTP. Don't put the app on a network without adding HTTPS and reviewing its security again.
- **Ending sessions:** changing the password ends every other session. A password reset ends them all. Logging out ends only the current one.

### Gmail connections

[crypto.ts](../backend/src/gmail/crypto.ts) encrypts each account's Google refresh token and email address with **AES-256-GCM**. Each encryption uses a new random 12-byte value (the IV). GCM also detects changes to the data or the wrong key. The key, `GMAIL_TOKEN_KEY`, is stored outside the database.

**Passwords are hashed** because the app only needs to check them. **Google tokens are encrypted** because the app needs the original token to connect to Google.

### What isn't protected

- Someone with control of the Windows account, Docker, the browser or `.env`.
- A malicious local web server that you visit. Browsers send cookies to every port on the same host name, so it could copy the login cookie.
- Data on disk. The app doesn't encrypt the database or résumés, apart from the Gmail connection details.
- The app process runs as **root inside its container**. Using a less powerful account would be safer.

## 9. Gmail: accounts and reading

| File | Purpose |
| --- | --- |
| [google.ts](../backend/src/gmail/google.ts) | The only backend code that contacts Google. Its errors use fixed messages, so private data can't end up in them. |
| [service.ts](../backend/src/gmail/service.ts) | Sign-in, saved accounts, access tokens and reading email |
| [message.ts](../backend/src/gmail/message.ts) | Turns untrusted email into limited plain text |
| [gmail.ts](../backend/src/routes/gmail.ts) | API routes and job links |
| [oauth.ts](../frontend/src/oauth.ts) | Handles the return from Google's sign-in page |

### Signing in with Google

The app uses the **OAuth 2.0 authorization code flow with PKCE**. You sign in on Google's page, so the app never sees your Google password.

1. `startConnect` creates a random **`state`** and **PKCE verifier**. It keeps a hash of `state` and the verifier in memory, linked to your login session. A sign-in expires after 10 minutes, and starting another replaces it.
2. Google sends you back to `/oauth/callback`, which is a normal page rather than an API route. The browser doesn't send the `SameSite=Strict` cookie on this return from another site.
3. `oauth.ts` **removes the code from the address bar** before the app starts. The app's own page then sends it to the API, so the usual login and request checks apply.
4. `finishConnect` allows each sign-in to be used only once. It checks `state`, exchanges the code for tokens, checks **which permissions Google actually gave**, and gets the account's address. It then saves the encrypted connection.

| Protection | What it does |
| --- | --- |
| `state` | Links Google's response to a sign-in started in this login session |
| PKCE | Makes a stolen code unusable without the matching verifier |
| Exact redirect address | Stops Google sending the code to an address that isn't registered |

Accounts are **read-only by default**, using `gmail.readonly`. This lets the app read the whole mailbox; showing only certain labels is a choice made by the app. Google problems never return HTTP 401, because the frontend treats 401 as being logged out of **this app**.

### Keeping accounts separate

- **Account IDs** are never reused and always refer to the same Google account. Access tokens are kept in memory under that ID, in a `Connection` object.
- **Conversation IDs only make sense within one account**, so they're always used with an account. The frontend and API use its ID, and saved links use its hash.
- **Changes while a request is running:** reconnecting or disconnecting removes the account's current `Connection`. `call` gets the connection **before** reading the account. At the end, it checks that the connection is still current. If not, it discards the result, so old work can't return email or put an old token into a new connection.
- **Sharing a token refresh:** if several requests need a new access token for the same connection, they wait for the same refresh.
- **When access ends:** only the affected account is marked for reconnection, and only if its saved connection hasn't changed.

**Be careful when cancelling access.** Cancelling one Google token can end **all** of the app's access to that account. After a failed sign-in, `cleanUp` cancels access only if that account definitely isn't saved. If the address is unknown, it does this only when no accounts are saved. If Google didn't give permission to read email, nothing is saved or cancelled.

### Reading email

- Lists load 15 conversations at a time. The app gets their details with up to four requests at once. A brief failure when **reading** is retried once, because reading doesn't change anything.
- **All email is treated as untrusted.** It's shown as plain text without images, and links aren't clickable. HTML links show their real web address. Attachments are only listed by name. Control and text-direction characters are removed because they can disguise names or links.
- Limits on nesting, HTML, text, messages and attachments stop unusually large emails from slowing down the app. The HTML parser reads the content once, so processing time grows in line with its size.
- **Full emails aren't stored.** You can save text from an email in a task, and a new task's title starts as the email's subject.

### Combining inboxes

Each account loads separately, so one slow or failed account doesn't block the others. `mergeFeeds` in [mail.ts](../frontend/src/mail.ts) combines them by date.

Suppose account A has loaded email back to Monday and has more to load, but account B has loaded back to the previous Friday. Showing B's weekend email could hide missing weekend email from A. The app therefore **stops the list at Monday**, the latest cutoff among accounts with more to load. **Show more** then loads older email.

## 10. Gmail: replies

| File | Purpose |
| --- | --- |
| [replies.ts](../backend/src/gmail/replies.ts) | Reviewing, sending and settling unclear results |
| [reply.ts](../backend/src/gmail/reply.ts) | Finds the reply address and builds the email |
| [007_gmail_replies.sql](../backend/migrations/007_gmail_replies.sql) | Stores attempts and allows only one unresolved reply per conversation |
| [Reply.tsx](../frontend/src/components/Reply.tsx) | The reply, review and unclear-result screens |

### Permission

Replies are **turned on separately for each account** using `gmail.send`, and only if Google allows it. Google's permission covers **any email**, not just replies. The app itself limits sending to replies you've reviewed. If the permission isn't given, the account is still saved as read-only.

### Reviewing

The browser sends only the **reply text, the ID of the email being replied to and the latest message ID it has shown**. The server chooses the sender, recipient and subject. It builds the email, shows you its sender, recipient, subject and text, and keeps the email in memory. **Send** uses only the review's ID, so the browser can't change what you approved.

A review:

- belongs to one login session, and a newer review in that session replaces it
- expires after 10 minutes and works **once**, even if sending fails
- can't be used if another send has started in that conversation since the review began
- can't be used if the conversation has changed. The app checks just before sending, but a message could still arrive between that check and the send.

### Handling untrusted addresses and headers

- The reply goes to **one address**: Reply-To if there is one, otherwise From. Anything unclear is **refused, not guessed**. This includes several addresses, unusual formats and addresses with non-English letters. You'll see a warning if Reply-To doesn't match From, or if the address looks like no-reply.
- **Addresses come from the original headers.** Removing hidden characters first could change one address into another.
- Line breaks are removed from subjects, and the original message IDs must match a strict pattern. Subjects with non-English characters are encoded, as are some other unusual subjects. The body is base64, so its text can't be read as extra headers. This prevents **header injection**, such as adding a hidden `Bcc`.
- To stay in the same conversation, Gmail needs its `threadId`, correct `In-Reply-To` and `References` headers, and a matching subject. The app compares the conversation ID that Gmail returns and tells you if it's different. If the result was unclear, it might not receive that ID.

### Avoiding duplicate replies

The Gmail pages checked while building this didn't mention an **idempotency key**, which would let the app safely repeat a send. If the connection is lost after a send starts, the app can't tell whether the email was sent. **A timeout means the result is unknown, not that sending failed.**

```text
Send --> save a "pending" record --> check the conversation again --> ask Gmail to send
                                                                           |
                  +-------------------------+-----------------------------+
                  v                         v                             v
            Gmail accepts            Gmail clearly refuses        unclear: lost connection,
                  |                         |                     5xx, 408 or unreadable answer
                  v                         v                             v
                sent                    not sent              still pending, not retried
                                                                          |
                                                          Check Gmail, or you settle it
```

- **The record is saved first**, so a crash after this point doesn't lose the attempt. If a problem happens **before** the app asks Gmail to send, the reply is marked as not sent. If that result can't be saved, it stays pending, which is safer.
- **Nothing is retried if it might have been sent.** If Gmail clearly refuses an access token (401), the app can try once with a new one, because that refusal means nothing was sent.
- **A partial unique index** stops another reply in that conversation while one is pending, even after a restart. It can't stop a reply sent directly from Gmail.
- **If Gmail accepted the reply, it counts as sent** even if the account is disconnected before the app finishes. If that result can't be saved, the reply stays pending so it can be checked later.
- **Check Gmail** looks for the reply's random ID in its `X-Reply-ID` header, but only in sent mail. The header contains no personal information, but the recipient can see it.
- **Not finding a reply doesn't prove that it wasn't sent.** Only you can mark an unclear reply as not sent. You must wait at least 2 minutes after the attempt started, and the app checks Gmail again first. Marking it as sent has no wait. The page shows both choices only after **Check Gmail** fails to find the reply, though the API accepts "sent" without that check.
- **If the browser doesn't get the server's response**, it asks for the reply's status instead of sending again. If it can't find out, it only lets you check again.

In-memory records such as `reviews`, `sending` and `sends` are enough for **one app process**. After a restart, unfinished reviews are lost, but pending replies stay in the database. Running several copies of the app would need shared storage for this information.

Replies go to one person. They don't include attachments, earlier messages or saved drafts. They're always sent from the account's main address, even if the original email went to an alias.

## 11. Frontend

- **Routing:** [App.tsx](../frontend/src/App.tsx) reads the part of the URL after `#`. `#jobs/123` opens a job, and `#inbox/2/<conversation>` opens an email conversation in account 2. With only a few pages, the app doesn't need a routing library.
- **API requests:** [api.ts](../frontend/src/api.ts) adds `X-App-Request` to every request. If it gets a 401, it tells `AuthGate` to check the login.
- **Login:** [AuthGate.tsx](../frontend/src/components/AuthGate.tsx) **hides the app but keeps it open** if the session ends. Unsaved text is still there after you log in again. Logging out closes the app and discards unsaved text.
- **Data:** components use `useState` and `useEffect`. The app checks the sync status every 15 seconds and refreshes the Jobs and Companies pages when a sync finishes.
- **Old responses:** where a newer request could be overtaken by an older one, such as searching for a job or loading the inbox, the old response is ignored.
- **Saving and sending:** disabled buttons help prevent accidental double-clicks, but the **server is what prevents duplicate replies**.

`npm run dev` uses Vite's proxy. It keeps the original Host header so that the backend's exact origin check still works.

## 12. API routes

All routes start with `/api`. Except for `/health` and `/auth/status`, `/auth/setup`, `/auth/login` and `/auth/logout`, every route needs a login. Every request must pass the request checks in section 8.

| Area | Routes |
| --- | --- |
| Health | `GET /health` |
| Login | `GET /auth/status`; `POST /auth/setup`, `/auth/login`, `/auth/logout`, `/auth/password` |
| Companies | `GET` and `POST /boards`; `PATCH` and `DELETE /boards/:id`; `POST /boards/:id/sync` |
| Jobs | `GET /jobs`, `/jobs/facets`, `/jobs/:id`; `POST /jobs/manual`, `/jobs/mark-seen`, `/jobs/:id/seen` |
| Applications | `PATCH /jobs/:id/application`; `POST /jobs/:id/submission/approve`, `/confirm`, `/cancel` |
| Tasks | `GET` and `POST /todos`; `PATCH` and `DELETE /todos/:id` |
| Profile and settings | `GET` and `PUT /profile`, `/settings` |
| Syncing | `GET /sync/status`; `POST /sync` |
| Résumés | `GET /resumes`; `PATCH /resumes/:variant`; `GET`, `PUT` and `DELETE /resumes/:variant/file` |
| Saved answers | `GET` and `POST /answers`; `PUT` and `DELETE /answers/:id` |
| Gmail accounts | `GET /gmail/status`; `POST /gmail/connect`, `/gmail/callback`; `DELETE /gmail/accounts/:id`; `GET .../:id/labels`; `PUT .../:id/label` |
| Email | `GET /gmail/accounts/:id/threads` and `.../threads/:threadId`; `PUT .../threads/:threadId/job`; `GET /gmail/jobs/:id/threads` |
| Replies | `POST /gmail/accounts/:id/threads/:threadId/replies` to review; `POST /gmail/replies/:replyId/send`; `GET` and `PUT /gmail/replies/:replyId`; `POST /gmail/replies/:replyId/check` |

Common error statuses:

| Status | Meaning |
| --- | --- |
| 400 | Invalid request or input |
| 401 | Not logged in to this app |
| 403 | Blocked request or wrong password |
| 404 | Not found |
| 409 | Conflicts with the current state, such as a sync already running or a reply that needs another review. Some Gmail problems also use this, such as an account that needs reconnecting. |
| 413 | Request body too large |
| 429 | Too many wrong passwords |
| 500 | Unexpected error |
| 502 | Google can't be reached, has a problem or has a setup problem |
| 503 | Gmail's request limit was reached. From `/health`, it means the database can't be reached. |

## 13. Testing

There are **200 automated backend tests**. They all passed on 1 December 2026.

| File | Tests | What they cover |
| --- | --- | --- |
| [unit.test.ts](../backend/test/unit.test.ts) | 58 | Company links, feed conversion, matching, Lever pages and Ashby feeds |
| [sync.test.ts](../backend/test/sync.test.ts) | 29 | Syncing, application steps, saving everything or nothing, tasks, and Ashby boards and database upgrade |
| [auth.test.ts](../backend/test/auth.test.ts) | 35 | Request checks, login, sessions, password limits and log privacy |
| [gmail.test.ts](../backend/test/gmail.test.ts) | 78 | Google sign-in, several accounts, hostile email, encryption, replies and log privacy |

- **The tests use a real PostgreSQL server** because SQL rules, locks and transactions need a real database. It's temporary, kept in memory and separate from real data. **Never put real data in it.** Each database test file uses its own database. Two upgrade tests each make another and remove it afterwards.
- **External services are replaced with fakes** through the `fetcher` setting. Tests don't contact job feeds or Google. [fakeGoogle.ts](../backend/test/fakeGoogle.ts) copies the behaviour the app needs, including PKCE, permissions, cancelling all access and sending. **A fake can't prove that the real Google works the same way.**
- **Checking the tests themselves:** protections were broken one at a time to see whether tests noticed. This is a small, manual version of **mutation testing**. The tests caught 8 of 8 changes to the first Gmail version and 10 of 10 to the version with several accounts. For replies, they first caught 21 of 22. The missed change removed line breaks from subjects, but a second protection still stopped header injection. After adding a direct check, that change was caught too. For Ashby, they caught 16 of 17. The missed change accepted a lookalike website, but a second check still rejected it, and jobs are only ever requested from Ashby's own address. These results cover only the changes that were tried.

### Automatic checks on GitHub

[tests.yml](../.github/workflows/tests.yml) is a **continuous integration (CI)** workflow. For each push to `main` and each pull request, it starts with a clean Linux machine, then:

1. installs the exact package versions in the lock files with `npm ci`
2. checks types and builds the frontend
3. starts the same temporary PostgreSQL database used for local tests, then runs the backend tests
4. builds the Docker image

The workflow doesn't start the finished app or update a live copy. It also doesn't stop changes from being merged if a check fails. That would need a branch protection rule on GitHub.

**Pull requests can contain code from anyone**, so the workflow is designed to limit what that code can do:

| Protection | Why |
| --- | --- |
| No secrets, and only made-up data | There are no project secrets to steal |
| `pull_request`, **not** `pull_request_target` | `pull_request_target` can give a workflow access to secrets and write permission. Running code from a pull request there would be unsafe. |
| `contents: read`, and `persist-credentials: false` | The workflow's GitHub token can't change the repo, and checkout doesn't leave it where later steps could use it |
| No caches | Files from one run can't affect another |
| Actions pinned to exact commits | If a version tag is moved, the code being run doesn't change. These commits need to be updated by hand. |
| A 15-minute limit | Stops a run that gets stuck |

Only the actions are pinned to exact commits. The Docker images and GitHub's Linux machine can still receive updates. GitHub may ask for approval before running a pull request from a new contributor. **Review its code first, especially any changes to the workflow.**

### Manual and real-world checks

| What was checked | Result |
| --- | --- |
| **Browser, using the fake Google** | Several accounts, combined lists, reconnecting, reviewing and editing replies, warnings, a double-click, lost responses, unclear results and a narrow reply screen all worked |
| **Real job feeds** | Real companies have synced successfully. Some network errors also happened, and their cause is unknown. |
| **Real Ashby feeds, in a temporary copy** | Four boards with 936 jobs synced twice. The second sync added no duplicates and closed no jobs. All 57 India jobs were recognised, and every job had a description. In the browser, adding a board worked, and repeated, unsupported and missing boards showed clear errors. |
| **Real Google sign-in** | Connecting accounts, showing email and turning on replies all worked |
| **One real reply** | Sent between two test accounts. It appeared in both, and the `X-Reply-ID` in the sender's copy matched the app's record. |

### Not tested or confirmed

- There are no automated frontend tests.
- **Check Gmail** hasn't been tested with a real unclear result. Marking a reply as not sent after the 2-minute wait has backend tests, but wasn't tried in the browser.
- With real accounts: the full combined inbox, one search that finds email from both accounts, **Open in Gmail**, reconnecting after 7 days, and using the Google project in production. Finding both accounts' email in one search hasn't been confirmed in the demo either.
- Very large Lever boards, viewing a real résumé PDF in the browser, and the full `.env` password recovery on the live app.

See the README's [Development and tests](../README.md#development-and-tests) section to run the tests, or its [demo instructions](../README.md#try-it-with-made-up-email) to try Gmail with made-up email.

## 14. Trade-offs and limitations

| Choice | Benefit | Cost, or when to change it |
| --- | --- | --- |
| Modular monolith | Simple to run and debug, with one database | Split out a part only if it needs separate scaling, releases or ownership |
| One app process, with locks and tokens in memory | No Redis or separate worker needed | Several copies would need a shared sync lock, login limits, sign-in records, reply reviews and token handling |
| Checking feeds on a timer | Works with public feeds | New jobs may take until the next sync. Syncing stops when the laptop sleeps. |
| Hand-written SQL | Full control of PostgreSQL features | No compile-time check that queries match the database, so tests are important |
| Scores saved with jobs | Lists can be filtered and sorted in SQL | Saving the profile updates every job |
| Keyword matching | Free, predictable and easy to explain | It can misunderstand unusual wording |
| Manual job applications | You control each submission on the official form | Takes more time, and the app relies on you to confirm |
| Full emails aren't stored | Less private data is saved | Google must be available to read email, and lists and searches depend on Gmail |
| Unclear replies aren't retried | Avoids sending an email twice | You may need to check Gmail yourself |
| Drafts and reply reviews aren't saved | Less private data is stored | They can be lost if you leave the page or the app restarts |

### Known gaps

1. **Network errors are too vague.** `fetchJson` can show `Network error: fetch failed` without saving the cause. Record a safe error code before deciding whether to add retries.
2. **Automatic submission needs safer handling of unclear results** (section 6).
3. **The app container runs as root.**
4. **There are no automated frontend tests.** Start with replies, login and `mergeFeeds`.
5. **Résumé files are checked only by extension**, and file and database changes can get out of step.
6. **Only Greenhouse, Lever and Ashby are synced.** SmartRecruiters was the next-best option when others were researched. It gives a total, but each job's description needs another request, and its documentation isn't clear about when a key is needed.
7. **Ashby feeds have no total**, so jobs missing from a list that looks valid could be closed by mistake. They reopen when they next appear in the feed. One option is to check again before closing an unusually large number of jobs.
8. **No automatic backups are set up.** Stopping the app with `docker compose down` keeps its data, but `docker compose down -v` deletes the database.
9. **Google connections end after 7 days while the project is in Testing.** Google's rules could also limit access in production.

## 15. Keeping this document up to date

Whenever the app changes, update this document as part of the same work:

1. Update the affected sections, including the database tables, migrations and API routes.
2. Update the test counts and results **only after running the tests**. Keep automated tests, checks with fakes, real-world checks and untested work separate.
3. Add any new limitations, and remove old ones only after confirming they've been fixed.
4. Check that the links work and that no private information has been added.
5. Update the **Last checked against the code** line at the top.
