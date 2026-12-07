"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import {
  CONVERSATION_SELECT,
  matchesContactFilters,
  normalizeConversations,
} from "@/lib/inbox/conversations";
import { cn } from "@/lib/utils";
import type { Conversation, ConversationStatus, Tag } from "@/types";
import { Search, ChevronDown, Tag as TagIcon, X, GitBranch, UserRound, Smartphone } from "lucide-react";
import { useWhatsAppNumbers } from "@/hooks/use-whatsapp-numbers";
import { formatDistanceToNow } from "date-fns";
import { useTranslations } from "next-intl";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { ContactAvatar } from "./contact-avatar";

interface ConversationListProps {
  activeConversationId: string | null;
  onSelect: (conversation: Conversation) => void;
  conversations: Conversation[];
  onConversationsLoaded: (conversations: Conversation[]) => void;
  /**
   * Increment to force the fetch effect below to refire. The parent
   * bumps this on realtime reconnect / tab visibility → visible so the
   * list catches up on any events sent while the WS was disconnected
   * or the tab was throttled. Optional so existing callers keep working.
   */
  resyncToken?: number;
}

const STATUS_COLORS: Record<ConversationStatus, string> = {
  open: "bg-primary",
  pending: "bg-amber-500",
  closed: "bg-muted-foreground",
};



type InboxFilter = ConversationStatus | "all" | "unread";

// Distinct from InboxFilter above (conversation status). This gates on
// `assigned_agent_id` — "who owns this lead" — not conversation state.
type QueueFilter = "mine" | "queue" | "all";

type PipelineStageFilter = {
  id: string;
  name: string;
  color: string | null;
  pipeline?: { name?: string | null } | null;
};

