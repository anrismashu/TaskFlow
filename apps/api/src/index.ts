import "dotenv/config";

import bcrypt from "bcryptjs";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, {
  NextFunction,
  Request,
  RequestHandler,
  Response
} from "express";
import { createServer } from "node:http";
import jwt from "jsonwebtoken";
import { parse as parseCookie } from "cookie";
import { BoardRole, CardPriority, Prisma, PrismaClient } from "@prisma/client";
import { Server } from "socket.io";
import { ZodError, z } from "zod";

const db = new PrismaClient();

const env = z
  .object({
    DATABASE_URL: z.string().min(1),
    JWT_SECRET: z.string().min(32),
    CLIENT_ORIGIN: z.string().url().default("http://localhost:5173"),
    PORT: z.coerce.number().default(4000),
    NODE_ENV: z.enum(["development", "test", "production"]).default("development")
  })
  .parse(process.env);

const TOKEN_COOKIE = "taskflow_token";
const EDIT_ROLES: BoardRole[] = [BoardRole.OWNER, BoardRole.EDITOR];

type PublicUser = {
  id: string;
  email: string;
  displayName: string;
};

declare global {
  namespace Express {
    interface Request {
      user?: { id: string };
    }
  }
}

class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown
  ) {
    super(message);
  }
}

const asyncRoute =
  (handler: RequestHandler): RequestHandler =>
  (req, res, next) =>
    Promise.resolve(handler(req, res, next)).catch(next);

function errorBody(error: unknown) {
  if (error instanceof AppError) {
    return {
      status: error.status,
      body: {
        error: {
          code: error.code,
          message: error.message,
          details: error.details
        }
      }
    };
  }

  if (error instanceof ZodError) {
    return {
      status: 400,
      body: {
        error: {
          code: "VALIDATION_ERROR",
          message: "The request contains invalid data.",
          details: error.flatten()
        }
      }
    };
  }

  return {
    status: 500,
    body: {
      error: {
        code: "INTERNAL_ERROR",
        message: "Something went wrong."
      }
    }
  };
}

function errorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
) {
  if (!(error instanceof AppError) && !(error instanceof ZodError)) {
    console.error(error);
  }

  const { status, body } = errorBody(error);
  res.status(status).json(body);
}

function authCookieOptions() {
  const isProd = env.NODE_ENV === "production";
  return {
    httpOnly: true,
    sameSite: (isProd ? "none" : "lax") as "none" | "lax",
    secure: isProd,
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: "/"
  };
}

function signToken(userId: string) {
  return jwt.sign({ sub: userId }, env.JWT_SECRET, { expiresIn: "7d" });
}

function readUserId(token?: string) {
  if (!token) return null;

  try {
    const payload = jwt.verify(token, env.JWT_SECRET) as jwt.JwtPayload;
    return typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
}

const requireAuth: RequestHandler = (req, _res, next) => {
  const userId = readUserId(req.cookies?.[TOKEN_COOKIE]);

  if (!userId) {
    return next(new AppError(401, "UNAUTHENTICATED", "Please sign in first."));
  }

  req.user = { id: userId };
  next();
};

async function requireBoardMember(boardId: string, userId: string) {
  const membership = await db.boardMember.findUnique({
    where: { boardId_userId: { boardId, userId } }
  });

  if (!membership) {
    throw new AppError(403, "BOARD_ACCESS_DENIED", "You cannot access this board.");
  }

  return membership;
}

function requireRole(role: BoardRole, permitted: BoardRole[]) {
  if (!permitted.includes(role)) {
    throw new AppError(
      403,
      "INSUFFICIENT_ROLE",
      "Your board role does not allow that action."
    );
  }
}

const userSelect = {
  id: true,
  email: true,
  displayName: true
} as const;

const cardInclude = {
  assignee: { select: userSelect },
  comments: {
    orderBy: { createdAt: "asc" as const },
    include: { user: { select: userSelect } }
  }
};

const boardInclude = {
  members: {
    orderBy: { joinedAt: "asc" as const },
    include: { user: { select: userSelect } }
  },
  columns: {
    orderBy: { position: "asc" as const },
    include: {
      cards: {
        orderBy: { position: "asc" as const },
        include: cardInclude
      }
    }
  },
  activity: {
    take: 40,
    orderBy: { createdAt: "desc" as const },
    include: { actor: { select: userSelect } }
  }
};

const dueDateSchema = z
  .union([
    z.string().datetime(),
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    z.literal(""),
    z.null()
  ])
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined;
    if (value === null || value === "") return null;
    return value.length === 10 ? new Date(`${value}T12:00:00.000Z`) : new Date(value);
  });

