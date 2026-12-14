// The agent's procedures on the client (contracts/agent.md "Procedures"): the
// server's limits and what a run may do. A wiki page becomes a procedure's
// instructions through htmlToMarkdown (lib/markdown.ts).

import type { ProcedureActions, TicketStatus } from "@/lib/api/types";

export const MAX_PROCEDURES = 50;
export const PROCEDURE_NAME_MAX = 80;
export const PROCEDURE_WHEN_MIN = 3;
export const PROCEDURE_WHEN_MAX = 300;
export const PROCEDURE_INSTRUCTIONS_MAX = 8000;

/** Why a procedure's fields can't be saved, per field; empty when they can. */
export function procedureProblems(p: { name: string; when: string; instructions: string }): { name?: true; when?: true; instructions?: true } {
  const name = p.name.trim().length;
  const when = p.when.trim().length;
  const ins = p.instructions.trim().length;
  return {
    ...(name < 1 || name > PROCEDURE_NAME_MAX ? { name: true as const } : {}),
    ...(when < PROCEDURE_WHEN_MIN || when > PROCEDURE_WHEN_MAX ? { when: true as const } : {}),
    ...(ins < 1 || ins > PROCEDURE_INSTRUCTIONS_MAX ? { instructions: true as const } : {}),
  };
}

/** A procedure's runs do nothing beyond notes, raising priority and connected tools. */
export const NO_ACTIONS: ProcedureActions = { reply: false, assign_team_ids: [], assign_user_ids: [], unassign: false, statuses: [], priority: false, ask_tools: false };

/** The kinds of change the actions allow, in the order the editor shows them. */
export type ActionKind = "reply" | "assign" | "status" | "priority" | "ask_tools";

export function actionKinds(a: ProcedureActions | undefined): ActionKind[] {
  if (!a) return [];
  const out: ActionKind[] = [];
  if (a.reply) out.push("reply");
  if (a.assign_team_ids.length || a.assign_user_ids.length || a.unassign) out.push("assign");
  if (a.statuses.length) out.push("status");
  if (a.priority) out.push("priority");
  if (a.ask_tools) out.push("ask_tools");
  return out;
}

const STATUS_ORDER: TicketStatus[] = ["open", "pending", "on_hold", "solved", "closed"];

/** Statuses once each, in their usual order. */
export function orderedStatuses(list: TicketStatus[]): TicketStatus[] {
  return STATUS_ORDER.filter((s) => list.includes(s));
}
