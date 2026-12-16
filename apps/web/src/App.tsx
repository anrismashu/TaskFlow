import {
  DndContext,
  DragEndEvent,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors
} from "@dnd-kit/core";
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { api, socket } from "./api";

type Role = "OWNER" | "EDITOR" | "VIEWER";

type User = {
  id: string;
  email: string;
  displayName: string;
};

type Comment = {
  id: string;
  body: string;
  createdAt: string;
  user: User;
};

type Card = {
  id: string;
  boardId: string;
  columnId: string;
  title: string;
  description?: string | null;
  position: number;
  version: number;
  comments: Comment[];
};

type Column = {
  id: string;
  name: string;
  position: number;
  cards: Card[];
};

type Activity = {
  id: string;
  message: string;
  createdAt: string;
  actor: User;
};

type BoardSummary = {
  id: string;
  title: string;
  role: Role;
};

type Board = {
  id: string;
  title: string;
  members: { role: Role; user: User }[];
  columns: Column[];
  activity: Activity[];
};

function applyCard(board: Board, incoming: Card, force = false): Board {
  let existing: Card | undefined;

  for (const column of board.columns) {
    const found = column.cards.find((card) => card.id === incoming.id);
    if (found) existing = found;
  }

  if (!force && existing && existing.version >= incoming.version) return board;

  return {
    ...board,
    columns: board.columns.map((column) => {
      const withoutCard = column.cards.filter((card) => card.id !== incoming.id);

      if (column.id !== incoming.columnId) {
        return { ...column, cards: withoutCard };
      }

      return {
        ...column,
        cards: [...withoutCard, incoming].sort((a, b) => a.position - b.position)
      };
    })
  };
}

function CardTile({
  card,
  disabled,
  onClick
}: {
  card: Card;
  disabled: boolean;
  onClick: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: card.id,
    disabled,
    data: { card }
  });

  return (
    <button
      ref={setNodeRef}
      className="card"
      style={{
        opacity: isDragging ? 0.45 : 1,
        transform: transform
          ? `translate3d(${transform.x}px, ${transform.y}px, 0)`
          : undefined
      }}
      onClick={onClick}
      {...attributes}
      {...listeners}
    >
      <span>{card.title}</span>
      {card.comments.length > 0 && <small>{card.comments.length} comments</small>}
    </button>
  );
}

function ColumnView({
  column,
  disabled,
  onAdd,
  onOpenCard
}: {
  column: Column;
  disabled: boolean;
  onAdd: () => void;
  onOpenCard: (card: Card) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: column.id,
    data: { type: "column" }
  });

  return (
    <section ref={setNodeRef} className={`column ${isOver ? "column-over" : ""}`}>
      <div className="column-heading">
        <h3>{column.name}</h3>
        <span>{column.cards.length}</span>
      </div>

      <div className="card-list">
        {column.cards.map((card) => (
          <CardTile
            key={card.id}
            card={card}
            disabled={disabled}
            onClick={() => onOpenCard(card)}
          />
        ))}
      </div>

      {!disabled && (
        <button className="text-button" onClick={onAdd}>
          + Add card
        </button>
      )}
    </section>
  );
}

function AuthScreen({ onSignedIn }: { onSignedIn: (user: User) => void }) {
  const [mode, setMode] = useState<"login" | "signup">("signup");
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");

    const form = new FormData(event.currentTarget);
    const payload = {
      email: String(form.get("email")),
      password: String(form.get("password")),
      ...(mode === "signup" ? { displayName: String(form.get("displayName")) } : {})
    };

    try {
      const result = await api<{ user: User }>(`/api/auth/${mode}`, {
        method: "POST",
        body: JSON.stringify(payload)
      });

      onSignedIn(result.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to continue.");
    }
  }

  return (
    <main className="auth-page">
      <form className="auth-card" onSubmit={submit}>
        <p className="eyebrow">REAL-TIME KANBAN</p>
        <h1>TaskFlow</h1>
        <p>{mode === "signup" ? "Create your workspace account." : "Welcome back."}</p>

        {mode === "signup" && (
          <input name="displayName" placeholder="Your name" minLength={2} required />
        )}

        <input name="email" type="email" placeholder="you@example.com" required />
        <input name="password" type="password" placeholder="Password (8+ characters)" minLength={8} required />

        {error && <p className="error">{error}</p>}

        <button className="primary-button">
          {mode === "signup" ? "Create account" : "Log in"}
        </button>

        <button
          type="button"
          className="text-button"
          onClick={() => setMode(mode === "signup" ? "login" : "signup")}
        >
          {mode === "signup" ? "Already have an account? Log in" : "Need an account? Sign up"}
        </button>
      </form>
    </main>
  );
}

