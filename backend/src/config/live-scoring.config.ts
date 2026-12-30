export interface LiveScoringConfig {
  readonly enabled: boolean;
}

export function loadLiveScoringConfig(
  environment: NodeJS.ProcessEnv = process.env
): LiveScoringConfig {
  switch (environment.LIVE_SCORING_ENABLED) {
  case undefined:
  case "false":
    return { enabled: false };
  case "true":
    return { enabled: true };
  default:
    throw new Error("LIVE_SCORING_ENABLED must be true or false.");
  }
}