function room(boardId: string) {
  return `board:${boardId}`;
}

function publish(
  req: Request,
  boardId: string,
  event: string,
  payload: unknown
) {
  const io = req.app.locals.io as Server | undefined;
  io?.to(room(boardId)).emit(event, payload);
}

async function createActivity(
  tx: Prisma.TransactionClient,
  boardId: string,
  actorId: string,
  type: string,
  message: string
) {
  return tx.activity.create({
    data: { boardId, actorId, type, message },
    include: { actor: { select: userSelect } }
  });
}

async function ensureDemoWorkspace() {
  const demoSpecs = [
    { email: "owner@taskflow.demo", displayName: "Aarav Sharma", role: BoardRole.OWNER },
    { email: "editor@taskflow.demo", displayName: "Maya Patel", role: BoardRole.EDITOR },
    { email: "viewer@taskflow.demo", displayName: "Rohan Verma", role: BoardRole.VIEWER }
  ] as const;

  let cachedHash: string | null = null;
  const usersByRole = new Map<BoardRole, PublicUser>();

  for (const spec of demoSpecs) {
    let user = await db.user.findUnique({
      where: { email: spec.email },
      select: userSelect
    });

    if (!user) {
      cachedHash ??= await bcrypt.hash("demo-password-123", 10);
      user = await db.user.create({
        data: {
          email: spec.email,
          displayName: spec.displayName,
          passwordHash: cachedHash
        },
        select: userSelect
      });
    }

    usersByRole.set(spec.role, user);
  }

  const owner = usersByRole.get(BoardRole.OWNER)!;
  const editor = usersByRole.get(BoardRole.EDITOR)!;
  const viewer = usersByRole.get(BoardRole.VIEWER)!;

  const existingBoard = await db.board.findFirst({
    where: { ownerId: owner.id, title: "Product Launch Sprint" }
  });

  if (!existingBoard) {
    const daysFromNow = (days: number) =>
      new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    const board = await db.board.create({
      data: {
        title: "Product Launch Sprint",
        ownerId: owner.id,
        members: {
          create: [
            { userId: owner.id, role: BoardRole.OWNER },
            { userId: editor.id, role: BoardRole.EDITOR },
            { userId: viewer.id, role: BoardRole.VIEWER }
          ]
        },
        columns: {
          create: [
            { name: "To do", position: 1000 },
            { name: "In progress", position: 2000 },
            { name: "Done", position: 3000 }
          ]
        }
      },
      include: { columns: { orderBy: { position: "asc" } } }
    });

    const [todoCol, inProgressCol, doneCol] = board.columns;

    const card1 = await db.card.create({
      data: {
        boardId: board.id,
        columnId: todoCol.id,
        title: "Add Redis adapter for horizontal WebSocket scaling",
        description:
          "Use @socket.io/redis-adapter so multiple API instances share board rooms and presence state.",
        priority: CardPriority.HIGH,
        dueDate: daysFromNow(2),
        assigneeId: owner.id,
        position: 1000,
        createdById: owner.id
      }
    });

    await db.card.create({
      data: {
        boardId: board.id,
        columnId: todoCol.id,
        title: "Write Playwright E2E test for drag-and-drop rollback",
        description:
          "Simulate a 403 server rejection and assert that the optimistic card move reverts cleanly.",
        priority: CardPriority.MEDIUM,
        dueDate: daysFromNow(5),
        assigneeId: editor.id,
        position: 2000,
        createdById: owner.id
      }
    });

    const card3 = await db.card.create({
      data: {
        boardId: board.id,
        columnId: inProgressCol.id,
        title: "Implement live board presence & reconnect sync",
        description:
          "Track active socket members per board room and reconcile board state on reconnect.",
        priority: CardPriority.HIGH,
        dueDate: daysFromNow(1),
        assigneeId: editor.id,
        position: 1000,
        createdById: editor.id
      }
    });

    await db.card.create({
      data: {
        boardId: board.id,
        columnId: inProgressCol.id,
        title: "Refine mobile responsive card detail drawer",
        description: "Ensure card editing and comments stay smooth on narrow screens.",
        priority: CardPriority.LOW,
        dueDate: daysFromNow(7),
        assigneeId: owner.id,
        position: 2000,
        createdById: owner.id
      }
    });

    await db.card.create({
      data: {
        boardId: board.id,
        columnId: doneCol.id,
        title: "Enforce SERIALIZABLE card move transactions",
        description:
          "Prevent concurrent moves from leaving duplicate positions using fractional indexing + version guards.",
        priority: CardPriority.HIGH,
        dueDate: daysFromNow(-1),
        assigneeId: owner.id,
        position: 1000,
        createdById: owner.id
      }
    });

    await db.comment.createMany({
      data: [
        {
          cardId: card3.id,
          userId: owner.id,
          body: "Tested disconnecting Wi-Fi and rejoining — state reconciled immediately."
        },
        {
          cardId: card1.id,
          userId: editor.id,
          body: "Upstash free tier looks great for the pub/sub channels."
        }
      ]
    });

    await db.activity.createMany({
      data: [
        {
          boardId: board.id,
          actorId: owner.id,
          type: "CARD_MOVED",
          message: 'moved "Enforce SERIALIZABLE card move transactions" to Done'
        },
        {
          boardId: board.id,
          actorId: editor.id,
          type: "CARD_MOVED",
          message: 'moved "Implement live board presence & reconnect sync" to In progress'
        }
      ]
    });
  }

  return { owner, editor, viewer };
}

