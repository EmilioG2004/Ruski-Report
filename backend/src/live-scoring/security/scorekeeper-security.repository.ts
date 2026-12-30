import { Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { PoolClient, QueryResultRow } from "pg";

import { PostgresDatabase } from "../../database";
import { getPostgresTransactionClient } from "../../database/postgres-transaction-context";
import { TransactionContext } from "../../repositories/transaction";
import { ScorekeeperRateLimitConfig } from "./scorekeeper-security.config";
import {
  AuthorizedScorekeeperMatch,
  PreparedScorekeeperSecurityAuditEvent,
  ScorekeeperAssignmentRecord,
  ScorekeeperCredentialRecord,
  ScorekeeperIdentityInput,
  ScorekeeperMatchAuthorization,
  ScorekeeperPrincipal
} from "./scorekeeper-security.types";

export class ScorekeeperTokenUnavailableError extends Error {}
export class ScorekeeperIdentityUnavailableError extends Error {}
export class ScorekeeperAccountUnavailablePersistenceError extends Error {}
export class ScorekeeperAssignmentUnavailablePersistenceError extends Error {}
export class ScorekeeperAssignmentConflictPersistenceError extends Error {}

interface CredentialRow extends QueryResultRow {
  id: string;
  login_name: string;
  normalized_login_name: string;
  display_name: string;
  status: "active" | "disabled";
  credential_version: number;
  password_hash: string;
  hash_algorithm: string;
  hash_version: number;
}

interface SessionRow extends QueryResultRow {
  session_id: string;
  scorekeeper_id: string;
  login_name: string;
  display_name: string;
  authenticated_at: Date | string;
  expires_at: Date | string;
}

interface TokenRow extends QueryResultRow {
  id: string;
  expires_at: Date | string;
}

interface AssignmentRow extends QueryResultRow {
  id: string;
  scorekeeper_id: string;
  scope_kind: "tournament" | "match";
  tournament_id: string;
  match_id: string | null;
  expires_at: Date | string | null;
}

@Injectable()
export class ScorekeeperSecurityRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async findCredential(
    normalizedLoginName: string
  ): Promise<ScorekeeperCredentialRecord | null> {
    const result = await this.database.query<CredentialRow>(
      `
        SELECT account.id, account.login_name, account.normalized_login_name,
               account.display_name, account.status,
               account.credential_version, credential.password_hash,
               credential.hash_algorithm, credential.hash_version
        FROM scorekeeper_accounts account
        JOIN scorekeeper_account_credentials credential
          ON credential.scorekeeper_id = account.id
        WHERE account.normalized_login_name = $1
      `,
      [normalizedLoginName]
    );
    return result.rows[0] === undefined ? null : mapCredential(result.rows[0]);
  }

  async createSession(input: {
    scorekeeperId: string;
    expectedCredentialVersion: number;
    tokenHash: string;
    sessionLifetimeSeconds: number;
    idleLifetimeSeconds: number;
    replacementPasswordHash?: string;
    audit: PreparedScorekeeperSecurityAuditEvent;
  }): Promise<ScorekeeperPrincipal> {
    return this.inTransaction(async (client) => {
      const account = await client.query<CredentialRow>(
        `
          SELECT account.id, account.login_name, account.normalized_login_name,
                 account.display_name, account.status,
                 account.credential_version, credential.password_hash,
                 credential.hash_algorithm, credential.hash_version
          FROM scorekeeper_accounts account
          JOIN scorekeeper_account_credentials credential
            ON credential.scorekeeper_id = account.id
          WHERE account.id = $1 AND account.status = 'active'
          FOR UPDATE OF account, credential
        `,
        [input.scorekeeperId]
      );
      const row = account.rows[0];
      if (row === undefined) {
        throw new ScorekeeperAccountUnavailablePersistenceError();
      }
      if (Number(row.credential_version) !== input.expectedCredentialVersion) {
        throw new ScorekeeperAccountUnavailablePersistenceError();
      }

      let credentialVersion = Number(row.credential_version);
      if (input.replacementPasswordHash !== undefined) {
        await client.query(
          `
            UPDATE scorekeeper_account_credentials
            SET hash_algorithm = 'scrypt', hash_version = 1,
                password_hash = $2, updated_at = now()
            WHERE scorekeeper_id = $1
          `,
          [input.scorekeeperId, input.replacementPasswordHash]
        );
        credentialVersion += 1;
        await client.query(
          `
            UPDATE scorekeeper_accounts
            SET credential_version = $2, updated_at = now()
            WHERE id = $1
          `,
          [input.scorekeeperId, credentialVersion]
        );
      }

      const principal = await this.insertSession(client, {
        scorekeeperId: input.scorekeeperId,
        tokenHash: input.tokenHash,
        credentialVersion,
        sessionLifetimeSeconds: input.sessionLifetimeSeconds,
        idleLifetimeSeconds: input.idleLifetimeSeconds
      });
      await this.insertAuditEvent(client, enrichAudit(input.audit, {
        actorKind: "scorekeeper",
        scorekeeperId: principal.scorekeeperId,
        sessionId: principal.sessionId
      }));
      return principal;
    });
  }

  async authenticateSession(
    tokenHash: string,
    idleLifetimeSeconds: number
  ): Promise<ScorekeeperPrincipal | null> {
    const result = await this.database.query<SessionRow>(
      `
        UPDATE scorekeeper_sessions session
        SET last_seen_at = now(),
            idle_expires_at = LEAST(
              session.expires_at,
              now() + make_interval(secs => $2)
            )
        FROM scorekeeper_accounts account
        WHERE session.token_hash = $1
          AND session.scorekeeper_id = account.id
          AND session.credential_version = account.credential_version
          AND session.revoked_at IS NULL
          AND session.expires_at > now()
          AND session.idle_expires_at > now()
          AND account.status = 'active'
        RETURNING session.id AS session_id,
                  session.scorekeeper_id,
                  account.login_name,
                  account.display_name,
                  session.created_at AS authenticated_at,
                  session.expires_at
      `,
      [tokenHash, idleLifetimeSeconds]
    );
    const row = result.rows[0];
    return row === undefined ? null : mapPrincipal(row);
  }

  async revokeSession(input: {
    principal: ScorekeeperPrincipal;
    reason: string;
    audit: PreparedScorekeeperSecurityAuditEvent;
  }): Promise<void> {
    await this.inTransaction(async (client) => {
      await client.query(
        `
          UPDATE scorekeeper_sessions
          SET revoked_at = now(), revoke_reason = $3
          WHERE id = $1 AND scorekeeper_id = $2 AND revoked_at IS NULL
        `,
        [input.principal.sessionId, input.principal.scorekeeperId, input.reason]
      );
      await this.insertAuditEvent(client, enrichAudit(input.audit, {
        actorKind: "scorekeeper",
        scorekeeperId: input.principal.scorekeeperId,
        sessionId: input.principal.sessionId
      }));
    });
  }

  async consumeRateLimit(
    scope: string,
    subjectHash: string,
    limit: ScorekeeperRateLimitConfig
  ): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
    return this.inTransaction(async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2, 0))",
        [scope, subjectHash]
      );
      const current = await client.query<{
        window_started_at: Date | string;
        attempt_count: number;
        blocked_until: Date | string | null;
        now: Date | string;
      }>(
        `
          SELECT window_started_at, attempt_count, blocked_until, now() AS now
          FROM scorekeeper_rate_limit_buckets
          WHERE scope = $1 AND subject_hash = $2
          FOR UPDATE
        `,
        [scope, subjectHash]
      );
      const row = current.rows[0];
      if (row === undefined) {
        await client.query(
          `
            INSERT INTO scorekeeper_rate_limit_buckets (
              scope, subject_hash, window_started_at, attempt_count, updated_at
            ) VALUES ($1, $2, now(), 1, now())
          `,
          [scope, subjectHash]
        );
        return { allowed: true };
      }

      const now = new Date(row.now);
      const blockedUntil = row.blocked_until === null
        ? null
        : new Date(row.blocked_until);
      if (blockedUntil !== null && blockedUntil > now) {
        return {
          allowed: false,
          retryAfterSeconds: secondsBetween(now, blockedUntil)
        };
      }
      const windowEnds = new Date(
        new Date(row.window_started_at).getTime() + limit.windowSeconds * 1_000
      );
      if (windowEnds <= now) {
        await client.query(
          `
            UPDATE scorekeeper_rate_limit_buckets
            SET window_started_at = now(), attempt_count = 1,
                blocked_until = NULL, updated_at = now()
            WHERE scope = $1 AND subject_hash = $2
          `,
          [scope, subjectHash]
        );
        return { allowed: true };
      }
      if (row.attempt_count >= limit.maximumAttempts) {
        await client.query(
          `
            UPDATE scorekeeper_rate_limit_buckets
            SET blocked_until = $3, updated_at = now()
            WHERE scope = $1 AND subject_hash = $2
          `,
          [scope, subjectHash, windowEnds.toISOString()]
        );
        return {
          allowed: false,
          retryAfterSeconds: secondsBetween(now, windowEnds)
        };
      }
      await client.query(
        `
          UPDATE scorekeeper_rate_limit_buckets
          SET attempt_count = attempt_count + 1, updated_at = now()
          WHERE scope = $1 AND subject_hash = $2
        `,
        [scope, subjectHash]
      );
      return { allowed: true };
    });
  }

  async createInvitation(input: {
    identity: ScorekeeperIdentityInput & { normalizedLoginName: string };
    tokenHash: string;
    issuerAdministratorId: string;
    lifetimeSeconds: number;
    audit: PreparedScorekeeperSecurityAuditEvent;
  }): Promise<TokenRow> {
    return this.inTransaction(async (client) => {
      await this.requireActiveAdministrator(client, input.issuerAdministratorId);
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('scorekeeper-invitation:' || $1))",
        [input.identity.normalizedLoginName]
      );
      await this.assertLoginAvailable(client, input.identity.normalizedLoginName);
      await client.query(
        `
          UPDATE scorekeeper_invitations
          SET revoked_at = now()
          WHERE normalized_login_name = $1
            AND accepted_at IS NULL AND revoked_at IS NULL
        `,
        [input.identity.normalizedLoginName]
      );
      const result = await client.query<TokenRow>(
        `
          INSERT INTO scorekeeper_invitations (
            id, login_name, normalized_login_name, display_name,
            token_hash, invited_by_admin_id, created_at, expires_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, now(),
            now() + make_interval(secs => $7)
          )
          RETURNING id, expires_at
        `,
        [
          randomUUID(), input.identity.loginName,
          input.identity.normalizedLoginName, input.identity.displayName,
          input.tokenHash, input.issuerAdministratorId, input.lifetimeSeconds
        ]
      );
      const row = requireRow(result.rows[0]);
      await this.insertAuditEvent(client, enrichAudit(input.audit, {
        actorKind: "administrator",
        administratorId: input.issuerAdministratorId,
        targetType: "scorekeeper_invitation",
        targetId: row.id
      }));
      return row;
    });
  }

  async revokeInvitation(input: {
    invitationId: string;
    issuerAdministratorId: string;
    audit: PreparedScorekeeperSecurityAuditEvent;
  }): Promise<boolean> {
    return this.inTransaction(async (client) => {
      await this.requireActiveAdministrator(client, input.issuerAdministratorId);
      const result = await client.query(
        `
          UPDATE scorekeeper_invitations
          SET revoked_at = now()
          WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL
          RETURNING id
        `,
        [input.invitationId]
      );
      if ((result.rowCount ?? 0) === 0) {
        return false;
      }
      await this.insertAuditEvent(client, enrichAudit(input.audit, {
        actorKind: "administrator",
        administratorId: input.issuerAdministratorId,
        targetType: "scorekeeper_invitation",
        targetId: input.invitationId
      }));
      return true;
    });
  }

  async acceptInvitation(input: {
    tokenHash: string;
    passwordHash: string;
    sessionTokenHash: string;
    sessionLifetimeSeconds: number;
    idleLifetimeSeconds: number;
    audit: PreparedScorekeeperSecurityAuditEvent;
  }): Promise<ScorekeeperPrincipal> {
    return this.inTransaction(async (client) => {
      const identity = await client.query<{ normalized_login_name: string }>(
        `SELECT normalized_login_name FROM scorekeeper_invitations WHERE token_hash = $1`,
        [input.tokenHash]
      );
      const normalizedLoginName = identity.rows[0]?.normalized_login_name;
      if (normalizedLoginName === undefined) {
        throw new ScorekeeperTokenUnavailableError();
      }
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('scorekeeper-invitation:' || $1))",
        [normalizedLoginName]
      );
      const invitation = await client.query<{
        id: string;
        login_name: string;
        normalized_login_name: string;
        display_name: string;
        invited_by_admin_id: string;
      }>(
        `
          SELECT id, login_name, normalized_login_name, display_name,
                 invited_by_admin_id
          FROM scorekeeper_invitations
          WHERE token_hash = $1
            AND accepted_at IS NULL AND revoked_at IS NULL
            AND expires_at > now()
          FOR UPDATE
        `,
        [input.tokenHash]
      );
      const row = invitation.rows[0];
      if (row === undefined) {
        throw new ScorekeeperTokenUnavailableError();
      }
      await this.assertLoginAvailable(client, row.normalized_login_name);

      const scorekeeperId = randomUUID();
      await client.query(
        `
          INSERT INTO scorekeeper_accounts (
            id, login_name, normalized_login_name, display_name,
            created_by_admin_id, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, now(), now())
        `,
        [
          scorekeeperId, row.login_name, row.normalized_login_name,
          row.display_name, row.invited_by_admin_id
        ]
      );
      await client.query(
        `
          INSERT INTO scorekeeper_account_credentials (
            scorekeeper_id, hash_algorithm, hash_version,
            password_hash, updated_at
          ) VALUES ($1, 'scrypt', 1, $2, now())
        `,
        [scorekeeperId, input.passwordHash]
      );
      await client.query(
        `
          UPDATE scorekeeper_invitations
          SET accepted_at = now(), accepted_by_scorekeeper_id = $2
          WHERE id = $1
        `,
        [row.id, scorekeeperId]
      );
      const principal = await this.insertSession(client, {
        scorekeeperId,
        tokenHash: input.sessionTokenHash,
        credentialVersion: 1,
        sessionLifetimeSeconds: input.sessionLifetimeSeconds,
        idleLifetimeSeconds: input.idleLifetimeSeconds
      });
      await this.insertAuditEvent(client, enrichAudit(input.audit, {
        actorKind: "scorekeeper",
        scorekeeperId,
        sessionId: principal.sessionId,
        targetType: "scorekeeper_invitation",
        targetId: row.id
      }));
      return principal;
    });
  }

  async createRecoveryToken(input: {
    targetScorekeeperId: string;
    tokenHash: string;
    issuedByAdministratorId?: string;
    lifetimeSeconds: number;
    audit: PreparedScorekeeperSecurityAuditEvent;
  }): Promise<TokenRow> {
    return this.inTransaction(async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('scorekeeper-recovery:' || $1::text))",
        [input.targetScorekeeperId]
      );
      if (input.issuedByAdministratorId !== undefined) {
        await this.requireActiveAdministrator(client, input.issuedByAdministratorId);
      }
      await this.requireActiveScorekeeper(client, input.targetScorekeeperId, "UPDATE");
      await client.query(
        `
          UPDATE scorekeeper_recovery_tokens
          SET revoked_at = now()
          WHERE scorekeeper_id = $1
            AND consumed_at IS NULL AND revoked_at IS NULL
        `,
        [input.targetScorekeeperId]
      );
      const issuedVia = input.issuedByAdministratorId === undefined
        ? "local_operator"
        : "administrator";
      const result = await client.query<TokenRow>(
        `
          INSERT INTO scorekeeper_recovery_tokens (
            id, scorekeeper_id, token_hash, issued_by_admin_id,
            issued_via, created_at, expires_at
          ) VALUES (
            $1, $2, $3, $4, $5, now(),
            now() + make_interval(secs => $6)
          )
          RETURNING id, expires_at
        `,
        [
          randomUUID(), input.targetScorekeeperId, input.tokenHash,
          input.issuedByAdministratorId ?? null, issuedVia,
          input.lifetimeSeconds
        ]
      );
      const row = requireRow(result.rows[0]);
      await this.insertAuditEvent(client, enrichAudit(input.audit, {
        actorKind: input.issuedByAdministratorId === undefined
          ? "system"
          : "administrator",
        administratorId: input.issuedByAdministratorId,
        targetType: "scorekeeper_recovery_token",
        targetId: row.id,
        details: {
          ...input.audit.details,
          targetScorekeeperId: input.targetScorekeeperId,
          issuedVia
        }
      }));
      return row;
    });
  }

  async activateRecovery(input: {
    tokenHash: string;
    passwordHash: string;
    sessionTokenHash: string;
    sessionLifetimeSeconds: number;
    idleLifetimeSeconds: number;
    audit: PreparedScorekeeperSecurityAuditEvent;
  }): Promise<ScorekeeperPrincipal> {
    return this.inTransaction(async (client) => {
      const identity = await client.query<{ scorekeeper_id: string }>(
        `SELECT scorekeeper_id FROM scorekeeper_recovery_tokens WHERE token_hash = $1`,
        [input.tokenHash]
      );
      const scorekeeperId = identity.rows[0]?.scorekeeper_id;
      if (scorekeeperId === undefined) {
        throw new ScorekeeperTokenUnavailableError();
      }
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('scorekeeper-recovery:' || $1::text))",
        [scorekeeperId]
      );
      const token = await client.query<{
        id: string;
        scorekeeper_id: string;
        credential_version: number;
      }>(
        `
          SELECT token.id, token.scorekeeper_id, account.credential_version
          FROM scorekeeper_recovery_tokens token
          JOIN scorekeeper_accounts account ON account.id = token.scorekeeper_id
          JOIN scorekeeper_account_credentials credential
            ON credential.scorekeeper_id = account.id
          WHERE token.token_hash = $1
            AND token.consumed_at IS NULL AND token.revoked_at IS NULL
            AND token.expires_at > now() AND account.status = 'active'
          FOR UPDATE OF token, account, credential
        `,
        [input.tokenHash]
      );
      const row = token.rows[0];
      if (row === undefined) {
        throw new ScorekeeperTokenUnavailableError();
      }
      const credentialVersion = Number(row.credential_version) + 1;
      await client.query(
        `
          UPDATE scorekeeper_account_credentials
          SET hash_algorithm = 'scrypt', hash_version = 1,
              password_hash = $2, updated_at = now()
          WHERE scorekeeper_id = $1
        `,
        [row.scorekeeper_id, input.passwordHash]
      );
      await client.query(
        `
          UPDATE scorekeeper_accounts
          SET credential_version = $2, updated_at = now()
          WHERE id = $1
        `,
        [row.scorekeeper_id, credentialVersion]
      );
      await client.query(
        `UPDATE scorekeeper_recovery_tokens SET consumed_at = now() WHERE id = $1`,
        [row.id]
      );
      await client.query(
        `
          UPDATE scorekeeper_sessions
          SET revoked_at = now(), revoke_reason = 'credential_recovery'
          WHERE scorekeeper_id = $1 AND revoked_at IS NULL
        `,
        [row.scorekeeper_id]
      );
      const principal = await this.insertSession(client, {
        scorekeeperId: row.scorekeeper_id,
        tokenHash: input.sessionTokenHash,
        credentialVersion,
        sessionLifetimeSeconds: input.sessionLifetimeSeconds,
        idleLifetimeSeconds: input.idleLifetimeSeconds
      });
      await this.insertAuditEvent(client, enrichAudit(input.audit, {
        actorKind: "scorekeeper",
        scorekeeperId: row.scorekeeper_id,
        sessionId: principal.sessionId,
        targetType: "scorekeeper_account",
        targetId: row.scorekeeper_id,
        details: { ...input.audit.details, recoveryTokenId: row.id }
      }));
      return principal;
    });
  }

  async disableAccount(input: {
    targetScorekeeperId: string;
    administratorId: string;
    audit: PreparedScorekeeperSecurityAuditEvent;
  }): Promise<void> {
    await this.inTransaction(async (client) => {
      await this.requireActiveAdministrator(client, input.administratorId);
      await this.requireActiveScorekeeper(client, input.targetScorekeeperId, "UPDATE");
      await client.query(
        `
          UPDATE scorekeeper_accounts
          SET status = 'disabled', credential_version = credential_version + 1,
              updated_at = now()
          WHERE id = $1
        `,
        [input.targetScorekeeperId]
      );
      await client.query(
        `
          UPDATE scorekeeper_sessions
          SET revoked_at = now(), revoke_reason = 'account_disabled'
          WHERE scorekeeper_id = $1 AND revoked_at IS NULL
        `,
        [input.targetScorekeeperId]
      );
      await client.query(
        `
          UPDATE scorekeeper_recovery_tokens
          SET revoked_at = now()
          WHERE scorekeeper_id = $1
            AND consumed_at IS NULL AND revoked_at IS NULL
        `,
        [input.targetScorekeeperId]
      );
      await this.insertAuditEvent(client, enrichAudit(input.audit, {
        actorKind: "administrator",
        administratorId: input.administratorId,
        targetType: "scorekeeper_account",
        targetId: input.targetScorekeeperId
      }));
    });
  }

  async grantAssignment(input: {
    targetScorekeeperId: string;
    tournamentId: string;
    matchId?: string;
    expiresAt?: string;
    administratorId: string;
    audit: PreparedScorekeeperSecurityAuditEvent;
  }): Promise<ScorekeeperAssignmentRecord> {
    return this.inTransaction(async (client) => {
      await this.requireActiveAdministrator(client, input.administratorId);
      // Serialize grants per account. The exact-scope partial unique indexes are
      // the final integrity boundary; this lock also gives callers a stable
      // domain conflict instead of leaking a concurrent 23505.
      await this.requireActiveScorekeeper(client, input.targetScorekeeperId, "UPDATE");
      if (input.matchId === undefined) {
        const tournament = await client.query(
          `SELECT id FROM engine_tournaments WHERE id = $1 FOR SHARE`,
          [input.tournamentId]
        );
        if (tournament.rows[0] === undefined) {
          throw new ScorekeeperAssignmentUnavailablePersistenceError();
        }
      } else {
        const match = await client.query(
          `
            SELECT id FROM engine_matches
            WHERE tournament_id = $1 AND id = $2 AND NOT identity_only
            FOR SHARE
          `,
          [input.tournamentId, input.matchId]
        );
        if (match.rows[0] === undefined) {
          throw new ScorekeeperAssignmentUnavailablePersistenceError();
        }
      }
      await client.query(
        `
          UPDATE scorekeeper_assignments
          SET revoked_at = now(), revoked_by_admin_id = $5,
              revocation_reason = 'expired_regrant'
          WHERE scorekeeper_id = $1 AND tournament_id = $2
            AND scope_kind = $3 AND match_id IS NOT DISTINCT FROM $4::uuid
            AND revoked_at IS NULL AND expires_at <= now()
        `,
        [
          input.targetScorekeeperId,
          input.tournamentId,
          input.matchId === undefined ? "tournament" : "match",
          input.matchId ?? null,
          input.administratorId
        ]
      );
      const existing = await client.query(
        `
          SELECT id FROM scorekeeper_assignments
          WHERE scorekeeper_id = $1 AND tournament_id = $2
            AND scope_kind = $3 AND match_id IS NOT DISTINCT FROM $4::uuid
            AND revoked_at IS NULL
          FOR UPDATE
        `,
        [
          input.targetScorekeeperId,
          input.tournamentId,
          input.matchId === undefined ? "tournament" : "match",
          input.matchId ?? null
        ]
      );
      if (existing.rows[0] !== undefined) {
        throw new ScorekeeperAssignmentConflictPersistenceError();
      }
      const result = await client.query<AssignmentRow>(
        `
          INSERT INTO scorekeeper_assignments (
            id, scorekeeper_id, scope_kind, tournament_id, match_id,
            granted_by_admin_id, granted_at, expires_at
          ) VALUES ($1, $2, $3, $4, $5, $6, now(), $7::timestamptz)
          RETURNING id, scorekeeper_id, scope_kind, tournament_id,
                    match_id, expires_at
        `,
        [
          randomUUID(), input.targetScorekeeperId,
          input.matchId === undefined ? "tournament" : "match",
          input.tournamentId, input.matchId ?? null,
          input.administratorId, input.expiresAt ?? null
        ]
      );
      const assignment = mapAssignment(requireRow(result.rows[0]));
      await this.insertAuditEvent(client, enrichAudit(input.audit, {
        actorKind: "administrator",
        administratorId: input.administratorId,
        targetType: "scorekeeper_assignment",
        targetId: assignment.id,
        details: {
          ...input.audit.details,
          scorekeeperId: assignment.scorekeeperId,
          scopeKind: assignment.scopeKind,
          tournamentId: assignment.tournamentId,
          ...(assignment.matchId === undefined ? {} : { matchId: assignment.matchId })
        }
      }));
      return assignment;
    });
  }

  async revokeAssignment(input: {
    assignmentId: string;
    administratorId: string;
    reason: string;
    audit: PreparedScorekeeperSecurityAuditEvent;
  }): Promise<void> {
    await this.inTransaction(async (client) => {
      await this.requireActiveAdministrator(client, input.administratorId);
      const result = await client.query(
        `
          UPDATE scorekeeper_assignments
          SET revoked_at = now(), revoked_by_admin_id = $2,
              revocation_reason = $3
          WHERE id = $1 AND revoked_at IS NULL
          RETURNING id
        `,
        [input.assignmentId, input.administratorId, input.reason]
      );
      if ((result.rowCount ?? 0) === 0) {
        throw new ScorekeeperAssignmentUnavailablePersistenceError();
      }
      await this.insertAuditEvent(client, enrichAudit(input.audit, {
        actorKind: "administrator",
        administratorId: input.administratorId,
        targetType: "scorekeeper_assignment",
        targetId: input.assignmentId
      }));
    });
  }

  async authorizeMatch(
    transaction: TransactionContext,
    input: {
      principal: ScorekeeperPrincipal;
      tournamentId: string;
      matchId: string;
    }
  ): Promise<AuthorizedScorekeeperMatch | null> {
    const authorization = await this.inspectMatchAuthorization(transaction, input);
    return authorization.kind === "authorized" ? authorization.match : null;
  }

  async inspectMatchAuthorization(
    transaction: TransactionContext,
    input: {
      principal: ScorekeeperPrincipal;
      tournamentId: string;
      matchId: string;
    }
  ): Promise<ScorekeeperMatchAuthorization> {
    const client = getPostgresTransactionClient(transaction);

    // Recheck, but do not extend idle time while the command transaction owns
    // SHARE locks. The request guard is the only session-touching path.
    const session = await client.query(
      `
        SELECT session.id
        FROM scorekeeper_accounts account
        JOIN scorekeeper_sessions session
          ON session.scorekeeper_id = account.id
        WHERE account.id = $1 AND session.id = $2
          AND account.status = 'active'
          AND session.credential_version = account.credential_version
          AND session.revoked_at IS NULL
          AND session.idle_expires_at > clock_timestamp()
          AND session.expires_at > clock_timestamp()
        FOR SHARE OF account, session
      `,
      [input.principal.scorekeeperId, input.principal.sessionId]
    );
    if (session.rows[0] === undefined) {
      return { kind: "invalid_identity" };
    }

    const assignments = await client.query<{ id: string }>(
      `
        SELECT id
        FROM scorekeeper_assignments
        WHERE scorekeeper_id = $1 AND tournament_id = $2
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
          AND (
            (scope_kind = 'tournament' AND match_id IS NULL)
            OR (scope_kind = 'match' AND match_id = $3)
          )
        ORDER BY id
        FOR SHARE
      `,
      [input.principal.scorekeeperId, input.tournamentId, input.matchId]
    );
    if (assignments.rows.length === 0) {
      return { kind: "unassigned" };
    }

    // Eligibility is always anchored to the canonical engine identity; an
    // assignment never creates or infers a match of its own.
    const match = await client.query(
      `
        SELECT id FROM engine_matches
        WHERE tournament_id = $1 AND id = $2 AND NOT identity_only
      `,
      [input.tournamentId, input.matchId]
    );
    if (match.rows[0] === undefined) {
      return { kind: "unassigned" };
    }
    return {
      kind: "authorized",
      match: {
        scorekeeperId: input.principal.scorekeeperId,
        sessionId: input.principal.sessionId,
        tournamentId: input.tournamentId,
        matchId: input.matchId,
        assignmentIds: assignments.rows.map((row) => row.id)
      }
    };
  }

  async recordAuditEvent(
    input: PreparedScorekeeperSecurityAuditEvent
  ): Promise<void> {
    await this.database.query(...auditInsertQuery(input));
  }

  private async insertSession(
    client: PoolClient,
    input: {
      scorekeeperId: string;
      tokenHash: string;
      credentialVersion: number;
      sessionLifetimeSeconds: number;
      idleLifetimeSeconds: number;
    }
  ): Promise<ScorekeeperPrincipal> {
    const result = await client.query<SessionRow>(
      `
        WITH created AS (
          INSERT INTO scorekeeper_sessions (
            id, scorekeeper_id, token_hash, credential_version,
            created_at, last_seen_at, idle_expires_at, expires_at
          ) VALUES (
            $1, $2, $3, $4, now(), now(),
            now() + make_interval(secs => $5),
            now() + make_interval(secs => $6)
          )
          RETURNING *
        )
        SELECT created.id AS session_id, created.scorekeeper_id,
               account.login_name, account.display_name,
               created.created_at AS authenticated_at, created.expires_at
        FROM created
        JOIN scorekeeper_accounts account ON account.id = created.scorekeeper_id
      `,
      [
        randomUUID(), input.scorekeeperId, input.tokenHash,
        input.credentialVersion, input.idleLifetimeSeconds,
        input.sessionLifetimeSeconds
      ]
    );
    await client.query(
      `
        UPDATE scorekeeper_accounts
        SET last_authenticated_at = now(), updated_at = now()
        WHERE id = $1
      `,
      [input.scorekeeperId]
    );
    return mapPrincipal(requireRow(result.rows[0]));
  }

  private async insertAuditEvent(
    client: PoolClient,
    input: PreparedScorekeeperSecurityAuditEvent
  ): Promise<void> {
    await client.query(...auditInsertQuery(input));
  }

  private async requireActiveAdministrator(
    client: PoolClient,
    administratorId: string
  ): Promise<void> {
    const result = await client.query(
      `SELECT id FROM admin_accounts WHERE id = $1 AND status = 'active' FOR SHARE`,
      [administratorId]
    );
    if (result.rows[0] === undefined) {
      throw new ScorekeeperAccountUnavailablePersistenceError();
    }
  }

  private async requireActiveScorekeeper(
    client: PoolClient,
    scorekeeperId: string,
    lock: "SHARE" | "UPDATE"
  ): Promise<void> {
    const result = await client.query(
      `
        SELECT id FROM scorekeeper_accounts
        WHERE id = $1 AND status = 'active'
        FOR ${lock}
      `,
      [scorekeeperId]
    );
    if (result.rows[0] === undefined) {
      throw new ScorekeeperAccountUnavailablePersistenceError();
    }
  }

  private async assertLoginAvailable(
    client: PoolClient,
    normalizedLoginName: string
  ): Promise<void> {
    const result = await client.query(
      `
        SELECT id FROM scorekeeper_accounts
        WHERE normalized_login_name = $1
        FOR KEY SHARE
      `,
      [normalizedLoginName]
    );
    if (result.rows[0] !== undefined) {
      throw new ScorekeeperIdentityUnavailableError();
    }
  }

  private async inTransaction<T>(
    operation: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    const client = await this.database.connect();
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

function mapCredential(row: CredentialRow): ScorekeeperCredentialRecord {
  return {
    scorekeeperId: row.id,
    loginName: row.login_name,
    normalizedLoginName: row.normalized_login_name,
    displayName: row.display_name,
    status: row.status,
    credentialVersion: Number(row.credential_version),
    passwordHash: row.password_hash,
    hashAlgorithm: row.hash_algorithm,
    hashVersion: Number(row.hash_version)
  };
}

function mapPrincipal(row: SessionRow): ScorekeeperPrincipal {
  return {
    scorekeeperId: row.scorekeeper_id,
    loginName: row.login_name,
    displayName: row.display_name,
    sessionId: row.session_id,
    authenticatedAt: toISOString(row.authenticated_at),
    expiresAt: toISOString(row.expires_at)
  };
}

function mapAssignment(row: AssignmentRow): ScorekeeperAssignmentRecord {
  return {
    id: row.id,
    scorekeeperId: row.scorekeeper_id,
    scopeKind: row.scope_kind,
    tournamentId: row.tournament_id,
    ...(row.match_id === null ? {} : { matchId: row.match_id }),
    ...(row.expires_at === null ? {} : { expiresAt: toISOString(row.expires_at) })
  };
}

function auditInsertQuery(
  input: PreparedScorekeeperSecurityAuditEvent
): [string, unknown[]] {
  return [
    `
      INSERT INTO scorekeeper_security_audit_events (
        id, actor_kind, scorekeeper_id, administrator_id, session_id,
        event_type, outcome, reason_code, target_type, target_id,
        request_id, correlation_id, network_key_hash, user_agent_hash,
        occurred_at, details
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
        $11, $12, $13, $14, now(), $15::jsonb
      )
    `,
    [
      randomUUID(), input.actorKind, input.scorekeeperId ?? null,
      input.administratorId ?? null, input.sessionId ?? null,
      input.eventType, input.outcome, input.reasonCode ?? null,
      input.targetType ?? null, input.targetId ?? null,
      input.requestId ?? null, input.correlationId ?? null,
      input.networkKeyHash ?? null, input.userAgentHash ?? null,
      JSON.stringify(input.details)
    ]
  ];
}

function enrichAudit(
  input: PreparedScorekeeperSecurityAuditEvent,
  generated: Partial<PreparedScorekeeperSecurityAuditEvent>
): PreparedScorekeeperSecurityAuditEvent {
  return { ...input, ...generated };
}

function requireRow<Row>(row: Row | undefined): Row {
  if (row === undefined) {
    throw new Error("Scorekeeper persistence did not return the expected row.");
  }
  return row;
}

function toISOString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function secondsBetween(start: Date, end: Date): number {
  return Math.max(1, Math.ceil((end.getTime() - start.getTime()) / 1_000));
}
