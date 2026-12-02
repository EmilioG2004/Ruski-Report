import { TransactionContext } from "../../repositories/transaction";

export type ScorekeeperAccountStatus = "active" | "disabled";
export type ScorekeeperAssignmentScopeKind = "tournament" | "match";
export type ScorekeeperSecurityActorKind =
  | "scorekeeper"
  | "administrator"
  | "system"
  | "anonymous";

export interface ScorekeeperPrincipal {
  scorekeeperId: string;
  loginName: string;
  displayName: string;
  sessionId: string;
  authenticatedAt: string;
  expiresAt: string;
}

export interface ScorekeeperCredentialRecord {
  scorekeeperId: string;
  loginName: string;
  normalizedLoginName: string;
  displayName: string;
  status: ScorekeeperAccountStatus;
  credentialVersion: number;
  passwordHash: string;
  hashAlgorithm: string;
  hashVersion: number;
}

export interface ScorekeeperRequestContext {
  requestId?: string;
  correlationId?: string;
  networkIdentity?: string;
  userAgent?: string;
}

export interface ScorekeeperSecurityAuditEventInput
  extends ScorekeeperRequestContext {
  actorKind: ScorekeeperSecurityActorKind;
  eventType: string;
  outcome: "accepted" | "rejected";
  scorekeeperId?: string;
  administratorId?: string;
  sessionId?: string;
  reasonCode?: string;
  targetType?: string;
  targetId?: string;
  details?: Record<string, unknown>;
}

export interface PreparedScorekeeperSecurityAuditEvent {
  actorKind: ScorekeeperSecurityActorKind;
  eventType: string;
  outcome: "accepted" | "rejected";
  scorekeeperId?: string;
  administratorId?: string;
  sessionId?: string;
  reasonCode?: string;
  targetType?: string;
  targetId?: string;
  requestId?: string;
  correlationId?: string;
  networkKeyHash?: string;
  userAgentHash?: string;
  details: Record<string, unknown>;
}

export interface ScorekeeperIdentityInput {
  loginName: string;
  displayName: string;
}

export interface IssuedScorekeeperSession {
  principal: ScorekeeperPrincipal;
  rawSessionToken: string;
}

export interface IssuedScorekeeperToken {
  id: string;
  rawToken: string;
  expiresAt: string;
}

export interface ScorekeeperAssignmentInput {
  scorekeeperId: string;
  tournamentId: string;
  matchId?: string;
  expiresAt?: string;
}

export interface ScorekeeperAssignmentRecord {
  id: string;
  scorekeeperId: string;
  scopeKind: ScorekeeperAssignmentScopeKind;
  tournamentId: string;
  matchId?: string;
  expiresAt?: string;
}

export interface AuthorizedScorekeeperMatch {
  scorekeeperId: string;
  sessionId: string;
  tournamentId: string;
  matchId: string;
  assignmentIds: readonly string[];
}

export type ScorekeeperMatchAuthorization =
  | { readonly kind: "authorized"; readonly match: AuthorizedScorekeeperMatch }
  | { readonly kind: "invalid_identity" | "unassigned" };

/**
 * Authorization deliberately accepts the caller's transaction so the security
 * decision and scoring command can share one serializable boundary.
 */
export interface ScorekeeperMatchAuthorizer {
  authorizeMatch(
    transaction: TransactionContext,
    input: {
      principal: ScorekeeperPrincipal;
      tournamentId: string;
      matchId: string;
    }
  ): Promise<AuthorizedScorekeeperMatch | null>;
}
