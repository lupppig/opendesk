import { describe, expect, it } from "vitest";
import {
  actionFitsTrigger,
  actionLabel,
  actionNeedsValue,
  aiActions,
  callFields,
  durationFields,
  durationHours,
  durationOpLabel,
  durationParts,
  fieldLabel,
  hasWaitCondition,
  isPhraseOp,
  mergeWindows,
  newAction,
  offered,
  opLabel,
  opsFor,
  phrases,
  sentimentLabel,
  triggerLabel,
  validDuration,
  validMergeWindow,
  validPhrases,
} from "./automation";

describe("call conditions", () => {
  it("labels the call trigger and fields, with is / is not, and contains for lines and labels", () => {
    expect(triggerLabel.call_ended).toBe("A call ends");
    expect(fieldLabel.call_time).toBe("Call time");
    expect(callFields.has("call_outcome")).toBe(true);
    expect(callFields.has("subject")).toBe(false);
    expect(opsFor("call_outcome")).toEqual(["equals", "not_equals"]);
    expect(opsFor("call_line")).toEqual(["equals", "not_equals", "contains", "not_contains"]);
  });
});

describe("time conditions", () => {
  it("labels the time trigger and durations, compared with more or less than", () => {
    expect(triggerLabel.time).toBe("Time passes");
    expect(fieldLabel.hours_since_update).toBe("Time since last update");
    expect(durationFields.has("hours_since_agent_reply")).toBe(true);
    expect(durationFields.has("status")).toBe(false);
    expect(opsFor("hours_since_status")).toEqual(["gt", "lt"]);
    expect(durationOpLabel.gt).toBe("is more than");
  });

  it("stores whole hours from 1 to a year, shown in days when they are whole days", () => {
    expect(validDuration("72")).toBe(true);
    expect(validDuration("0")).toBe(false);
    expect(validDuration("8761")).toBe(false);
    expect(validDuration("1.5")).toBe(false);
    expect(durationParts("72")).toEqual({ n: "3", unit: "days" });
    expect(durationParts("36")).toEqual({ n: "36", unit: "hours" });
    expect(durationHours("3", "days")).toBe("72");
    expect(durationHours("5", "hours")).toBe("5");
    expect(durationHours("", "days")).toBe("");
  });

  it("needs a more than duration on a time automation", () => {
    expect(hasWaitCondition([{ field: "status", op: "equals" }, { field: "hours_since_update", op: "gt" }])).toBe(true);
    expect(hasWaitCondition([{ field: "hours_since_update", op: "lt" }])).toBe(false);
    expect(hasWaitCondition([])).toBe(false);
  });
});

describe("automation AI helpers", () => {
  it("offers AI actions only when AI is on, but keeps one in use", () => {
    const keys = ["add_tag", "ai_triage"] as const;
    expect(offered([...keys], aiActions, false)).toEqual(["add_tag"]);
    expect(offered([...keys], aiActions, true)).toEqual(["add_tag", "ai_triage"]);
    expect(offered([...keys], aiActions, false, "ai_triage")).toEqual(["add_tag", "ai_triage"]);
  });

  it("offers is / is not for sentiment and needs no value for triage", () => {
    expect(opsFor("sentiment")).toEqual(["equals", "not_equals"]);
    expect(actionNeedsValue("ai_triage")).toBe(false);
    expect(actionNeedsValue("set_field")).toBe(false);
    expect(actionNeedsValue("delete_ticket")).toBe(false);
    expect(actionNeedsValue("assign_replier")).toBe(false);
    expect(sentimentLabel("frustrated")).toBe("Frustrated");
    expect(sentimentLabel("custom")).toBe("custom");
  });
});

describe("automation labels", () => {
  it("reads every label from the catalogs", () => {
    expect(triggerLabel.ticket_created).toBe("A ticket is created");
    expect(opLabel.not_contains).toBe("doesn't contain");
    expect(actionLabel.add_tag).toBe("Add label");
    expect(actionLabel.remove_tag).toBe("Remove label");
    expect(fieldLabel.tag).toBe("Label");
    expect(fieldLabel.from_email).toBe("Sender email");
    expect(Object.keys(fieldLabel)).toContain("sentiment");
    expect(Object.keys(actionLabel).slice(-2)).toEqual(["ai_triage", "run_procedure"]);
    expect(actionLabel.set_field).toBe("Set field");
    expect(actionLabel.delete_ticket).toBe("Delete ticket");
    expect(actionLabel.assign_replier).toBe("Assign to the agent who replied");
    expect(opLabel.any).toBe("contains any of");
    expect(opLabel.none).toBe("contains none of");
  });
});

