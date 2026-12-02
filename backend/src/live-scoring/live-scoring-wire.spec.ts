import {
  checkLiveScoringAdmission,
  InvalidLiveScoringCommand,
  LiveScoringAdmissionContext,
  LiveScoringReceipt,
  liveMissClassifications,
  liveScoringCommandDigest,
  parseLiveScoringCommand
} from "./live-scoring-wire";

const commandId = "c9ca622d-5493-4725-a86e-4980cb433811";
const playerId = "80262d9f-7c61-4556-af99-44cc0020a219";
const teamId = "4379029a-51da-425e-afdf-7c62d19e5f05";
const scorerId = "70bb80ee-ff98-4377-8378-a289c5b6cb60";
const envelope = { commandId, expectedVersion: 2, fencingToken: "1" };
const score = { kind: "shot", outcome: "make", playerId };

describe("live scoring wire contract", () => {
  it.each(liveMissClassifications)("accepts %s as a miss classification", (classification) => {
    const action = { ...score, outcome: "miss", classification };
    expect(parseLiveScoringCommand({ ...envelope, action }).action).toEqual(action);
  });

  it.each([
    score,
    { kind: "shot", outcome: "miss", playerId },
    { kind: "vom", playerId },
    { kind: "start" },
    { kind: "begin_normal", teamId },
    { kind: "enter_redemption", teamId },
    { kind: "begin_overtime", teamId },
    { kind: "undo", targetSequence: 2 },
    { kind: "finalize" }
  ])("accepts $kind", (action) => {
    expect(parseLiveScoringCommand({ ...envelope, action }).action).toEqual(action);
  });

  it("normalizes UUIDs and ignores JSON key order in receipt digests", () => {
    const first = parseLiveScoringCommand({ ...envelope, action: score });
    const replay = parseLiveScoringCommand({
      ...envelope,
      commandId: commandId.toUpperCase(),
      action: { outcome: "make", playerId: playerId.toUpperCase(), kind: "shot" }
    });
    expect(replay.commandId).toBe(commandId);
    expect(liveScoringCommandDigest(replay)).toBe(liveScoringCommandDigest(first));
    expect(liveScoringCommandDigest({ ...first, expectedVersion: 3 }))
      .not.toBe(liveScoringCommandDigest(first));
    expect(liveScoringCommandDigest({ ...first, fencingToken: "9223372036854775807" }))
      .not.toBe(liveScoringCommandDigest(first));
    expect(liveScoringCommandDigest({ ...first, action: { kind: "finalize" } }))
      .not.toBe(liveScoringCommandDigest(first));
  });

  it("accepts version zero for an unopened match", () => {
    expect(parseLiveScoringCommand({ ...envelope, expectedVersion: 0, action: { kind: "start" } }))
      .toMatchObject({ expectedVersion: 0 });
  });

  it.each([
    null,
    [],
    { ...envelope, fencingToken: 1, action: score },
    { ...envelope, fencingToken: "0", action: score },
    { ...envelope, fencingToken: "9223372036854775808", action: score },
    { ...envelope, expectedVersion: -1, action: score },
    { ...envelope, expectedVersion: 2 ** 53, action: score },
    { ...envelope, action: { kind: "undo", targetSequence: 0 } },
    { ...envelope, action: { ...score, playerId: "display name" } },
    { ...envelope, action: { ...score, outcome: "two_makes" } },
    { ...envelope, action: { ...score, classification: "di" } },
    { ...envelope, action: { ...score, outcome: "miss", classification: "undocumented" } },
    { ...envelope, action: { ...score, cupDelta: 99 } },
    { ...envelope, actorId: "spoofed", action: score }
  ])("rejects malformed or client-controlled scoring values", (body) => {
    expect(() => parseLiveScoringCommand(body)).toThrow(InvalidLiveScoringCommand);
  });
});

describe("live scoring receipt admission", () => {
  const finalize = parseLiveScoringCommand({ ...envelope, action: { kind: "finalize" } });
  const receipt: LiveScoringReceipt = {
    commandId,
    acceptedVersion: 3,
    projectionVersion: 11,
    stateAfterCommand: {
      status: "final",
      scoreAvailability: "complete",
      tournamentId: "eb7eafbc-ad04-4be6-9df4-7ee3647cb3ec",
      matchId: "cab54a9d-2cdf-47cb-b36d-97383d704006",
      sessionId: "15c3a37b-59c6-481f-8e40-a48df1c946de",
      version: 3,
      projectionVersion: 11,
      participants: [
        { side: 1, teamId, displayName: "Home", score: 1, players: [] },
        { side: 2, teamId: "1197e353-6fc1-4926-9406-268b679a3345", displayName: "Away", score: 0, players: [] }
      ],
      phase: { kind: "normal", overtimeRound: 0 },
      turn: null,
      suggestedPlayerId: null,
      undoTargetSequence: null,
      allowedActions: []
    }
  };
  const before: LiveScoringAdmissionContext = {
    authenticatedScorerId: scorerId,
    assigned: true,
    currentVersion: 2,
    finalized: false,
    ownedFence: "1"
  };
  const after: LiveScoringAdmissionContext = {
    ...before,
    currentVersion: 3,
    finalized: true,
    ownedFence: null,
    existingCommand: { scorerId, digest: liveScoringCommandDigest(finalize), receipt }
  };

  it("admits a new command only at the authorized version with the active fence", () => {
    expect(checkLiveScoringAdmission(finalize, before)).toEqual({ kind: "accept" });
    expect(checkLiveScoringAdmission(finalize, { ...before, currentVersion: 4 }))
      .toEqual({ kind: "reject", code: "SCORING_VERSION_STALE" });
    expect(checkLiveScoringAdmission(finalize, { ...before, ownedFence: "2" }))
      .toEqual({ kind: "reject", code: "SCORING_WRITER_CONFLICT" });
  });

  it("returns the original finalize receipt after the lease is released", () => {
    expect(checkLiveScoringAdmission(finalize, after)).toEqual({ kind: "replay", receipt });
    expect(checkLiveScoringAdmission(finalize, { ...after, existingCommand: undefined }))
      .toEqual({ kind: "reject", code: "SCORING_ACTION_UNAVAILABLE" });
  });

  it("never returns a receipt to a revoked, unassigned or different scorer", () => {
    expect(checkLiveScoringAdmission(finalize, { ...after, authenticatedScorerId: null }))
      .toEqual({ kind: "reject", code: "SCORER_AUTH_REQUIRED" });
    expect(checkLiveScoringAdmission(finalize, { ...after, assigned: false }))
      .toEqual({ kind: "reject", code: "SCORER_ASSIGNMENT_REQUIRED" });
    expect(checkLiveScoringAdmission(finalize, { ...after, authenticatedScorerId: playerId }))
      .toEqual({ kind: "reject", code: "SCORING_COMMAND_REUSED" });
  });

  it("rejects reuse of a committed command identifier with a different action", () => {
    const replay = parseLiveScoringCommand({ ...envelope, action: score });
    expect(checkLiveScoringAdmission(replay, after))
      .toEqual({ kind: "reject", code: "SCORING_COMMAND_REUSED" });
    expect(checkLiveScoringAdmission({ ...finalize, fencingToken: "2" }, after))
      .toEqual({ kind: "reject", code: "SCORING_COMMAND_REUSED" });
  });
});
