// Collab hooks: the feature gate, accounts, the sidebar prefs (saved optimistically)
// and thread actions with rollback.

import { useMutation, useQueries, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/endpoints";
import type { MailAccount, MailCounts, MailFolder, MailThread, MailThreadAction, Page, SidebarPrefs } from "../api/types";
import { qk, q, removeFromList, upsertInList } from "../queries";
import { atLeast, useRole } from "../session";
import { applyAction, countsAfter } from "./actions";
import { cachedFolders, cachedThreads, dropFromLists, mapThreads, patchThreads, restore, snapshotThreads } from "./cache";
import { tracksHandling } from "./badges";
import { aliasesOf, ownEmails } from "./identities";
import { normalizePrefs } from "./sidebarPrefs";

/** Whether Collab is on for this workspace. Off (and nothing changes) until the API says it is on. */
export function useCollab() {
  const { data, isFetched } = useQuery(q.collabStatus());
  return { enabled: data?.enabled === true, status: data ?? null, isFetched };
}

/** Accounts the caller sees, theirs first; nothing is fetched while Collab is off. */
export function useMailAccounts() {
  const { enabled } = useCollab();
  return useQuery({ ...q.mailAccounts(), enabled });
}

/** Accounts for settings: admins also get the shared accounts of people who left, to manage or disconnect. */
export function useSettingsAccounts() {
  const { enabled } = useCollab();
  const admin = atLeast(useRole(), "admin");
  const mine = useQuery({ ...q.mailAccounts(), enabled: enabled && !admin });
  const managed = useQuery({ ...q.mailAccountsManage(), enabled: enabled && admin });
  return admin ? managed : mine;
}

/** Puts an account into both account lists (or takes it out). */
export function storeAccount(qc: ReturnType<typeof useQueryClient>, a: MailAccount | { id: string; removed: true }) {
  for (const key of [qk.mailAccounts, qk.mailAccountsManage]) {
    if ("removed" in a) removeFromList(qc, key, a.id);
    else upsertInList(qc, key, a);
  }
}

/** Every account's folders, by account id. */
export function useAllFolders(accounts: MailAccount[] | undefined, enabled = true): Record<string, MailFolder[] | undefined> {
  const ids = (accounts ?? []).map((a) => a.id);
  return useQueries({
    queries: ids.map((id) => ({ ...q.mailFolders(id), enabled })),
    combine: (results) => Object.fromEntries(ids.map((id, i) => [id, results[i]?.data])) as Record<string, MailFolder[] | undefined>,
  });
}

/** The member's sidebar prefs (every member has them, with or without Collab), the defaults until they load. */
export function useSidebarPrefs(): SidebarPrefs {
  const { data } = useQuery(q.mailSidebar());
  return useMemo(() => normalizePrefs(data), [data]);
}

/** Saves the sidebar prefs: shown at once, put back if the server refuses. */
// Sidebar saves go out one at a time, and only the newest prefs: quick clicks coalesce,
// an older save can never land after a newer one, and only the newest answer is applied.
let saveSeq = 0;
let inFlight: Promise<SidebarPrefs> | null = null;
let queued: SidebarPrefs | null = null;

function putSidebarPrefs(p: SidebarPrefs): Promise<SidebarPrefs> {
  queued = p;
  const run = async (): Promise<SidebarPrefs> => {
    let last: SidebarPrefs = p;
    while (queued) {
      const next = queued;
      queued = null;
      last = await api.collab.sidebar.put(next);
    }
    return last;
  };
  inFlight = (inFlight ?? Promise.resolve(p)).catch(() => p).then(run);
  return inFlight;
}

export function useSaveSidebarPrefs() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (p: SidebarPrefs) => putSidebarPrefs(p),
    onMutate: async (p) => {
      await qc.cancelQueries({ queryKey: qk.mailSidebar });
      const prev = qc.getQueryData<SidebarPrefs>(qk.mailSidebar);
      qc.setQueryData(qk.mailSidebar, p);
      return { prev, seq: ++saveSeq };
    },
    onError: (_e, _p, ctx) => {
      if (ctx?.prev && ctx.seq === saveSeq) qc.setQueryData(qk.mailSidebar, ctx.prev);
    },
    onSuccess: (p, _v, ctx) => {
      if (ctx?.seq === saveSeq) qc.setQueryData(qk.mailSidebar, p);
    },
  });
}

/** Whether the caller can act in Collab at all (viewers read only). */
export function useCanAct(): boolean {
  return atLeast(useRole(), "agent");
}

/** The most conversations "select every conversation" loads and selects at once. */
export const SELECT_ALL_MAX = 1000;

type MailList = {
  data?: InfiniteData<Page<MailThread>>;
  hasNextPage: boolean;
  fetchNextPage: () => Promise<{ data?: InfiniteData<Page<MailThread>>; hasNextPage: boolean; isError: boolean }>;
};

/**
 * Selects every conversation of the list in view, its remaining pages loaded first, up to
 * SELECT_ALL_MAX. Another list (listKey) or stop() ends a run: it loads and selects nothing more.
 */
