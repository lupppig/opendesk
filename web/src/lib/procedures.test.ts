import { describe, expect, it } from "vitest";
import { NO_ACTIONS, actionKinds, orderedStatuses, procedureProblems } from "./procedures";

describe("procedureProblems", () => {
  it("checks the server's lengths", () => {
    expect(procedureProblems({ name: "Refunds", when: "A refund", instructions: "Steps" })).toEqual({});
    expect(procedureProblems({ name: " ", when: "ab", instructions: "x".repeat(8001) })).toEqual({ name: true, when: true, instructions: true });
  });
});

describe("actionKinds", () => {
  it("lists what a run may do, in the editor's order", () => {
    expect(actionKinds(undefined)).toEqual([]);
    expect(actionKinds(NO_ACTIONS)).toEqual([]);
    expect(actionKinds({ ...NO_ACTIONS, ask_tools: true, unassign: true, reply: true })).toEqual(["reply", "assign", "ask_tools"]);
    expect(actionKinds({ ...NO_ACTIONS, assign_user_ids: ["u1"], statuses: ["pending"], priority: true })).toEqual(["assign", "status", "priority"]);
  });

  it("orders statuses as the app does", () => {
    expect(orderedStatuses(["solved", "pending", "open"])).toEqual(["open", "pending", "solved"]);
  });
});