export function ConversationList({
  activeConversationId,
  onSelect,
  conversations,
  onConversationsLoaded,
  resyncToken = 0,
}: ConversationListProps) {
  const t = useTranslations("Inbox.conversationList");
  const { user, accountId } = useAuth();

  const FILTER_OPTIONS: { label: string; value: InboxFilter }[] = useMemo(() => [
    { label: t("filterAll"), value: "all" },
    { label: t("filterUnread"), value: "unread" },
    { label: t("filterOpen"), value: "open" },
    { label: t("filterPending"), value: "pending" },
    { label: t("filterClosed"), value: "closed" },
  ], [t]);

  const QUEUE_FILTER_OPTIONS: { label: string; value: QueueFilter }[] = useMemo(() => [
    { label: t("queueFilterMine"), value: "mine" },
    { label: t("queueFilterQueue"), value: "queue" },
    { label: t("queueFilterAll"), value: "all" },
  ], [t]);

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [assignmentFilter, setAssignmentFilter] = useState<QueueFilter>("all");
  const [loading, setLoading] = useState(true);
  // Contact-based filters (issue #272). Tags use OR logic (a conversation
  // matches if its contact carries any selected tag), consistent with
  // Broadcast audience filtering. Company is an exact match on the field.
  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [selectedCompany, setSelectedCompany] = useState<string | null>(null);
  // Which WhatsApp number (several per company since migration 087).
  const whatsappNumbers = useWhatsAppNumbers();
  const [selectedNumberId, setSelectedNumberId] = useState<string | null>(null);
  const [stages, setStages] = useState<PipelineStageFilter[]>([]);
  // Seller names for the "who owns this lead" chip. From the Members API,
  // not a direct profiles query: that one only sees teammates who have
  // this company open right now, and would miss a manager working in
  // another store.
  const [sellerNames, setSellerNames] = useState<Map<string, string>>(() => new Map());
  useEffect(() => {
    let alive = true;
    fetch("/api/account/members", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!alive || !data?.members) return;
        setSellerNames(
          new Map(
            (data.members as { user_id: string; full_name: string }[]).map((m) => [
              m.user_id,
              m.full_name?.trim().split(/s+/)[0] || "Sem nome",
            ]),
          ),
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [accountId]);
  const [contactStageIds, setContactStageIds] = useState<Map<string, string[]>>(
    () => new Map(),
  );
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null);

  // Keep the latest callback in a ref so the fetch effect below can
  // have a stable, empty-dep identity. Previously the fetch useCallback
  // depended on `onConversationsLoaded`, which depends on the parent's
  // `deepLinkConvId` — so every URL change (including one the parent
  // triggered via router.replace after a click) caused a fresh
  // conversations fetch. That extra refetch was the trigger for the
  // deep-link auto-select running a second time and wiping the active
  // thread's messages.
  // Mutation lives in an effect (not render) per React 19's refs rule;
  // the fetch runs once on mount so it's fine to read the slightly
  // older value — the very next render updates the ref for any
  // subsequent async completion.
  const onConversationsLoadedRef = useRef(onConversationsLoaded);
  useEffect(() => {
    onConversationsLoadedRef.current = onConversationsLoaded;
  });

  useEffect(() => {
    // Wait for the active account: without it the query below would rely
    // on RLS alone, which made Postgres scan every tenant's conversations
    // and evaluate the membership check per row (2.8 s mean, often past
    // the 8 s statement timeout, so the list never loaded).
    if (!accountId) return;
    const supabase = createClient();
    let cancelled = false;

    (async () => {
      const { data, error } = await supabase
        .from("conversations")
        .select(CONVERSATION_SELECT)
        .eq("account_id", accountId)
        .order("last_message_at", { ascending: false });

      if (cancelled) return;

      if (error) {
        // Supabase errors have non-enumerable properties — log fields explicitly
        console.error("Failed to fetch conversations:", {
          message: error.message,
          details: error.details,
          hint: error.hint,
          code: error.code,
        });
        setLoading(false);
        return;
      }

      onConversationsLoadedRef.current(normalizeConversations(data ?? []));
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
    // `resyncToken` is included so the parent can force a refetch when
    // the realtime channel reconnects or the tab regains focus — catches
    // up on any events sent while the WS was disconnected or throttled.
  }, [resyncToken, accountId]);

  // Tag definitions for the filter picker — loaded once so labels/colours
  // stay stable regardless of which conversations happen to be loaded.
  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    (async () => {
      const { data } = await supabase.from("tags").select("*").order("name");
      if (!cancelled && data) setTags(data as Tag[]);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // A contact can have more than one deal, so stage filtering intentionally
  // matches a conversation when ANY of that contact's deals is in the chosen
  // stage. This keeps the inbox useful for teams that run parallel pipelines.
  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    (async () => {
      const [stagesResult, dealsResult] = await Promise.all([
        supabase
          .from("pipeline_stages")
          .select("id, name, color, pipeline:pipelines(name)")
          .order("position"),
        supabase.from("deals").select("contact_id, stage_id").not("contact_id", "is", null),
      ]);
      if (cancelled || stagesResult.error || dealsResult.error) return;
      setStages((stagesResult.data ?? []) as PipelineStageFilter[]);
      const byContact = new Map<string, string[]>();
      for (const deal of dealsResult.data ?? []) {
        if (!deal.contact_id || !deal.stage_id) continue;
        const current = byContact.get(deal.contact_id) ?? [];
        current.push(deal.stage_id);
        byContact.set(deal.contact_id, current);
      }
      setContactStageIds(byContact);
    })();
    return () => { cancelled = true; };
  }, []);

  // Company options are derived from the loaded conversations — there's no
  // separate companies table, and only companies with a live conversation
  // are worth offering as an inbox filter.
  const companies = useMemo(() => {
    const set = new Set<string>();
    for (const c of conversations) {
      const co = c.contact?.company?.trim();
      if (co) set.add(co);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [conversations]);

  const tagsById = useMemo(() => {
    const m = new Map<string, Tag>();
    for (const t of tags) m.set(t.id, t);
    return m;
  }, [tags]);

  const queueCounts = useMemo(() => {
    let mine = 0;
    let queue = 0;
    for (const c of conversations) {
      if (c.status === "pending") queue++;
      if (c.status === "open" && c.assigned_agent_id === user?.id) mine++;
    }
    return { mine, queue, all: conversations.length };
  }, [conversations, user?.id]);

  const filtered = useMemo(() => {
    let result = conversations;

    if (assignmentFilter === "mine") {
      result = result.filter((c) => c.status === "open" && c.assigned_agent_id === user?.id);
    } else if (assignmentFilter === "queue") {
      result = result.filter((c) => c.status === "pending");
    }

    if (filter === "unread") {
      result = result.filter((c) => c.unread_count > 0);
    } else if (filter !== "all") {
      result = result.filter((c) => c.status === filter);
    }

    // Contact-based filters (tags via OR logic, exact company match).
    if (selectedTagIds.length > 0 || selectedCompany !== null) {
      result = result.filter((c) =>
        matchesContactFilters(c, {
          tagIds: selectedTagIds,
          company: selectedCompany,
        })
      );
    }

    if (selectedNumberId !== null) {
      result = result.filter((c) => c.whatsapp_config_id === selectedNumberId);
    }

    if (selectedStageId !== null) {
      result = result.filter((c) =>
        contactStageIds.get(c.contact_id ?? "")?.includes(selectedStageId),
      );
    }

    if (search.trim()) {
      const q = search.toLowerCase();
      result = result.filter((c) => {
        const name = c.contact?.name?.toLowerCase() ?? "";
        const phone = c.contact?.phone?.toLowerCase() ?? "";
        const lastMsg = c.last_message_text?.toLowerCase() ?? "";
        return name.includes(q) || phone.includes(q) || lastMsg.includes(q);
      });
    }

    // Newest activity first, like WhatsApp. Realtime handlers patch
    // last_message_at in place, so the order must be derived here rather
    // than relying on the initial query's ORDER BY.
    return [...result].sort((a, b) => {
      const ta = a.last_message_at ? Date.parse(a.last_message_at) : 0;
      const tb = b.last_message_at ? Date.parse(b.last_message_at) : 0;
      return tb - ta;
    });
  }, [conversations, assignmentFilter, filter, search, selectedTagIds, selectedCompany, selectedNumberId, selectedStageId, contactStageIds, user?.id]);

  const toggleTag = useCallback((id: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]
    );
  }, []);

  const clearContactFilters = useCallback(() => {
    setSelectedTagIds([]);
    setSelectedCompany(null);
    setSelectedStageId(null);
    setSelectedNumberId(null);
  }, []);

  const hasContactFilters = selectedTagIds.length > 0 || selectedCompany !== null || selectedStageId !== null || selectedNumberId !== null;
  const selectedNumber = selectedNumberId ? whatsappNumbers.byId.get(selectedNumberId) : null;

  const handleSearchChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setSearch(e.target.value);
    },
    []
  );

  const handleSelect = useCallback(
    (conv: Conversation) => {
      onSelect(conv);
    },
    [onSelect]
  );

  const activeFilter = FILTER_OPTIONS.find((o) => o.value === filter);
  const selectedStage = stages.find((stage) => stage.id === selectedStageId);

  return (
    // w-full on mobile so the list occupies the whole viewport when it's
    // the single pane showing; fixed 320px on desktop where it shares the
    // row with the thread + contact sidebar.
    <div className="flex h-full w-full min-w-0 flex-col border-r border-border bg-card lg:w-80">
      {/* Search + Filter */}
      <div className="space-y-2 border-b border-border p-3">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={handleSearchChange}
            placeholder={t("searchPlaceholder")}
            className="border-border bg-muted pl-9 text-sm text-foreground placeholder-muted-foreground focus:border-primary/50"
          />
        </div>

        {/* Assignment queue segmented control — Meus Leads / Fila / Todas.
            Distinct from the status dropdown below (open/pending/closed);
            this filters on `assigned_agent_id`, i.e. who owns the lead. */}
        <div className="flex items-center gap-0.5 rounded-md bg-muted p-0.5">
          {QUEUE_FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              onClick={() => setAssignmentFilter(opt.value)}
              className={cn(
                "flex-1 rounded-sm px-2 py-1 text-xs font-medium transition-colors",
                assignmentFilter === opt.value
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {opt.label}
              <span className="ml-1 text-[10px] text-muted-foreground">
                {queueCounts[opt.value]}
              </span>
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger className="inline-flex items-center justify-center h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground rounded-md hover:bg-muted">
                {activeFilter?.label ?? t("filterAll")}
                <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="border-border bg-popover"
            >
              {FILTER_OPTIONS.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  onClick={() => setFilter(opt.value)}
                  className={cn(
                    "text-sm",
                    filter === opt.value
                      ? "text-primary"
                      : "text-popover-foreground"
                  )}
                >
                  {opt.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {tags.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted",
                  selectedTagIds.length > 0
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {t("tags")}
                {selectedTagIds.length > 0 && (
                  <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground">
                    {selectedTagIds.length}
                  </span>
                )}
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-64 w-56 border-border bg-popover"
              >
                {tags.map((t) => (
                  <DropdownMenuCheckboxItem
                    key={t.id}
                    checked={selectedTagIds.includes(t.id)}
                    onCheckedChange={() => toggleTag(t.id)}
                    className="text-sm text-popover-foreground"
                  >
                    <span className="flex items-center gap-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: t.color }}
                      />
                      <span className="truncate">{t.name}</span>
                    </span>
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {companies.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex max-w-40 items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted",
                  selectedCompany
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <span className="truncate">{selectedCompany ?? t("company")}</span>
                <ChevronDown className="h-3 w-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-64 w-56 border-border bg-popover"
              >
                <DropdownMenuItem
                  onClick={() => setSelectedCompany(null)}
                  className={cn(
                    "text-sm",
                    selectedCompany === null
                      ? "text-primary"
                      : "text-popover-foreground"
                  )}
                >
                  {t("allCompanies")}
                </DropdownMenuItem>
                {companies.map((co) => (
                  <DropdownMenuItem
                    key={co}
                    onClick={() => setSelectedCompany(co)}
                    className={cn(
                      "text-sm",
                      selectedCompany === co
                        ? "text-primary"
                        : "text-popover-foreground"
                    )}
                  >
                    <span className="truncate">{co}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {whatsappNumbers.multiple && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex max-w-40 items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted",
                  selectedNumberId ? "text-primary" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Smartphone className="h-3 w-3 shrink-0" />
                <span className="truncate">{selectedNumber?.label ?? "Número"}</span>
                <ChevronDown className="h-3 w-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-64 w-56 border-border bg-popover">
                <DropdownMenuItem onClick={() => setSelectedNumberId(null)} className={cn("text-sm", selectedNumberId === null ? "text-primary" : "text-popover-foreground")}>
                  Todos os números
                </DropdownMenuItem>
                {whatsappNumbers.numbers.map((n) => (
                  <DropdownMenuItem key={n.id} onClick={() => setSelectedNumberId(n.id)} className={cn("text-sm", selectedNumberId === n.id ? "text-primary" : "text-popover-foreground")}>
                    <span className="truncate">{n.label}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {stages.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex max-w-40 items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted",
                  selectedStageId ? "text-primary" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <GitBranch className="h-3 w-3 shrink-0" />
                <span className="truncate">{selectedStage?.name ?? "Estágio"}</span>
                <ChevronDown className="h-3 w-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-64 w-60 border-border bg-popover">
                <DropdownMenuItem onClick={() => setSelectedStageId(null)} className={cn("text-sm", selectedStageId === null ? "text-primary" : "text-popover-foreground")}>
                  Todos os estágios
                </DropdownMenuItem>
                {stages.map((stage) => (
                  <DropdownMenuItem key={stage.id} onClick={() => setSelectedStageId(stage.id)} className={cn("text-sm", selectedStageId === stage.id ? "text-primary" : "text-popover-foreground")}>
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: stage.color ?? "var(--muted-foreground)" }} />
                      <span className="truncate">{stage.pipeline?.name ? `${stage.pipeline.name} · ${stage.name}` : stage.name}</span>
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        {hasContactFilters && (
          <div className="flex flex-wrap items-center gap-1">
            {selectedTagIds.map((id) => {
              const tag = tagsById.get(id);
              return (
                <button
                  key={id}
                  onClick={() => toggleTag(id)}
                  className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70"
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: tag?.color ?? "var(--muted-foreground)" }}
                  />
                  <span className="max-w-24 truncate">{tag?.name ?? t("tags")}</span>
                  <X className="h-3 w-3" />
                </button>
              );
            })}
            {selectedCompany && (
              <button
                onClick={() => setSelectedCompany(null)}
                className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70"
              >
                <span className="max-w-24 truncate">{selectedCompany}</span>
                <X className="h-3 w-3" />
              </button>
            )}
            {selectedNumber && (
              <button onClick={() => setSelectedNumberId(null)} className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70">
                <Smartphone className="h-3 w-3 shrink-0" />
                <span className="max-w-24 truncate">{selectedNumber.label}</span>
                <X className="h-3 w-3" />
              </button>
            )}
            {selectedStage && (
              <button onClick={() => setSelectedStageId(null)} className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: selectedStage.color ?? "var(--muted-foreground)" }} />
                <span className="max-w-24 truncate">{selectedStage.name}</span>
                <X className="h-3 w-3" />
              </button>
            )}
            <button
              onClick={clearContactFilters}
              className="px-1 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {t("clearAll")}
            </button>
          </div>
        )}
      </div>

      {/* Conversation Items.
          `min-h-0` is load-bearing: a flex child defaults to
          min-height:auto, so without it this ScrollArea grows to fit
          every conversation instead of shrinking to the remaining
          space — the list then overflows and gets clipped by the
          parent's overflow-hidden with no scrollbar (issue #229). */}
      <ScrollArea className="min-h-0 flex-1">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-4 py-12 text-center">
            <p className="text-sm text-muted-foreground">{t("noConversations")}</p>
          </div>
        ) : (
          <div className="flex flex-col">
            {filtered.map((conv) => (
              <ConversationItem
                key={conv.id}
                conversation={conv}
                isActive={conv.id === activeConversationId}
                onSelect={handleSelect}
                sellerName={
                  conv.assigned_agent_id
                    ? conv.assigned_agent_id === user?.id
                      ? "Você"
                      : sellerNames.get(conv.assigned_agent_id) ?? null
                    : null
                }
                sellerId={conv.assigned_agent_id ?? null}
                number={
                  whatsappNumbers.multiple && conv.whatsapp_config_id
                    ? whatsappNumbers.byId.get(conv.whatsapp_config_id) ?? null
                    : null
                }
                t={t}
              />
            ))}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}

interface ConversationItemProps {
  conversation: Conversation;
  isActive: boolean;
  onSelect: (conversation: Conversation) => void;
  /** First name of the seller who owns the lead; null when unassigned. */
  sellerName: string | null;
  sellerId: string | null;
  /** Which of the company's numbers this lead wrote to; null when the
   *  company has only one number (nothing to tell apart). */
  number: { label: string; color: string } | null;
  t: ReturnType<typeof useTranslations>;
}

function ConversationItem({
  conversation,
  isActive,
  onSelect,
  sellerName,
  sellerId,
  number,
  t,
}: ConversationItemProps) {
  const contact = conversation.contact;
  const displayName = contact?.name || contact?.phone || t("unknown");
  const source = getLeadSource(contact?.tags, contact?.acquisition_source);

  const handleClick = useCallback(() => {
    onSelect(conversation);
  }, [onSelect, conversation]);

  const timeAgo = conversation.last_message_at
    ? formatDistanceToNow(new Date(conversation.last_message_at), {
        addSuffix: false,
      })
    : "";

  const allTags = contact?.tags ?? [];
  // The seller chip takes one of the two slots so the row stays one line.
  const rowTags = allTags.slice(0, sellerName ? 1 : 2);
  const extraTagCount = allTags.length - rowTags.length;

  return (
    <button
      onClick={handleClick}
      className={cn(
        "flex w-full items-start gap-3 px-3 py-3 text-left transition-colors hover:bg-muted/50",
        isActive && "border-l-2 border-primary bg-muted/70"
      )}
    >
      {/* Avatar */}
      <ContactAvatar
        contactId={contact?.id}
        url={contact?.avatar_url}
        name={displayName}
        className="h-10 w-10 text-sm"
      />

      {/* Content */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-sm font-medium text-foreground">
            {displayName}
          </span>
          {source && <LeadSourceIcon source={source} />}
          <span className="shrink-0 text-[10px] text-muted-foreground">{timeAgo}</span>
        </div>
        {/* Seller + tags. Who owns the lead comes first — it is what a
            manager scans the list for — then where the lead came from and
            what kind of contact it is. Capped so a heavily tagged contact
            cannot push the row to a third line. */}
        {(number || sellerName || rowTags.length > 0) && (
          <div className="mt-1 flex items-center gap-1 overflow-hidden">
            {/* Which of the company's numbers the lead wrote to — first,
                because it decides which phone the reply leaves from. */}
            {number && (
              <span
                title={`Número: ${number.label}`}
                className="inline-flex max-w-24 shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold"
                style={{ backgroundColor: `${number.color}1f`, color: number.color, boxShadow: `inset 0 0 0 1px ${number.color}55` }}
              >
                <Smartphone className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{number.label}</span>
              </span>
            )}
            {sellerName && sellerId && (
              <span
                title={`Responsável: ${sellerName}`}
                className="inline-flex max-w-28 shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold text-white"
                style={{ backgroundColor: sellerColor(sellerId) }}
              >
                <UserRound className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{sellerName}</span>
              </span>
            )}
            {rowTags.map((tag) => (
              <span
                key={tag.id}
                title={tag.name}
                className="inline-flex max-w-28 shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                style={{ backgroundColor: `${tag.color}20`, color: tag.color }}
              >
                <TagIcon className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{tag.name}</span>
              </span>
            ))}
            {extraTagCount > 0 && (
              <span
                title={allTags.map((tag) => tag.name).join(", ")}
                className="shrink-0 text-[10px] font-medium text-muted-foreground"
              >
                +{extraTagCount}
              </span>
            )}
          </div>
        )}

        <div className="mt-0.5 flex items-center justify-between gap-2">
          <p className="truncate text-xs text-muted-foreground">
            {conversation.last_message_text || t("noMessagesYet")}
          </p>
          <div className="flex shrink-0 items-center gap-1.5">
            {conversation.unread_count > 0 && (
              <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground">
                {conversation.unread_count}
              </span>
            )}
            <span
              className={cn(
                "h-2 w-2 rounded-full",
                STATUS_COLORS[conversation.status]
              )}
              title={conversation.status}
            />
          </div>
        </div>
      </div>
    </button>
  );
}

/** Stable, readable colour per seller (white text on every swatch). */
const SELLER_COLORS = ["#2563eb", "#9333ea", "#db2777", "#0d9488", "#ea580c", "#4f46e5", "#16a34a", "#b45309"];
function sellerColor(userId: string): string {
  let h = 0;
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) >>> 0;
  return SELLER_COLORS[h % SELLER_COLORS.length];
}

type LeadSource = "facebook" | "instagram" | "google";

function getLeadSource(
  tags?: Tag[],
  acquisitionSource?: "Facebook" | "Instagram" | "Google" | null,
): LeadSource | null {
  if (acquisitionSource === "Facebook") return "facebook";
  if (acquisitionSource === "Instagram") return "instagram";
  if (acquisitionSource === "Google") return "google";

  const names = (tags ?? []).map((tag) =>
    tag.name
      .trim()
      .toLocaleLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, ""),
  );
  if (names.some((name) => name.includes("facebook"))) return "facebook";
  if (names.some((name) => name.includes("instagram"))) return "instagram";
  if (names.some((name) => name.includes("google") || name.includes("organico"))) {
    return "google";
  }
  return null;
}

function LeadSourceIcon({ source }: { source: LeadSource }) {
  const label = source === "facebook"
    ? "Facebook"
    : source === "instagram"
      ? "Instagram"
      : "Google / Orgânico";

  return (
    <span
      aria-label={label}
      className="inline-flex h-4 w-4 shrink-0 items-center justify-center"
      title={label}
    >
      {source === "facebook" && (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="h-4 w-4 fill-[#1877F2]">
          <path d="M14 8h3V4h-3c-3.3 0-5 1.9-5 5v3H6v4h3v8h4v-8h3.5l.5-4H13V9c0-.7.3-1 1-1Z" />
        </svg>
      )}
      {source === "instagram" && (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="h-4 w-4 fill-none stroke-[#E4405F]" strokeWidth="2">
          <rect x="3" y="3" width="18" height="18" rx="5" />
          <circle cx="12" cy="12" r="4" />
          <circle cx="17.5" cy="6.5" r="1" className="fill-[#E4405F] stroke-none" />
        </svg>
      )}
      {source === "google" && (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="h-4 w-4">
          <path fill="#4285F4" d="M21.35 12.27c0-.72-.06-1.42-.18-2.09H12v3.96h5.24a4.48 4.48 0 0 1-1.94 2.94v2.45h3.14c1.84-1.69 2.91-4.18 2.91-7.26Z" />
          <path fill="#34A853" d="M12 21.75c2.63 0 4.84-.87 6.45-2.36l-3.14-2.45c-.87.58-1.98.92-3.31.92-2.54 0-4.7-1.72-5.47-4.03H3.28v2.53A9.75 9.75 0 0 0 12 21.75Z" />
          <path fill="#FBBC05" d="M6.53 13.83a5.86 5.86 0 0 1 0-3.66V7.64H3.28a9.76 9.76 0 0 0 0 8.72l3.25-2.53Z" />
          <path fill="#EA4335" d="M12 6.14c1.43 0 2.71.49 3.72 1.45l2.79-2.79C16.84 3.22 14.63 2.25 12 2.25a9.75 9.75 0 0 0-8.72 5.39l3.25 2.53C7.3 7.86 9.46 6.14 12 6.14Z" />
        </svg>
      )}
    </span>
  );
}