function CardPanel({
  card,
  editable,
  onClose,
  onSave,
  onComment
}: {
  card: Card;
  editable: boolean;
  onClose: () => void;
  onSave: (title: string, description: string) => Promise<void>;
  onComment: (body: string) => Promise<void>;
}) {
  const [title, setTitle] = useState(card.title);
  const [description, setDescription] = useState(card.description ?? "");
  const [comment, setComment] = useState("");

  useEffect(() => {
    setTitle(card.title);
    setDescription(card.description ?? "");
  }, [card.id, card.title, card.description]);

  return (
    <aside className="card-panel">
      <div className="panel-header">
        <h2>Card</h2>
        <button className="text-button" onClick={onClose}>Close</button>
      </div>

      <input value={title} disabled={!editable} onChange={(e) => setTitle(e.target.value)} />
      <textarea
        value={description}
        disabled={!editable}
        placeholder="Add a description"
        onChange={(e) => setDescription(e.target.value)}
      />

      {editable && (
        <button className="primary-button" onClick={() => void onSave(title, description)}>
          Save changes
        </button>
      )}

      <h3>Comments</h3>

      <div className="comments">
        {card.comments.map((item) => (
          <article key={item.id} className="comment">
            <strong>{item.user.displayName}</strong>
            <p>{item.body}</p>
          </article>
        ))}
      </div>

      {editable && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!comment.trim()) return;
            void onComment(comment).then(() => setComment(""));
          }}
        >
          <textarea
            value={comment}
            placeholder="Write a comment"
            onChange={(e) => setComment(e.target.value)}
          />
          <button className="primary-button">Comment</button>
        </form>
      )}
    </aside>
  );
}

