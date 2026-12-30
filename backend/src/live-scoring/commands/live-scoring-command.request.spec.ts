import { AppError } from "../../errors";
import {
  readLiveScoringCommand,
  readLiveScoringLeaseRequest
} from "./live-scoring-command.request";
import {
  decodeLiveScoringHistoryCursor,
  encodeLiveScoringHistoryCursor
} from "./live-scoring-history.cursor";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const COMMAND_ID = "00000000-0000-4000-8000-000000000002";

describe("live scoring private request parsing", () => {
  it("accepts the frozen command and lease envelopes", () => {
    expect(readLiveScoringCommand({
      commandId: COMMAND_ID,
      expectedVersion: 0,
      fencingToken: "9223372036854775807",
      action: { kind: "start" }
    })).toMatchObject({ commandId: COMMAND_ID, expectedVersion: 0 });
    expect(readLiveScoringLeaseRequest({ fencingToken: "1" }))
      .toEqual({ fencingToken: "1" });
  });

  it.each([
    null,
    {},
    { fencingToken: 1 },
    { fencingToken: "0" },
    { fencingToken: "9223372036854775808" },
    { fencingToken: "1", extra: true }
  ])("rejects malformed lease bodies before persistence", (body) => {
    expect(() => readLiveScoringLeaseRequest(body)).toThrow(AppError);
  });

  it("reports the invalid command field without echoing input", () => {
    expect(() => readLiveScoringCommand({
      commandId: COMMAND_ID,
      expectedVersion: 0,
      fencingToken: "1",
      action: { kind: "shot", playerId: "bad", outcome: "make" }
    })).toThrow(expect.objectContaining({
      code: "BAD_REQUEST",
      details: [expect.objectContaining({
        code: "SCORING_COMMAND_INVALID",
        path: "action.playerId"
      })]
    }));
  });

  it("binds a pinned cursor to its session and version", () => {
    const encoded = encodeLiveScoringHistoryCursor({
      sessionId: SESSION_ID,
      pinnedVersion: 12,
      beforeSequence: 7
    });
    expect(decodeLiveScoringHistoryCursor(encoded, SESSION_ID, 14)).toEqual({
      sessionId: SESSION_ID,
      pinnedVersion: 12,
      beforeSequence: 7
    });
    expect(() => decodeLiveScoringHistoryCursor(
      encoded,
      COMMAND_ID,
      14
    )).toThrow(AppError);
    expect(() => decodeLiveScoringHistoryCursor(
      encoded,
      SESSION_ID,
      11
    )).toThrow(AppError);
  });
});
