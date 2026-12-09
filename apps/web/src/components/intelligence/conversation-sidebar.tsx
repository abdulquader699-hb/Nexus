"use client";

import * as React from "react";
import { Folder, Lock, MessageSquarePlus, Pin, PinOff, Search, Timer, Trash2, Pencil, Check, X } from "lucide-react";
import type { ConversationDto } from "@nexus/shared-types";
import { Button, Input, cn } from "@nexus/ui";

export function ConversationSidebar({
  conversations,
  activeConversationId,
  loading,
  canCreate,
  mobileOpen,
  onCloseMobile,
  onSelectConversation,
  onCreateConversation,
  onRenameConversation,
  onTogglePinConversation,
  onDeleteConversation,
}: {
  conversations: ConversationDto[];
  activeConversationId: string | null;
  loading: boolean;
  canCreate: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelectConversation: (conversationId: string) => void;
  onCreateConversation: (opts?: { isTemporary?: boolean; folderName?: string }) => void;
  onRenameConversation: (conversationId: string, title: string, folderName: string | null) => Promise<void>;
  onTogglePinConversation: (conversationId: string, isPinned: boolean) => Promise<void>;
  onDeleteConversation: (conversationId: string) => Promise<void>;
}): React.ReactElement {
  const [searchQuery, setSearchQuery] = React.useState("");
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [editTitle, setEditTitle] = React.useState("");
  const [editFolder, setEditFolder] = React.useState("");
  const [confirmDeleteId, setConfirmDeleteId] = React.useState<string | null>(null);

  const filtered = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter(
      (c) =>
        c.title.toLowerCase().includes(q) ||
        (c.folderName ?? "").toLowerCase().includes(q)
    );
  }, [conversations, searchQuery]);

  const pinned = React.useMemo(() => filtered.filter((c) => c.isPinned), [filtered]);
  const unpinned = React.useMemo(() => filtered.filter((c) => !c.isPinned), [filtered]);
  const folders = React.useMemo(() => {
    const names = new Set<string>();
    for (const c of conversations) {
      if (c.folderName) names.add(c.folderName);
    }
    return Array.from(names).sort();
  }, [conversations]);

  function startEdit(conv: ConversationDto) {
    setEditingId(conv.id);
    setEditTitle(conv.title);
    setEditFolder(conv.folderName ?? "");
  }

  async function saveEdit(convId: string) {
    if (!editTitle.trim()) return;
    await onRenameConversation(convId, editTitle.trim(), editFolder.trim() || null);
    setEditingId(null);
  }

  function renderItem(conv: ConversationDto) {
    const isActive = conv.id === activeConversationId;
    const isEditing = conv.id === editingId;

    if (isEditing) {
      return (
        <div
          key={conv.id}
          className="space-y-1.5 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-accent)] bg-[var(--nexus-surface-2)] p-2"
        >
          <Input
            aria-label="Conversation title"
            value={editTitle}
            onChange={(e) => setEditTitle(e.target.value)}
            className="h-8 text-xs"
          />
          <Input
            aria-label="Folder name"
            placeholder="Folder (optional)"
            value={editFolder}
            onChange={(e) => setEditFolder(e.target.value)}
            className="h-8 text-xs"
          />
          <div className="flex justify-end gap-1">
            <button
              type="button"
              aria-label="Cancel rename"
              onClick={() => setEditingId(null)}
              className="rounded p-1 text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="Save conversation rename"
              onClick={() => void saveEdit(conv.id)}
              className="rounded p-1 text-[var(--nexus-success)] hover:bg-[var(--nexus-surface-1)]"
            >
              <Check className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      );
    }

    return (
      <div
        key={conv.id}
        className={cn(
          "group flex items-center justify-between gap-1 rounded-[var(--nexus-radius-md)] border px-2.5 py-2 text-xs transition-colors",
          isActive
            ? "border-[var(--nexus-intelligence)]/50 bg-[var(--nexus-surface-2)] text-[var(--nexus-text)]"
            : "border-transparent text-[var(--nexus-muted-text)] hover:bg-[var(--nexus-surface-2)]/70 hover:text-[var(--nexus-text)]"
        )}
      >
        <button
          type="button"
          onClick={() => {
            onSelectConversation(conv.id);
            onCloseMobile();
          }}
          className="min-w-0 flex-1 text-left focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)]"
        >
          <div className="flex items-center gap-1.5 truncate font-medium text-[var(--nexus-text)]">
            {conv.isPinned ? (
              <Pin className="h-3 w-3 shrink-0 text-[var(--nexus-intelligence)]" aria-hidden="true" />
            ) : null}
            <span className="truncate">{conv.title}</span>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 truncate text-[10px] text-[var(--nexus-muted-text)]">
            {conv.folderName ? (
              <span className="inline-flex items-center gap-0.5 truncate">
                <Folder className="h-2.5 w-2.5" aria-hidden="true" />
                {conv.folderName}
              </span>
            ) : null}
            {conv.isTemporary ? <span>Temp</span> : null}
            <span>{conv.routerMode}</span>
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-0.5 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
          <button
            type="button"
            onClick={() => void onTogglePinConversation(conv.id, !conv.isPinned)}
            aria-label={conv.isPinned ? `Unpin ${conv.title}` : `Pin ${conv.title}`}
            title={conv.isPinned ? "Unpin" : "Pin"}
            className="rounded p-1 text-[var(--nexus-muted-text)] hover:bg-[var(--nexus-surface-1)] hover:text-[var(--nexus-text)]"
          >
            {conv.isPinned ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
          </button>
          <button
            type="button"
            onClick={() => startEdit(conv)}
            aria-label={`Rename ${conv.title}`}
            title="Rename or set folder"
            className="rounded p-1 text-[var(--nexus-muted-text)] hover:bg-[var(--nexus-surface-1)] hover:text-[var(--nexus-text)]"
          >
            <Pencil className="h-3 w-3" />
          </button>
          {confirmDeleteId === conv.id ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setConfirmDeleteId(null);
                  void onDeleteConversation(conv.id);
                }}
                aria-label={`Confirm delete ${conv.title}`}
                className="rounded bg-[var(--nexus-error)] px-1.5 py-0.5 text-[10px] font-medium text-white"
              >
                Delete
              </button>
              <button
                type="button"
                onClick={() => setConfirmDeleteId(null)}
                aria-label="Cancel delete conversation"
                className="rounded border border-[var(--nexus-border)] px-1.5 py-0.5 text-[10px] text-[var(--nexus-muted-text)]"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDeleteId(conv.id)}
              aria-label={`Delete ${conv.title}`}
              title="Delete conversation"
              className="rounded p-1 text-[var(--nexus-muted-text)] hover:bg-[var(--nexus-error)]/15 hover:text-[var(--nexus-error)]"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>
    );
  }

  const sidebarContent = (
    <div className="flex h-full flex-col bg-[var(--nexus-surface-1)]">
      <div className="space-y-2 border-b border-[var(--nexus-border)] p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-semibold text-[var(--nexus-text)]">
            <Lock className="h-3.5 w-3.5 text-[var(--nexus-intelligence)]" aria-hidden="true" />
            Threads
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!canCreate}
              title="Start temporary session (24h inactivity TTL)"
              aria-label="New temporary chat"
              onClick={() => {
                onCreateConversation({ isTemporary: true });
                onCloseMobile();
              }}
              className="h-8 shrink-0 whitespace-nowrap px-2 text-xs"
            >
              <Timer className="h-3.5 w-3.5" aria-hidden="true" />
              Temp
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!canCreate}
              onClick={() => {
                onCreateConversation();
                onCloseMobile();
              }}
              className="h-8 shrink-0 whitespace-nowrap px-2.5 text-xs"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" aria-hidden="true" />
              New chat
            </Button>
          </div>
        </div>

        <div className="relative">
          <Search
            className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-[var(--nexus-muted-text)]"
            aria-hidden="true"
          />
          <Input
            aria-label="Search conversations"
            placeholder="Search titles or folders..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="h-8 pl-8 text-xs"
          />
        </div>

        {folders.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {folders.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setSearchQuery((prev) => (prev === f ? "" : f))}
                className={cn(
                  "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px]",
                  searchQuery === f
                    ? "border-[var(--nexus-intelligence)] bg-[var(--nexus-intelligence)]/15 text-[var(--nexus-text)]"
                    : "border-[var(--nexus-border)] text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
                )}
              >
                <Folder className="h-2.5 w-2.5" aria-hidden="true" />
                {f}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-2">
        {loading ? (
          <p className="p-2 text-xs text-[var(--nexus-muted-text)]">Loading threads...</p>
        ) : filtered.length === 0 ? (
          <div className="rounded-[var(--nexus-radius-md)] border border-dashed border-[var(--nexus-border)] p-4 text-center text-xs text-[var(--nexus-muted-text)]">
            {conversations.length === 0
              ? "No conversations yet. Start a new thread."
              : "No threads match your search."}
          </div>
        ) : (
          <>
            {pinned.length > 0 ? (
              <div className="space-y-1">
                <div className="px-2 text-[10px] font-semibold uppercase tracking-wider text-[var(--nexus-muted-text)]">
                  Pinned
                </div>
                {pinned.map(renderItem)}
              </div>
            ) : null}
            {unpinned.length > 0 ? (
              <div className="space-y-1">
                {pinned.length > 0 ? (
                  <div className="px-2 text-[10px] font-semibold uppercase tracking-wider text-[var(--nexus-muted-text)]">
                    Recent
                  </div>
                ) : null}
                {unpinned.map(renderItem)}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Rail */}
      <aside
        aria-label="Conversation history sidebar"
        className="hidden w-72 shrink-0 flex-col border-r border-[var(--nexus-border)] lg:flex"
      >
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen ? (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/60"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-10 flex w-72 max-w-[85vw] flex-col border-r border-[var(--nexus-border)] bg-[var(--nexus-surface-1)]">
            <div className="flex items-center justify-between border-b border-[var(--nexus-border)] px-3 py-2">
              <span className="text-xs font-semibold">Conversations</span>
              <button
                type="button"
                aria-label="Close conversation sidebar"
                onClick={onCloseMobile}
                className="rounded p-1 text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1">{sidebarContent}</div>
          </aside>
        </div>
      ) : null}
    </>
  );
}
