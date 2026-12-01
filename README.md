# Local Job Search App

[![Tests](https://github.com/Coder-Gowtham/Local-Job-Search-App/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/Coder-Gowtham/Local-Job-Search-App/actions/workflows/tests.yml)

A job-search dashboard that runs on your own computer. It collects jobs from companies' official public feeds, scores them against your profile, tracks your applications, and can connect to Gmail.

**You stay in control:** you submit every job application yourself on the official form, and emails are sent only after you review them. The running app doesn't use AI or any paid AI service.

> This is a personal project, built with AI help. It's designed for **one person on one computer**, so don't put it on the internet.

## Features

- **Job tracking:** watches company job boards on Greenhouse, Lever and Ashby. You can also add other jobs by URL.
- **Clear scoring:** uses fixed rules to score each job from 0 to 100, and shows its reasons. Professional and personal-project skills are kept separate.
- **Reliable syncing:** avoids duplicate jobs. It doesn't close jobs when a feed fails or looks incomplete.
- **Application tracking:** includes status history, notes, saved answers, and backend and full-stack résumés. A job is marked as applied only after you confirm it.
- **To-do list:** add due dates, and link tasks to jobs or emails.
- **Gmail (optional):** connect several accounts, which are read-only by default. If you turn on replies, you review each one before sending. If it's unclear whether a reply was sent, the app doesn't send it again.
- **Local security:** includes a password login, protection against requests from other sites, and encrypted Gmail connections. The database can't be accessed directly from outside Docker's network.

## Built with

| Part | Technology |
| --- | --- |
| Frontend | React 18, TypeScript, Vite |
| Backend | Node.js 22, Express 4, TypeScript, Zod |
| Database | PostgreSQL 16, with hand-written SQL and migrations |
| Tests | Vitest, real PostgreSQL, fake job feeds and a fake Google |
| Running it | Docker Compose |

```text
Browser (React) --> Node.js app: API + job syncing --> PostgreSQL
                         |
                         |--> Greenhouse, Lever and Ashby public feeds
                         |--> Google sign-in and Gmail (optional)
```

The [technical document](docs/TECHNICAL.md) explains the architecture, database, security, testing, design choices and limitations.

## Contents

- [Start it](#start-it)
- [Login and security](#login-and-security)
- [Add your first company board](#add-your-first-company-board)
- [How it works](#how-it-works)
- [Applying](#applying)
- [To-do list](#to-do-list)
- [Inbox (Gmail, optional)](#inbox-gmail-optional)
- [Your data](#your-data)
- [Development and tests](#development-and-tests)
- [Limitations](#limitations)
- [Licence](#licence)

## Start it

You need [Git](https://git-scm.com/) and [Docker Desktop](https://www.docker.com/products/docker-desktop/), with Docker running. The commands below are for **Windows PowerShell**, unless they say otherwise.

Download the project:

```powershell
git clone https://github.com/Coder-Gowtham/Local-Job-Search-App.git
```

```powershell
cd Local-Job-Search-App
```

Create `.env`, unless you already have one:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Fill in a random database password. This only fills in a blank one, so it never replaces an existing password:

```powershell
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); $p = -join ($b | ForEach-Object { $_.ToString('x2') }); $f = "$PWD\.env"; [IO.File]::WriteAllText($f, ([IO.File]::ReadAllText($f) -replace '(?m)^POSTGRES_PASSWORD=(?=\r?$)', "POSTGRES_PASSWORD=$p"))
```

**On macOS or Linux**, use these commands instead. The first one doesn't replace an existing `.env`:

```bash
[ -e .env ] || cp .env.example .env
```

```bash
openssl rand -hex 32
```

If `POSTGRES_PASSWORD` in `.env` is blank, paste the result after `POSTGRES_PASSWORD=`. Don't replace an existing password. These macOS and Linux steps haven't been tested on those systems.

Start the app:

```powershell
docker compose up -d --build
```

Open **http://localhost:8080** and create a password straight away. Until you do, the app's data is locked, but any program on this laptop could create the password first. Only the app's port (8080) is open, and only to this laptop. The database has no open port.

Useful commands:

```powershell
docker compose logs -f app
```

```powershell
docker compose down
```

`docker compose down` keeps your data. The database lives in the `pgdata` volume, and résumé files live in `./data`. Never run `docker compose down -v` unless you want to wipe everything.

## Login and security

- **Password:** at least 12 characters. Only a salted scrypt hash is stored. You can change it in **Settings**, which logs out every other browser.
- **Sessions:** a login lasts 7 days. If it ends while the app is open, the app is hidden until you log in again, and unsaved text is kept. Logging out closes the app and discards unsaved text. `localhost` and `127.0.0.1` have separate logins.
- **Wrong passwords:** after 5 in a row, you have to wait before trying again: 30 seconds, doubling each time up to 15 minutes. Restarting the app clears the wait.
- **Syncing** continues when you're logged out.
- **Request checks:** the app accepts only `localhost`, `127.0.0.1` or `[::1]` as its address, which blocks DNS rebinding. API requests from other sites are refused, including other ports on this laptop. Any request that changes data must come from the exact same address and port and include the app's own header. Tools such as `curl` must send `Origin` and `X-App-Request: 1`, plus the login cookie for anything private.
- **Browser protections:** a content security policy, no embedding in other sites, and no browser caching of API responses. Links from job feeds must be `http` or `https`.

Forgot your password? This removes it and logs out every browser, but keeps your data. Open the app straight afterwards to create a new one:

```powershell
docker compose exec app node dist/reset-password.js
```

**What the login doesn't protect against:**
- **Direct access to your files or Docker.** The database has no port open on this laptop and uses a random password, so other programs can't connect to it directly. Anyone who can read `.env` or use Docker can still get in, and data isn't encrypted on disk.
- **Anyone who controls your Windows account, Docker or browser.**
- **Other web servers you run on this laptop.** Browsers send the login cookie to every port on the same host name, so a malicious local server you visit could copy it. Only run local servers you trust.

### Database password

This is separate from the password you use to log in to the app. You don't need to remember it: it's stored in `.env`, which Git ignores. **Don't replace or delete `.env`.** Changing the password there doesn't change it in a database that already exists.

If `.env` is lost or no longer matches the database, the app can't connect. To fix it without losing data:

1. Make sure `.env` has a `POSTGRES_PASSWORD`, using the first two commands in **Start it** if needed. If you had changed `POSTGRES_USER` or `POSTGRES_DB`, set them to the same values as before.
2. Restart the database with the settings from `.env`:

```powershell
docker compose up -d --wait db
```

3. Give the database the password from `.env`:

```powershell
Get-Content scripts\apply-db-password.sql | docker compose exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -U $POSTGRES_USER -d $POSTGRES_DB'
```

4. Start the app:

```powershell
docker compose up -d
```

## Add your first company board

1. Open **Companies**.
2. Paste the company's careers URL, then click **Add & sync**. Supported forms:
   - Greenhouse: `https://boards.greenhouse.io/<token>`, `https://job-boards.greenhouse.io/<token>`, `…/embed/job_board?for=<token>`, or `greenhouse:<token>`
   - Lever: `https://jobs.lever.co/<site>` or `lever:<site>`
   - Ashby: `https://jobs.ashbyhq.com/<name>` or `ashby:<name>`. Uppercase and lowercase names are treated as the same board.
   - EU-hosted boards (`job-boards.eu.greenhouse.io`, `jobs.eu.lever.co`) are detected automatically. Greenhouse serves EU boards from its standard API address; Lever has a separate EU address.
   - Or pick a provider and type only the board identifier.
3. The board is fetched right away. The table shows its open-job count, the last successful check and the latest error. A wrong identifier shows `Board not found (HTTP 404)`.

To find a company's board, open a job on its careers site. If the URL or the "Apply" link goes to `greenhouse.io`, `lever.co` or `jobs.ashbyhq.com`, the segment after the domain is the token.

If a company isn't on Greenhouse, Lever or Ashby, use **Jobs → + Add job by URL** to paste the official posting URL and its details.

## How it works

| Area | Behaviour |
| --- | --- |
| Polling | Syncs all enabled boards at startup and every 10 min (change this in **Settings**). **Sync now** runs a sync immediately. Polling runs in the backend, so it continues with the dashboard closed, as long as Docker is running and the laptop is awake and online. Syncs never overlap. Each request has a timeout (`REQUEST_TIMEOUT_MS`). |
| Feeds | Greenhouse: `GET boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true` (one unpaginated list, with `meta.total`). Lever: `GET api.lever.co/v0/postings/{site}?mode=json&skip=…&limit=100`, read page by page. Lever gives no total, so each page starts on the last job of the previous page. If that job isn't there, the list changed while it was being read, and it counts as incomplete. Ashby: `GET api.ashbyhq.com/posting-api/job-board/{name}` (one list, with no total). Jobs it marks as unlisted aren't added. All three are public and need no auth. |
| Storage | Jobs are upserted by (provider, board, job ID). The source's publication date (Greenhouse `first_published`, Lever `createdAt`, Ashby `publishedAt`) is stored separately from this app's `first_seen_at`, which is never overwritten. |
| Failures | A failed or timed-out board keeps all its jobs, records the error, and the other boards still sync. A job is marked closed only when it is missing from a successfully fetched feed that is complete: for Greenhouse, the listed count must equal `meta.total` when it is provided; for Lever, the pages must line up; for Ashby, every listed job must have its own ID; and nothing can be malformed. Ashby gives no total, so a list that looks valid but was cut short can't be detected. An empty feed closes jobs only if the next successful check is also empty. If any page fails, none of that board's results are saved. The latest error stays visible after a board recovers, with the time it was resolved. A closed job that reappears is reopened. |
| Status | Your application status (New, Shortlisted, Ready, Applied, Interview, Rejected, Skipped), notes and applied date are stored apart from the job. Sync never touches them. Each status change is saved in one transaction with its history and submission record. |
| "Just discovered" | Jobs that appear on a board after its first import (last 72 h). The first import of a board is not flagged, so adding a big company doesn't flood the panel. A blue dot marks jobs you haven't opened. |
| Matching | Deterministic score from 0 to 100: role ≤30, seniority/experience ≤15, location ≤25, skills ≤30, domain bonus ≤5. Node.js, Express, REST, SQL and microservices carry the most weight. Personal-project skills count at half weight and are labelled as such. Hard caps apply to deal-breakers: location outside India, off-target roles, roles too senior. Each job shows short reasons, plus ⚑ flags for things to review (unclear location, remote with no stated country, unclear or multiple experience requirements). |
| Location classes | Preferred city, Remote · India, India · other city, Remote · country unclear, Remote · other country, Outside India, Unclear. Edit preferred cities and remote preferences in **Profile**. Only the cities listed there are preferred, including their other names (such as Bengaluru/Bangalore). Saving re-scores every job. |

## Applying

Open a job and work through the detail panel:

1. Set the status: **Shortlisted** / **Ready** / **Skipped**…, and add notes.
2. **Prepare**: the panel recommends the backend or full-stack résumé. It also shows your details and relevant saved answers, each with a **Copy** button. Blank values, such as expected CTC or notice period, stay blank for you to fill in.
3. Tick "I reviewed…" and click **Approve application**. Once the approval is saved, click **Open official application form**.
4. Submit the form yourself. Back in the panel, tick "I submitted…", optionally add a confirmation reference, and click **Mark as applied**. **Applied** can only be set through this step.

Submission is structured as a provider interface (`backend/src/submission/providers.ts`). Only the manual provider exists today. A future provider for a platform that officially supports candidate-side submission would plug in there, and the per-job approval and confirmation rules would still apply.

## To-do list

Add tasks on the **To-do** tab, with optional notes, a due date and a linked job. You can also add them in a job's panel, where they are linked to that job automatically. Open tasks are grouped as Overdue, Today, Upcoming and No due date, using your computer's date. Completed tasks move to **Done** and can be reopened. The app doesn't send reminders.

Removing a company keeps any of its jobs that have tasks, including completed ones. If a linked job is deleted some other way, the task stays and only its link is removed.

## Inbox (Gmail, optional)

The **Inbox** tab shows job emails from one or more Google accounts, together or one at a time. You can link a conversation to a job, which also shows it in that job's panel, and turn an email into a task that links back to it. Each account shows one Gmail label (`Jobs` unless you choose another). You can search one account or all of them, except spam and deleted email. The combined list only goes back as far as every account has loaded, so it has no gaps. **Show more** goes back further. Email never changes a job's status.

- **Read-only by default:** the app asks only for `gmail.readonly` unless you [turn on replies](#replies-optional) for an account. Even with replies on, it can't delete or change existing email, or mark it as read. Google's read permission covers **each whole mailbox**. Showing only one label per account is a choice made by the app, not a limit set by Google.
- **What's stored for each account:** its Google connection and email address (encrypted with AES-256-GCM), a fingerprint (hash) of the address, its label name, whether replies are on, and the IDs of conversations you link to jobs or tasks. Each attempt to send a reply also saves its ID, conversation, result and times, but not its recipient, subject or text. Email content isn't stored or logged, but text you save in a task is. A new task starts with the email's subject as its title.
- **How email is shown:** as plain text, so images and tracking pixels don't load. Links aren't clickable: the address each one opens is added in brackets after its text. Attachments are listed by name only; open them in Gmail. Senders can still fake names and type misleading addresses.
- **Separate accounts:** access tokens, email, job links and tasks always belong to one account. If an account has a problem, the others keep working. **Open in Gmail** includes the account's address in its link to Google, so Gmail can open the right account.

Select **Manage accounts** to add, reconnect or disconnect an account, or change its label. Adding a saved account again renews its connection instead of creating a duplicate.

### Try it with made-up email

You don't need a Google account for this. The demo uses a fake Google sign-in and the temporary database, and never uses your real data. Replies are never really sent. Everything resets each time it starts. Run these in the project folder:

```powershell
docker compose -f docker-compose.test.yml up -d --wait
```

```powershell
npm --prefix backend install; npm --prefix frontend install; npm --prefix frontend run build
```

```powershell
npm --prefix backend run demo:gmail
```

Open **http://127.0.0.1:8082** (not `localhost`), create any throwaway password and open **Inbox**. There are two made-up accounts to connect. For the second one, choose the **Applications** label under **Manage accounts**. To see what happens when it's unclear whether a reply was sent, include the words `drop connection` in one. Press Ctrl+C to stop the demo, then run `docker compose -f docker-compose.test.yml down`.

### Connect Gmail

You need **one** Google project for all your accounts. Google's menus can change. These steps follow its documentation as of December 2026.

> **Don't use Personal mode for several accounts.** Only the account that creates a Personal mode project can connect, and its mode can't be changed later. Use **External** instead.

A personal Google account is the simplest choice for owning the project. For a work or school account, an administrator may block access, or be able to see or control the account.

**1. Create the Google project**

1. Create a new project in the [Google Cloud console](https://console.cloud.google.com/projectcreate), and keep it selected for the steps below.
2. Open the [Gmail API page](https://console.cloud.google.com/apis/library/gmail.googleapis.com) and select **Enable**.
3. Open [Google Auth Platform](https://console.cloud.google.com/auth/overview) and set it up. Choose **External** as the audience.
4. Under **Data Access**, add only the `https://www.googleapis.com/auth/gmail.readonly` scope.

**2. Choose Testing or production**

The **Audience** page shows the app's publishing status. It starts in **Testing**:

| | Testing | In production |
| --- | --- | --- |
| Who can connect | Only accounts you add under **Test users** | Any Google account, unless its settings or administrator block it |
| How long connections last | **7 days**, then each account must be reconnected | No 7-day limit |
| Warning | Google may show one | Expect an "unverified app" warning |

Start in **Testing** and add **every** Gmail address you want to connect as a test user. When everything works, you can select **Publish app** to avoid reconnecting every 7 days. After publishing, **reconnect every account**, because connections made during Testing may still end after 7 days.

Google says apps with fewer than 100 users can continue without verification. However, it treats Gmail read access as a *restricted* permission and can change its rules, so production access isn't guaranteed. Publishing the Google project doesn't put this app online: it still runs only on your laptop. Continue past a warning only if it's for your own project and you started connecting from this app.

**3. Create the client**

On the [Clients page](https://console.cloud.google.com/auth/clients), create a **Web application** client. Add this exact **authorized redirect URI**, with no slash at the end:

```text
http://localhost:8080/oauth/callback
```

If you changed `APP_PORT`, use that port instead. The Inbox tab shows the exact URL until the Google settings are added.

Google shows the full client secret **only once**, so go straight to step 4. Don't save it anywhere else or paste it into a chat.

**4. Add the settings**

Open `.env` in a text editor and fill in `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. All your accounts use the same two values. If your `.env` doesn't have the three Gmail settings, copy those lines from `.env.example` first. Don't replace the whole file. If `GMAIL_TOKEN_KEY` is blank, this fills it in without changing an existing key:

```powershell
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); $p = -join ($b | ForEach-Object { $_.ToString('x2') }); $f = "$PWD\.env"; [IO.File]::WriteAllText($f, ([IO.File]::ReadAllText($f) -replace '(?m)^GMAIL_TOKEN_KEY=(?=\r?$)', "GMAIL_TOKEN_KEY=$p"))
```

Restart the app to use the new settings:

```powershell
docker compose up -d
```

**5. Connect each account**

1. In **each** Gmail account, create a label called `Jobs` and add it to your job emails. A Gmail filter can add it automatically. You can choose a different label for each account later.
2. Open **http://localhost:8080** (not `127.0.0.1`), go to **Inbox** and select **Connect a Google account**.
3. Choose the account on Google's page. Before allowing access, check that Google asks only to **view** your email.
4. To add another account, select **Manage accounts**, then **Add a Google account**.

If Google says an account doesn't have access, make sure it's listed under **Test users**. For a work or school account, its administrator may need to allow the app.

### Replies (optional)

Each account is read-only until you turn on replies for it.

1. In the Google project, open [Data Access](https://console.cloud.google.com/auth/scopes), add `https://www.googleapis.com/auth/gmail.send`, then save. Keep `gmail.readonly`.
2. In the app, go to **Inbox** → **Manage accounts** and select **Turn on replies** for the account.
3. Choose **the same account** on Google's page, because the permission goes to whichever account you choose there. Google should ask to **view** and **send** email. Allow both.

Google's permission lets the app send **any** email from that account. The app itself allows only replies that you've reviewed:

- **Who it goes to:** one person, either the sender or their Reply-To address. You'll see a warning if those are different, or if it looks like a no-reply address. The app can't reply to everyone, add attachments or include the earlier messages. Replies come from the account's main address, even if the email was sent to another of its addresses. If an email's reply address or message details are missing or unusual, reply in Gmail instead.
- **Review first:** the server builds the email, shows you the sender, recipient, subject and text, then sends exactly that. Each review works once, for 10 minutes. If a new message arrives, you'll need to review the reply again. Drafts aren't saved.
- **No automatic retries if it might have been sent:** Google's documentation doesn't mention any protection against sending an email twice. If the result is unclear, for example because the connection dropped, the app blocks more replies in that conversation, even after a restart. Select **Check Gmail** to look for the reply. If the app can't find it, look in **Sent** yourself, then tell the app what you found. To mark it as not sent, wait at least 2 minutes after sending. The app then checks Gmail once more. This block only applies to the app, so don't send the reply again from Gmail either until you've checked.
- **How it's found:** each reply has a random `X-Reply-ID` header, which the recipient can see in the email's full details. It contains no personal information. Google's documentation doesn't promise to keep this header, but Gmail kept it in the one real reply checked (December 2026). If Gmail ever removes it, **Check Gmail** won't find the reply. **Check Gmail** hasn't been tested with a real unclear result.

**Turn off replies** renews the connection as read-only, so choose the same account again. Google may still list the old permission. To remove it completely, disconnect the account and add it again. Reconnecting an account keeps replies on only if Google allows them again. Choosing a saved account after selecting **Add a Google account** makes it read-only.

### Disconnecting and reconnecting

**Disconnect** deletes one account's saved connection and asks Google to remove the app's access to it. Other accounts aren't affected. If Google doesn't confirm that, the app tells you to sign in to that account and remove it at [myaccount.google.com/connections](https://myaccount.google.com/connections). Your tasks and job links are kept, and links to email work again if you reconnect the same account.

You'll need to reconnect an account if you change its Google password, remove the app's access or don't use its connection for six months. If the Google project is in Testing, you'll also need to do this every 7 days. If you lose or change `GMAIL_TOKEN_KEY`, reconnect every account.

## Your data

- Profile, answers, jobs, statuses and to-do tasks are stored in the local Postgres volume.
- Résumé files are stored in `./data/resumes/`.
- `data/profile.seed.json` seeds your profile and answers **on first start only**. Edit it in the dashboard afterwards. `data/profile.seed.example.json` shows the format.
- **Never commit `.env`, your profile or your résumés.** Git ignores `.env`, common document and key files, and everything in `data/` except `.gitkeep` and the example profile. Don't use `git add -f` to add ignored files. Before you commit, use `git status` to check what will be included.
- If you ever push a secret, **replace it straight away**. Deleting it from GitHub isn't enough.
- For requests that change data, the server logs the method, path, status and time taken. It never logs request bodies.

## Development and tests

Tests and local development use a separate temporary database, never your real one. It uses port 5434 and is deleted when it stops. While it's running, any program on this laptop can connect to it, so don't put real data in it.

```powershell
docker compose -f docker-compose.test.yml up -d --wait
```

```powershell
cd backend; npm install; npm test
```

Stop it when you're done:

```powershell
docker compose -f docker-compose.test.yml down
```

The tests use fixture feeds in `backend/test/fixtures` and three throwaway databases (`jobsearch_test`, `jobsearch_auth_test` and `jobsearch_gmail_test`) on that temporary server. The upgrade tests create other databases and remove them afterwards. They make no network calls and submit nothing. They cover URL parsing, feed normalisation, scoring, no duplicates on repeated sync, status and first-seen preserved across resync, failed or timed-out fetches preserving data, complete, incomplete and empty feeds, Lever paging, Ashby feeds, error history, overlapping-sync protection, the approve → confirm → Applied rule, rollback when a save fails partway, the to-do list, login and sessions, request checks, keeping request bodies out of the logs, and Gmail. The Gmail tests use a fake Google and made-up email. They cover sign-in, encryption, expired access, keeping several accounts separate, hostile email, links, tasks and replies (reviewing, sending only once, unclear results and unsafe addresses or headers). There are no automated frontend tests.

**Automatic tests:** [GitHub Actions](.github/workflows/tests.yml) is set up to check types, run the backend tests, and build the frontend and Docker image. It runs for each push to `main` and each pull request, although GitHub may ask for approval before running one from a new contributor. It uses no secrets. Don't add any, because pull requests can contain code from anyone.

Hot-reload dev loop: start the temporary database and stop the app container (`docker compose stop app`), because both use port 8080. Then run `npm run dev` in `backend/` (API on :8080, with its files in `data/dev`), then `npm run dev` in `frontend/` (UI on http://127.0.0.1:5173, proxying `/api`).

Layout: `backend/src/providers` (feeds and URL parsing), `sync.ts` (upsert, scheduler), `matching.ts` (scoring), `routes/` (REST API), `migrations/` (SQL migrations, applied automatically at startup); `frontend/src` (dashboard).

## Limitations

- Only Greenhouse, Lever and Ashby boards are polled. Other sites (Workday, LinkedIn…) need **Add job by URL**.
- Scoring is keyword-based. It can misread unusual titles or locations, which is why reasons and flags are shown.
- Lever's `createdAt` is the posting's creation time, used as the publication date. Greenhouse lists don't always include `first_published`.
- Page checks catch most changes made while a Lever list is being read, but can't detect every combination of changes. A job closed by mistake reopens when it next appears in the feed.
- Ashby gives no total. If it returns a valid-looking list with jobs missing, the app could close those jobs by mistake. They reopen when they next appear in the feed. Ashby's documentation also doesn't mention the job ID the app uses, although the real feeds checked include it. Jobs without an ID are skipped, and none of that board's jobs are closed in that check.
- Large Lever boards need several requests, so a slow connection is more likely to fail a check. Existing jobs are kept, and the app tries again at the next sync.
- Polling stops while the laptop sleeps. The next sync after waking catches up.

## Licence

This project uses the [MIT licence](LICENSE). You can use, change and share it if you keep the copyright and licence notice. It comes without a warranty.
