import "dotenv/config";

import bcrypt from "bcryptjs";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BoardRole, PrismaClient } from "@prisma/client";
import { createApp } from "../src";

const db = new PrismaClient();
const app = createApp();

describe("board authorization", () => {
  let boardId = "";
  let viewerCookie = "";

  beforeAll(async () => {
    await db.activity.deleteMany();
    await db.comment.deleteMany();
    await db.card.deleteMany();
    await db.boardColumn.deleteMany();
    await db.boardMember.deleteMany();
    await db.board.deleteMany();
    await db.user.deleteMany();

    const owner = await db.user.create({
      data: {
        email: "owner@example.com",
        displayName: "Owner",
        passwordHash: await bcrypt.hash("password123", 10)
      }
    });

    const viewer = await db.user.create({
      data: {
        email: "viewer@example.com",
        displayName: "Viewer",
        passwordHash: await bcrypt.hash("password123", 10)
      }
    });

    const board = await db.board.create({
      data: {
        title: "Private board",
        ownerId: owner.id,
        members: {
          create: [
            { userId: owner.id, role: BoardRole.OWNER },
            { userId: viewer.id, role: BoardRole.VIEWER }
          ]
        },
        columns: {
          create: { name: "To do", position: 1000 }
        }
      },
      include: { columns: true }
    });

    boardId = board.id;

    const login = await request(app).post("/api/auth/login").send({
      email: "viewer@example.com",
      password: "password123"
    });

    viewerCookie = login.headers["set-cookie"][0];
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("allows a viewer to read a board", async () => {
    const response = await request(app)
      .get(`/api/boards/${boardId}`)
      .set("Cookie", viewerCookie);

    expect(response.status).toBe(200);
    expect(response.body.board.title).toBe("Private board");
  });

  it("blocks a viewer from creating cards", async () => {
    const board = await db.board.findUniqueOrThrow({
      where: { id: boardId },
      include: { columns: true }
    });

    const response = await request(app)
      .post(`/api/boards/${boardId}/columns/${board.columns[0].id}/cards`)
      .set("Cookie", viewerCookie)
      .send({ title: "Unauthorized card" });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("INSUFFICIENT_ROLE");
  });
});
