import { describe, expect, it } from "vitest";
import { installMock } from "./index";
import { dispatch } from "./router";
import { db } from "./db";
import { socketFactory, teammatePresence } from "./gateway";

async function call(method: string, path: string, body?: unknown) {
  const ws = db.workspaces[0]?.workspace.id;
  const r = await dispatch(`http://mock${path}`, {
    method,
    body: body ? JSON.stringify(body) : undefined,
    headers: ws ? { "OD-Workspace": ws } : {},
  });
  return { status: r.status, body: r.status === 204 ? null : await r.json() };
}

describe("mock backend", () => {
  installMock();

  it("turns off files in the widget", async () => {
    expect((await call("GET", "/v1/widget/settings")).body.attachments).toBe(true);
    expect((await call("PATCH", "/v1/widget/settings", { attachments: "no" })).status).toBe(422);
    const off = (await call("PATCH", "/v1/widget/settings", { attachments: false })).body;
    expect(off.attachments).toBe(false);
  });

  it("takes voice messages of up to the picked length", async () => {
    expect((await call("GET", "/v1/widget/settings")).body).toMatchObject({ voice_messages: false, voice_max_seconds: 60 });
    for (const bad of [4, 301, 30.5, "60"]) {
      expect((await call("PATCH", "/v1/widget/settings", { voice_max_seconds: bad })).status, JSON.stringify(bad)).toBe(422);
    }
    const w = (await call("PATCH", "/v1/widget/settings", { voice_messages: true, voice_max_seconds: 120 })).body;
    expect(w).toMatchObject({ voice_messages: true, voice_max_seconds: 120 });
  });

  it("limits the widget's files to the picked types", async () => {
    expect((await call("GET", "/v1/widget/settings")).body.attachment_types).toEqual([]);
    for (const bad of [["svg"], ["png", "exe"], "png"]) {
      expect((await call("PATCH", "/v1/widget/settings", { attachment_types: bad })).status, JSON.stringify(bad)).toBe(422);
    }
    const w = (await call("PATCH", "/v1/widget/settings", { attachments: true, attachment_types: ["pdf", "jpg", "pdf"] })).body;
    expect(w.attachment_types).toEqual(["jpg", "pdf"]);
    expect((await call("PATCH", "/v1/widget/settings", { attachment_types: [] })).body.attachment_types).toEqual([]);
  });

  it("breaks reports down by team and brand, and narrows them", async () => {
    const range = "from=2026-09-12&to=2026-10-11";
    const all = (await call("GET", `/v1/reports/overview?${range}`)).body;
    expect(all.by_team.length).toBeGreaterThan(1);
    expect(all.by_team.some((r: { team_id: string | null }) => r.team_id === null)).toBe(true);
    // Margin, Pressroom and Lumen (tickets written to its alias of the Support mailbox).
    expect(all.by_brand.length).toBe(3);
    const team = all.by_team.find((r: { team_id: string | null }) => r.team_id)!.team_id;
    const one = (await call("GET", `/v1/reports/overview?${range}&team_id=${team}`)).body;
    expect(one.by_team.map((r: { team_id: string }) => r.team_id)).toEqual([team]);
    expect(one.created).toBeLessThan(all.created);
    const brand = all.by_brand[0].brand_id;
    const b = (await call("GET", `/v1/reports/overview?${range}&brand_id=${brand}&team_id=none`)).body;
    expect(b.by_brand.map((r: { brand_id: string }) => r.brand_id)).toEqual([brand]);
    expect((await call("GET", `/v1/reports/overview?${range}&team_id=nope`)).status).toBe(422);
  });

  it("reports each agent's work to admins, and only your own to other members", async () => {
    const range = "from=2026-09-12&to=2026-10-11";
    const all = (await call("GET", `/v1/reports/agents?${range}`)).body;
    const ws = db.workspaces[0];
    const roster = ws.members.filter((m) => m.role !== "viewer").map((m) => m.user_id);
    expect(all.online_time).toBe("all");
    expect(all.data.map((r: { user: { id: string } }) => r.user.id).sort()).toEqual([...roster].sort());
    expect(all.data.every((r: { online_minutes: number | null }) => r.online_minutes !== null)).toBe(true);
    const solved = all.data.map((r: { solved: number }) => r.solved);
    expect(solved).toEqual([...solved].sort((a: number, b: number) => b - a));
    const team = ws.teams.find((t) => t.members.some((m) => m.role !== "observer"))!;
    const one = (await call("GET", `/v1/reports/agents?${range}&team_id=${team.id}`)).body;
    expect(one.data.length).toBeLessThanOrEqual(team.members.length);
    expect(one.data.every((r: { user: { id: string } }) => team.members.some((m) => m.user_id === r.user.id && m.role !== "observer"))).toBe(true);
    expect((await call("GET", `/v1/reports/agents?${range}&team_id=nope`)).status).toBe(422);
    // An agent sees only their own row, with the figures an admin sees on it.
    const me = db.meId;
    const agent = ws.members.find((m) => m.role === "agent")!.user_id;
    db.meId = agent;
    try {
      const mine = (await call("GET", `/v1/reports/agents?${range}`)).body;
      expect(mine.online_time).toBe("self");
      expect(mine.data).toEqual(all.data.filter((r: { user: { id: string } }) => r.user.id === agent));
      expect(mine.data[0].online_minutes).not.toBeNull();
    } finally {
      db.meId = me;
    }
  });

  it("shows nobody's online time once the workspace turns it off, keeping each member's rows", async () => {
    const range = "from=2026-09-12&to=2026-10-11";
    const ws = db.workspaces[0];
    const before = ws.workspace.settings;
    try {
      expect((await call("PATCH", "/v1/workspace", { settings: { agent_online_time: false } })).status).toBe(200);
      const all = (await call("GET", `/v1/reports/agents?${range}`)).body;
      expect(all.online_time).toBe("off");
      expect(all.data.length).toBe(ws.members.filter((m) => m.role !== "viewer").length);
      expect(all.data.every((r: { online_minutes: number | null }) => r.online_minutes === null)).toBe(true);
      const me = db.meId;
      const agent = ws.members.find((m) => m.role === "agent")!.user_id;
      db.meId = agent;
      try {
        const mine = (await call("GET", `/v1/reports/agents?${range}`)).body;
        expect(mine.online_time).toBe("off");
        expect(mine.data.map((r: { user: { id: string } }) => r.user.id)).toEqual([agent]);
      } finally {
        db.meId = me;
      }
    } finally {
      ws.workspace.settings = before;
    }
  });

  it("gives collections and articles a brand, and scopes help centers by it", async () => {
    const brands = (await call("GET", "/v1/brands")).body.data as { id: string; slug: string; is_default: boolean }[];
    const press = brands.find((b) => b.slug === "pressroom")!;
    expect((await call("POST", "/v1/kb/collections", { name: "X", brand_id: "nope" })).status).toBe(422);
    const col = (await call("POST", "/v1/kb/collections", { name: "Press only", description: "", brand_id: press.id })).body;
    expect(col.brand_id).toBe(press.id);
    const art = (await call("POST", "/v1/kb/articles", { title: "Press article", collection_id: col.id, body_html: "<p>Hi</p>", status: "published" })).body;
    const forDefault = (await call("GET", `/v1/kb/articles?for_brand_id=${brands.find((b) => b.is_default)!.id}`)).body.data as { id: string }[];
    expect(forDefault.some((a) => a.id === art.id)).toBe(false);
    const own = (await call("GET", `/v1/kb/articles?brand_id=${press.id}`)).body.data as { id: string }[];
    expect(own.some((a) => a.id === art.id)).toBe(true);
    const home = (await call("GET", "/v1/public/help/margin")).body;
    expect(home.collections.some((c: { id: string }) => c.id === col.id)).toBe(false);
    expect(home.logo_url).toBeTruthy();
    const shared = (await call("PATCH", `/v1/kb/collections/${col.id}`, { brand_id: null })).body;
    expect(shared.brand_id).toBeNull();
    expect((await call("PATCH", `/v1/kb/articles/${art.id}`, { brand_id: "nope" })).status).toBe(422);
  });

  it("pauses an SLA while the ticket waits on the customer, when the policy says so", async () => {
    const tickets = (await call("GET", "/v1/tickets?status=open&limit=100")).body.data as { id: string; sla: { policy_id: string } | null }[];
    const t = tickets.find((x) => x.sla)!;
    const policy = t.sla!.policy_id;
    // Off by default: pending changes nothing.
    let got = (await call("PATCH", `/v1/tickets/${t.id}`, { status: "pending" })).body;
    expect(got.sla.paused_at).toBeNull();
    // Turned on, the waiting ticket pauses; open again, it resumes with its due dates moved.
    await call("PATCH", `/v1/sla-policies/${policy}`, { pause_while_waiting: true });
    got = (await call("GET", `/v1/tickets/${t.id}`)).body;
    expect(got.sla.paused_at).toEqual(expect.any(String));
    got = (await call("PATCH", `/v1/tickets/${t.id}`, { status: "open" })).body;
    expect(got.sla.paused_at).toBeNull();
    got = (await call("PATCH", `/v1/tickets/${t.id}`, { status: "on_hold" })).body;
    expect(got.sla.paused_at).toEqual(expect.any(String));
    await call("PATCH", `/v1/sla-policies/${policy}`, { pause_while_waiting: false });
    expect((await call("GET", `/v1/tickets/${t.id}`)).body.sla.paused_at).toBeNull();
  });

  it("breaks each sidebar row's tickets down into awaiting, urgent and overdue", async () => {
    const c = (await call("GET", "/v1/tickets/counts")).body;
    const keys = ["ticket_folder:unassigned", "ticket_folder:mine", "ticket_folder:open", "ticket_folder:pending", "team:mine",
      ...Object.keys(c.teams).map((id) => `team:${id}`), ...Object.keys(c.views).map((id) => `view:${id}`),
      ...Object.keys(c.mailboxes).flatMap((id) => ["unassigned", "mine", "open", "pending"].map((f) => `mailbox:${id}:${f}`))];
    expect(Object.keys(c.stats).sort()).toEqual(keys.sort());
    const open = c.stats["ticket_folder:open"];
    expect(open.urgent).toBeLessThanOrEqual(c.open);
    expect(open.awaiting).toBeGreaterThan(0);
    expect(open.urgent).toBeGreaterThan(0);
    // A view's stats cover its own tickets.
    for (const id of Object.keys(c.views)) {
      const s = c.stats[`view:${id}`];
      expect(Math.max(s.awaiting, s.urgent, s.overdue)).toBeLessThanOrEqual(c.views[id]);
    }
  });

  it("summarizes a whole list, every page of it", async () => {
    const all = (await call("GET", "/v1/tickets?status=open,pending&limit=100")).body.data as { priority: string }[];
    const s = (await call("GET", "/v1/tickets/summary?status=open,pending&sort=due&limit=1")).body;
    expect(s).toMatchObject({ complete: true, total: all.length, urgent: all.filter((t) => t.priority === "urgent").length });
    expect(s.awaiting + s.overdue + s.due_soon).toBeGreaterThan(0);
    expect((await call("GET", "/v1/tickets/summary?q=sso")).body).toMatchObject({ complete: false, total: 0 });
  });

  it("updates every ticket matching a bulk query", async () => {
    const open = (await call("GET", "/v1/tickets?status=open")).body.data as { id: string }[];
    const result = await call("POST", "/v1/tickets/bulk", { query: { status: ["open"] }, patch: { priority: "high" } });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ data: [], deleted: 0 });
    expect(result.body.updated).toBeGreaterThan(0);
    expect((await call("GET", `/v1/tickets/${open[0]!.id}`)).body.priority).toBe("high");
  });

  it("leaves out tickets of chosen contacts and companies, in lists and views", async () => {
    type Row = { id: string; contact: { id: string } | null };
    const all = (await call("GET", "/v1/tickets?limit=100")).body.data as Row[];
    const contacts = (await call("GET", "/v1/contacts?limit=100")).body.data as { id: string; company: { id: string } | null }[];
    const companyOf = (t: Row) => contacts.find((c) => c.id === t.contact?.id)?.company?.id;
    const from = all.find((t) => companyOf(t));
    expect(from).toBeDefined();
    const contactId = from!.contact!.id;
    const companyId = companyOf(from!)!;

    const notContact = (await call("GET", `/v1/tickets?contact_not=${contactId}&limit=100`)).body.data as Row[];
    expect(notContact.length).toBeGreaterThan(0);
    for (const t of notContact) expect(t.contact?.id).not.toBe(contactId);
    const notCompany = (await call("GET", `/v1/tickets?company_not=${companyId}&limit=100`)).body.data as Row[];
    expect(notCompany.length).toBeGreaterThan(0);
    expect(notCompany.map((t) => t.id)).not.toContain(from!.id);
    for (const t of notCompany) if (companyOf(t)) expect(companyOf(t)).not.toBe(companyId);

    const v = (await call("POST", "/v1/views", { name: "Not them", shared: true, filters: { company_not: companyId } })).body;
    const inView = (await call("GET", `/v1/tickets?view_id=${v.id}&limit=100`)).body.data as Row[];
    expect(inView.map((t) => t.id)).toEqual(notCompany.map((t) => t.id));
  });

  it("serves every list endpoint the app reads", async () => {
    for (const path of [
      "/v1/me", "/v1/tickets", "/v1/tickets/counts", "/v1/tickets/summary", "/v1/contacts", "/v1/companies", "/v1/tags", "/v1/views",
      "/v1/sla-policies", "/v1/automations", "/v1/mailboxes", "/v1/members", "/v1/invitations", "/v1/teams",
      "/v1/api-keys", "/v1/webhooks", "/v1/audit-logs", "/v1/notifications", "/v1/kb/collections", "/v1/kb/articles",
      "/v1/saved-replies", "/v1/me/sessions", "/v1/widget/settings", "/v1/workspace", "/v1/search?q=sso",
      "/v1/reports/overview?from=2026-09-12&to=2026-10-11", "/v1/reports/agents?from=2026-09-12&to=2026-10-11", "/v1/public/help/margin", "/v1/auth/config",
      "/v1/integrations", "/v1/integrations/catalog", "/v1/ticket-panels",
      "/v1/support-channels/providers", "/v1/support-channels/connections", "/v1/support-channels/destinations",
    ]) {
      expect((await call("GET", path)).status, path).toBe(200);
    }
    // The survey token rides in the body.
    expect((await call("POST", "/v1/public/csat/survey", { token: "demo" })).status).toBe(200);
  });

  it("serves views in sections and keeps a view's section as the API does", async () => {
    const seeded = (await call("GET", "/v1/views")).body.data as { section: string | null }[];
    expect(new Set(seeded.map((v) => v.section).filter(Boolean))).toEqual(new Set(["Escalations"]));
    const v = (await call("POST", "/v1/views", { name: "Refunds", shared: true, section: "  Billing   and plans " })).body;
    expect(v.section).toBe("Billing and plans");
    expect((await call("PATCH", `/v1/views/${v.id}`, { name: "Refunds due" })).body.section).toBe("Billing and plans");
    expect((await call("PATCH", `/v1/views/${v.id}`, { section: "x".repeat(61) })).status).toBe(422);
    expect((await call("PATCH", `/v1/views/${v.id}`, { section: "<b>x</b>" })).status).toBe(422);
    expect((await call("PATCH", `/v1/views/${v.id}`, { section: "  " })).body.section).toBeNull();
    expect((await call("PATCH", `/v1/views/${v.id}`, { section: "Delivery" })).body.section).toBe("Delivery");
    expect((await call("PATCH", `/v1/views/${v.id}`, { section: null })).body.section).toBeNull();
  });

  it("gives a view section an icon that its views carry, and takes it along on a rename", async () => {
    const make = async (name: string, section: string) => (await call("POST", "/v1/views", { name, shared: true, section })).body;
    const a = await make("Damaged", "After sales");
    const b = await make("Returns", "after SALES");
    const star = { kind: "emoji", value: "⭐", color: null };
    expect((await call("PATCH", "/v1/view-sections", { section: "Nowhere", icon: star })).status).toBe(404);
    expect((await call("PATCH", "/v1/view-sections", { section: "After sales", icon: { kind: "icon", value: "rocket" } })).status).toBe(422);
    const set = (await call("PATCH", "/v1/view-sections", { section: "After sales", icon: star })).body;
    expect(set).toEqual({ name: "After sales", icon: star, views: 2 });
    const listed = async (id: string) => ((await call("GET", "/v1/views")).body.data as { id: string; section: string | null; section_icon: unknown }[]).find((v) => v.id === id)!;
    expect((await listed(b.id)).section_icon).toEqual(star);
    // A view joining the section takes its icon; leaving it, loses it.
    const c = await make("Claims", "AFTER sales");
    expect(c.section_icon).toEqual(star);
    expect((await call("PATCH", `/v1/views/${c.id}`, { section: null })).body.section_icon).toBeNull();
    // Renamed: every view takes the name, and the icon goes with it.
    expect((await call("PATCH", "/v1/view-sections", { section: "after sales", name: "Post sale" })).body).toEqual({ name: "Post sale", icon: star, views: 2 });
    expect(await listed(a.id)).toMatchObject({ section: "Post sale", section_icon: star });
    expect((await call("PATCH", "/v1/view-sections", { section: "Post sale", icon: null })).body.icon).toBeNull();
    expect((await listed(a.id)).section_icon).toBeNull();
    for (const v of [a, b, c]) await call("DELETE", `/v1/views/${v.id}`);
  });

  it("keeps an automation's phrase list one trimmed phrase per line", async () => {
    const action = [{ type: "set_status", value: "closed" }];
    const made = await call("POST", "/v1/automations", {
      name: "Carrier mail",
      trigger: "ticket_created",
      conditions: [{ field: "subject", op: "any", value: " Your parcel \r\n\nhas shipped \n" }],
      actions: action,
    });
    expect(made.status).toBe(201);
    expect(made.body.conditions[0]).toEqual({ field: "subject", op: "any", value: "Your parcel\nhas shipped" });
    const empty = await call("POST", "/v1/automations", { name: "x", trigger: "ticket_created", conditions: [{ field: "body", op: "none", value: " \n " }], actions: action });
    expect(empty.status).toBe(422);
    const status = await call("POST", "/v1/automations", { name: "x", trigger: "ticket_created", conditions: [{ field: "status", op: "any", value: "open" }], actions: action });
    expect(status.status).toBe(422);
  });

  it("gives views an emoji, an icon or one or two characters, with a colour", async () => {
    const seeded = (await call("GET", "/v1/views")).body.data as { icon?: { kind: string } | null }[];
    expect(new Set(seeded.map((v) => v.icon?.kind).filter(Boolean))).toEqual(new Set(["emoji", "icon", "text"]));
    const v = (await call("POST", "/v1/views", { name: "Refunds", icon: { kind: "emoji", value: " \u{1F4B8} ", color: "red" } })).body;
    expect(v.icon).toEqual({ kind: "emoji", value: "\u{1F4B8}", color: null });
    const patch = async (icon: unknown) => call("PATCH", `/v1/views/${v.id}`, { icon });
    expect((await patch({ kind: "icon", value: "truck", color: "teal" })).body.icon).toEqual({ kind: "icon", value: "truck", color: "teal" });
    expect((await call("PATCH", `/v1/views/${v.id}`, { name: "Refunds due" })).body.icon).toEqual({ kind: "icon", value: "truck", color: "teal" });
    expect((await patch({ kind: "text", value: "PO", color: null })).body.icon).toEqual({ kind: "text", value: "PO", color: null });
    expect((await patch({ kind: "emoji", value: "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}" })).body.icon.value).toBe("\u{1F468}\u200D\u{1F469}\u200D\u{1F467}");
    const bad = [
      "\u{1F4B8}",
      { kind: "emoji", value: "a" },
      { kind: "emoji", value: "\u{1F4B8}\u{1F4B8}" },
      { kind: "icon", value: "rocket" },
      { kind: "icon", value: "truck", color: "Teal" },
      { kind: "text", value: "POS" },
      { kind: "text", value: "<" },
      { kind: "picture", value: "x" },
    ];
    for (const icon of bad) expect((await patch(icon)).status, JSON.stringify(icon)).toBe(422);
    expect((await patch(null)).body.icon).toBeNull();
    await call("DELETE", `/v1/views/${v.id}`);
  });

  it("keeps a merge action's window and subject option, on ticket_created only", async () => {
    const made = await call("POST", "/v1/automations", { name: "Follow-ups", trigger: "ticket_created", actions: [{ type: "merge_into_open_ticket", value: "" }] });
    expect(made.status).toBe(201);
    expect(made.body.actions).toEqual([{ type: "merge_into_open_ticket", value: "7", same_subject: true }]);
    const edited = await call("PATCH", `/v1/automations/${made.body.id}`, { actions: [{ type: "merge_into_open_ticket", value: "14", same_subject: false }] });
    expect(edited.body.actions).toEqual([{ type: "merge_into_open_ticket", value: "14", same_subject: false }]);
    expect((await call("PATCH", `/v1/automations/${made.body.id}`, { trigger: "customer_replied" })).status).toBe(422);
    expect((await call("GET", `/v1/automations/${made.body.id}`)).body.trigger).toBe("ticket_created");
    expect((await call("PATCH", `/v1/automations/${made.body.id}`, { actions: [{ type: "merge_into_open_ticket", value: "31" }] })).status).toBe(422);
  });

  it("publishes contiguous events for mutations", async () => {
    const before = db.workspaces[0].seq;
    const t = (await call("GET", "/v1/tickets/%231072")).body;
    await call("PATCH", `/v1/tickets/${t.id}`, { status: "pending", tags: ["sso", "fresh"] });
    const ev = (await call("GET", `/v1/events?since=${before}`)).body;
    expect(ev.resync).toBe(false);
    const seqs = ev.data.map((e: { seq: number }) => e.seq);
    expect(seqs[0]).toBe(before + 1);
    expect(seqs).toEqual(seqs.map((_: number, i: number) => before + 1 + i));
    expect(ev.data.some((e: { type: string }) => e.type === "ticket.updated")).toBe(true);
  });

  it("connects integrations and links tickets", async () => {
    const created = await call("POST", "/v1/integrations", { provider: "github", token: "github_pat_example" });
    expect(created.status).toBe(201);
    expect(created.body.integration.status).toBe("connected");
    expect(created.body.integration.tools.some((x: { read_only: boolean }) => !x.read_only)).toBe(true);
    // Ask first: a lookup waits for approval and keeps its server's hint.
    const asked = await call("PATCH", `/v1/integrations/${created.body.integration.id}`, { ask_tools: ["search_issues"] });
    const search = asked.body.tools.find((x: { name: string }) => x.name === "search_issues");
    expect(search).toMatchObject({ read_only: false, read_only_hint: true, ask_first: true, enabled: true });
    expect(asked.body.tools.filter((x: { ask_first: boolean }) => x.ask_first)).toHaveLength(1);
    // Runs without asking: only writes, and asking first wins.
    const auto = await call("PATCH", `/v1/integrations/${created.body.integration.id}`, { auto_tools: ["create_issue", "search_issues", "get_issue"] });
    const runs = auto.body.tools.filter((x: { auto_run: boolean }) => x.auto_run).map((x: { name: string }) => x.name);
    expect(runs).toEqual(["create_issue"]);
    // Settings, AI: only the built-in changes that may run on their own.
    expect((await call("PATCH", "/v1/ai/settings", { assistant_auto: ["draft_reply"] })).status).toBe(422);
    const ai = await call("PATCH", "/v1/ai/settings", { assistant_auto: ["add_note", "add_note"] });
    expect(ai.body.assistant_auto).toEqual(["add_note"]);
    await call("PATCH", "/v1/ai/settings", { assistant_auto: [] });
    const oauth = await call("POST", "/v1/integrations", { provider: "sentry" });
    expect(oauth.body.authorize_url).toContain("/settings/integrations?connected=");
    expect((await call("POST", "/v1/integrations", { provider: "custom", url: "https://10.0.0.4/mcp" })).status).toBe(422);

    const t = (await call("GET", "/v1/tickets/%231072")).body;
    const before = db.workspaces[0].seq;
    const link = await call("POST", `/v1/tickets/${t.id}/links`, { url: "https://github.com/margin/app/issues/7", title: "SSO loop" });
    expect(link.status).toBe(201);
    expect((await call("POST", `/v1/tickets/${t.id}/links`, { url: "javascript:alert(1)" })).status).toBe(422);
    const ev = (await call("GET", `/v1/events?since=${before}`)).body.data.map((e: { type: string }) => e.type);
    expect(ev).toContain("ticket_link.created");
    expect(ev).toContain("activity.created");
    expect((await call("DELETE", `/v1/tickets/${t.id}/links/${link.body.id}`)).status).toBe(204);
    expect((await call("DELETE", `/v1/integrations/${created.body.integration.id}`)).status).toBe(204);
  });

  it("connects a support channel and routes a team to it", async () => {
    const created = await call("POST", "/v1/support-channels/connections", { provider: "slack", credentials: { bot_token: "xoxb-example", signing_secret: "secret" } });
    expect(created.status).toBe(201);
    const plain = await call("POST", "/v1/support-channels/destinations", { connection_id: created.body.id, external_channel_id: "C1" });
    expect(plain.status).toBe(201);
    expect(plain.body.include_notes).toBe(false);
    const team = (await call("GET", "/v1/teams")).body.data.find((x: { private: boolean }) => !x.private);
    const notes = await call("POST", "/v1/support-channels/destinations", { connection_id: created.body.id, team_id: team.id, external_channel_id: "C2", include_notes: true });
    expect(notes.body.include_notes).toBe(true);
    const urgent = await call("POST", "/v1/support-channels/destinations", { connection_id: created.body.id, team_id: team.id, priority: "urgent", external_channel_id: "C3" });
    expect(urgent.body.priority).toBe("urgent");
    expect((await call("DELETE", `/v1/support-channels/destinations/${plain.body.id}`)).status).toBe(204);
    expect((await call("DELETE", `/v1/support-channels/connections/${created.body.id}`)).status).toBe(204);
    expect((await call("GET", "/v1/support-channels/destinations")).body.data).toEqual([]);
  });

  it("connects Google Chat and discovers named spaces", async () => {
    const providers = (await call("GET", "/v1/support-channels/providers")).body.data;
    expect(providers.find((p: { key: string }) => p.key === "google_chat").fields).toContainEqual(
      expect.objectContaining({ name: "service_account_json", secret: true }),
    );
    const created = await call("POST", "/v1/support-channels/connections", {
      provider: "google_chat",
      credentials: { service_account_json: "{\"type\":\"service_account\"}" },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ provider: "google_chat", health_status: "action_required", external_account_name: "Margin Chat app" });
    expect(created.body).not.toHaveProperty("credentials");
    expect((await call("GET", `/v1/support-channels/connections/${created.body.id}/destinations`)).body.data).toEqual([
      { id: "spaces/AAAAsupport", name: "Support", kind: "space", available: true },
    ]);
    expect((await call("DELETE", `/v1/support-channels/connections/${created.body.id}`)).status).toBe(204);
  });

  it("connects Mattermost: finds its teams, then names the channels the bot is in", async () => {
    const providers = (await call("GET", "/v1/support-channels/providers")).body.data;
    const mm = providers.find((p: { key: string }) => p.key === "mattermost");
    expect(mm.fields).toContainEqual(expect.objectContaining({ name: "team_id", discovered: true }));
    expect(mm.fields).toContainEqual(expect.objectContaining({ name: "webhook_token", generated: true }));
    const found = await call("POST", "/v1/support-channels/providers/mattermost/accounts", { credentials: { server_url: "https://chat.example.com", bot_token: "t" } });
    expect(found.body.data.map((a: { name: string }) => a.name)).toEqual(["Margin", "Partners"]);
    expect((await call("POST", "/v1/support-channels/providers/mattermost/accounts", { credentials: { server_url: "http://chat.example.com", bot_token: "t" } })).status).toBe(422);
    const created = await call("POST", "/v1/support-channels/connections", {
      provider: "mattermost",
      credentials: { server_url: "https://chat.example.com", bot_token: "t", team_id: found.body.data[0].id },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ provider: "mattermost", external_account_id: found.body.data[0].id, health_status: "healthy" });
    expect((await call("GET", `/v1/support-channels/connections/${created.body.id}/destinations`)).body.data.map((d: { kind: string }) => d.kind)).toEqual(["channel", "private"]);
    expect((await call("DELETE", `/v1/support-channels/connections/${created.body.id}`)).status).toBe(204);
  });

  it("limits who may act from a destination: admins only, or chosen people", async () => {
    const created = await call("POST", "/v1/support-channels/connections", { provider: "slack", credentials: { bot_token: "t", signing_secret: "s" } });
    const route = await call("POST", "/v1/support-channels/destinations", { connection_id: created.body.id, external_channel_id: "C07ACCESS" });
    expect(route.body).toMatchObject({ min_role: "agent", allowed_user_ids: [] });
    const url = `/v1/support-channels/destinations/${route.body.id}`;
    expect((await call("PATCH", url, { min_role: "owner" })).status).toBe(422);
    expect((await call("PATCH", url, { min_role: "admin" })).body).toMatchObject({ min_role: "admin" });
    const picked = await call("PATCH", url, { min_role: "agent", allowed_user_ids: ["u1", "u1", "u2"] });
    expect(picked.body).toMatchObject({ min_role: "agent", allowed_user_ids: ["u1", "u2"] });
    expect((await call("PATCH", url, { min_role: "admin" })).status).toBe(422);
    expect((await call("PATCH", url, { allowed_user_ids: [] })).body.allowed_user_ids).toEqual([]);
    expect((await call("DELETE", `/v1/support-channels/connections/${created.body.id}`)).status).toBe(204);
  });

  it("sends presence_state when a ticket topic is joined", async () => {
    const [tid] = [...teammatePresence.keys()];
    const wid = db.workspaces[0].workspace.id;
    const sock = socketFactory("ws://mock", () => ({ token: "t" }));
    sock.connect();
    await new Promise((r) => setTimeout(r, 150));
    const ch = sock.channel(`ticket:${wid}:${tid}`, { watch: true });
    const got = new Promise((resolve) => ch.on("presence_state", resolve));
    ch.join();
    const state = (await got) as Record<string, unknown>;
    expect(Object.keys(state).length).toBeGreaterThan(0);
  });
});
