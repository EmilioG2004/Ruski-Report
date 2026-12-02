import { HttpStatus, Inject, Injectable } from "@nestjs/common";
import { timingSafeEqual } from "node:crypto";

import {
  ADMIN_AUTH_CONFIG,
  AdministratorAuthConfig
} from "../../config/admin-auth.config";
import { AppError } from "../../errors";
import { ScorekeeperSecurityService } from "../../live-scoring/security/scorekeeper-security.service";
import {
  scorekeeperAccountUnavailableError,
  scorekeeperAssignmentUnavailableError
} from "../../live-scoring/security/scorekeeper-security.errors";
import { ScorekeeperRequestContext } from "../../live-scoring/security/scorekeeper-security.types";
import { isStableUuid } from "../../tournament-engine/domain";
import { recentAuthenticationRequiredError } from "../security/administrator-security.errors";
import { AdministratorSecurityAuditService } from "../security/administrator-security-audit.service";
import { AdministratorSecurityService } from "../security/administrator-security.service";
import {
  AdministratorPrincipal,
  AdministratorRequestContext
} from "../security/administrator-security.types";
import { ScorekeeperManagementRepository } from "./scorekeeper-management.repository";
import {
  ScorekeeperAssignmentFormInput,
  ScorekeeperDisableImpact,
  ScorekeeperManagementSnapshot
} from "./scorekeeper-management.types";

@Injectable()
export class ScorekeeperManagementService {
  constructor(
    private readonly repository: ScorekeeperManagementRepository,
    private readonly scorekeeperSecurity: ScorekeeperSecurityService,
    private readonly administratorSecurity: AdministratorSecurityService,
    private readonly administratorAudit: AdministratorSecurityAuditService,
    @Inject(ADMIN_AUTH_CONFIG)
    private readonly administratorConfig: AdministratorAuthConfig
  ) {}

  list(): Promise<ScorekeeperManagementSnapshot> {
    return this.repository.list();
  }

  async handoffLiveScorecard(
    sessionId: string,
    input: { expectedVersion: number; reason: string },
    principal: AdministratorPrincipal,
    context: AdministratorRequestContext
  ): Promise<void> {
    await this.sensitive(
      "live_scoring_handoff",
      "live_scoring_session",
      safeUuid(sessionId),
      principal,
      context,
      async () => {
        const result = await this.repository.handoffLiveScorecard(
          requireUuid(sessionId, "sessionId"), input.expectedVersion, principal.administratorId, input.reason
        );
        if (result === "changed") {
          throw conflict("SCORECARD_HANDOFF_VERSION_CHANGED", "The scorecard changed. Review its latest version and confirm again.");
        }
        if (result === "unavailable") {
          throw conflict("SCORECARD_HANDOFF_UNAVAILABLE", "The scorecard is unavailable for an Excel handoff.");
        }
      }
    );
  }

  async invite(
    input: { loginName: string; displayName: string },
    principal: AdministratorPrincipal,
    context: AdministratorRequestContext
  ) {
    return this.sensitive(
      "scorekeeper_invitation_create",
      "scorekeeper_invitation",
      undefined,
      principal,
      context,
      () => this.scorekeeperSecurity.createInvitation(
        input,
        principal,
        scorekeeperContext(context)
      )
    );
  }

  async recover(
    scorekeeperId: string,
    principal: AdministratorPrincipal,
    context: AdministratorRequestContext
  ) {
    const targetId = safeUuid(scorekeeperId);
    return this.sensitive(
      "scorekeeper_recovery_create",
      "scorekeeper_account",
      targetId,
      principal,
      context,
      () => {
        const id = requireUuid(scorekeeperId, "scorekeeperId");
        return this.scorekeeperSecurity.createRecoveryToken(
          id,
          principal,
          scorekeeperContext(context)
        );
      }
    );
  }

