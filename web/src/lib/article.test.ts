import { describe, expect, it } from "vitest";
import { article, withArticle } from "./article";

describe("article", () => {
  it.each([
    ["AI Buddy", "an"],
    ["Podium", "a"],
    ["Acme AI", "an"],
    ["Fernhill AI", "a"],
    ["SSO login", "an"],
    ["MCP server", "an"],
    ["GPU", "a"],
    ["Ops bot", "an"],
    ["user", "a"],
    ["Unicorn", "a"],
    ["umbrella", "an"],
    ["hour", "an"],
    ["European team", "a"],
    ["one-off", "a"],
    ["8-hour shift", "an"],
    ["11th", "an"],
    ["3rd", "a"],
    ["", "a"],
  ])("%s takes %s", (word, want) => {
    expect(article(word)).toBe(want);
  });

  it("puts the article before the word", () => {
    expect(withArticle("AI Buddy")).toBe("an AI Buddy");
    expect(withArticle(" Podium ")).toBe("a Podium");
  });
});