export function useSelectEvery(list: MailList, listKey: string, select: (ids: Set<string>) => void) {
  const [running, setRunning] = useState(false);
  // Each run, each stop and each new list takes the next number; a run goes on while it holds the latest.
  // A layout effect, so the number moves before the list's observer switches to the new query.
  const run = useRef(0);
  useLayoutEffect(() => {
    run.current++;
    setRunning(false);
  }, [listKey]);
  const stop = () => {
    run.current++;
    setRunning(false);
  };
  const start = async () => {
    const mine = ++run.current;
    setRunning(true);
    try {
      let pages = list.data?.pages ?? [];
      let more = list.hasNextPage;
      while (more && pages.reduce((n, p) => n + p.data.length, 0) < SELECT_ALL_MAX) {
        const r = await list.fetchNextPage();
        if (mine !== run.current) return;
        if (r.isError || !r.data) break;
        pages = r.data.pages;
        more = r.hasNextPage;
      }
      select(new Set(pages.flatMap((p) => p.data).slice(0, SELECT_ALL_MAX).map((x) => x.id)));
    } finally {
      if (mine === run.current) setRunning(false);
    }
  };
  return { running, start, stop };
}

/** The most conversations one POST /v1/collab/threads/actions takes. */
export const ACTION_MAX = 100;

/** One request per hundred conversations, so a whole folder selected can be acted on at once. */
async function actInChunks(v: ThreadActionVars): Promise<{ threads: MailThread[] }> {
  const threads: MailThread[] = [];
  for (let i = 0; i < v.ids.length; i += ACTION_MAX) {
    const r = await api.collab.threads.action({ thread_ids: v.ids.slice(i, i + ACTION_MAX), action: v.action, folder_id: v.folderId, category: v.category, until: v.until });
    threads.push(...(r?.threads ?? []));
  }
  return { threads };
}

export type ThreadActionVars = { ids: string[]; action: MailThreadAction; folderId?: string; category?: string; until?: string };

/** Applies an action to conversations: in the cache (and the sidebar's numbers) at once, then the API; a refusal puts everything back. */
export function useThreadAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: actInChunks,
    onMutate: async (v) => {
      await Promise.all([qc.cancelQueries({ queryKey: qk.mailThreadLists }), qc.cancelQueries({ queryKey: qk.mailCounts })]);
      const snap = snapshotThreads(qc, v.ids);
      const ids = new Set(v.ids);
      // The sidebar's numbers follow at once (a conversation opened reads as read there too).
      const before = cachedThreads(qc, ids);
      const accounts = qc.getQueryData<MailAccount[]>(qk.mailAccounts) ?? [];
      const addresses = Object.fromEntries(accounts.filter((a) => aliasesOf(a).length).map((a) => [a.id, ownEmails(a)]));
      const handling = new Set(accounts.filter(tracksHandling).map((a) => a.id));
      qc.setQueryData<MailCounts>(qk.mailCounts, (c) => (c ? countsAfter(c, before, v.action, cachedFolders(qc), v.folderId, addresses, v.category, v.until, handling) : c));
      mapThreads(qc, ids, (t) => applyAction(t, v.action, v.folderId, v.category, v.until));
      dropFromLists(qc, ids, v.action, v.folderId, v.category);
      return { snap };
    },
    onError: (_e, v, ctx) => {
      if (ctx) restore(qc, ctx.snap);
      // Later requests of a long selection may have been refused after earlier ones went through.
      if (v.ids.length > ACTION_MAX) void qc.invalidateQueries({ queryKey: qk.mailThreadLists });
    },
    onSuccess: (r: { threads: MailThread[] }) => patchThreads(qc, r?.threads ?? []),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.mailCounts });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

/** A conversation's assignees before and after a change from the list. */
export type AssignChange = { id: string; before: string[]; ids: string[] };

/**
 * The changes that give conversations new assignees from their own (`next`), leaving out those
 * that stay the same.
 */
export function assignChanges(threads: MailThread[], next: (ids: string[]) => string[]): AssignChange[] {
  return threads.flatMap((t) => {
    const before = t.assignees.map((a) => a.id);
    const ids = next(before);
    return ids.length === before.length && ids.every((id) => before.includes(id)) ? [] : [{ id: t.id, before, ids }];
  });
}

/**
 * Changes who is assigned to conversations from the list, several at once
 * (PUT /v1/collab/threads/{id}/assignees replaces them, one conversation per call).
 */
export function useAssignThreads() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (changes: AssignChange[]) => Promise.all(changes.map((c) => api.collab.threads.assign(c.id, c.ids))),
    onSuccess: (ds) => {
      for (const d of ds) qc.setQueryData(qk.mailThread(d.thread.id), d);
      patchThreads(qc, ds.map((d) => d.thread));
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.mailCounts });
      void qc.invalidateQueries({ queryKey: qk.mailThreadLists });
    },
  });
}
