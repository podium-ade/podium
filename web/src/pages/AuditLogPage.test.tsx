import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { AuditLogPage } from "./AuditLogPage";

const listAuditLog = vi.fn();

vi.mock("../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../lib/client")>("../lib/client");
  return {
    ...actual,
    audit: { listAuditLog: (...a: unknown[]) => listAuditLog(...a) },
    users: {
      listUsers: () =>
        Promise.resolve({ users: [{ login: "lena@fernhill.example", displayName: "Lena", roles: ["admin"] }] }),
      listServiceAccounts: () => Promise.resolve({ accounts: [{ login: "service:ops-bot", name: "ops-bot" }] }),
      listRoles: () => Promise.resolve({ roles: [{ id: "r1", name: "Ops", builtin: false }] }),
    },
  };
});

function entry(id: number, action: string, subject: string, details: object = {}, actor = "lena@fernhill.example") {
  return {
    id: BigInt(id),
    at: timestampFromDate(new Date(Date.now() - id * 60_000)),
    actor,
    action,
    subject,
    detailsJson: JSON.stringify(details),
  };
}

function Where() {
  const loc = useLocation();
  return <output aria-label="where">{loc.search}</output>;
}

function mount(path = "/org/settings/audit") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <AuditLogPage />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => listAuditLog.mockReset());

describe("AuditLogPage", () => {
  it("reads every change as a sentence, under its day", async () => {
    listAuditLog.mockResolvedValue({
      entries: [
        entry(1, "role.update", "r1", { name: "Ops" }),
        entry(2, "service_account.create", "service:ops-bot"),
      ],
      more: false,
    });
    mount();
    expect(await screen.findByText(/Changed the role Ops/)).toBeInTheDocument();
    expect(screen.getByText(/Created the service account ops-bot/)).toBeInTheDocument();
    expect(screen.getAllByText("Lena")).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Open the account" })).toHaveAttribute(
      "href",
      "/org/settings/service-accounts/ops-bot",
    );
    expect(screen.getByText("That's the oldest.")).toBeInTheDocument();
    const first = listAuditLog.mock.calls[0][0];
    expect(first.actionPrefixes).toContain("role.");
    expect(first.actionPrefixes).not.toContain("secret.resolve");
    expect(first.beforeId).toBe(0n);
  });

  it("loads older changes from where the page ended", async () => {
    listAuditLog
      .mockResolvedValueOnce({ entries: [entry(1, "role.update", "r1", { name: "Ops" })], more: true })
      .mockResolvedValueOnce({ entries: [entry(9, "role.delete", "r2", { name: "Legacy" })], more: false });
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "Load older" }));
    expect(await screen.findByText("Deleted the role Legacy")).toBeInTheDocument();
    expect(listAuditLog.mock.calls[1][0].beforeId).toBe(1n);
    expect(screen.getByText(/Changed the role Ops/)).toBeInTheDocument();
  });

  it("filters on what a row was about from its details, and clears it", async () => {
    listAuditLog.mockResolvedValue({
      entries: [entry(1, "playbook.access.set", "order-triage", { restricted: true, grants: { r1: "use" } })],
      more: false,
    });
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "Show details" }));
    expect(screen.getByText("playbook.access.set")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Everything about order-triage" }));
    await waitFor(() => expect(screen.getByLabelText("where")).toHaveTextContent("subject=order-triage"));
    await waitFor(() => expect(listAuditLog).toHaveBeenLastCalledWith(expect.objectContaining({ subject: "order-triage" })));
    await userEvent.click(screen.getByRole("button", { name: "Stop filtering by what it was about" }));
    await waitFor(() => expect(screen.getByLabelText("where")).toHaveTextContent(/^$/));
  });

  it("says when nothing matches, and offers to clear the filters", async () => {
    listAuditLog.mockResolvedValue({ entries: [], more: false });
    mount("/org/settings/audit?category=routines&actor=service:ops-bot");
    expect(await screen.findByText("Nothing matches")).toBeInTheDocument();
    expect(listAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ actionPrefixes: ["routine."], actor: "service:ops-bot" }),
    );
    const empty = screen.getByText("Nothing matches").parentElement!;
    await userEvent.click(within(empty).getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(screen.getByLabelText("where")).toHaveTextContent(/^$/));
  });

  it("shows an empty log as nothing recorded, and a failed read as an error", async () => {
    listAuditLog.mockResolvedValueOnce({ entries: [], more: false });
    const { unmount } = mount();
    expect(await screen.findByText("Nothing recorded yet")).toBeInTheDocument();
    unmount();
    listAuditLog.mockRejectedValueOnce(new Error("boom"));
    mount();
    expect(await screen.findByText("Could not read the audit log")).toBeInTheDocument();
  });
});