  async grant(
    scorekeeperId: string,
    input: ScorekeeperAssignmentFormInput,
    principal: AdministratorPrincipal,
    context: AdministratorRequestContext
  ) {
    const targetId = safeUuid(scorekeeperId);
    return this.sensitive(
      "scorekeeper_assignment_grant",
      "scorekeeper_account",
      targetId,
      principal,
      context,
      () => {
        const id = requireUuid(scorekeeperId, "scorekeeperId");
        validateAssignmentScope(input);
        return this.scorekeeperSecurity.grantAssignment({
          scorekeeperId: id,
          tournamentId: input.tournamentId,
          ...(input.matchId === undefined ? {} : { matchId: input.matchId }),
          ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt })
        }, principal, scorekeeperContext(context));
      }
    );
  }

  async revoke(
    scorekeeperId: string,
    assignmentId: string,
    reason: string,
    principal: AdministratorPrincipal,
    context: AdministratorRequestContext
  ): Promise<void> {
    const targetId = safeUuid(assignmentId);
    await this.sensitive(
      "scorekeeper_assignment_revoke",
      "scorekeeper_assignment",
      targetId,
      principal,
      context,
      async () => {
        const accountId = requireUuid(scorekeeperId, "scorekeeperId");
        const id = requireUuid(assignmentId, "assignmentId");
        if (!await this.repository.assignmentBelongsTo(accountId, id)) {
          throw scorekeeperAssignmentUnavailableError();
        }
        await this.scorekeeperSecurity.revokeAssignment(
          id,
          reason,
          principal,
          scorekeeperContext(context)
        );
      },
      { scorekeeperId: safeUuid(scorekeeperId) }
    );
  }

  async disableImpact(scorekeeperId: string): Promise<ScorekeeperDisableImpact> {
    const impact = await this.repository.disableImpact(
      requireUuid(scorekeeperId, "scorekeeperId")
    );
    if (impact === null) {
      throw scorekeeperAccountUnavailableError();
    }
    return impact;
  }

  async disable(
    scorekeeperId: string,
    confirmationDigest: string,
    confirmation: string,
    principal: AdministratorPrincipal,
    context: AdministratorRequestContext
  ): Promise<void> {
    const targetId = safeUuid(scorekeeperId);
    await this.sensitive(
      "scorekeeper_account_disable",
      "scorekeeper_account",
      targetId,
      principal,
      context,
      async () => {
        const impact = await this.disableImpact(scorekeeperId);
        if (impact.scorekeeper.state !== "active") {
          throw conflict(
            "SCORER_ALREADY_DISABLED",
            "This scoring account is already disabled."
          );
        }
        if (!safeDigestEqual(confirmationDigest, impact.confirmationDigest)) {
          throw conflict(
            "SCORER_DISABLE_IMPACT_CHANGED",
            "Scorekeeper sessions, assignments, or live match impact changed. Review the confirmation again."
          );
        }
        if (confirmation !== `DISABLE ${impact.scorekeeper.loginName}`) {
          throw new AppError({
            code: "BAD_REQUEST",
            message: "Enter the exact disable confirmation shown on the page.",
            statusCode: HttpStatus.BAD_REQUEST,
            details: [{
              code: "SCORER_DISABLE_CONFIRMATION_INVALID",
              message: "Enter the exact disable confirmation shown on the page.",
              path: "confirmation"
            }]
          });
        }
        await this.scorekeeperSecurity.disableAccount(
          impact.scorekeeper.id,
          principal,
          scorekeeperContext(context)
        );
      }
    );
  }

  recordRejectedCommand(
    action: string,
    targetType: string,
    targetId: string | undefined,
    principal: AdministratorPrincipal,
    context: AdministratorRequestContext,
    error: unknown,
    details: Record<string, unknown> = {}
  ): Promise<void> {
    return this.recordRejected(
      action,
      targetType,
      targetId,
      principal,
      context,
      error,
      details
    );
  }

  private async sensitive<T>(
    action: string,
    targetType: string,
    targetId: string | undefined,
    principal: AdministratorPrincipal,
    context: AdministratorRequestContext,
    operation: () => Promise<T>,
    details: Record<string, unknown> = {}
  ): Promise<T> {
    try {
      this.requireRecentAuthentication(principal);
      await this.administratorSecurity.enforceSensitiveOperatorAction({
        action,
        targetType,
        ...(targetId === undefined ? {} : { targetId })
      }, principal, context);
      return await operation();
    } catch (error) {
      await this.recordRejected(
        action,
        targetType,
        targetId,
        principal,
        context,
        error,
        details
      );
      throw error;
    }
  }

  private requireRecentAuthentication(principal: AdministratorPrincipal): void {
    const authenticatedAt = Date.parse(principal.authenticatedAt);
    if (!Number.isFinite(authenticatedAt) ||
        Date.now() - authenticatedAt >
          this.administratorConfig.recentAuthenticationSeconds * 1_000) {
      throw recentAuthenticationRequiredError();
    }
  }

  private async recordRejected(
    action: string,
    targetType: string,
    targetId: string | undefined,
    principal: AdministratorPrincipal,
    context: AdministratorRequestContext,
    error: unknown,
    details: Record<string, unknown>
  ): Promise<void> {
    try {
      await this.administratorAudit.recordEvent({
        eventType: action,
        outcome: "rejected",
        reasonCode: rejectionReason(error),
        administratorId: principal.administratorId,
        sessionId: principal.sessionId,
        targetType,
        targetId,
        details,
        ...context
      });
    } catch {
      // The management command remains rejected when audit storage is unavailable.
    }
  }
}

