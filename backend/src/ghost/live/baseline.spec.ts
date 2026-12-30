import { leadBaselines, LIVE_BASELINE } from "./baseline";

describe("GHOST development live comparators", () => {
  it("freezes independent slopes with their training counts and protocol", () => {
    expect(LIVE_BASELINE).toMatchObject({
      version: "ghost-live-lead-v1", protocol: "ghost-eval-v1", scope: "development",
      checkpoints: { 10: { trainingGames: 22 }, 20: { trainingGames: 19 } }
    });
    const { checkpoints } = LIVE_BASELINE;
    for (const item of [LIVE_BASELINE, checkpoints, checkpoints[10], checkpoints[20]]) {
      expect(Object.isFrozen(item)).toBe(true);
    }
  });

  it.each([
    [10, 1, 0.6611934358326129],
    [10, 2, 0.7920347389819187],
    [20, 1, 0.6352121103004129],
    [20, 2, 0.7519959439282794]
  ] as const)("uses the %i-each slope for a lead of %i", (checkpoint, lead, expected) => {
    const [neutral, fixed, fitted] = leadBaselines(lead, LIVE_BASELINE.checkpoints[checkpoint].slope);
    expect(neutral).toEqual([0.5, 0.5]);
    expect(fixed).toEqual([0.6, 0.4]);
    expect(fitted[0]).toBeCloseTo(expected, 14);
    expect(fitted[1]).toBeCloseTo(1 - expected, 14);
  });

  it("complements every regulation lead on reversal and calls ties evenly", () => {
    for (const { slope } of Object.values(LIVE_BASELINE.checkpoints)) {
      expect(leadBaselines(0, slope)).toEqual([[0.5, 0.5], [0.5, 0.5], [0.5, 0.5]]);
      for (let lead = -9; lead <= 9; lead++) {
        const forward = leadBaselines(lead, slope);
        const reversed = leadBaselines(-lead, slope);
        forward.forEach(([p, q], i) => {
          expect(p + q).toBe(1);
          expect(p).toBeCloseTo(reversed[i][1], 14);
          expect(q).toBeCloseTo(reversed[i][0], 14);
        });
      }
    }
  });

  it("rejects invalid model inputs and keeps a zero slope neutral", () => {
    expect(leadBaselines(5, 0)).toEqual([[0.5, 0.5], [0.6, 0.4], [0.5, 0.5]]);
    for (const value of [NaN, Infinity, -Infinity]) {
      expect(() => leadBaselines(value, 1)).toThrow(/finite/);
      expect(() => leadBaselines(1, value)).toThrow(/finite/);
    }
  });
});
