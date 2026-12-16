import {
  DndContext,
  DragEndEvent,
  DragOverlay,
  DragStartEvent,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors
} from "@dnd-kit/core";
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { api, socket } from "./api";

type Role = "OWNER" | "EDITOR" | "VIEWER";
type Priority = "LOW" | "MEDIUM" | "HIGH";
type ConnectionState = "connected" | "reconnecting" | "offline";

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
  priority: Priority;
  dueDate?: string | null;
  assigneeId?: string | null;
  assignee?: User | null;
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

type BoardMember = {
  role: Role;
  user: User;
};

type Board = {
  id: string;
  title: string;
  members: BoardMember[];
  columns: Column[];
  activity: Activity[];
};

type Toast = {
  id: number;
  tone: "info" | "error" | "success";
  text: string;
};

function initials(name: string) {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

function formatDueDate(iso?: string | null) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const overdue = date < today;
  const label = date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return { label, overdue };
}

function formatTimeAgo(iso: string) {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function toDateInputValue(iso?: string | null) {
  if (!iso) return "";
  return iso.slice(0, 10);
}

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

function removeCardFromBoard(board: Board, cardId: string): Board {
  return {
    ...board,
    columns: board.columns.map((column) => ({
      ...column,
      cards: column.cards.filter((card) => card.id !== cardId)
    }))
  };
}

function prependActivity(board: Board, activity?: Activity): Board {
  if (!activity) return board;
  if (board.activity.some((item) => item.id === activity.id)) return board;
  return {
    ...board,
    activity: [activity, ...board.activity].slice(0, 40)
  };
}

function CardContent({ card }: { card: Card }) {
  const due = formatDueDate(card.dueDate);

  return (
    <>
      <div className="card-top">
        <span className={`priority-pill priority-${card.priority.toLowerCase()}`}>
          {card.priority.toLowerCase()}
        </span>
        {card.assignee && (
          <span className="avatar avatar-sm" title={`Assigned to ${card.assignee.displayName}`}>
            {initials(card.assignee.displayName)}
          </span>
        )}
      </div>

      <p className="card-title">{card.title}</p>

      {(due || card.description || card.comments.length > 0) && (
        <div className="card-meta">
          {due && (
            <span className={`meta-chip ${due.overdue ? "meta-overdue" : ""}`}>
              Due {due.label}
            </span>
          )}
          {card.description && <span className="meta-chip">Notes</span>}
          {card.comments.length > 0 && (
            <span className="meta-chip">
              {card.comments.length} {card.comments.length === 1 ? "comment" : "comments"}
            </span>
          )}
        </div>
      )}
    </>
  );
}

function CardTile({
  card,
  disabled,
  selected,
  onClick
}: {
  card: Card;
  disabled: boolean;
  selected: boolean;
  onClick: () => void;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: card.id,
    disabled,
    data: { card }
  });

  return (
    <button
      ref={setNodeRef}
      type="button"
      className={`card ${selected ? "card-selected" : ""} ${isDragging ? "card-dragging" : ""}`}
      onClick={onClick}
      {...attributes}
      {...listeners}
    >
      <CardContent card={card} />
    </button>
  );
}

