# EvalHub (Assessment Helper)

EvalHub is a web application for the UT Dallas Computer Science department. It replaces the
spreadsheet-and-email process the Assessment Committee uses to schedule faculty peer
observations. It decides which professors are due, collects sign-ups and suggests up to five
eligible observers. The observee and observer agree on a date, the observer completes the
observation form in the app, and both sign it.

- **Repository:** https://github.com/zainkarim/evalhub
- **Live app:** https://evalhub-team08.vercel.app (sign in with a test account from section 5)
- **Live API:** https://evalhub-api.onrender.com/api (health check: `/api/health`). On the free
  tier the API sleeps when idle, so the first request after a pause can take 30–60 seconds.
- **Team:** Senior Design Team 08. Faculty advisor: Prof. Priya Narayanasami
- **Personas:** Assessment Committee (AC) member, Faculty (observee and observer, one login),
  Administrator, and two view-only reviewers (Department Head, Annual Review Committee)

---

## 1. Architecture

```
Browser ──► Frontend (React + Vite, static files)  ──HTTPS/JSON──►  Backend API (Node.js + Express)  ──►  PostgreSQL 16
            hosted on Vercel                                        hosted on Render                       hosted on Neon
```

| Layer | Technology | Location |
|---|---|---|
| Frontend | React 19, Vite 8, Tailwind CSS 4, React Router 7 | `frontend/` |
| Backend | Node.js, Express 5, zod validation, JWT auth, bcrypt password hashing | `backend/` |
| Database | PostgreSQL 16, versioned SQL migrations | `backend/db/` |
| Hosting | Vercel (frontend), Render (API), Neon (Postgres). All free tiers that don't expire | `render.yaml`, `frontend/vercel.json` |

Everything is free and open source. No paid services are required.

The frontend can also run without the backend. With no `VITE_API_URL` set, it uses an
in-browser mock API (`frontend/src/lib/mockServer.js`) that stores its data in the browser's
localStorage. This is useful for UI work, but a real deployment uses the backend.

## 2. Prerequisites

### Hardware and operating system
Any machine that can run Node.js and Docker: 4 GB RAM and 2 GB of free disk space are enough.
Development works on macOS, Windows (PowerShell or WSL) and Linux. For hosting, the free tiers
of Render, Neon and Vercel are sufficient.

### Software

| Software | Version | Needed for |
|---|---|---|
| Node.js (includes npm) | **22.12 or newer** (or 20.19+). Vite 8 needs 20.19+/22.12+; the backend needs 20.6+ for `--env-file` | backend and frontend |
| Docker Desktop (or Docker Engine + Compose) | any recent version | local PostgreSQL 16 (`backend/docker-compose.yml`) |
| PostgreSQL | 16 | only if you don't use Docker: any Postgres 16 server works |
| Git | any | cloning the repository |
| A modern browser | Chrome, Edge, Firefox or Safari | using the app |

### Frameworks, libraries and dependencies
`npm install` / `npm ci` installs all of these from `package-lock.json`.

**Backend (`backend/package.json`)**
- `express` 5: HTTP server and routing
- `pg` 8: PostgreSQL client
- `jsonwebtoken` 9: login tokens (JWT)
- `bcryptjs` 2: password hashing (pure JavaScript, no native build)
- `zod` 3: request validation
- `helmet` 8: security headers
- `cors` 2: cross-origin access from the frontend
- `express-rate-limit` 7: login rate limiting
- Tests use the built-in `node:test` runner (no extra packages)

**Frontend (`frontend/package.json`)**
- `react` / `react-dom` 19, `react-router-dom` 7
- `vite` 8 and `@vitejs/plugin-react` 6 (dev server and build)
- `tailwindcss` 4 and `@tailwindcss/vite` (styling)
- `lucide-react` (icons), `motion` (animation)
- `@fontsource-variable/inter` and `@fontsource-variable/space-grotesk` (self-hosted fonts)
- `oxlint` (linting, dev only)

## 3. Fresh local installation (step by step)

```bash
# 1. Get the code
git clone https://github.com/zainkarim/evalhub.git
cd evalhub

# 2. Start PostgreSQL 16 in Docker (user/password/db = evalhub/evalhub/evalhub, port 5432)
cd backend
docker compose up -d

# 3. Configure the backend
cp .env.example .env
#    Open .env and set JWT_SECRET to a random string of at least 32 characters:
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"

# 4. Install, create the tables, load the demo data, start the API
npm install
npm run migrate        # applies db/migrations/*.sql in order; safe to re-run
npm run seed           # demo professors, courses, sections and logins (refuses when NODE_ENV=production)
npm run dev            # API on http://localhost:3000  (check: http://localhost:3000/api/health)

# 5. In a second terminal: configure and start the frontend
cd ../frontend
cp .env.example .env.local      # sets VITE_API_URL=http://localhost:3000/api
npm install
npm run dev                     # app on http://localhost:5173
```

