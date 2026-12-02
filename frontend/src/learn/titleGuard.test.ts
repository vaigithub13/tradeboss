import { describe, expect, it } from "vitest";

/** Learn signals are watch-only: nothing in the Learn tab may change the browser tab title. */
const sources = import.meta.glob(["./**/*.ts", "./**/*.tsx", "!./**/*.test.ts", "!./**/*.test.tsx"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

describe("Learn tab title", () => {
  it("never writes document.title (only the real-assist LIVE TRADE state may)", () => {
    expect(Object.keys(sources)).toContain("./LearnTab.tsx");
    const writers = Object.entries(sources)
      .filter(([, text]) => /document\.title\s*=/.test(text))
      .map(([path]) => path);
    expect(writers).toEqual([]);
  });
});
