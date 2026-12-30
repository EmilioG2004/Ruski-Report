import { loadLiveScoringConfig } from "./live-scoring.config";

describe("live scoring configuration", () => {
  it("defaults to disabled and requires explicit enablement", () => {
    expect(loadLiveScoringConfig({})).toEqual({ enabled: false });
    expect(loadLiveScoringConfig({ LIVE_SCORING_ENABLED: "false" })).toEqual({ enabled: false });
    expect(loadLiveScoringConfig({ LIVE_SCORING_ENABLED: "true" })).toEqual({ enabled: true });
  });

  it("rejects a misspelled switch without revealing the supplied value", () => {
    expect(() => loadLiveScoringConfig({ LIVE_SCORING_ENABLED: "invalid" }))
      .toThrow(/^LIVE_SCORING_ENABLED must be true or false\.$/u);
  });
});
