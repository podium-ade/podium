import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Button } from "./button";

describe("Button", () => {
  it("takes one click of a double click, so a save is sent once", async () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Save</Button>);
    await userEvent.dblClick(screen.getByRole("button", { name: "Save" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("does not submit its form twice on a double click", async () => {
    const onSubmit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Button type="submit">Create</Button>
      </form>,
    );
    await userEvent.dblClick(screen.getByRole("button", { name: "Create" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("still takes separate clicks, the keyboard, and every click when repeatable", async () => {
    const onClick = vi.fn();
    const { rerender } = render(<Button onClick={onClick}>Next</Button>);
    const button = screen.getByRole("button", { name: "Next" });
    await userEvent.click(button);
    await userEvent.click(button);
    button.focus();
    await userEvent.keyboard("{Enter}");
    expect(onClick).toHaveBeenCalledTimes(3);
    onClick.mockClear();
    rerender(
      <Button onClick={onClick} repeatable>
        Next
      </Button>,
    );
    await userEvent.dblClick(screen.getByRole("button", { name: "Next" }));
    expect(onClick).toHaveBeenCalledTimes(2);
  });
});
