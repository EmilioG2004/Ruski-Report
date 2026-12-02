import { randomUUID } from "node:crypto";

import { Inject, Injectable } from "@nestjs/common";

import { RealtimeUpdatePublisher } from "../../realtime";
import type { ScorekeeperPrincipal } from "../security/scorekeeper-security.types";
import type {
  LiveScoringAssignment,
  LiveScoringHistoryPage,
  LiveScoringLease,
  LiveScoringLeaseRelease,
  LiveScoringReceipt,
  LiveScoringSessionView,
  LiveScoringUndoPreview
} from "../live-scoring-wire";
import {
  decodeLiveScoringHistoryCursor,
  encodeLiveScoringHistoryCursor
} from "./live-scoring-history.cursor";
import {
  liveScoringReceipt,
  liveScoringState,
  liveScoringSessionView,
  ownedLiveScoringSessionView
} from "./live-scoring-command.mapper";
import { LiveScoringCommandQueryRepository } from "./live-scoring-command-query.repository";
import {
  LIVE_SCORING_COMMAND_REPOSITORY,
  LiveScoringCommandRepository,
  LiveScoringProjectionNotification
} from "./live-scoring-command.repository";
import {
  mapLiveScoringPersistenceError,
  scoringWriterConflict
} from "./live-scoring-command.errors";
import {
  readLiveScoringCommand,
  readLiveScoringLeaseRequest
} from "./live-scoring-command.request";
import { isStableUuid } from "../../tournament-engine/domain";
import { LiveScoringPersistenceError } from "../../tournament-engine/persistence/live-scoring-contracts";
import { applyLiveScoringAction } from "../../tournament-engine/scoring/live";
import { invalidLiveScoringRequest } from "./live-scoring-command.errors";

export { LIVE_SCORING_COMMAND_REPOSITORY } from "./live-scoring-command.repository";

export const LIVE_SCORING_LEASE_SECONDS = 90;
export const LIVE_SCORING_HISTORY_PAGE_SIZE = 50;

@Injectable()
export class LiveScoringCommandService {
  constructor(
    @Inject(LIVE_SCORING_COMMAND_REPOSITORY)
    private readonly scoring: LiveScoringCommandRepository,
    private readonly queries: LiveScoringCommandQueryRepository,
    private readonly realtime: RealtimeUpdatePublisher
  ) {}

  listAssignments(
    principal: ScorekeeperPrincipal
  ): Promise<readonly LiveScoringAssignment[]> {
    return this.withMappedErrors(() => this.queries.listAssignments(principal));
  }

  claim(
    principal: ScorekeeperPrincipal,
    rawMatchId: string
  ): Promise<LiveScoringSessionView> {
    return this.withMappedErrors(async () => {
      const matchId = stableId(rawMatchId, "matchId");
      const target = await this.queries.resolveAssignedMatch(principal, matchId);
      // Capture immutable participant/public identity before the mutation, so a
      // post-commit assignment revocation cannot turn a successful claim into
      // an ambiguous transport failure.
      const context = await this.queries.readMatchContext(
        principal,
        target.tournamentId,
        matchId
      );
      const result = await this.scoring.claim({
        principal,
        tournamentId: target.tournamentId,
        matchId,
        leaseSeconds: LIVE_SCORING_LEASE_SECONDS
      });
      if (result.acquired) {
        return ownedLiveScoringSessionView(
          result.session,
          result.lease,
          context.participants
        );
      }
      if ("session" in result) return liveScoringSessionView(result, context.participants);

      // A competing in-app writer can still expose the authorized scorecard as
      // read-only. An Excel/operator writer has no live session to return.
      const sessionId = await this.queries.findOpenSessionId(principal, matchId);
      if (sessionId === null) {
        throw scoringWriterConflict(
          "Another scoring writer currently owns this match."
        );
      }
      const view = await this.scoring.readSession({ principal, sessionId });
      return liveScoringSessionView(view, context.participants);
    });
  }

  readSession(
    principal: ScorekeeperPrincipal,
    rawSessionId: string
  ): Promise<LiveScoringSessionView> {
    return this.withMappedErrors(async () => {
      const sessionId = stableId(rawSessionId, "sessionId");
      const view = await this.scoring.readSession({ principal, sessionId });
      const fallback = view.session.state.roster === null
        ? (await this.queries.readMatchContext(
            principal,
            view.session.tournamentId,
            view.session.matchId
          )).participants
        : undefined;
      return liveScoringSessionView(view, fallback);
    });
  }

  heartbeat(
    principal: ScorekeeperPrincipal,
    rawSessionId: string,
    body: unknown
  ): Promise<LiveScoringLease> {
    return this.withMappedErrors(async () => {
      const sessionId = stableId(rawSessionId, "sessionId");
      const request = readLiveScoringLeaseRequest(body);
      const lease = await this.scoring.heartbeat({
        principal,
        sessionId,
        fencingToken: request.fencingToken,
        leaseSeconds: LIVE_SCORING_LEASE_SECONDS
      });
      return { kind: "owned", ...lease };
    });
  }

  release(
    principal: ScorekeeperPrincipal,
    rawSessionId: string,
    body: unknown
  ): Promise<LiveScoringLeaseRelease> {
    return this.withMappedErrors(async () => {
      const sessionId = stableId(rawSessionId, "sessionId");
      const request = readLiveScoringLeaseRequest(body);
      const released = await this.scoring.release({
        principal,
        sessionId,
        fencingToken: request.fencingToken
      });
      return { released };
    });
  }