Open http://localhost:5173 and sign in with one of the test accounts in section 5. In
development builds the login page also has a **Developer quick login** panel.

**Reset the data to a clean state:**
`docker compose down -v && docker compose up -d && npm run migrate && npm run seed` (run in `backend/`).

### Optional: import real UTD course data
`npm run import:coursebook` (in `backend/`) imports real in-person CS lecture sections for
Fall 2025, Spring 2026 and Fall 2026 from the Nebula Labs API (the API behind UTD Coursebook).
It needs `NEBULA_API_KEY` in `backend/.env`. You can request a free key from Nebula Labs; the
team's key is never committed. The importer never downloads professor records. Every
instructor becomes a stable fictional name (for example "Maria Chen", `prof-<hash>@example.edu`).
Add `-- --dry-run` to fetch without writing. The demo works without this step.

## 4. Deploying (Neon + Render + Vercel)

The live deployment uses three free services. Do these steps in order, because each one needs
a URL from the step before it.

### 4.1 Database: Neon
1. Create a free project at https://neon.tech. PostgreSQL 16 or newer works; the live deployment runs on Neon's default, 18.
2. Copy the **pooled connection string**. It looks like
   `postgresql://USER:PASSWORD@ep-xxxx-pooler.REGION.aws.neon.tech/neondb?sslmode=require`.
3. Load the schema and demo data **from your own machine**, using the local `backend/.env` from
   section 3 (it sets `NODE_ENV=development`, which the seed script requires). Shell variables
   override `.env`:
   ```bash
   cd backend
   DATABASE_URL='<neon connection string>' DATABASE_SSL=true npm run migrate
   DATABASE_URL='<neon connection string>' DATABASE_SSL=true npm run seed
   ```
   To use a different password for the demo logins, add `SEED_PASSWORD='...'` to the seed command.

### 4.2 Backend API: Render
1. Sign in at https://render.com with GitHub and choose **New → Blueprint**. Select this
   repository. Render reads `render.yaml` and creates the `evalhub-api` web service on the free plan.
2. When prompted, fill in the two secret values:
   - `DATABASE_URL`: the Neon connection string from 4.1
   - `CORS_ORIGIN`: the frontend URL from 4.3 (for example `https://evalhub.vercel.app`; you can
     enter a placeholder first and update it after step 4.3)
3. Render builds with `npm ci` and starts with `node src/db/migrate.js && node src/server.js`.
   Migrations run on every start, which is safe because applied files are skipped.
   `JWT_SECRET` is generated automatically.
4. Check `https://<your-service>.onrender.com/api/health`. It should return `{"status":"ok"}`.

(Without the Blueprint: create a **Web Service** with root directory `backend`, build command
`npm ci`, start command `node src/db/migrate.js && node src/server.js`, and set the
environment variables in section 6.)

### 4.3 Frontend: Vercel
1. At https://vercel.com choose **Add New → Project** and import the repository.
2. Set **Root Directory** to `frontend`. Vercel detects Vite: the build command is
   `npm run build` and the output directory is `dist`.
3. Add the environment variable `VITE_API_URL = https://<your-service>.onrender.com/api`.
   It is read at **build** time, so redeploy after you change it.
4. Deploy. `frontend/vercel.json` sends every route to `index.html`, so refreshing on a page
   such as `/cycle` works.
5. Put the Vercel URL in Render's `CORS_ORIGIN` (step 4.2) and let Render redeploy.

## 5. Test accounts

All accounts use the password **`ChangeMe-Dev-123!`** (or the `SEED_PASSWORD` used when
seeding). All names are fictional.

| Email | Persona | Use it to |
|---|---|---|
| `ac@example.edu` | Assessment Committee member (David Okafor) | set the cycle's dates, review sign-ups, Start Observer Selection, handle alerts, edit criteria, view the KPI dashboard and Professors report |
| `faculty@example.edu` | Faculty / observee (Sofia Alvarez) | sign up for CS 1337, pick one observer and offer dates, sign off |
| `professor.a@example.edu`, `professor.d@example.edu` … `professor.j@example.edu` | Faculty / observer (Maria Chen, James Whitfield, …) | sign in as whichever professor the observee sent the request to: confirm a date, fill in and sign the observation form. Each seeded professor has a login at their own email |
| `admin@example.edu` | Administrator | register faculty accounts and link them to professor records |
| `depthead@example.edu` | Department Head (view-only) | read completed observation records |
| `review@example.edu` | Annual Review Committee (view-only) | read completed observation records |

## 6. Environment variables

### Backend (`backend/.env` locally; the Render dashboard in production)

