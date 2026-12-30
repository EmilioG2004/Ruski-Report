import { Inject, Injectable } from "@nestjs/common";

import { AdministratorPasswordHasher } from "../../admin/security/administrator-password.hasher";
import { AdministratorPrincipal } from "../../admin/security/administrator-security.types";
import { TransactionContext } from "../../repositories/transaction";
import { isStableUuid } from "../../tournament-engine/domain";
import { LiveScorerActivation, LiveScorerLogin } from "../live-scoring-wire";
import {
  SCOREKEEPER_SECURITY_CONFIG,
  ScorekeeperRateLimitConfig,
  ScorekeeperSecurityConfig
} from "./scorekeeper-security.config";
import {
  invalidScorekeeperCredentialsError,
  invalidScorekeeperInputError,
  invalidScorekeeperTokenError,
  scorekeeperAccountUnavailableError,
  scorekeeperAssignmentUnavailableError,
  scorekeeperIdentityConflictError,
  scorekeeperRateLimitedError,
  scorekeeperUnauthorizedError
} from "./scorekeeper-security.errors";
import { ScorekeeperSecurityAuditService } from "./scorekeeper-security.audit";
import {
  ScorekeeperAccountUnavailablePersistenceError,
  ScorekeeperAssignmentConflictPersistenceError,
  ScorekeeperAssignmentUnavailablePersistenceError,
  ScorekeeperIdentityUnavailableError,
  ScorekeeperSecurityRepository,
  ScorekeeperTokenUnavailableError
} from "./scorekeeper-security.repository";
import {
  AuthorizedScorekeeperMatch,
  IssuedScorekeeperSession,
  IssuedScorekeeperToken,
  ScorekeeperAssignmentInput,
  ScorekeeperAssignmentRecord,
  ScorekeeperIdentityInput,
  ScorekeeperPrincipal,
  ScorekeeperRequestContext
} from "./scorekeeper-security.types";
import {
  ScorekeeperSecurityTokens,
  ScorekeeperTokenKind
} from "./scorekeeper-security.tokens";

@Injectable()
export class ScorekeeperSecurityService {
  constructor(
    private readonly repository: ScorekeeperSecurityRepository,
    private readonly passwordHasher: AdministratorPasswordHasher,
    private readonly tokens: ScorekeeperSecurityTokens,
    private readonly audit: ScorekeeperSecurityAuditService,
    @Inject(SCOREKEEPER_SECURITY_CONFIG)
    private readonly config: ScorekeeperSecurityConfig
  ) {}

  async login(
    request: Partial<LiveScorerLogin> | null | undefined,
    context: ScorekeeperRequestContext
  ): Promise<IssuedScorekeeperSession> {
    const loginName = typeof request?.loginName === "string"
      ? request.loginName.trim()
      : "";
    const normalizedLoginName = normalizeLoginName(loginName);
    const password = typeof request?.password === "string"
      ? request.password
      : "";
    await this.enforceRateLimit(
      "login_network",
      networkSubject(context),
      this.config.rateLimits.loginPerNetwork,
      "scorekeeper_login",
      context
    );
    await this.enforceRateLimit(
      "login_identity_network",
      `${networkSubject(context)}:${normalizedLoginName}`,
      this.config.rateLimits.loginPerIdentityAndNetwork,
      "scorekeeper_login",
      context
    );

    const structurallyValid = isValidLoginName(loginName) &&
      this.isValidPassword(password);
    const credential = structurallyValid
      ? await this.repository.findCredential(normalizedLoginName)
      : null;
    if (credential === null || credential.hashAlgorithm !== "scrypt" ||
        credential.hashVersion !== 1) {
      await this.passwordHasher.hash("bounded-invalid-scorekeeper-work");
      await this.recordRejected("scorekeeper_login", "invalid_credentials", context);
      throw invalidScorekeeperCredentialsError();
    }

    const passwordMatches = await this.passwordHasher.verify(
      password,
      credential.passwordHash
    );
    if (!passwordMatches || credential.status !== "active") {
      await this.recordRejected("scorekeeper_login", "invalid_credentials", context);
      throw invalidScorekeeperCredentialsError();
    }

    const session = this.tokens.issue("session");
    try {
      const principal = await this.repository.createSession({
        scorekeeperId: credential.scorekeeperId,
        expectedCredentialVersion: credential.credentialVersion,
        tokenHash: session.hash,
        sessionLifetimeSeconds: this.config.sessionLifetimeSeconds,
        idleLifetimeSeconds: this.config.sessionIdleLifetimeSeconds,
        audit: this.audit.prepareEvent({
          actorKind: "scorekeeper",
          scorekeeperId: credential.scorekeeperId,
          eventType: "scorekeeper_login",
          outcome: "accepted",
          ...context
        }),
        ...(this.passwordHasher.needsRehash(credential.passwordHash)
          ? { replacementPasswordHash: await this.passwordHasher.hash(password) }
          : {})
      });
      return { principal, rawSessionToken: session.raw };
    } catch (error) {
      if (error instanceof ScorekeeperAccountUnavailablePersistenceError) {
        await this.recordRejected(
          "scorekeeper_login",
          "invalid_credentials",
          context
        );
        throw invalidScorekeeperCredentialsError();
      }
      throw error;
    }
  }