  submitCommand(
    principal: ScorekeeperPrincipal,
    rawSessionId: string,
    body: unknown
  ): Promise<LiveScoringReceipt> {
    return this.withMappedErrors(async () => {
      const sessionId = stableId(rawSessionId, "sessionId");
      const command = readLiveScoringCommand(body);
      const before = await this.scoring.readSession({ principal, sessionId });
      const outcome = await this.scoring.submitCommandWithOutcome({
        principal,
        sessionId,
        command
      });
      if (!outcome.replayed) {
        try {
          const notification = outcome.notification ?? await this.queries.readPublicProjectionNotification(
            before.session.tournamentId, before.session.matchId, outcome.receipt.projectionVersion
          );
          if (notification !== null) this.notifyProjection(notification, outcome.receipt.projectionVersion);
        } catch {
          // The command and coherent projection already committed. Notification is best effort.
        }
      }
      return liveScoringReceipt(outcome.receipt, before.session);
    });
  }

  readReceipt(
    principal: ScorekeeperPrincipal,
    rawSessionId: string,
    rawCommandId: string
  ): Promise<LiveScoringReceipt> {
    return this.withMappedErrors(async () => {
      const sessionId = stableId(rawSessionId, "sessionId");
      const commandId = stableId(rawCommandId, "commandId");
      const view = await this.scoring.readSession({ principal, sessionId });
      const receipt = await this.scoring.readReceipt({
        principal,
        sessionId,
        commandId
      });
      return liveScoringReceipt(receipt, view.session);
    });
  }

  readHistory(
    principal: ScorekeeperPrincipal,
    rawSessionId: string,
    rawCursor: unknown
  ): Promise<LiveScoringHistoryPage> {
    return this.withMappedErrors(async () => {
      const sessionId = stableId(rawSessionId, "sessionId");
      const cursor = cursorValue(rawCursor);
      const view = await this.scoring.readSession({ principal, sessionId });
      const page = decodeLiveScoringHistoryCursor(
        cursor,
        sessionId,
        view.session.version
      );
      const slice = await this.queries.readHistory(
        principal,
        sessionId,
        page.pinnedVersion,
        page.beforeSequence,
        LIVE_SCORING_HISTORY_PAGE_SIZE
      );
      const last = slice.entries.at(-1);
      return {
        version: page.pinnedVersion,
        entries: slice.entries,
        nextCursor: slice.hasMore && last !== undefined
          ? encodeLiveScoringHistoryCursor({
              sessionId,
              pinnedVersion: page.pinnedVersion,
              beforeSequence: last.sequence
            })
          : null
      };
    });
  }

  readUndoPreview(principal: ScorekeeperPrincipal, rawSessionId: string): Promise<LiveScoringUndoPreview> {
    return this.withMappedErrors(async () => {
      const sessionId = stableId(rawSessionId, "sessionId");
      const view = await this.scoring.readSession({ principal, sessionId });
      if (view.lease.kind !== "owned") {
        throw scoringWriterConflict("Claim the match before undoing a scoring action.");
      }
      const { session } = view;
      const targetSequence = session.state.undoTargetSequence;
      if (session.status !== "open" || targetSequence === null) {
        throw new LiveScoringPersistenceError("SCORING_ACTION_UNAVAILABLE", "There is no scoring action to undo.");
      }
      const target = await this.queries.readUndoTarget(sessionId, targetSequence);
      if (target === null) {
        throw new LiveScoringPersistenceError("SCORING_STATE_INVALID", "The undo target is unavailable.");
      }
      const transition = applyLiveScoringAction({
        state: session.state,
        expectedVersion: session.version,
        action: { kind: "undo", targetSequence },
        targetUndoFrame: target.frame,
        commandId: randomUUID(),
        occurredAt: new Date().toISOString()
      });
      const restored = liveScoringState({ ...session, state: transition.state });
      if (restored.phase === null) {
        throw new LiveScoringPersistenceError("SCORING_STATE_INVALID", "The restored scoring phase is unavailable.");
      }
      return {
        version: session.version,
        targetSequence,
        action: target.action,
        restoredPhase: restored.phase,
        restoredScores: transition.state.result.scores,
        restoredSuggestedPlayerId: restored.suggestedPlayerId,
        restoredTurn: restored.turn
      };
    });
  }

  private notifyProjection(
    notification: LiveScoringProjectionNotification,
    projectionVersion: number
  ): void {
    this.realtime.publishTournamentUpdated({
      tournamentId: notification.publicTournamentId,
      projectionVersion,
      metadata: { membershipMayHaveChanged: notification.membershipMayHaveChanged }
    });
    for (const matchId of new Set(notification.changedPublicMatchIds)) {
      this.realtime.publishMatchUpdated({
        tournamentId: notification.publicTournamentId,
        matchId,
        projectionVersion
      });
    }
  }

  private async withMappedErrors<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw mapLiveScoringPersistenceError(error);
    }
  }
}

function stableId(value: string, field: string): string {
  if (!isStableUuid(value)) {
    throw invalidLiveScoringRequest(
      "SCORING_IDENTIFIER_INVALID",
      `The ${field} is invalid.`,
      field
    );
  }
  return value.toLowerCase();
}

function cursorValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw invalidLiveScoringRequest(
      "SCORING_HISTORY_CURSOR_INVALID",
      "The scoring history cursor is invalid.",
      "cursor"
    );
  }
  return value;
}