| Variable | Required | Example / default | Meaning |
|---|---|---|---|
| `NODE_ENV` | no | `development` / `production` | `production` blocks `npm run seed` |
| `PORT` | no | `3000` | Port the API listens on (Render sets this automatically) |
| `DATABASE_URL` | **yes** | `postgres://evalhub:evalhub@localhost:5432/evalhub` | PostgreSQL connection string |
| `DATABASE_SSL` | no | `false` locally, `true` for Neon | Use TLS for the database connection |
| `JWT_SECRET` | **yes** | 32+ random characters | Signs login tokens. The server refuses to start if it is shorter |
| `JWT_EXPIRES_IN` | no | `8h` | How long a login lasts |
| `CORS_ORIGIN` | no | `http://localhost:5173` | Frontend origin(s) allowed to call the API, comma-separated |
| `TRUST_PROXY` | no | `false` locally, `true` on Render | Lets rate limiting see real client IPs behind a proxy |
| `SEED_PASSWORD` | no | `ChangeMe-Dev-123!` | Password given to the demo accounts by `npm run seed` |
| `NEBULA_API_KEY` | only for the import | — | Nebula Labs API key for `npm run import:coursebook` |
| `NEBULA_SUBJECTS`, `NEBULA_TERMS` | no | `CS`, `25F,26S,26F` | Import scope |
| `TEST_DATABASE_URL` | no | `<DATABASE_URL>_test` | Database for integration tests; its name must end in `_test` |

### Frontend (`frontend/.env.local` locally; Vercel project settings in production)

| Variable | Example | Meaning |
|---|---|---|
| `VITE_API_URL` | `http://localhost:3000/api` | Backend base URL. **Leave unset** to run on the in-browser mock API |
| `VITE_USE_MOCKS` | `false` | `true` forces the mock API even when `VITE_API_URL` is set |

Application settings stored in the database (`app_settings` table, seeded): candidate list size
(5) and the observer lookback window (2 years). The observer cap is 3 observations per cycle.

## 7. Tests

```bash
cd backend
npm test                    # unit tests (no database needed)
npm run test:integration    # API tests against a real Postgres; needs the Docker DB running.
                            # Creates and wipes a separate evalhub_test database; dev data is untouched.
cd ../frontend
npm run lint
npm run check:mock          # the full observation workflow against the mock API
npm run check:due           # the "who is due" rules
npm run check:requests
```

## 8. Known deployment considerations

- **Demo data is tied to Fall 2026 (Aug 17 – Dec 11, 2026).** Sending an observation request
  needs at least 4 future class meetings, so near or after the end of the term that step has
  too few dates and the request can't be sent. Every other step works on any date.
  - **Live site:** uses the real date. To demo sign-off without scheduling first, the live
    database has an observation that has already taken place (CS 3354.001, Dec 7, 2026), with
    every criterion answered and no signatures yet. Sign in as the observer,
    `professor.g@example.edu` (Elena Petrova), then as the observee, `ac@example.edu` (David
    Okafor). A completed, signed example is CS 4485.001 (`professor.d@` / `professor.f@`).
  - **Local mock mode** (frontend with no `VITE_API_URL`): you can set the computer's date back
    (for example to Monday, Nov 2, 2026), click **Reset demo data** on the login page, and run
    the whole workflow. Turn automatic time back on afterwards. `npm run check:mock` pins its
    clock the same way.
  - **Do not change the clock for the live site.** Browsers reject HTTPS certificates when the
    computer's date is before they were issued, so the site stops loading, and the server keeps
    the real date anyway. The same applies to pushing to GitHub.
  - **Long-term fix:** seed a later term with its own sections, or import the next semester
    with `npm run import:coursebook`.
- **Render free tier sleeps** after about 15 minutes without traffic. The first request after
  that can take 30–60 seconds while the service starts. Open `/api/health` before a demo to wake it.
- **`VITE_API_URL` is read when the frontend is built.** Redeploy on Vercel after changing it.
- **CORS:** if the browser shows "Can't reach the server", check that `CORS_ORIGIN` on Render
  exactly matches the Vercel URL (scheme included, no trailing slash).
- **Seeding is refused in production** on purpose (`NODE_ENV=production`). Seed the Neon database
  from your own machine, as in 4.1.
- **Notifications are in-app only.** Email delivery is not implemented.
- **Authentication is local accounts with JWT.** UTD single sign-on was not required. JWTs stay
  valid until they expire (8 h), even if the account is deactivated.
- **The demo password is public** (it is in this README), and all data is fictional demo data. Use a
  different `SEED_PASSWORD` for anything other than a demo.

## 9. Repository layout

```
backend/
  db/migrations/   numbered SQL migrations (never edit an applied one; add a new file)
  db/seeds/        demo data
  db/queries/      observer-matching SQL
  src/routes/      REST endpoints (auth, teachers, terms, courses, sections, assessments,
                   time-options, observations, criteria, surveys, notifications)
  src/lib/         matching, scheduling, availability and notification helpers
  integration/     API tests against a real database
  docs/            api-contract.md, schema.md (ERD)
frontend/
  src/pages/       one file per screen
  src/components/  shared UI
  src/lib/         API client, in-browser mock API, workflow and due-date rules
docs/              requirements.md (source of truth for the rules), architecture diagram
render.yaml        Render Blueprint for the API
```

More detail: `backend/README.md`, `frontend/README.md`, `docs/requirements.md`.
