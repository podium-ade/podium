import { describe, expect, it } from "vitest";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import type { AuditEntry } from "../gen/podium/v1/audit_pb";
import { AUDIT_CATEGORIES, actorLabel, auditLogPath, byDay, describeAudit, detailRows, type AuditNames } from "./audit";

const names: AuditNames = {
  person: (l) => ({ "sam@fernhill.example": "Sam", "lena@fernhill.example": "Lena" })[l] ?? l,
  role: (id) => ({ r1: "Ops", r2: "Finance" })[id],
};
const line = (action: string, subject: string, details: object = {}) =>
  describeAudit({ action, subject, detailsJson: JSON.stringify(details) }, names);

describe("describeAudit", () => {
  it("names people and roles instead of logins and ids", () => {
    expect(line("user.custom_roles.set", "sam@fernhill.example", { roles: ["r1", "r2"] }).what).toBe(
      "Gave Sam the custom roles Ops and Finance",
    );
    expect(line("user.custom_roles.set", "sam@fernhill.example", { roles: [] }).what).toBe(
      "Took every custom role from Sam",
    );
    expect(line("user.custom_roles.set", "sam@fernhill.example", { roles: ["gone"] }).what).toBe(
      "Gave Sam the custom role a deleted role",
    );
    expect(line("user.role.set", "sam@fernhill.example", { role: "admin", was: ["member"] }).what).toBe(
      "Made Sam Admin (was Member)",
    );
  });

  it("links a role while it exists, and names a deleted one from its entry", () => {
    expect(line("role.update", "r1", { name: "Ops" })).toEqual({
      what: "Changed the role Ops",
      link: { to: "/org/settings/roles/r1", label: "Open the role" },
    });
    expect(line("role.update", "r9", { name: "Old" })).toEqual({ what: "Changed the role Old", link: undefined });
    expect(line("role.delete", "r9", { name: "Old" }).what).toBe("Deleted the role Old");
  });

  it("says what a playbook's access and outsider rule became", () => {
    expect(line("playbook.access.set", "order-triage", { restricted: true, grants: { r1: "use" } }).what).toBe(
      "Restricted order-triage to 1 role",
    );
    expect(line("playbook.access.set", "order-triage", { restricted: false, grants: {} }).what).toBe(
      "Opened order-triage to everybody who may use playbooks",
    );
    expect(
      line("playbook.outsiders.set", "incident-triage", { outsiders: "service", run_as: "service:ops-bot" }).what,
    ).toBe("Set incident-triage to run for people without a Podium account as the service account ops-bot");
  });

  it("names service accounts and links to their page", () => {
    expect(line("service_account.create", "service:ops-bot")).toEqual({
      what: "Created the service account ops-bot",
      link: { to: "/org/settings/service-accounts/ops-bot", label: "Open the account" },
    });
    expect(line("secret.set", "STRIPE_KEY", { owner: "service:billing-bot", version: 2 }).what).toBe(
      "Set the secret STRIPE_KEY for billing-bot (version 2)",
    );
    expect(line("identity.run_as", "C123", { playbook: "incident-triage", requester: "Ana", via: "slack" }).what).toBe(
      "Ran incident-triage for Ana on Slack",
    );
  });

  it("still reads an action it doesn't know", () => {
    expect(line("widget.frob", "w1").what).toBe("widget.frob — w1");
    expect(describeAudit({ action: "x.y", subject: "", detailsJson: "not json" }, names).what).toBe("x.y");
  });
});

describe("audit categories", () => {
  it("stays within what the server takes, and leaves what tasks read out of Everything", () => {
    for (const c of AUDIT_CATEGORIES) expect(c.prefixes.length).toBeLessThanOrEqual(32);
    const all = AUDIT_CATEGORIES[0];
    expect(all.prefixes).toContain("role.");
    expect(all.prefixes).not.toContain("secret.resolve");
    expect(new Set(all.prefixes).size).toBe(all.prefixes.length);
  });
});

describe("helpers", () => {
  it("names who did it", () => {
    expect(actorLabel("scheduler", names)).toBe("The scheduler");
    expect(actorLabel("agent", names)).toBe("The assistant");
    expect(actorLabel("service:ops-bot", names)).toBe("ops-bot");
    expect(actorLabel("lena@fernhill.example", names)).toBe("Lena");
  });

  it("lists details and builds filtered links", () => {
    expect(detailRows(JSON.stringify({ run_as: "service:x", empty: "", n: 2 }))).toEqual([
      ["run as", "service:x"],
      ["n", "2"],
    ]);
    expect(auditLogPath({ subject: "service:ops-bot" })).toBe("/org/settings/audit?subject=service%3Aops-bot");
    expect(auditLogPath({})).toBe("/org/settings/audit");
  });

  it("groups entries by day", () => {
    const now = new Date(2026, 11, 24, 15);
    const at = (d: Date) => ({ at: timestampFromDate(d) }) as AuditEntry;
    const days = byDay(
      [at(new Date(2026, 11, 24, 9)), at(new Date(2026, 11, 24, 8)), at(new Date(2026, 11, 23, 20)), at(new Date(2026, 11, 1))],
      now,
    );
    expect(days.map((d) => [d.label, d.entries.length])).toEqual([
      ["Today", 2],
      ["Yesterday", 1],
      [expect.stringContaining("1"), 1],
    ]);
  });
});
