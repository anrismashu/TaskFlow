# TaskFlow — Real-Time Collaborative Kanban Board

A full-stack TypeScript Kanban MVP with cookie-based JWT auth, board roles (`OWNER`, `EDITOR`, `VIEWER`), drag-and-drop cards, Socket.IO real-time sync, optimistic UI with rollback, conflict-safe card ordering, activity logs, Vitest + Supertest authorization tests, and GitHub Actions CI.

## Prerequisites

- **Node.js 20+** (Node 22 recommended)
- **pnpm** (`corepack enable` activates `pnpm@9.15.0` automatically)
- **PostgreSQL** via either:
  - **Docker Desktop** (uses the included `docker-compose.yml`), **or**
  - **Neon PostgreSQL** (paste your Neon connection string into `apps/api/.env`)

## Quick Start (VS Code / PowerShell)

1. Unzip `taskflow.zip` and open the `taskflow` folder in VS Code (`File -> Open Folder...`).
2. Open the integrated terminal (`Ctrl + \``).
3. Enable pnpm and install dependencies:
   ```powershell
   corepack enable
   pnpm install
   ```
4. Start PostgreSQL:
   - **Option A (Docker):**
     ```powershell
     docker compose up -d
     ```
   - **Option B (Neon / existing Postgres):**
     Edit `apps/api/.env` and replace `DATABASE_URL` with your PostgreSQL URL (keep `?sslmode=require` for Neon).
5. Generate the Prisma client and apply the initial database schema:
   ```powershell
   pnpm db:generate
   pnpm db:migrate -- --name init
   ```
6. Start both the API (`http://localhost:4000`) and Web app (`http://localhost:5173`):
   ```powershell
   pnpm dev
   ```
7. Open **http://localhost:5173** in your browser.

> **Note:** Pre-configured development `.env` files are included in `apps/api/.env` and `apps/web/.env` so you can run locally immediately. They are listed in `.gitignore` and will not be committed to Git. Replace `JWT_SECRET` before deploying to production.

## Useful Commands

| Command | Description |
| --- | --- |
| `pnpm dev` | Run Express + Socket.IO API and Vite React app together |
| `pnpm db:generate` | Regenerate Prisma Client after schema changes |
| `pnpm db:migrate -- --name <name>` | Create and apply a Prisma migration |
| `pnpm db:push` | Push schema directly without creating a migration |
| `pnpm lint` | Type-check both `api` and `web` (`tsc --noEmit`) |
| `pnpm test` | Run Supertest + Vitest board authorization tests (uses `DATABASE_URL`) |
| `pnpm build` | Build production bundles for both apps |

## 2-Window Real-Time Demo Script

1. Open `http://localhost:5173` in a normal browser window (**User A**) and an Incognito/second profile window (**User B**).
2. Sign up both accounts.
3. In User A's window, create a board and click **Share**, entering User B's email as `EDITOR`.
4. Open the board in both windows and drag a card across columns — watch it move instantly in the other window with a new Activity entry.
5. Re-share User B as `VIEWER` (using the **Share** button as Owner) and refresh User B's view to verify read-only enforcement on both UI and server/socket layers.
# TaskFlow — Real-Time Collaborative Kanban Board

A full-stack TypeScript collaborative Kanban application built with **React, Express, Socket.IO, Prisma, and PostgreSQL**. Designed to demonstrate production-grade real-time synchronization, conflict-safe card ordering, optimistic UI with rollback, and dual-layer role-based access control.

## Key Engineering Highlights

- **Real-Time Sync & Live Presence (Socket.IO):** Card creates, moves, edits, deletions, comments, role changes, and online board viewers sync instantaneously across connected clients, with automatic room re-join and full state reconciliation on reconnect.
- **Conflict-Safe Ordering:** Card moves execute inside PostgreSQL `SERIALIZABLE` transactions with automatic retry (`P2034`), fractional position indexing (with on-demand rebalancing), and monotonic per-card `version` numbers so stale broadcasts never overwrite newer state.
- **Optimistic UI with Rollback:** Dragging a card updates the board immediately on the client and automatically rolls back + refetches authoritative server state if the API rejects the move.
- **Dual-Layer RBAC (`OWNER`, `EDITOR`, `VIEWER`):** Board membership and roles are enforced independently on both REST endpoints and Socket.IO event handlers—UI controls are strictly convenience.
- **Clean Validation & Testing:** Strict Zod input validation, consistent structured JSON error responses, cursor-paginated activity logs, Vitest + Supertest integration tests, and GitHub Actions CI with a PostgreSQL service container.

## Tech Stack

| Layer | Technologies |
| --- | --- |
| **Frontend** | React 18, TypeScript, Vite, `@dnd-kit/core`, `socket.io-client` |
| **Backend** | Node.js, Express, TypeScript, Socket.IO, Zod, JWT (`httpOnly` cookies), bcryptjs |
| **Database** | PostgreSQL, Prisma ORM |
| **Testing & CI** | Vitest, Supertest, GitHub Actions |

## Quick Start (Local Development)

### Prerequisites
- Node.js 20+ (Node 22 recommended)
- `pnpm` (`npm install -g pnpm@9.15.0`)
- PostgreSQL (local PostgreSQL, Docker, or Neon)

### Setup & Run
```powershell
# 1. Install workspace dependencies
pnpm install

# 2. Configure apps/api/.env and apps/web/.env (see .env.example files)

# 3. Generate Prisma Client and apply migrations
pnpm db:generate
pnpm db:migrate

# 4. Run API (http://localhost:4000) and Web (http://localhost:5173)
pnpm dev