const moveSchema = z.object({
  boardId: z.string().cuid(),
  cardId: z.string().cuid(),
  columnId: z.string().cuid(),
  beforeId: z.string().cuid().optional(),
  afterId: z.string().cuid().optional()
});

async function retrySerializable<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const retryable =
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2034";

      if (!retryable || attempt === 2) throw error;
    }
  }

  throw new Error("Unreachable");
}

/*
  Conflict rule:
  - server transaction order is authoritative;
  - later committed move wins;
  - each move increments card.version;
  - clients ignore any incoming version older than their local version;
  - SERIALIZABLE transactions prevent two moves producing an inconsistent order.
*/
async function moveCard(input: z.infer<typeof moveSchema>, actorId: string) {
  return retrySerializable(() =>
    db.$transaction(
      async (tx) => {
        const card = await tx.card.findFirst({
          where: { id: input.cardId, boardId: input.boardId }
        });

        if (!card) {
          throw new AppError(404, "CARD_NOT_FOUND", "Card not found.");
        }

        const column = await tx.boardColumn.findFirst({
          where: { id: input.columnId, boardId: input.boardId }
        });

        if (!column) {
          throw new AppError(400, "INVALID_COLUMN", "Column does not belong to board.");
        }

        const cards = await tx.card.findMany({
          where: { boardId: input.boardId, columnId: input.columnId },
          select: { id: true, position: true },
          orderBy: { position: "asc" }
        });

        const targetCards = cards.filter((item) => item.id !== card.id);
        const beforeIndex = input.beforeId
          ? targetCards.findIndex((item) => item.id === input.beforeId)
          : -1;
        const afterIndex = input.afterId
          ? targetCards.findIndex((item) => item.id === input.afterId)
          : -1;

        if (input.beforeId && beforeIndex === -1) {
          throw new AppError(400, "INVALID_PLACEMENT", "Invalid beforeId.");
        }

        if (input.afterId && afterIndex === -1) {
          throw new AppError(400, "INVALID_PLACEMENT", "Invalid afterId.");
        }

        if (beforeIndex !== -1 && afterIndex !== -1 && afterIndex >= beforeIndex) {
          throw new AppError(400, "INVALID_PLACEMENT", "Invalid card order.");
        }

        const insertionIndex =
          beforeIndex !== -1
            ? beforeIndex
            : afterIndex !== -1
              ? afterIndex + 1
              : targetCards.length;

        const left = targetCards[insertionIndex - 1];
        const right = targetCards[insertionIndex];

        let position: number;

        if (!left && !right) position = 1000;
        else if (!left) position = right.position - 1000;
        else if (!right) position = left.position + 1000;
        else position = (left.position + right.position) / 2;

        // Rebalance only when fractional positions become too close.
        if (left && right && Math.abs(right.position - left.position) < 0.001) {
          const rebased = [...targetCards];
          rebased.splice(insertionIndex, 0, { id: card.id, position: 0 });

          await Promise.all(
            rebased
              .filter((item) => item.id !== card.id)
              .map((item, index) =>
                tx.card.update({
                  where: { id: item.id },
                  data: { position: (index + 1) * 1000 }
                })
              )
          );

          position = (insertionIndex + 1) * 1000;
        }

        const moved = await tx.card.update({
          where: { id: card.id },
          data: {
            columnId: input.columnId,
            position,
            version: { increment: 1 }
          },
          include: cardInclude
        });

        const activity = await createActivity(
          tx,
          input.boardId,
          actorId,
          "CARD_MOVED",
          `moved "${moved.title}" to ${column.name}`
        );

        return { card: moved, activity };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
    )
  );
}

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);

  app.use(
    cors({
      origin: env.CLIENT_ORIGIN,
      credentials: true
    })
  );
  app.use(express.json());
  app.use(cookieParser());

  app.get("/health", (_req, res) => res.json({ ok: true }));

  app.post(
    "/api/auth/demo",
    asyncRoute(async (req, res) => {
      const input = z
        .object({
          role: z.enum(["owner", "editor", "viewer"]).default("owner")
        })
        .parse(req.body ?? {});

      const demo = await ensureDemoWorkspace();
      const user = demo[input.role];

      res.cookie(TOKEN_COOKIE, signToken(user.id), authCookieOptions());
      res.json({ user });
    })
  );

  app.post(
    "/api/auth/signup",
    asyncRoute(async (req, res) => {
      const input = z
        .object({
          email: z.string().email().transform((value) => value.toLowerCase()),
          displayName: z.string().trim().min(2).max(60),
          password: z.string().min(8).max(100)
        })
        .parse(req.body);

      const exists = await db.user.findUnique({ where: { email: input.email } });
      if (exists) {
        throw new AppError(409, "EMAIL_IN_USE", "That email is already registered.");
      }

      const user = await db.user.create({
        data: {
          email: input.email,
          displayName: input.displayName,
          passwordHash: await bcrypt.hash(input.password, 12)
        },
        select: userSelect
      });

      res.cookie(TOKEN_COOKIE, signToken(user.id), authCookieOptions());
      res.status(201).json({ user });
    })
  );

  app.post(
    "/api/auth/login",
    asyncRoute(async (req, res) => {
      const input = z
        .object({
          email: z.string().email().transform((value) => value.toLowerCase()),
          password: z.string().min(1)
        })
        .parse(req.body);

      const user = await db.user.findUnique({ where: { email: input.email } });

      if (!user || !(await bcrypt.compare(input.password, user.passwordHash))) {
        throw new AppError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
      }

      res.cookie(TOKEN_COOKIE, signToken(user.id), authCookieOptions());
      res.json({
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName
        }
      });
    })
  );

  app.post("/api/auth/logout", (_req, res) => {
    const { maxAge: _maxAge, ...clearOpts } = authCookieOptions();
    res.clearCookie(TOKEN_COOKIE, clearOpts);
    res.status(204).send();
  });

  app.get(
    "/api/auth/me",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = await db.user.findUnique({
        where: { id: req.user!.id },
        select: userSelect
      });

      if (!user) throw new AppError(401, "UNAUTHENTICATED", "Please sign in.");
      res.json({ user });
    })
  );

  app.get(
    "/api/boards",
    requireAuth,
    asyncRoute(async (req, res) => {
      const memberships = await db.boardMember.findMany({
        where: { userId: req.user!.id },
        include: { board: true },
        orderBy: { board: { updatedAt: "desc" } }
      });

      res.json({
        boards: memberships.map(({ board, role }) => ({ ...board, role }))
      });
    })
  );

  app.post(
    "/api/boards",
    requireAuth,
    asyncRoute(async (req, res) => {
      const input = z
        .object({
          title: z.string().trim().min(2).max(100),
          withStarterCards: z.boolean().optional().default(false)
        })
        .parse(req.body);

      const board = await db.board.create({
        data: {
          title: input.title,
          ownerId: req.user!.id,
          members: {
            create: { userId: req.user!.id, role: BoardRole.OWNER }
          },
          columns: {
            create: [
              { name: "To do", position: 1000 },
              { name: "In progress", position: 2000 },
              { name: "Done", position: 3000 }
            ]
          }
        },
        include: { columns: { orderBy: { position: "asc" } } }
      });

      if (input.withStarterCards && board.columns.length >= 3) {
        const [todo, inProgress, done] = board.columns;
        await db.card.createMany({
          data: [
            {
              boardId: board.id,
              columnId: todo.id,
              title: "Define sprint scope and acceptance criteria",
              priority: CardPriority.HIGH,
              assigneeId: req.user!.id,
              position: 1000,
              createdById: req.user!.id
            },
            {
              boardId: board.id,
              columnId: inProgress.id,
              title: "Invite teammates and assign roles",
              priority: CardPriority.MEDIUM,
              assigneeId: req.user!.id,
              position: 1000,
              createdById: req.user!.id
            },
            {
              boardId: board.id,
              columnId: done.id,
              title: "Workspace created",
              priority: CardPriority.LOW,
              position: 1000,
              createdById: req.user!.id
            }
          ]
        });
      }

      res.status(201).json({ board });
    })
  );

  app.get(
    "/api/boards/:boardId",
    requireAuth,
    asyncRoute(async (req, res) => {
      await requireBoardMember(req.params.boardId, req.user!.id);

      const board = await db.board.findUnique({
        where: { id: req.params.boardId },
        include: boardInclude
      });

      if (!board) throw new AppError(404, "BOARD_NOT_FOUND", "Board not found.");
      res.json({ board });
    })
  );

  app.post(
    "/api/boards/:boardId/members",
    requireAuth,
    asyncRoute(async (req, res) => {
      const membership = await requireBoardMember(req.params.boardId, req.user!.id);
      requireRole(membership.role, [BoardRole.OWNER]);

      const input = z
        .object({
          email: z.string().email().transform((value) => value.toLowerCase()),
          role: z.enum(["EDITOR", "VIEWER"])
        })
        .parse(req.body);

      const board = await db.board.findUnique({
        where: { id: req.params.boardId },
        select: { ownerId: true }
      });

      if (!board) throw new AppError(404, "BOARD_NOT_FOUND", "Board not found.");

      const user = await db.user.findUnique({ where: { email: input.email } });
      if (!user) {
        throw new AppError(
          404,
          "USER_NOT_FOUND",
          "That person must create an account first."
        );
      }

      if (user.id === board.ownerId) {
        throw new AppError(400, "CANNOT_MODIFY_OWNER", "The board owner role cannot be changed.");
      }

      const result = await db.$transaction(async (tx) => {
        const member = await tx.boardMember.upsert({
          where: {
            boardId_userId: { boardId: req.params.boardId, userId: user.id }
          },
          create: {
            boardId: req.params.boardId,
            userId: user.id,
            role: input.role
          },
          update: { role: input.role },
          include: { user: { select: userSelect } }
        });

        const members = await tx.boardMember.findMany({
          where: { boardId: req.params.boardId },
          orderBy: { joinedAt: "asc" },
          include: { user: { select: userSelect } }
        });

        const activity = await createActivity(
          tx,
          req.params.boardId,
          req.user!.id,
          "MEMBER_UPDATED",
          `set ${user.displayName} as ${input.role.toLowerCase()}`
        );

        return { member, members, activity };
      });

      publish(req, req.params.boardId, "board:members-updated", {
        boardId: req.params.boardId,
        members: result.members,
        activity: result.activity
      });
      res.json(result);
    })
  );

  app.delete(
    "/api/boards/:boardId/members/:userId",
    requireAuth,
    asyncRoute(async (req, res) => {
      const membership = await requireBoardMember(req.params.boardId, req.user!.id);
      requireRole(membership.role, [BoardRole.OWNER]);

      const board = await db.board.findUnique({
        where: { id: req.params.boardId },
        select: { ownerId: true }
      });

      if (!board) throw new AppError(404, "BOARD_NOT_FOUND", "Board not found.");
      if (req.params.userId === board.ownerId) {
        throw new AppError(400, "CANNOT_REMOVE_OWNER", "You cannot remove the board owner.");
      }

      const target = await db.boardMember.findUnique({
        where: {
          boardId_userId: { boardId: req.params.boardId, userId: req.params.userId }
        },
        include: { user: { select: userSelect } }
      });

      if (!target) {
        throw new AppError(404, "MEMBER_NOT_FOUND", "Member not found on this board.");
      }

      const result = await db.$transaction(async (tx) => {
        await tx.boardMember.delete({
          where: {
            boardId_userId: { boardId: req.params.boardId, userId: req.params.userId }
          }
        });

        await tx.card.updateMany({
          where: { boardId: req.params.boardId, assigneeId: req.params.userId },
          data: { assigneeId: null }
        });

        const members = await tx.boardMember.findMany({
          where: { boardId: req.params.boardId },
          orderBy: { joinedAt: "asc" },
          include: { user: { select: userSelect } }
        });

        const activity = await createActivity(
          tx,
          req.params.boardId,
          req.user!.id,
          "MEMBER_REMOVED",
          `removed ${target.user.displayName} from the board`
        );

        return { members, activity };
      });

      publish(req, req.params.boardId, "board:members-updated", {
        boardId: req.params.boardId,
        members: result.members,
        activity: result.activity
      });
      res.json(result);
    })
  );

  app.get(
    "/api/boards/:boardId/activity",
    requireAuth,
    asyncRoute(async (req, res) => {
      await requireBoardMember(req.params.boardId, req.user!.id);

      const query = z
        .object({
          cursor: z.string().cuid().optional(),
          limit: z.coerce.number().min(1).max(100).default(30)
        })
        .parse(req.query);

      const rows = await db.activity.findMany({
        where: { boardId: req.params.boardId },
        take: query.limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
        orderBy: { createdAt: "desc" },
        include: { actor: { select: userSelect } }
      });

      const hasMore = rows.length > query.limit;
      const items = hasMore ? rows.slice(0, -1) : rows;

      res.json({
        items,
        nextCursor: hasMore ? items.at(-1)?.id : null
      });
    })
  );

  app.post(
    "/api/boards/:boardId/columns/:columnId/cards",
    requireAuth,
    asyncRoute(async (req, res) => {
      const membership = await requireBoardMember(req.params.boardId, req.user!.id);
      requireRole(membership.role, EDIT_ROLES);

      const input = z
        .object({
          title: z.string().trim().min(1).max(140),
          description: z.string().max(10000).optional(),
          priority: z.nativeEnum(CardPriority).optional().default(CardPriority.MEDIUM),
          dueDate: dueDateSchema,
          assigneeId: z.string().cuid().nullable().optional()
        })
        .parse(req.body);

      const column = await db.boardColumn.findFirst({
        where: { id: req.params.columnId, boardId: req.params.boardId }
      });

      if (!column) throw new AppError(404, "COLUMN_NOT_FOUND", "Column not found.");

      if (input.assigneeId) {
        const assigneeMember = await db.boardMember.findUnique({
          where: {
            boardId_userId: { boardId: req.params.boardId, userId: input.assigneeId }
          }
        });
        if (!assigneeMember) {
          throw new AppError(400, "INVALID_ASSIGNEE", "Assignee must be a member of this board.");
        }
      }

      const last = await db.card.findFirst({
        where: { boardId: req.params.boardId, columnId: column.id },
        orderBy: { position: "desc" }
      });

      const result = await db.$transaction(async (tx) => {
        const card = await tx.card.create({
          data: {
            boardId: req.params.boardId,
            columnId: column.id,
            title: input.title,
            description: input.description,
            priority: input.priority,
            dueDate: input.dueDate ?? null,
            assigneeId: input.assigneeId ?? null,
            position: (last?.position ?? 0) + 1000,
            createdById: req.user!.id
          },
          include: cardInclude
        });

        const activity = await createActivity(
          tx,
          req.params.boardId,
          req.user!.id,
          "CARD_CREATED",
          `created "${card.title}"`
        );

        return { card, activity };
      });

      publish(req, req.params.boardId, "card:created", result);
      publish(req, req.params.boardId, "activity:created", result.activity);
      res.status(201).json(result);
    })
  );

  app.patch(
    "/api/boards/:boardId/cards/:cardId",
    requireAuth,
    asyncRoute(async (req, res) => {
      const membership = await requireBoardMember(req.params.boardId, req.user!.id);
      requireRole(membership.role, EDIT_ROLES);

      const input = z
        .object({
          title: z.string().trim().min(1).max(140).optional(),
          description: z.string().max(10000).nullable().optional(),
          priority: z.nativeEnum(CardPriority).optional(),
          dueDate: dueDateSchema,
          assigneeId: z.string().cuid().nullable().optional()
        })
        .refine(
          (value) =>
            value.title !== undefined ||
            value.description !== undefined ||
            value.priority !== undefined ||
            value.dueDate !== undefined ||
            value.assigneeId !== undefined,
          { message: "Provide at least one field to update." }
        )
        .parse(req.body);

      const existing = await db.card.findFirst({
        where: { id: req.params.cardId, boardId: req.params.boardId }
      });

      if (!existing) throw new AppError(404, "CARD_NOT_FOUND", "Card not found.");

      if (input.assigneeId) {
        const assigneeMember = await db.boardMember.findUnique({
          where: {
            boardId_userId: { boardId: req.params.boardId, userId: input.assigneeId }
          }
        });
        if (!assigneeMember) {
          throw new AppError(400, "INVALID_ASSIGNEE", "Assignee must be a member of this board.");
        }
      }

      const result = await db.$transaction(async (tx) => {
        const card = await tx.card.update({
          where: { id: existing.id },
          data: {
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.priority !== undefined ? { priority: input.priority } : {}),
            ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
            ...(input.assigneeId !== undefined ? { assigneeId: input.assigneeId } : {}),
            version: { increment: 1 }
          },
          include: cardInclude
        });

        const activity = await createActivity(
          tx,
          req.params.boardId,
          req.user!.id,
          "CARD_UPDATED",
          `updated "${card.title}"`
        );

        return { card, activity };
      });

      publish(req, req.params.boardId, "card:updated", result);
      publish(req, req.params.boardId, "activity:created", result.activity);
      res.json(result);
    })
  );

  app.delete(
    "/api/boards/:boardId/cards/:cardId",
    requireAuth,
    asyncRoute(async (req, res) => {
      const membership = await requireBoardMember(req.params.boardId, req.user!.id);
      requireRole(membership.role, EDIT_ROLES);

      const existing = await db.card.findFirst({
        where: { id: req.params.cardId, boardId: req.params.boardId }
      });

      if (!existing) throw new AppError(404, "CARD_NOT_FOUND", "Card not found.");

      const result = await db.$transaction(async (tx) => {
        await tx.card.delete({ where: { id: existing.id } });

        const activity = await createActivity(
          tx,
          req.params.boardId,
          req.user!.id,
          "CARD_DELETED",
          `deleted "${existing.title}"`
        );

        return { cardId: existing.id, activity };
      });

      publish(req, req.params.boardId, "card:deleted", result);
      publish(req, req.params.boardId, "activity:created", result.activity);
      res.json(result);
    })
  );

  app.post(
    "/api/boards/:boardId/cards/:cardId/move",
    requireAuth,
    asyncRoute(async (req, res) => {
      const membership = await requireBoardMember(req.params.boardId, req.user!.id);
      requireRole(membership.role, EDIT_ROLES);

      const result = await moveCard(
        moveSchema.parse({
          ...req.body,
          boardId: req.params.boardId,
          cardId: req.params.cardId
        }),
        req.user!.id
      );

      publish(req, req.params.boardId, "card:moved", result);
      publish(req, req.params.boardId, "activity:created", result.activity);
      res.json(result);
    })
  );

  app.post(
    "/api/boards/:boardId/cards/:cardId/comments",
    requireAuth,
    asyncRoute(async (req, res) => {
      const membership = await requireBoardMember(req.params.boardId, req.user!.id);
      requireRole(membership.role, EDIT_ROLES);

      const input = z.object({ body: z.string().trim().min(1).max(5000) }).parse(req.body);

      const card = await db.card.findFirst({
        where: { id: req.params.cardId, boardId: req.params.boardId }
      });

      if (!card) throw new AppError(404, "CARD_NOT_FOUND", "Card not found.");

      const result = await db.$transaction(async (tx) => {
        const comment = await tx.comment.create({
          data: {
            cardId: card.id,
            userId: req.user!.id,
            body: input.body
          },
          include: { user: { select: userSelect } }
        });

        const activity = await createActivity(
          tx,
          req.params.boardId,
          req.user!.id,
          "COMMENT_CREATED",
          `commented on "${card.title}"`
        );

        return { comment, activity, cardId: card.id };
      });

      publish(req, req.params.boardId, "comment:created", result);
      publish(req, req.params.boardId, "activity:created", result.activity);
      res.status(201).json(result);
    })
  );

  app.use((_req, _res, next) => {
    next(new AppError(404, "NOT_FOUND", "Route not found."));
  });

  app.use(errorHandler);
  return app;
}

