import { beforeAll, describe, expect, it } from "vitest";
import { installMock } from "./index";
import { dispatch } from "./router";
import { db } from "./db";

// Like the API (contracts/api.md "Workspace security"): the owner requires two-factor
// authentication, and a member without it is refused on the workspace's routes until they set it up.
async function call(method: string, path: string, uid: string, wid: string | null, body?: unknown) {
  const headers: Record<string, string> = { Authorization: `Bearer mock_access_${uid}_test` };
  if (wid) headers["OD-Workspace"] = wid;
  const r = await dispatch(`http://mock${path}`, { method, body: body ? JSON.stringify(body) : undefined, headers });
  return { status: r.status, body: r.status === 204 ? null : await r.json() };
}

describe("mock workspace two-factor requirement", () => {
  beforeAll(() => {
    localStorage.clear();
    installMock();
  });

  it("gates members without 2FA and lifts once they turn it on", async () => {
    const ws = db.workspaces[0];
    const wid = ws.workspace.id;
    const owner = ws.members.find((m) => m.role === "owner")!.user_id;
    const agent = ws.members.find((m) => m.role === "agent")!.user_id;
    for (const id of [owner, agent]) db.users.find((u) => u.id === id)!.totp_enabled = false;

    // The owner needs 2FA of their own first.
    expect((await call("PATCH", "/v1/workspace/security", owner, wid, { require_two_factor: true })).body.code).toBe("owner_two_factor_required");
    db.users.find((u) => u.id === owner)!.totp_enabled = true;
    // Only the owner changes it.
    expect((await call("PATCH", "/v1/workspace/security", agent, wid, { require_two_factor: true })).status).toBe(403);
    const on = await call("PATCH", "/v1/workspace/security", owner, wid, { require_two_factor: true });
    expect(on.body.require_two_factor).toBe(true);

    // Admins see who has 2FA; agents do not.
    const list = (await call("GET", "/v1/members", owner, wid)).body.data as { user: { id: string }; two_factor?: boolean }[];
    expect(list.find((m) => m.user.id === agent)?.two_factor).toBe(false);

    const refused = await call("GET", "/v1/tickets", agent, wid);
    expect([refused.status, refused.body.code]).toEqual([403, "two_factor_required"]);
    const me = (await call("GET", "/v1/me", agent, null)).body as { memberships: { workspace: { id: string }; two_factor_required?: boolean }[] };
    expect(me.memberships.find((m) => m.workspace.id === wid)?.two_factor_required).toBe(true);

    db.users.find((u) => u.id === agent)!.totp_enabled = true;
    expect((await call("GET", "/v1/tickets", agent, wid)).status).toBe(200);
    expect(((await call("GET", "/v1/members", agent, wid)).body.data as { two_factor?: boolean }[])[0].two_factor).toBeUndefined();
  });
});