  async activate(
    request: Partial<LiveScorerActivation> | null | undefined,
    context: ScorekeeperRequestContext
  ): Promise<IssuedScorekeeperSession> {
    await this.enforceRateLimit(
      "activation_network",
      networkSubject(context),
      this.config.rateLimits.activationPerNetwork,
      "scorekeeper_activation",
      context
    );

    let rawToken: string;
    let tokenKind: "invitation" | "recovery";
    let password: string;
    try {
      rawToken = typeof request?.token === "string" ? request.token : "";
      tokenKind = this.readActivationTokenKind(rawToken);
      password = this.validatePassword(
        typeof request?.password === "string" ? request.password : undefined
      );
    } catch (error) {
      await this.recordRejected(
        "scorekeeper_activation",
        "invalid_request",
        context
      );
      throw error;
    }

    const passwordHash = await this.passwordHasher.hash(password);
    const session = this.tokens.issue("session");
    const input = {
      tokenHash: this.tokens.hash(tokenKind, rawToken),
      passwordHash,
      sessionTokenHash: session.hash,
      sessionLifetimeSeconds: this.config.sessionLifetimeSeconds,
      idleLifetimeSeconds: this.config.sessionIdleLifetimeSeconds,
      audit: this.audit.prepareEvent({
        actorKind: "anonymous" as const,
        eventType: tokenKind === "invitation"
          ? "scorekeeper_invitation_accepted"
          : "scorekeeper_recovery_completed",
        outcome: "accepted" as const,
        ...context
      })
    };
    try {
      const principal = tokenKind === "invitation"
        ? await this.repository.acceptInvitation(input)
        : await this.repository.activateRecovery(input);
      return { principal, rawSessionToken: session.raw };
    } catch (error) {
      if (error instanceof ScorekeeperTokenUnavailableError ||
          error instanceof ScorekeeperIdentityUnavailableError) {
        await this.recordRejected(
          "scorekeeper_activation",
          "token_unavailable",
          context
        );
        throw invalidScorekeeperTokenError();
      }
      throw error;
    }
  }

  async authenticateSession(rawSessionToken: string): Promise<ScorekeeperPrincipal> {
    if (!this.tokens.isToken("session", rawSessionToken)) {
      throw scorekeeperUnauthorizedError();
    }
    const principal = await this.repository.authenticateSession(
      this.tokens.hash("session", rawSessionToken),
      this.config.sessionIdleLifetimeSeconds
    );
    if (principal === null) {
      throw scorekeeperUnauthorizedError();
    }
    return principal;
  }

  async logout(
    principal: ScorekeeperPrincipal,
    context: ScorekeeperRequestContext
  ): Promise<void> {
    await this.repository.revokeSession({
      principal,
      reason: "scorekeeper_logout",
      audit: this.audit.prepareEvent({
        actorKind: "scorekeeper",
        scorekeeperId: principal.scorekeeperId,
        sessionId: principal.sessionId,
        eventType: "scorekeeper_logout",
        outcome: "accepted",
        ...context
      })
    });
  }

