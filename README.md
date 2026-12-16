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