function requireUuid(value: string, path: string): string {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!isStableUuid(normalized)) {
    throw new AppError({
      code: "BAD_REQUEST",
      message: "Scorekeeper resource identifier is invalid.",
      statusCode: HttpStatus.BAD_REQUEST,
      details: [{
        code: "SCORER_IDENTIFIER_INVALID",
        message: "Scorekeeper resource identifier is invalid.",
        path
      }]
    });
  }
  return normalized;
}

function safeUuid(value: unknown): string | undefined {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return isStableUuid(normalized) ? normalized : undefined;
}

function validateAssignmentScope(input: ScorekeeperAssignmentFormInput): void {
  if (input.scopeKind !== "tournament" && input.scopeKind !== "match") {
    throw new AppError({
      code: "BAD_REQUEST",
      message: "Assignment scope must be tournament-wide or match-specific.",
      statusCode: HttpStatus.BAD_REQUEST,
      details: [{
        code: "SCORER_ASSIGNMENT_SCOPE_INVALID",
        message: "Assignment scope must be tournament-wide or match-specific.",
        path: "scopeKind"
      }]
    });
  }
  if (input.scopeKind === "tournament" && input.matchId !== undefined) {
    throw new AppError({
      code: "BAD_REQUEST",
      message: "Tournament-wide assignments cannot include a match.",
      statusCode: HttpStatus.BAD_REQUEST,
      details: [{
        code: "SCORER_ASSIGNMENT_SCOPE_INVALID",
        message: "Tournament-wide assignments cannot include a match.",
        path: "matchId"
      }]
    });
  }
  if (input.scopeKind === "match" && input.matchId === undefined) {
    throw new AppError({
      code: "BAD_REQUEST",
      message: "Match-specific assignments require a match.",
      statusCode: HttpStatus.BAD_REQUEST,
      details: [{
        code: "SCORER_ASSIGNMENT_SCOPE_INVALID",
        message: "Match-specific assignments require a match.",
        path: "matchId"
      }]
    });
  }
}

function scorekeeperContext(
  context: AdministratorRequestContext
): ScorekeeperRequestContext {
  return context;
}

function rejectionReason(error: unknown): string {
  if (error instanceof AppError) {
    return error.details[0]?.code?.toLowerCase() ?? error.code.toLowerCase();
  }
  return "scorekeeper_management_failed";
}

function conflict(code: string, message: string): AppError {
  return new AppError({
    code: "CONFLICT",
    message,
    statusCode: HttpStatus.CONFLICT,
    details: [{ code, message }]
  });
}

function safeDigestEqual(first: string, second: string): boolean {
  if (!/^[a-f0-9]{64}$/u.test(first) || !/^[a-f0-9]{64}$/u.test(second)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(first, "hex"), Buffer.from(second, "hex"));
}