  async createInvitation(
    identity: ScorekeeperIdentityInput | null | undefined,
    administrator: AdministratorPrincipal,
    context: ScorekeeperRequestContext
  ): Promise<IssuedScorekeeperToken> {
    const validated = validateIdentity(identity);
    const token = this.tokens.issue("invitation");
    try {
      const row = await this.repository.createInvitation({
        identity: validated,
        tokenHash: token.hash,
        issuerAdministratorId: administrator.administratorId,
        lifetimeSeconds: this.config.invitationLifetimeSeconds,
        audit: this.audit.prepareEvent({
          actorKind: "administrator",
          administratorId: administrator.administratorId,
          eventType: "scorekeeper_invitation_created",
          outcome: "accepted",
          ...context
        })
      });
      return { id: row.id, rawToken: token.raw, expiresAt: iso(row.expires_at) };
    } catch (error) {
      if (error instanceof ScorekeeperIdentityUnavailableError) {
        throw scorekeeperIdentityConflictError();
      }
      if (error instanceof ScorekeeperAccountUnavailablePersistenceError) {
        throw scorekeeperAccountUnavailableError();
      }
      throw error;
    }
  }

  async revokeInvitation(
    invitationId: string,
    administrator: AdministratorPrincipal,
    context: ScorekeeperRequestContext
  ): Promise<void> {
    const id = validateUuid(invitationId, "invitationId");
    const revoked = await this.repository.revokeInvitation({
      invitationId: id,
      issuerAdministratorId: administrator.administratorId,
      audit: this.audit.prepareEvent({
        actorKind: "administrator",
        administratorId: administrator.administratorId,
        eventType: "scorekeeper_invitation_revoked",
        outcome: "accepted",
        ...context
      })
    });
    if (!revoked) {
      throw invalidScorekeeperTokenError();
    }
  }

  async createRecoveryToken(
    targetScorekeeperId: string,
    administrator: AdministratorPrincipal,
    context: ScorekeeperRequestContext
  ): Promise<IssuedScorekeeperToken> {
    return this.issueRecoveryToken(
      validateUuid(targetScorekeeperId, "scorekeeperId"),
      administrator.administratorId,
      context
    );
  }

  /** Intended for the local operator CLI; no transport route should expose it. */
  async createLocalRecoveryToken(
    targetScorekeeperId: string,
    context: ScorekeeperRequestContext = {}
  ): Promise<IssuedScorekeeperToken> {
    return this.issueRecoveryToken(
      validateUuid(targetScorekeeperId, "scorekeeperId"),
      undefined,
      context
    );
  }

  async disableAccount(
    targetScorekeeperId: string,
    administrator: AdministratorPrincipal,
    context: ScorekeeperRequestContext
  ): Promise<void> {
    try {
      await this.repository.disableAccount({
        targetScorekeeperId: validateUuid(targetScorekeeperId, "scorekeeperId"),
        administratorId: administrator.administratorId,
        audit: this.audit.prepareEvent({
          actorKind: "administrator",
          administratorId: administrator.administratorId,
          eventType: "scorekeeper_account_disabled",
          outcome: "accepted",
          ...context
        })
      });
    } catch (error) {
      if (error instanceof ScorekeeperAccountUnavailablePersistenceError) {
        throw scorekeeperAccountUnavailableError();
      }
      throw error;
    }
  }

