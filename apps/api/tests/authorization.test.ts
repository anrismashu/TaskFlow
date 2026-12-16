import "dotenv/config";

import bcrypt from "bcryptjs";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BoardRole, PrismaClient } from "@prisma/client";
import { createApp } from "../src";

const db = new PrismaClient();
const app = createApp();

describe("board authorization & card workflows", () => {
  let boardId = "";
  let todoColId = "";
  let doneColId = "";
  let viewerCookie = "";
  let editorCookie = "";
  let outsiderCookie = "";

  beforeAll(async () => {
    await db.activity.deleteMany();
    await db.comment.deleteMany();
    await db.card.deleteMany();
    await db.boardColumn.deleteMany();
    await db.boardMember.deleteMany();
    await db.board.deleteMany();
    await db.user.deleteMany();

    const hash = await bcrypt.hash("password123", 10);

    const owner = await db.user.create({
      data: { email: "owner@example.com", displayName: "Owner", passwordHash: hash }
    });

    const editor = await db.user.create({
      data: { email: "editor@example.com", displayName: "Editor", passwordHash: hash }
    });

    const viewer = await db.user.create({
      data: { email: "viewer@example.com", displayName: "Viewer", passwordHash: hash }
    });

    await db.user.create({
      data: { email: "outsider@example.com", displayName: "Outsider", passwordHash: hash }
    });

    const board = await db.board.create({
      data: {
        title: "Private board",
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
            { name: "Done", position: 2000 }
          ]
        }
      },
      include: { columns: { orderBy: { position: "asc" } } }
    });

    boardId = board.id;
    todoColId = board.columns[0].id;
    doneColId = board.columns[1].id;

    const [viewerLogin, editorLogin, outsiderLogin] = await Promise.all([
      request(app).post("/api/auth/login").send({ email: "viewer@example.com", password: "password123" }),
      request(app).post("/api/auth/login").send({ email: "editor@example.com", password: "password123" }),
      request(app).post("/api/auth/login").send({ email: "outsider@example.com", password: "password123" })
    ]);

    viewerCookie = viewerLogin.headers["set-cookie"][0];
    editorCookie = editorLogin.headers["set-cookie"][0];
    outsiderCookie = outsiderLogin.headers["set-cookie"][0];
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("blocks a non-member from reading a private board", async () => {
    const response = await request(app)
      .get(`/api/boards/${boardId}`)
      .set("Cookie", outsiderCookie);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("BOARD_ACCESS_DENIED");
  });

  it("allows a viewer to read a board", async () => {
    const response = await request(app)
      .get(`/api/boards/${boardId}`)
      .set("Cookie", viewerCookie);

    expect(response.status).toBe(200);
    expect(response.body.board.title).toBe("Private board");
  });

  it("blocks a viewer from creating cards", async () => {
    const response = await request(app)
      .post(`/api/boards/${boardId}/columns/${todoColId}/cards`)
      .set("Cookie", viewerCookie)
      .send({ title: "Unauthorized card" });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("INSUFFICIENT_ROLE");
  });

  it("allows an editor to create, update, move, and delete a card while blocking viewer mutations", async () => {
    const created = await request(app)
      .post(`/api/boards/${boardId}/columns/${todoColId}/cards`)
      .set("Cookie", editorCookie)
      .send({ title: "Ship RBAC tests", priority: "HIGH", dueDate: "2027-01-15" });

    expect(created.status).toBe(201);
    const cardId = created.body.card.id as string;
    expect(created.body.card.priority).toBe("HIGH");
    expect(created.body.card.version).toBe(0);

    const viewerMove = await request(app)
      .post(`/api/boards/${boardId}/cards/${cardId}/move`)
      .set("Cookie", viewerCookie)
      .send({ columnId: doneColId });

    expect(viewerMove.status).toBe(403);
    expect(viewerMove.body.error.code).toBe("INSUFFICIENT_ROLE");

    const editorMove = await request(app)
      .post(`/api/boards/${boardId}/cards/${cardId}/move`)
      .set("Cookie", editorCookie)
      .send({ columnId: doneColId });

    expect(editorMove.status).toBe(200);
    expect(editorMove.body.card.columnId).toBe(doneColId);
    expect(editorMove.body.card.version).toBe(1);

    const viewerDelete = await request(app)
      .delete(`/api/boards/${boardId}/cards/${cardId}`)
      .set("Cookie", viewerCookie);

    expect(viewerDelete.status).toBe(403);

    const editorDelete = await request(app)
      .delete(`/api/boards/${boardId}/cards/${cardId}`)
      .set("Cookie", editorCookie);

    expect(editorDelete.status).toBe(200);
    expect(editorDelete.body.cardId).toBe(cardId);
  });

  it("seeds and signs in via the 1-click demo endpoint", async () => {
    const demo = await request(app).post("/api/auth/demo").send({ role: "owner" });

    expect(demo.status).toBe(200);
    expect(demo.body.user.email).toBe("owner@taskflow.demo");

    const cookie = demo.headers["set-cookie"][0];
    const boards = await request(app).get("/api/boards").set("Cookie", cookie);

    expect(boards.status).toBe(200);
    expect(boards.body.boards.some((b: { title: string }) => b.title === "Product Launch Sprint")).toBe(
      true
    );
  });
});