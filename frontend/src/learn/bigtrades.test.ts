import { describe, expect, it } from "vitest";

import { bubbleRadius, bubbleTip, kQty, visibleTrades, type BigTrade } from "./bigtrades";

const trade: BigTrade = { t: 1795751140, p: 25836.1, fp: 25922, q: 12025, lots: 185, side: "sell" };

describe("big trades", () => {
  it("formats quantity like the bubbles", () => {
    expect(kQty(19_800)).toBe("19.8K");
    expect(kQty(950)).toBe("950");
    expect(kQty(1_250_000)).toBe("1.3M");
  });

  it("grows the bubble with quantity, within limits", () => {
    expect(bubbleRadius(6500, 6500)).toBe(10);
    expect(bubbleRadius(26_000, 6500)).toBe(20);
    expect(bubbleRadius(10_000_000, 6500)).toBe(28);
  });

  it("replay hides later prints", () => {
    expect(visibleTrades([trade], trade.t - 1)).toEqual([]);
    expect(visibleTrades([trade], null)).toHaveLength(1);
  });

  it("explains a bubble", () => {
    const tip = bubbleTip(trade, "NIFTY FUT");
    expect(tip).toContain("Big SELL");
    expect(tip).toContain("12K qty (185 lots) at 09:15:40 IST");
    expect(tip).toContain("NIFTY FUT 25922");
  });
});