function setupSockets(io: Server) {
  const boardPresence = new Map<
    string,
    Map<string, { user: PublicUser; sockets: Set<string> }>
  >();

  function emitPresence(boardId: string) {
    const membersMap = boardPresence.get(boardId);
    const users = membersMap
      ? Array.from(membersMap.values()).map((entry) => entry.user)
      : [];
    io.to(room(boardId)).emit("presence:updated", { boardId, users });
  }

  function addPresence(boardId: string, user: PublicUser, socketId: string) {
    let membersMap = boardPresence.get(boardId);
    if (!membersMap) {
      membersMap = new Map();
      boardPresence.set(boardId, membersMap);
    }

    const existing = membersMap.get(user.id);
    if (existing) {
      existing.sockets.add(socketId);
    } else {
      membersMap.set(user.id, { user, sockets: new Set([socketId]) });
    }

    emitPresence(boardId);
  }

  function removePresence(boardId: string, userId: string, socketId: string) {
    const membersMap = boardPresence.get(boardId);
    if (!membersMap) return;

    const existing = membersMap.get(userId);
    if (!existing) return;

    existing.sockets.delete(socketId);
    if (existing.sockets.size === 0) {
      membersMap.delete(userId);
    }
    if (membersMap.size === 0) {
      boardPresence.delete(boardId);
    }

    emitPresence(boardId);
  }

  io.use(async (socket, next) => {
    try {
      const cookies = parseCookie(socket.handshake.headers.cookie ?? "");
      const userId = readUserId(cookies[TOKEN_COOKIE]);

      if (!userId) return next(new Error("UNAUTHENTICATED"));

      const user = await db.user.findUnique({
        where: { id: userId },
        select: userSelect
      });

      if (!user) return next(new Error("UNAUTHENTICATED"));

      socket.data.userId = user.id;
      socket.data.user = user;
      socket.data.boards = new Set<string>();
      next();
    } catch {
      next(new Error("UNAUTHENTICATED"));
    }
  });

  io.on("connection", (socket) => {
    const user = socket.data.user as PublicUser;
    const joinedBoards = socket.data.boards as Set<string>;

    socket.on("board:join", async (payload, ack = () => undefined) => {
      try {
        const { boardId } = z.object({ boardId: z.string().cuid() }).parse(payload);
        await requireBoardMember(boardId, user.id);
        socket.join(room(boardId));
        joinedBoards.add(boardId);
        addPresence(boardId, user, socket.id);
        ack({ ok: true });
      } catch (error) {
        const mapped = errorBody(error);
        ack({ ok: false, ...mapped.body });
      }
    });

    socket.on("board:leave", (payload) => {
      const parsed = z.object({ boardId: z.string().cuid() }).safeParse(payload);
      if (parsed.success) {
        const { boardId } = parsed.data;
        socket.leave(room(boardId));
        joinedBoards.delete(boardId);
        removePresence(boardId, user.id, socket.id);
      }
    });

    socket.on("card:move", async (payload, ack = () => undefined) => {
      try {
        const input = moveSchema.parse(payload);
        const membership = await requireBoardMember(input.boardId, user.id);
        requireRole(membership.role, EDIT_ROLES);

        const result = await moveCard(input, user.id);

        io.to(room(input.boardId)).emit("card:moved", result);
        io.to(room(input.boardId)).emit("activity:created", result.activity);
        ack({ ok: true, ...result });
      } catch (error) {
        const mapped = errorBody(error);
        ack({ ok: false, ...mapped.body });
      }
    });

    socket.on("disconnect", () => {
      for (const boardId of joinedBoards) {
        removePresence(boardId, user.id, socket.id);
      }
      joinedBoards.clear();
    });
  });
}

export function createTaskFlowServer() {
  const app = createApp();
  const httpServer = createServer(app);

  const io = new Server(httpServer, {
    cors: {
      origin: env.CLIENT_ORIGIN,
      credentials: true
    }
  });

  app.locals.io = io;
  setupSockets(io);

  return httpServer;
}

if (require.main === module) {
  const server = createTaskFlowServer();

  server.listen(env.PORT, () => {
    console.log(`TaskFlow API listening on http://localhost:${env.PORT}`);
  });
}