export default function App() {
  const [me, setMe] = useState<User | null>(null);
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [activeBoardId, setActiveBoardId] = useState("");
  const [board, setBoard] = useState<Board | null>(null);
  const [selectedCardId, setSelectedCardId] = useState("");
  const [error, setError] = useState("");

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 }
    })
  );

  const loadBoards = useCallback(async () => {
    const result = await api<{ boards: BoardSummary[] }>("/api/boards");
    setBoards(result.boards);
    setActiveBoardId((current) => current || result.boards[0]?.id || "");
  }, []);

  const loadBoard = useCallback(async (boardId: string) => {
    if (!boardId) return;
    const result = await api<{ board: Board }>(`/api/boards/${boardId}`);
    setBoard(result.board);
  }, []);

  useEffect(() => {
    api<{ user: User }>("/api/auth/me")
      .then(({ user }) => {
        setMe(user);
        return loadBoards();
      })
      .catch(() => setMe(null));
  }, [loadBoards]);

  useEffect(() => {
    if (!activeBoardId) {
      setBoard(null);
      return;
    }
    void loadBoard(activeBoardId);
  }, [activeBoardId, loadBoard]);

  useEffect(() => {
    if (!activeBoardId) return;

    const join = () => {
      socket.emit("board:join", { boardId: activeBoardId }, (reply: { ok: boolean }) => {
        if (reply.ok) void loadBoard(activeBoardId);
      });
    };

    const receiveCard = ({ card, activity }: { card: Card; activity: Activity }) => {
      setBoard((current) => {
        if (!current) return current;
        const updated = applyCard(current, card);
        const activityExists = updated.activity.some((item) => item.id === activity.id);
        return {
          ...updated,
          activity: activityExists ? updated.activity : [activity, ...updated.activity]
        };
      });
    };

    const receiveComment = () => void loadBoard(activeBoardId);

    socket.on("connect", join);
    socket.on("card:created", receiveCard);
    socket.on("card:moved", receiveCard);
    socket.on("card:updated", receiveCard);
    socket.on("comment:created", receiveComment);

    if (!socket.connected) socket.connect();
    else join();

    return () => {
      socket.emit("board:leave", { boardId: activeBoardId });
      socket.off("connect", join);
      socket.off("card:created", receiveCard);
      socket.off("card:moved", receiveCard);
      socket.off("card:updated", receiveCard);
      socket.off("comment:created", receiveComment);
    };
  }, [activeBoardId, loadBoard]);

  const currentRole = useMemo(
    () => board?.members.find((member) => member.user.id === me?.id)?.role,
    [board, me]
  );

  const editable = currentRole === "OWNER" || currentRole === "EDITOR";

  const selectedCard = useMemo(
    () =>
      board?.columns
        .flatMap((column) => column.cards)
        .find((card) => card.id === selectedCardId),
    [board, selectedCardId]
  );

  async function createBoard() {
    const title = window.prompt("Board name?");
    if (!title?.trim()) return;

    const result = await api<{ board: BoardSummary }>("/api/boards", {
      method: "POST",
      body: JSON.stringify({ title })
    });

    await loadBoards();
    setActiveBoardId(result.board.id);
  }

  async function createCard(columnId: string) {
    const title = window.prompt("Card title?");
    if (!title?.trim() || !activeBoardId) return;

    await api(`/api/boards/${activeBoardId}/columns/${columnId}/cards`, {
      method: "POST",
      body: JSON.stringify({ title })
    });
  }

  async function handleDragEnd(event: DragEndEvent) {
    if (!editable || !board || !activeBoardId || !event.over) return;

    const card = event.active.data.current?.card as Card | undefined;
    const targetColumnId = String(event.over.id);

    if (!card || !board.columns.some((column) => column.id === targetColumnId)) return;

    const targetColumn = board.columns.find((column) => column.id === targetColumnId)!;
    const previousBoard = board;
    const otherCards = targetColumn.cards.filter((item) => item.id !== card.id);
    const afterId = otherCards.at(-1)?.id;

    const optimisticCard: Card = {
      ...card,
      columnId: targetColumnId,
      position: (otherCards.at(-1)?.position ?? 0) + 1000
    };

    // Optimistic move: display instantly before the server responds.
    setBoard((current) => (current ? applyCard(current, optimisticCard, true) : current));

    try {
      await api(`/api/boards/${activeBoardId}/cards/${card.id}/move`, {
        method: "POST",
        body: JSON.stringify({ columnId: targetColumnId, afterId })
      });
    } catch (err) {
      // Server rejected it: roll back and fetch authoritative state.
      setBoard(previousBoard);
      setError(err instanceof Error ? err.message : "Move failed.");
      void loadBoard(activeBoardId);
    }
  }

  async function saveCard(title: string, description: string) {
    if (!selectedCard || !activeBoardId) return;

    await api(`/api/boards/${activeBoardId}/cards/${selectedCard.id}`, {
      method: "PATCH",
      body: JSON.stringify({ title, description })
    });
  }

  async function addComment(body: string) {
    if (!selectedCard || !activeBoardId) return;

    await api(`/api/boards/${activeBoardId}/cards/${selectedCard.id}/comments`, {
      method: "POST",
      body: JSON.stringify({ body })
    });
  }

  async function addMember() {
    if (!activeBoardId || currentRole !== "OWNER") return;

    const email = window.prompt("Member email?");
    if (!email) return;

    const role = window.prompt("Role: EDITOR or VIEWER", "EDITOR");
    if (role !== "EDITOR" && role !== "VIEWER") return;

    try {
      await api(`/api/boards/${activeBoardId}/members`, {
        method: "POST",
        body: JSON.stringify({ email, role })
      });
      await loadBoard(activeBoardId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to add member.");
    }
  }

  async function logout() {
    await api("/api/auth/logout", { method: "POST" });
    socket.disconnect();
    setMe(null);
    setBoard(null);
    setBoards([]);
    setActiveBoardId("");
    setSelectedCardId("");
  }

  if (!me) {
    return (
      <AuthScreen
        onSignedIn={(user) => {
          setMe(user);
          void loadBoards();
        }}
      />
    );
  }

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <div>
          <p className="eyebrow">TASKFLOW</p>
          <h2>{me.displayName}</h2>
        </div>

        <button className="primary-button" onClick={() => void createBoard()}>
          + New board
        </button>

        <nav>
          {boards.map((item) => (
            <button
              key={item.id}
              className={`board-link ${item.id === activeBoardId ? "selected" : ""}`}
              onClick={() => setActiveBoardId(item.id)}
            >
              {item.title}
              <small>{item.role.toLowerCase()}</small>
            </button>
          ))}
        </nav>

        <button className="text-button" onClick={() => void logout()}>
          Log out
        </button>
      </aside>

      <section className="workspace">
        {!board ? (
          <div className="empty-state">Create a board to begin.</div>
        ) : (
          <>
            <header className="board-header">
              <div>
                <p className="eyebrow">COLLABORATIVE BOARD</p>
                <h1>{board.title}</h1>
              </div>

              <div className="header-actions">
                <span className={`role role-${currentRole?.toLowerCase()}`}>
                  {currentRole?.toLowerCase()}
                </span>

                {currentRole === "OWNER" && (
                  <button className="secondary-button" onClick={() => void addMember()}>
                    Share
                  </button>
                )}
              </div>
            </header>

            {error && <p className="error">{error}</p>}

            <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
              <div className="board">
                {board.columns.map((column) => (
                  <ColumnView
                    key={column.id}
                    column={column}
                    disabled={!editable}
                    onAdd={() => void createCard(column.id)}
                    onOpenCard={(card) => setSelectedCardId(card.id)}
                  />
                ))}
              </div>
            </DndContext>

            <section className="activity">
              <h2>Activity</h2>
              {board.activity.slice(0, 8).map((item) => (
                <p key={item.id}>
                  <strong>{item.actor.displayName}</strong> {item.message}
                </p>
              ))}
            </section>
          </>
        )}
      </section>

      {selectedCard && (
        <CardPanel
          card={selectedCard}
          editable={editable}
          onClose={() => setSelectedCardId("")}
          onSave={saveCard}
          onComment={addComment}
        />
      )}
    </main>
  );
}