  async grantAssignment(
    assignment: ScorekeeperAssignmentInput,
    administrator: AdministratorPrincipal,
    context: ScorekeeperRequestContext
  ): Promise<ScorekeeperAssignmentRecord> {
    const validated = validateAssignment(assignment);
    try {
      return await this.repository.grantAssignment({
        targetScorekeeperId: validated.scorekeeperId,
        tournamentId: validated.tournamentId,
        ...(validated.matchId === undefined ? {} : { matchId: validated.matchId }),
        ...(validated.expiresAt === undefined
          ? {}
          : { expiresAt: validated.expiresAt }),
        administratorId: administrator.administratorId,
        audit: this.audit.prepareEvent({
          actorKind: "administrator",
          administratorId: administrator.administratorId,
          eventType: "scorekeeper_assignment_granted",
          outcome: "accepted",
          ...context
        })
      });
    } catch (error) {
      if (error instanceof ScorekeeperAccountUnavailablePersistenceError) {
        throw scorekeeperAccountUnavailableError();
      }
      if (error instanceof ScorekeeperAssignmentUnavailablePersistenceError ||
          error instanceof ScorekeeperAssignmentConflictPersistenceError) {
        throw scorekeeperAssignmentUnavailableError();
      }
      throw error;
    }
  }

  async revokeAssignment(
    assignmentId: string,
    reason: string,
    administrator: AdministratorPrincipal,
    context: ScorekeeperRequestContext
  ): Promise<void> {
    const validatedReason = typeof reason === "string" ? reason.trim() : "";
    if (validatedReason.length === 0 || validatedReason.length > 200) {
      throw invalidScorekeeperInputError(
        "SCORER_ASSIGNMENT_REASON_INVALID",
        "Assignment revocation reason must contain between 1 and 200 characters.",
        "reason"
      );
    }
    try {
      await this.repository.revokeAssignment({
        assignmentId: validateUuid(assignmentId, "assignmentId"),
        administratorId: administrator.administratorId,
        reason: validatedReason,
        audit: this.audit.prepareEvent({
          actorKind: "administrator",
          administratorId: administrator.administratorId,
          eventType: "scorekeeper_assignment_revoked",
          outcome: "accepted",
          ...context
        })
      });
    } catch (error) {
      if (error instanceof ScorekeeperAssignmentUnavailablePersistenceError) {
        throw scorekeeperAssignmentUnavailableError();
      }
      throw error;
    }
  }

  authorizeMatch(
    transaction: TransactionContext,
    principal: ScorekeeperPrincipal,
    tournamentId: string,
    matchId: string
  ): Promise<AuthorizedScorekeeperMatch | null> {
    return this.repository.authorizeMatch(transaction, {
      principal,
      tournamentId: validateUuid(tournamentId, "tournamentId"),
      matchId: validateUuid(matchId, "matchId")
    });
  }

  private async issueRecoveryToken(
    targetScorekeeperId: string,
    administratorId: string | undefined,
    context: ScorekeeperRequestContext
  ): Promise<IssuedScorekeeperToken> {
    const token = this.tokens.issue("recovery");
    try {
      const row = await this.repository.createRecoveryToken({
        targetScorekeeperId,
        tokenHash: token.hash,
        ...(administratorId === undefined
          ? {}
          : { issuedByAdministratorId: administratorId }),
        lifetimeSeconds: this.config.recoveryLifetimeSeconds,
        audit: this.audit.prepareEvent({
          actorKind: administratorId === undefined ? "system" : "administrator",
          ...(administratorId === undefined ? {} : { administratorId }),
          eventType: "scorekeeper_recovery_created",
          outcome: "accepted",
          ...context
        })
      });
      return { id: row.id, rawToken: token.raw, expiresAt: iso(row.expires_at) };
    } catch (error) {
      if (error instanceof ScorekeeperAccountUnavailablePersistenceError) {
        throw scorekeeperAccountUnavailableError();
      }
      throw error;
    }
  }

  private readActivationTokenKind(
    rawToken: string
  ): "invitation" | "recovery" {
    const kinds: readonly ScorekeeperTokenKind[] = ["invitation", "recovery"];
    const kind = kinds.find((candidate) => this.tokens.isToken(candidate, rawToken));
    if (kind !== "invitation" && kind !== "recovery") {
      throw invalidScorekeeperTokenError();
    }
    return kind;
  }

  private isValidPassword(password: string): boolean {
    const length = Array.from(password).length;
    return length >= this.config.minimumPasswordLength &&
      length <= this.config.maximumPasswordLength &&
      !password.includes("\0");
  }