describe("phrase lists", () => {
  it("offers contains any of and none of on text fields and the address written to only", () => {
    for (const f of ["subject", "body", "from_email", "received_at"] as const) expect(opsFor(f)).toEqual(expect.arrayContaining(["any", "none"]));
    for (const f of ["status", "channel", "tag", "sentiment", "ai_decide"] as const) expect(opsFor(f)).not.toContain("any");
    expect(isPhraseOp("none")).toBe(true);
    expect(isPhraseOp("not_contains")).toBe(false);
  });

  it("reads one phrase per line, trimmed, without empty lines", () => {
    expect(phrases("  Your order has shipped \r\n\n\tnewsletter  \n   \ninvoice ")).toEqual(["Your order has shipped", "newsletter", "invoice"]);
    expect(phrases(" \n ")).toEqual([]);
  });

  it("takes 1 to 100 phrases of up to 500 characters, 5000 in all", () => {
    expect(validPhrases("refund")).toBe(true);
    expect(validPhrases(" \n \n ")).toBe(false);
    expect(validPhrases(Array.from({ length: 100 }, (_, i) => `p${i}`).join("\n"))).toBe(true);
    expect(validPhrases(Array.from({ length: 101 }, (_, i) => `p${i}`).join("\n"))).toBe(false);
    expect(validPhrases("x".repeat(500))).toBe(true);
    expect(validPhrases("x".repeat(501))).toBe(false);
    expect(validPhrases(Array.from({ length: 11 }, () => "x".repeat(500)).join("\n"))).toBe(false);
  });
});

describe("merge into the contact's open ticket", () => {
  it("starts at 7 days with the same subject, and runs only when a ticket is created", () => {
    expect(actionLabel.merge_into_open_ticket).toBe("Merge into the contact's open ticket");
    expect(newAction("merge_into_open_ticket")).toEqual({ type: "merge_into_open_ticket", value: "7", same_subject: true });
    expect(newAction("add_tag")).toEqual({ type: "add_tag", value: "" });
    expect(actionFitsTrigger("merge_into_open_ticket", "ticket_created")).toBe(true);
    for (const t of ["customer_replied", "agent_replied", "ticket_updated"] as const) {
      expect(actionFitsTrigger("merge_into_open_ticket", t)).toBe(false);
      expect(actionFitsTrigger("add_tag", t)).toBe(true);
    }
  });

  it("lets Ollie run a procedure on every trigger but ticket_updated", () => {
    expect(actionLabel.run_procedure).toBe("Ollie runs a procedure");
    for (const t of ["ticket_created", "customer_replied", "agent_replied", "call_ended"] as const) expect(actionFitsTrigger("run_procedure", t)).toBe(true);
    expect(actionFitsTrigger("run_procedure", "ticket_updated")).toBe(false);
  });

  it("sends a webhook on every trigger, which needs one chosen and is not an AI action", () => {
    expect(actionLabel.send_webhook).toBe("Send webhook");
    expect(newAction("send_webhook")).toEqual({ type: "send_webhook", value: "" });
    expect(actionNeedsValue("send_webhook")).toBe(true);
    expect(aiActions.has("send_webhook")).toBe(false);
    for (const t of ["ticket_created", "customer_replied", "agent_replied", "ticket_updated", "call_ended"] as const) expect(actionFitsTrigger("send_webhook", t)).toBe(true);
  });

  it("forwards the email on every trigger, with its files by default and the note optional", () => {
    expect(actionLabel.forward_email).toBe("Forward the email to");
    expect(newAction("forward_email")).toEqual({ type: "forward_email", value: "", to: [], include_attachments: true });
    expect(actionNeedsValue("forward_email")).toBe(false);
    expect(aiActions.has("forward_email")).toBe(false);
    for (const t of ["ticket_created", "customer_replied", "agent_replied", "ticket_updated", "call_ended"] as const) expect(actionFitsTrigger("forward_email", t)).toBe(true);
  });

  it("takes a window of 1 to 30 whole days, and offers one saved outside the choices", () => {
    for (const v of ["1", "7", "30"]) expect(validMergeWindow(v)).toBe(true);
    for (const v of ["", "0", "31", "1.5", "-2", " 7"]) expect(validMergeWindow(v)).toBe(false);
    expect(mergeWindows("7")).toEqual([1, 2, 3, 7, 14, 30]);
    expect(mergeWindows("10")).toEqual([1, 2, 3, 7, 10, 14, 30]);
    expect(mergeWindows("99")).toEqual([1, 2, 3, 7, 14, 30]);
  });
});
