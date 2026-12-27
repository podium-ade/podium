import { describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { useLeaveWarning } from "../lib/unsaved";
import { LeaveGuard } from "./LeaveGuard";

function Form() {
  const [value, setValue] = useState("");
  useLeaveWarning(value !== "");
  return (
    <>
      <label>
        Name <input value={value} onChange={(e) => setValue(e.target.value)} />
      </label>
      <Link to="/elsewhere">Elsewhere</Link>
    </>
  );
}

function mount() {
  return render(
    <MemoryRouter initialEntries={["/form"]}>
      <LeaveGuard />
      <Routes>
        <Route path="/form" element={<Form />} />
        <Route path="/elsewhere" element={<p>Somewhere else</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("LeaveGuard", () => {
  it("lets a link through when nothing is unsaved", async () => {
    mount();
    await userEvent.click(screen.getByRole("link", { name: "Elsewhere" }));
    expect(screen.getByText("Somewhere else")).toBeInTheDocument();
  });

  it("asks before a link drops unsaved edits; Stay keeps them, Leave goes", async () => {
    mount();
    await userEvent.type(screen.getByLabelText("Name"), "Ops");
    await userEvent.click(screen.getByRole("link", { name: "Elsewhere" }));
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Stay" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Ops");
    await userEvent.click(screen.getByRole("link", { name: "Elsewhere" }));
    await userEvent.click(await screen.findByRole("button", { name: "Leave" }));
    expect(await screen.findByText("Somewhere else")).toBeInTheDocument();
  });

  it("asks before Back drops unsaved edits, and gives Back its entry again once saved", async () => {
    const guarded = () => Boolean((window.history.state as Record<string, unknown> | null)?.podiumLeaveGuard);
    const { unmount } = mount();
    await userEvent.type(screen.getByLabelText("Name"), "Ops");
    expect(guarded()).toBe(true);
    window.history.back();
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Stay" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Ops");
    expect(guarded()).toBe(true);
    // Clearing the edit (as a save or Discard would) takes the extra entry away.
    await userEvent.clear(screen.getByLabelText("Name"));
    await waitFor(() => expect(guarded()).toBe(false));
    unmount();
  });
});