  private validatePassword(password: string | undefined): string {
    const value = password ?? "";
    if (!this.isValidPassword(value)) {
      throw invalidScorekeeperInputError(
        "SCORER_PASSWORD_INVALID",
        `Password must contain between ${this.config.minimumPasswordLength} and ` +
          `${this.config.maximumPasswordLength} characters.`,
        "password"
      );
    }
    return value;
  }

  private async enforceRateLimit(
    scope: string,
    subject: string,
    limit: ScorekeeperRateLimitConfig,
    eventType: string,
    context: ScorekeeperRequestContext
  ): Promise<void> {
    const outcome = await this.repository.consumeRateLimit(
      scope,
      this.tokens.keyedSubjectHash(scope, subject),
      limit
    );
    if (!outcome.allowed) {
      await this.recordRejected(eventType, "rate_limited", context, {
        retryAfterSeconds: outcome.retryAfterSeconds,
        scope
      });
      throw scorekeeperRateLimitedError(outcome.retryAfterSeconds);
    }
  }

  private async recordRejected(
    eventType: string,
    reasonCode: string,
    context: ScorekeeperRequestContext,
    details: Record<string, unknown> = {}
  ): Promise<void> {
    try {
      await this.audit.recordEvent({
        actorKind: "anonymous",
        eventType,
        outcome: "rejected",
        reasonCode,
        details,
        ...context
      });
    } catch {
      // A rejected authentication request remains rejected if audit storage fails.
    }
  }
}

function normalizeLoginName(value: string): string {
  return value.normalize("NFKC").toLowerCase();
}

function isValidLoginName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(value);
}

function validateIdentity(
  identity: ScorekeeperIdentityInput | null | undefined
): ScorekeeperIdentityInput & { normalizedLoginName: string } {
  const loginName = typeof identity?.loginName === "string"
    ? identity.loginName.trim()
    : "";
  const displayName = typeof identity?.displayName === "string"
    ? identity.displayName.trim().normalize("NFKC")
    : "";
  if (!isValidLoginName(loginName)) {
    throw invalidScorekeeperInputError(
      "SCORER_LOGIN_NAME_INVALID",
      "Login name must contain 3-64 ASCII letters, numbers, dots, dashes, or underscores.",
      "loginName"
    );
  }
  if (displayName.length === 0 || Array.from(displayName).length > 80) {
    throw invalidScorekeeperInputError(
      "SCORER_DISPLAY_NAME_INVALID",
      "Display name must contain between 1 and 80 characters.",
      "displayName"
    );
  }
  return {
    loginName,
    normalizedLoginName: normalizeLoginName(loginName),
    displayName
  };
}

function validateAssignment(
  input: ScorekeeperAssignmentInput
): ScorekeeperAssignmentInput {
  const expiresAt = input.expiresAt === undefined
    ? undefined
    : new Date(input.expiresAt);
  if (expiresAt !== undefined &&
      (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date())) {
    throw invalidScorekeeperInputError(
      "SCORER_ASSIGNMENT_EXPIRY_INVALID",
      "Assignment expiry must be a valid future timestamp.",
      "expiresAt"
    );
  }
  return {
    scorekeeperId: validateUuid(input.scorekeeperId, "scorekeeperId"),
    tournamentId: validateUuid(input.tournamentId, "tournamentId"),
    ...(input.matchId === undefined
      ? {}
      : { matchId: validateUuid(input.matchId, "matchId") }),
    ...(expiresAt === undefined ? {} : { expiresAt: expiresAt.toISOString() })
  };
}

function validateUuid(value: unknown, path: string): string {
  const normalized = typeof value === "string"
    ? value.trim().toLowerCase()
    : "";
  if (!isStableUuid(normalized)) {
    throw invalidScorekeeperInputError(
      "SCORER_IDENTIFIER_INVALID",
      "Scorekeeper resource identifier is invalid.",
      path
    );
  }
  return normalized;
}

function networkSubject(context: ScorekeeperRequestContext): string {
  return context.networkIdentity ?? "unavailable-network";
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