function ColumnView({
  column,
  visibleCards,
  disabled,
  selectedCardId,
  onCreateCard,
  onOpenCard
}: {
  column: Column;
  visibleCards: Card[];
  disabled: boolean;
  selectedCardId: string;
  onCreateCard: (columnId: string, title: string, priority: Priority) => Promise<void>;
  onOpenCard: (card: Card) => void;
}) {
  const [composing, setComposing] = useState(false);
  const [title, setTitle] = useState("");
  const [priority, setPriority] = useState<Priority>("MEDIUM");
  const [submitting, setSubmitting] = useState(false);

  const { setNodeRef, isOver } = useDroppable({
    id: column.id,
    data: { type: "column" }
  });

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || submitting) return;
    setSubmitting(true);
    try {
      await onCreateCard(column.id, title.trim(), priority);
      setTitle("");
      setPriority("MEDIUM");
      setComposing(false);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section ref={setNodeRef} className={`column ${isOver ? "column-over" : ""}`}>
      <div className="column-heading">
        <h3>{column.name}</h3>
        <span className="column-count">{visibleCards.length}</span>
      </div>

      <div className="card-list">
        {visibleCards.length === 0 ? (
          <div className="column-empty">
            {column.cards.length === 0 ? "Drop cards here" : "No cards match filters"}
          </div>
        ) : (
          visibleCards.map((card) => (
            <CardTile
              key={card.id}
              card={card}
              disabled={disabled}
              selected={card.id === selectedCardId}
              onClick={() => onOpenCard(card)}
            />
          ))
        )}
      </div>

      {!disabled &&
        (composing ? (
          <form className="inline-composer" onSubmit={(e) => void handleSubmit(e)}>
            <input
              autoFocus
              placeholder="Card title..."
              value={title}
              maxLength={140}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setComposing(false);
                  setTitle("");
                }
              }}
            />
            <div className="composer-row">
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value as Priority)}
                aria-label="Card priority"
              >
                <option value="LOW">Low priority</option>
                <option value="MEDIUM">Medium priority</option>
                <option value="HIGH">High priority</option>
              </select>
              <div className="composer-actions">
                <button
                  type="button"
                  className="ghost-button"
                  onClick={() => {
                    setComposing(false);
                    setTitle("");
                  }}
                >
                  Cancel
                </button>
                <button type="submit" className="primary-button btn-sm" disabled={submitting}>
                  {submitting ? "Adding..." : "Add"}
                </button>
              </div>
            </div>
          </form>
        ) : (
          <button
            type="button"
            className="add-card-trigger"
            onClick={() => setComposing(true)}
          >
            + Add card
          </button>
        ))}
    </section>
  );
}

function AuthScreen({ onSignedIn }: { onSignedIn: (user: User) => void }) {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setBusy(true);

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
    } finally {
      setBusy(false);
    }
  }

  async function demoSignIn(role: "owner" | "editor" | "viewer") {
    setError("");
    setBusy(true);
    try {
      const result = await api<{ user: User }>("/api/auth/demo", {
        method: "POST",
        body: JSON.stringify({ role })
      });
      onSignedIn(result.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to launch demo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <div className="auth-card">
        <p className="eyebrow">REAL-TIME COLLABORATIVE KANBAN</p>
        <h1>TaskFlow</h1>
        <p className="muted">
          Multi-user Kanban with Socket.IO live sync, optimistic drag-and-drop, and server-enforced RBAC.
        </p>

        <div className="demo-box">
          <div className="demo-box-header">
            <strong>1-Click Recruiter Demo</strong>
            <span>Pre-seeded sprint board</span>
          </div>
          <div className="demo-buttons">
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => void demoSignIn("owner")}
            >
              Demo Owner
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => void demoSignIn("editor")}
            >
              Demo Editor
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => void demoSignIn("viewer")}
            >
              Demo Viewer
            </button>
          </div>
          <small className="muted">
            Tip: Open a second Incognito window as Editor to watch live drag-and-drop & presence.
          </small>
        </div>

        <div className="divider">
          <span>or continue with email</span>
        </div>

        <form className="auth-form" onSubmit={submit}>
          {mode === "signup" && (
            <input name="displayName" placeholder="Full name" minLength={2} required />
          )}

          <input name="email" type="email" placeholder="you@example.com" required />
          <input
            name="password"
            type="password"
            placeholder="Password (8+ characters)"
            minLength={8}
            required
          />

          {error && <p className="error">{error}</p>}

          <button className="primary-button" disabled={busy}>
            {mode === "signup" ? "Create account" : "Log in"}
          </button>

          <button
            type="button"
            className="text-button"
            onClick={() => {
              setError("");
              setMode(mode === "signup" ? "login" : "signup");
            }}
          >
            {mode === "signup"
              ? "Already have an account? Log in"
              : "Need a personal account? Sign up"}
          </button>
        </form>
      </div>
    </main>
  );
}

function NewBoardModal({
  onClose,
  onCreate
}: {
  onClose: () => void;
  onCreate: (title: string, withStarterCards: boolean) => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [withStarterCards, setWithStarterCards] = useState(true);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      await onCreate(title.trim(), withStarterCards);
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void submit(e)}
      >
        <div className="panel-header">
          <h2>Create new board</h2>
          <button type="button" className="ghost-button" onClick={onClose}>
            ✕
          </button>
        </div>

        <label className="field">
          <span>Board name</span>
          <input
            autoFocus
            placeholder="e.g. Q1 Engineering Roadmap"
            value={title}
            minLength={2}
            maxLength={100}
            required
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>

        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={withStarterCards}
            onChange={(e) => setWithStarterCards(e.target.checked)}
          />
          <span>Populate with starter sprint tasks</span>
        </label>

        <div className="modal-actions">
          <button type="button" className="ghost-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={busy}>
            {busy ? "Creating..." : "Create board"}
          </button>
        </div>
      </form>
    </div>
  );
}

function ShareModal({
  members,
  isOwner,
  onClose,
  onInvite,
  onChangeRole,
  onRemove
}: {
  members: BoardMember[];
  isOwner: boolean;
  onClose: () => void;
  onInvite: (email: string, role: "EDITOR" | "VIEWER") => Promise<void>;
  onChangeRole: (email: string, role: "EDITOR" | "VIEWER") => Promise<void>;
  onRemove: (userId: string) => Promise<void>;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"EDITOR" | "VIEWER">("EDITOR");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!email.trim() || busy) return;
    setBusy(true);
    try {
      await onInvite(email.trim(), role);
      setEmail("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <div className="panel-header">
          <h2>Board members & permissions</h2>
          <button type="button" className="ghost-button" onClick={onClose}>
            ✕
          </button>
        </div>

        {isOwner && (
          <form className="invite-form" onSubmit={(e) => void submit(e)}>
            <input
              type="email"
              placeholder="Teammate's registered email"
              value={email}
              required
              onChange={(e) => setEmail(e.target.value)}
            />
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as "EDITOR" | "VIEWER")}
            >
              <option value="EDITOR">Editor</option>
              <option value="VIEWER">Viewer</option>
            </select>
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? "Saving..." : "Invite"}
            </button>
          </form>
        )}

        <div className="member-list">
          {members.map((member) => (
            <div key={member.user.id} className="member-row">
              <div className="member-info">
                <span className="avatar">{initials(member.user.displayName)}</span>
                <div>
                  <strong>{member.user.displayName}</strong>
                  <small>{member.user.email}</small>
                </div>
              </div>

              <div className="member-controls">
                {member.role === "OWNER" || !isOwner ? (
                  <span className={`role role-${member.role.toLowerCase()}`}>
                    {member.role.toLowerCase()}
                  </span>
                ) : (
                  <>
                    <select
                      value={member.role}
                      onChange={(e) =>
                        void onChangeRole(
                          member.user.email,
                          e.target.value as "EDITOR" | "VIEWER"
                        )
                      }
                    >
                      <option value="EDITOR">Editor</option>
                      <option value="VIEWER">Viewer</option>
                    </select>
                    <button
                      type="button"
                      className="danger-ghost"
                      onClick={() => void onRemove(member.user.id)}
                    >
                      Remove
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function CardPanel({
  card,
  members,
  editable,
  onClose,
  onSave,
  onDelete,
  onComment
}: {
  card: Card;
  members: BoardMember[];
  editable: boolean;
  onClose: () => void;
  onSave: (patch: {
    title: string;
    description: string;
    priority: Priority;
    dueDate: string | null;
    assigneeId: string | null;
  }) => Promise<void>;
  onDelete: () => Promise<void>;
  onComment: (body: string) => Promise<void>;
}) {
  const [title, setTitle] = useState(card.title);
  const [description, setDescription] = useState(card.description ?? "");
  const [priority, setPriority] = useState<Priority>(card.priority);
  const [dueDate, setDueDate] = useState(toDateInputValue(card.dueDate));
  const [assigneeId, setAssigneeId] = useState(card.assigneeId ?? "");
  const [comment, setComment] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setTitle(card.title);
    setDescription(card.description ?? "");
    setPriority(card.priority);
    setDueDate(toDateInputValue(card.dueDate));
    setAssigneeId(card.assigneeId ?? "");
    setConfirmDelete(false);
  }, [
    card.id,
    card.title,
    card.description,
    card.priority,
    card.dueDate,
    card.assigneeId
  ]);

  async function handleSave() {
    if (!title.trim() || saving) return;
    setSaving(true);
    try {
      await onSave({
        title: title.trim(),
        description,
        priority,
        dueDate: dueDate || null,
        assigneeId: assigneeId || null
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <aside className="card-panel">
      <div className="panel-header">
        <div>
          <p className="eyebrow">CARD DETAILS</p>
          <h2>Version v{card.version}</h2>
        </div>
        <button type="button" className="ghost-button" onClick={onClose}>
          ✕
        </button>
      </div>

      <label className="field">
        <span>Title</span>
        <input
          value={title}
          disabled={!editable}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>

      <div className="field-grid">
        <label className="field">
          <span>Priority</span>
          <select
            value={priority}
            disabled={!editable}
            onChange={(e) => setPriority(e.target.value as Priority)}
          >
            <option value="LOW">Low</option>
            <option value="MEDIUM">Medium</option>
            <option value="HIGH">High</option>
          </select>
        </label>

        <label className="field">
          <span>Due date</span>
          <input
            type="date"
            value={dueDate}
            disabled={!editable}
            onChange={(e) => setDueDate(e.target.value)}
          />
        </label>
      </div>

      <label className="field">
        <span>Assignee</span>
        <select
          value={assigneeId}
          disabled={!editable}
          onChange={(e) => setAssigneeId(e.target.value)}
        >
          <option value="">Unassigned</option>
          {members.map((member) => (
            <option key={member.user.id} value={member.user.id}>
              {member.user.displayName} ({member.role.toLowerCase()})
            </option>
          ))}
        </select>
      </label>

      <label className="field">
        <span>Description</span>
        <textarea
          value={description}
          disabled={!editable}
          placeholder="Add acceptance criteria, links, or notes..."
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>

      {editable && (
        <div className="panel-actions">
          <button
            type="button"
            className="primary-button"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? "Saving..." : "Save changes"}
          </button>

          {confirmDelete ? (
            <button
              type="button"
              className="danger-button"
              onClick={() => void onDelete()}
            >
              Confirm delete
            </button>
          ) : (
            <button
              type="button"
              className="danger-ghost"
              onClick={() => setConfirmDelete(true)}
            >
              Delete
            </button>
          )}
        </div>
      )}

      <div className="comments-section">
        <h3>Comments ({card.comments.length})</h3>

        <div className="comments">
          {card.comments.length === 0 ? (
            <p className="muted">No comments yet.</p>
          ) : (
            card.comments.map((item) => (
              <article key={item.id} className="comment">
                <div className="comment-head">
                  <span className="avatar avatar-xs">{initials(item.user.displayName)}</span>
                  <strong>{item.user.displayName}</strong>
                  <small>{formatTimeAgo(item.createdAt)}</small>
                </div>
                <p>{item.body}</p>
              </article>
            ))
          )}
        </div>

        {editable && (
          <form
            className="comment-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (!comment.trim()) return;
              void onComment(comment.trim()).then(() => setComment(""));
            }}
          >
            <textarea
              value={comment}
              placeholder="Write a comment..."
              onChange={(e) => setComment(e.target.value)}
            />
            <button type="submit" className="secondary-button">
              Post comment
            </button>
          </form>
        )}
      </div>
    </aside>
  );
}

export default function App() {
  const [me, setMe] = useState<User | null>(null);
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [activeBoardId, setActiveBoardId] = useState("");
  const [board, setBoard] = useState<Board | null>(null);
  const [selectedCardId, setSelectedCardId] = useState("");
  const [activeDragCard, setActiveDragCard] = useState<Card | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>("offline");
  const [onlineUsers, setOnlineUsers] = useState<User[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [priorityFilter, setPriorityFilter] = useState<"ALL" | Priority>("ALL");
  const [onlyMine, setOnlyMine] = useState(false);
  const [showNewBoardModal, setShowNewBoardModal] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 }
    })
  );

  const pushToast = useCallback((text: string, tone: Toast["tone"] = "info") => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, tone, text }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((toast) => toast.id !== id));
    }, 3500);
  }, []);

  const loadBoards = useCallback(async () => {
    const result = await api<{ boards: BoardSummary[] }>("/api/boards");
    setBoards(result.boards);
    setActiveBoardId((current) =>
      result.boards.some((b) => b.id === current) ? current : (result.boards[0]?.id ?? "")
    );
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
      setOnlineUsers([]);
      return;
    }
    setSelectedCardId("");
    void loadBoard(activeBoardId);
  }, [activeBoardId, loadBoard]);

  useEffect(() => {
    if (!activeBoardId || !me) return;

    const join = () => {
      setConnectionState("connected");
      socket.emit("board:join", { boardId: activeBoardId }, (reply: { ok: boolean }) => {
        if (reply.ok) void loadBoard(activeBoardId);
      });
    };

    const handleDisconnect = () => setConnectionState("offline");
    const handleReconnectAttempt = () => setConnectionState("reconnecting");

    const receiveCard = ({ card, activity }: { card: Card; activity: Activity }) => {
      setBoard((current) => {
        if (!current || current.id !== activeBoardId) return current;
        return prependActivity(applyCard(current, card), activity);
      });
    };

    const receiveCardDeleted = ({
      cardId,
      activity
    }: {
      cardId: string;
      activity: Activity;
    }) => {
      setSelectedCardId((current) => (current === cardId ? "" : current));
      setBoard((current) => {
        if (!current || current.id !== activeBoardId) return current;
        return prependActivity(removeCardFromBoard(current, cardId), activity);
      });
    };

    const receiveComment = ({
      cardId,
      comment,
      activity
    }: {
      cardId: string;
      comment: Comment;
      activity: Activity;
    }) => {
      setBoard((current) => {
        if (!current || current.id !== activeBoardId) return current;
        const next: Board = {
          ...current,
          columns: current.columns.map((column) => ({
            ...column,
            cards: column.cards.map((card) => {
              if (card.id !== cardId) return card;
              if (card.comments.some((c) => c.id === comment.id)) return card;
              return { ...card, comments: [...card.comments, comment] };
            })
          }))
        };
        return prependActivity(next, activity);
      });
    };

    const receiveMembersUpdated = ({
      boardId,
      members,
      activity
    }: {
      boardId: string;
      members: BoardMember[];
      activity?: Activity;
    }) => {
      if (boardId !== activeBoardId) return;

      const myMembership = members.find((m) => m.user.id === me.id);
      if (!myMembership) {
        pushToast("Your access to this board was removed.", "error");
        setShowShareModal(false);
        void loadBoards();
        return;
      }

      setBoards((prev) =>
        prev.map((item) => (item.id === boardId ? { ...item, role: myMembership.role } : item))
      );

      setBoard((current) => {
        if (!current || current.id !== boardId) return current;
        const prevRole = current.members.find((m) => m.user.id === me.id)?.role;
        if (prevRole && prevRole !== myMembership.role) {
          pushToast(`Your role was updated to ${myMembership.role.toLowerCase()}.`, "info");
        }
        return prependActivity({ ...current, members }, activity);
      });
    };

    const receivePresence = ({ boardId, users }: { boardId: string; users: User[] }) => {
      if (boardId === activeBoardId) setOnlineUsers(users);
    };

    socket.on("connect", join);
    socket.on("disconnect", handleDisconnect);
    socket.io.on("reconnect_attempt", handleReconnectAttempt);
    socket.on("card:created", receiveCard);
    socket.on("card:moved", receiveCard);
    socket.on("card:updated", receiveCard);
    socket.on("card:deleted", receiveCardDeleted);
    socket.on("comment:created", receiveComment);
    socket.on("board:members-updated", receiveMembersUpdated);
    socket.on("presence:updated", receivePresence);

    if (!socket.connected) {
      setConnectionState("reconnecting");
      socket.connect();
    } else {
      join();
    }

    return () => {
      socket.emit("board:leave", { boardId: activeBoardId });
      socket.off("connect", join);
      socket.off("disconnect", handleDisconnect);
      socket.io.off("reconnect_attempt", handleReconnectAttempt);
      socket.off("card:created", receiveCard);
      socket.off("card:moved", receiveCard);
      socket.off("card:updated", receiveCard);
      socket.off("card:deleted", receiveCardDeleted);
      socket.off("comment:created", receiveComment);
      socket.off("board:members-updated", receiveMembersUpdated);
      socket.off("presence:updated", receivePresence);
    };
  }, [activeBoardId, me, loadBoard, loadBoards, pushToast]);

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

  const filteredColumns = useMemo(() => {
    if (!board) return [];
    const q = searchQuery.trim().toLowerCase();

    return board.columns.map((column) => ({
      column,
      cards: column.cards.filter((card) => {
        if (priorityFilter !== "ALL" && card.priority !== priorityFilter) return false;
        if (onlyMine && card.assigneeId !== me?.id) return false;
        if (!q) return true;
        return (
          card.title.toLowerCase().includes(q) ||
          (card.description ?? "").toLowerCase().includes(q) ||
          (card.assignee?.displayName ?? "").toLowerCase().includes(q)
        );
      })
    }));
  }, [board, searchQuery, priorityFilter, onlyMine, me?.id]);

  async function handleCreateBoard(title: string, withStarterCards: boolean) {
    try {
      const result = await api<{ board: BoardSummary }>("/api/boards", {
        method: "POST",
        body: JSON.stringify({ title, withStarterCards })
      });
      await loadBoards();
      setActiveBoardId(result.board.id);
      pushToast(`Created board "${title}"`, "success");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to create board.", "error");
    }
  }

  async function handleCreateCard(columnId: string, title: string, priority: Priority) {
    if (!activeBoardId) return;
    try {
      await api(`/api/boards/${activeBoardId}/columns/${columnId}/cards`, {
        method: "POST",
        body: JSON.stringify({ title, priority })
      });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to create card.", "error");
    }
  }

  function handleDragStart(event: DragStartEvent) {
    const card = event.active.data.current?.card as Card | undefined;
    setActiveDragCard(card ?? null);
  }

  async function handleDragEnd(event: DragEndEvent) {
    setActiveDragCard(null);
    if (!editable || !board || !activeBoardId || !event.over) return;

    const card = event.active.data.current?.card as Card | undefined;
    const targetColumnId = String(event.over.id);

    if (!card || !board.columns.some((column) => column.id === targetColumnId)) return;
    if (card.columnId === targetColumnId) return;

    const targetColumn = board.columns.find((column) => column.id === targetColumnId)!;
    const previousBoard = board;
    const otherCards = targetColumn.cards.filter((item) => item.id !== card.id);
    const afterId = otherCards.at(-1)?.id;

    const optimisticCard: Card = {
      ...card,
      columnId: targetColumnId,
      position: (otherCards.at(-1)?.position ?? 0) + 1000
    };

    // Optimistic update: move instantly before awaiting server confirmation.
    setBoard((current) => (current ? applyCard(current, optimisticCard, true) : current));

    try {
      await api(`/api/boards/${activeBoardId}/cards/${card.id}/move`, {
        method: "POST",
        body: JSON.stringify({ columnId: targetColumnId, afterId })
      });
    } catch (err) {
      // Server rejected: roll back immediately and resync authoritative state.
      setBoard(previousBoard);
      pushToast(
        err instanceof Error ? `${err.message} (rolled back)` : "Move rejected (rolled back).",
        "error"
      );
      void loadBoard(activeBoardId);
    }
  }

  async function handleSaveCard(patch: {
    title: string;
    description: string;
    priority: Priority;
    dueDate: string | null;
    assigneeId: string | null;
  }) {
    if (!selectedCard || !activeBoardId) return;
    try {
      await api(`/api/boards/${activeBoardId}/cards/${selectedCard.id}`, {
        method: "PATCH",
        body: JSON.stringify(patch)
      });
      pushToast("Card updated", "success");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to save card.", "error");
    }
  }

  async function handleDeleteCard() {
    if (!selectedCard || !activeBoardId) return;
    try {
      await api(`/api/boards/${activeBoardId}/cards/${selectedCard.id}`, {
        method: "DELETE"
      });
      setSelectedCardId("");
      pushToast("Card deleted", "info");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to delete card.", "error");
    }
  }

  async function handleAddComment(body: string) {
    if (!selectedCard || !activeBoardId) return;
    try {
      await api(`/api/boards/${activeBoardId}/cards/${selectedCard.id}/comments`, {
        method: "POST",
        body: JSON.stringify({ body })
      });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to post comment.", "error");
    }
  }

  async function handleUpsertMember(email: string, role: "EDITOR" | "VIEWER") {
    if (!activeBoardId) return;
    try {
      await api(`/api/boards/${activeBoardId}/members`, {
        method: "POST",
        body: JSON.stringify({ email, role })
      });
      pushToast(`Updated ${email} as ${role.toLowerCase()}`, "success");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Unable to update member.", "error");
    }
  }

  async function handleRemoveMember(userId: string) {
    if (!activeBoardId) return;
    try {
      await api(`/api/boards/${activeBoardId}/members/${userId}`, {
        method: "DELETE"
      });
      pushToast("Member removed", "info");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Unable to remove member.", "error");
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
    setOnlineUsers([]);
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

  const activeFilterCount =
    (searchQuery.trim() ? 1 : 0) + (priorityFilter !== "ALL" ? 1 : 0) + (onlyMine ? 1 : 0);

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <div className="brand-block">
          <div className="brand-logo">TF</div>
          <div>
            <p className="eyebrow">TASKFLOW</p>
            <h2>{me.displayName}</h2>
          </div>
        </div>

        <button
          type="button"
          className="primary-button"
          onClick={() => setShowNewBoardModal(true)}
        >
          + New board
        </button>

        <div className="sidebar-section">
          <span className="section-label">Your Boards</span>
          <nav>
            {boards.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`board-link ${item.id === activeBoardId ? "selected" : ""}`}
                onClick={() => setActiveBoardId(item.id)}
              >
                <span className="board-link-title">{item.title}</span>
                <small>{item.role.toLowerCase()}</small>
              </button>
            ))}
          </nav>
        </div>

        <div className="sidebar-footer">
          <small className="muted">{me.email}</small>
          <button type="button" className="text-button" onClick={() => void logout()}>
            Log out
          </button>
        </div>
      </aside>

      <section className="workspace">
        {!board ? (
          <div className="empty-state">
            <h2>No board selected</h2>
            <p className="muted">Create a new Kanban board to collaborate in real time.</p>
            <button
              type="button"
              className="primary-button"
              onClick={() => setShowNewBoardModal(true)}
            >
              + Create your first board
            </button>
          </div>
        ) : (
          <>
            <header className="board-header">
              <div>
                <div className="header-eyebrow-row">
                  <span className={`sync-pill sync-${connectionState}`}>
                    <i className="sync-dot" />
                    {connectionState === "connected"
                      ? "Live sync"
                      : connectionState === "reconnecting"
                        ? "Reconnecting..."
                        : "Offline"}
                  </span>
                  {currentRole && (
                    <span className={`role role-${currentRole.toLowerCase()}`}>
                      {currentRole.toLowerCase()}
                    </span>
                  )}
                </div>
                <h1>{board.title}</h1>
              </div>

              <div className="header-actions">
                <div className="presence-bar" title="Currently viewing this board">
                  <div className="avatar-stack">
                    {onlineUsers.slice(0, 4).map((user) => (
                      <span
                        key={user.id}
                        className="avatar avatar-online"
                        title={`${user.displayName} (online)`}
                      >
                        {initials(user.displayName)}
                      </span>
                    ))}
                  </div>
                  <small className="muted">{onlineUsers.length} online</small>
                </div>

                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setShowShareModal(true)}
                >
                  Members ({board.members.length})
                </button>
              </div>
            </header>

            <div className="toolbar">
              <input
                className="search-input"
                type="search"
                placeholder="Search cards by title, notes, or assignee..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />

              <div className="filter-pills">
                {(["ALL", "HIGH", "MEDIUM", "LOW"] as const).map((level) => (
                  <button
                    key={level}
                    type="button"
                    className={`filter-pill ${priorityFilter === level ? "active" : ""}`}
                    onClick={() => setPriorityFilter(level)}
                  >
                    {level === "ALL" ? "All priorities" : level.toLowerCase()}
                  </button>
                ))}

                <button
                  type="button"
                  className={`filter-pill ${onlyMine ? "active" : ""}`}
                  onClick={() => setOnlyMine((prev) => !prev)}
                >
                  Assigned to me
                </button>

                {activeFilterCount > 0 && (
                  <button
                    type="button"
                    className="ghost-button"
                    onClick={() => {
                      setSearchQuery("");
                      setPriorityFilter("ALL");
                      setOnlyMine(false);
                    }}
                  >
                    Reset
                  </button>
                )}
              </div>
            </div>

            {!editable && (
              <div className="readonly-banner">
                Read-only mode: you are a <strong>viewer</strong> on this board. Drag-and-drop and edits are disabled and blocked by the server.
              </div>
            )}

            <DndContext
              sensors={sensors}
              onDragStart={handleDragStart}
              onDragEnd={(event) => void handleDragEnd(event)}
              onDragCancel={() => setActiveDragCard(null)}
            >
              <div className="board">
                {filteredColumns.map(({ column, cards }) => (
                  <ColumnView
                    key={column.id}
                    column={column}
                    visibleCards={cards}
                    disabled={!editable}
                    selectedCardId={selectedCardId}
                    onCreateCard={handleCreateCard}
                    onOpenCard={(card) => setSelectedCardId(card.id)}
                  />
                ))}
              </div>

              <DragOverlay>
                {activeDragCard ? (
                  <div className="card card-overlay">
                    <CardContent card={activeDragCard} />
                  </div>
                ) : null}
              </DragOverlay>
            </DndContext>

            <section className="activity">
              <div className="activity-header">
                <h2>Recent Activity</h2>
                <small className="muted">Live audit trail</small>
              </div>
              {board.activity.length === 0 ? (
                <p className="muted">No activity yet.</p>
              ) : (
                <div className="activity-list">
                  {board.activity.slice(0, 10).map((item) => (
                    <div key={item.id} className="activity-row">
                      <span className="avatar avatar-xs">
                        {initials(item.actor.displayName)}
                      </span>
                      <p>
                        <strong>{item.actor.displayName}</strong> {item.message}
                      </p>
                      <small>{formatTimeAgo(item.createdAt)}</small>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </section>

      {selectedCard && board && (
        <CardPanel
          card={selectedCard}
          members={board.members}
          editable={editable}
          onClose={() => setSelectedCardId("")}
          onSave={handleSaveCard}
          onDelete={handleDeleteCard}
          onComment={handleAddComment}
        />
      )}

      {showNewBoardModal && (
        <NewBoardModal
          onClose={() => setShowNewBoardModal(false)}
          onCreate={handleCreateBoard}
        />
      )}

      {showShareModal && board && (
        <ShareModal
          members={board.members}
          isOwner={currentRole === "OWNER"}
          onClose={() => setShowShareModal(false)}
          onInvite={handleUpsertMember}
          onChangeRole={handleUpsertMember}
          onRemove={handleRemoveMember}
        />
      )}

      {toasts.length > 0 && (
        <div className="toast-stack" role="status" aria-live="polite">
          {toasts.map((toast) => (
            <div key={toast.id} className={`toast toast-${toast.tone}`}>
              {toast.text}
            </div>
          ))}
        </div>
      )}
    </main>
  );
}