import { ExecutionContext } from "@nestjs/common";
import { PoolClient } from "pg";

import { AdministratorPasswordHasher } from "../../admin/security/administrator-password.hasher";
import { PostgresDatabase } from "../../database";
import { createPostgresTransactionContext } from "../../database/postgres-transaction-context";
import { ScorekeeperAuthenticationController } from "./scorekeeper-authentication.controller";
import { ScorekeeperSecurityAuditService } from "./scorekeeper-security.audit";
import {
  loadScorekeeperSecurityConfig,
  ScorekeeperSecurityConfig
} from "./scorekeeper-security.config";
import {
  ScorekeeperAccountUnavailablePersistenceError,
  ScorekeeperSecurityRepository
} from "./scorekeeper-security.repository";
import { ScorekeeperSecurityService } from "./scorekeeper-security.service";
import {
  PreparedScorekeeperSecurityAuditEvent,
  ScorekeeperPrincipal
} from "./scorekeeper-security.types";
import { ScorekeeperSecurityTokens } from "./scorekeeper-security.tokens";
import { ScorekeeperSessionGuard } from "./scorekeeper-session.guard";

const SCOREKEEPER_ID = "10000000-0000-4000-8000-000000000001";
const SESSION_ID = "10000000-0000-4000-8000-000000000002";
const TOURNAMENT_ID = "10000000-0000-4000-8000-000000000003";
const MATCH_ID = "10000000-0000-4000-8000-000000000004";
const ASSIGNMENT_ONE = "10000000-0000-4000-8000-000000000005";
const ASSIGNMENT_TWO = "10000000-0000-4000-8000-000000000006";

const config = loadScorekeeperSecurityConfig({
  SCOREKEEPER_AUTH_SECURITY_SECRET: "s".repeat(32),
  SCOREKEEPER_AUTH_MIN_PASSWORD_LENGTH: "12",
  SCOREKEEPER_AUTH_TOKEN_LENGTH: "32"
});

const principal: ScorekeeperPrincipal = {
  scorekeeperId: SCOREKEEPER_ID,
  loginName: "table.one",
  displayName: "Table One",
  sessionId: SESSION_ID,
  authenticatedAt: "2026-11-27T12:00:00.000Z",
  expiresAt: "2026-11-27T18:00:00.000Z"
};

describe("ScorekeeperSecurityTokens", () => {
  it("mints bounded, type-separated opaque tokens", () => {
    const tokens = new ScorekeeperSecurityTokens(config);
    const session = tokens.issue("session");
    const invitation = tokens.issue("invitation");
    const recovery = tokens.issue("recovery");

    expect(session.raw).toMatch(/^rrs_[A-Za-z0-9_-]{43}$/);
    expect(invitation.raw).toMatch(/^rri_[A-Za-z0-9_-]{43}$/);
    expect(recovery.raw).toMatch(/^rrr_[A-Za-z0-9_-]{43}$/);
    expect(session.raw).not.toBe(session.hash);
    expect(session.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(tokens.isToken("session", session.raw)).toBe(true);
    expect(tokens.isToken("invitation", session.raw)).toBe(false);
    expect(tokens.isToken("session", "rrs_short")).toBe(false);
    expect(tokens.isToken("session", `rrs_${"a".repeat(172)}`)).toBe(false);
    expect(tokens.hash("session", session.raw))
      .not.toBe(tokens.hash("invitation", session.raw));
  });

  it("accepts canonical legacy token sizes within the rotation bounds", () => {
    const tokens = new ScorekeeperSecurityTokens(config);
    const legacy = `rrs_${Buffer.alloc(64, 7).toString("base64url")}`;
    expect(tokens.isToken("session", legacy)).toBe(true);
    expect(tokens.isToken("session", `${legacy}=`)).toBe(false);
  });
});

describe("scorekeeper security config", () => {
  it("fails closed without a production security secret", () => {
    expect(() => loadScorekeeperSecurityConfig({ NODE_ENV: "production" }))
      .toThrow("SCOREKEEPER_AUTH_SECURITY_SECRET is required");
  });

  it("rejects idle lifetimes beyond the absolute session lifetime", () => {
    expect(() => loadScorekeeperSecurityConfig({
      SCOREKEEPER_AUTH_SECURITY_SECRET: "x".repeat(32),
      SCOREKEEPER_AUTH_SESSION_LIFETIME_SECONDS: "10",
      SCOREKEEPER_AUTH_SESSION_IDLE_SECONDS: "11"
    })).toThrow("cannot exceed session lifetime");
  });
});

describe("ScorekeeperSecurityService", () => {
  it("passes the verified credential version into session creation", async () => {
    const repository = repositoryMock();
    repository.findCredential.mockResolvedValue({
      scorekeeperId: SCOREKEEPER_ID,
      loginName: "table.one",
      normalizedLoginName: "table.one",
      displayName: "Table One",
      status: "active",
      credentialVersion: 7,
      passwordHash: "stored-hash",
      hashAlgorithm: "scrypt",
      hashVersion: 1
    });
    repository.createSession.mockResolvedValue(principal);
    const service = createService(repository);

    const result = await service.login({
      loginName: "table.one",
      password: "correct horse"
    }, { networkIdentity: "test-network" });

    expect(result.rawSessionToken).toMatch(/^rrs_/);
    expect(repository.createSession).toHaveBeenCalledWith(expect.objectContaining({
      scorekeeperId: SCOREKEEPER_ID,
      expectedCredentialVersion: 7,
      tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/)
    }));
  });

  it("turns malformed JSON values into bounded invalid-credential work", async () => {
    const repository = repositoryMock();
    const hasher = passwordHasherMock();
    const service = createService(repository, hasher);

    await expect(service.login({
      loginName: { nested: true },
      password: ["not", "a", "string"]
    } as unknown as { loginName: string; password: string }, {}))
      .rejects.toMatchObject({ code: "UNAUTHORIZED", statusCode: 401 });

    expect(repository.findCredential).not.toHaveBeenCalled();
    expect(hasher.hash).toHaveBeenCalledWith("bounded-invalid-scorekeeper-work");
  });

  it("does not let session tokens cross into activation", async () => {
    const repository = repositoryMock();
    const tokens = new ScorekeeperSecurityTokens(config);
    const service = createService(repository, undefined, tokens);

    await expect(service.activate({
      token: tokens.issue("session").raw,
      password: "correct horse"
    }, {})).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });

    expect(repository.acceptInvitation).not.toHaveBeenCalled();
    expect(repository.activateRecovery).not.toHaveBeenCalled();
  });
});

describe("ScorekeeperSecurityRepository", () => {
  it("rejects a login session if recovery changed the credential version", async () => {
    const query = jest.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{
        id: SCOREKEEPER_ID,
        login_name: "table.one",
        normalized_login_name: "table.one",
        display_name: "Table One",
        status: "active",
        credential_version: 8,
        password_hash: "new-hash",
        hash_algorithm: "scrypt",
        hash_version: 1
      }] })
      .mockResolvedValueOnce({ rows: [] });
    const release = jest.fn();
    const database = {
      connect: jest.fn().mockResolvedValue({ query, release })
    } as unknown as PostgresDatabase;
    const repository = new ScorekeeperSecurityRepository(database);

    await expect(repository.createSession({
      scorekeeperId: SCOREKEEPER_ID,
      expectedCredentialVersion: 7,
      tokenHash: "a".repeat(64),
      sessionLifetimeSeconds: 3_600,
      idleLifetimeSeconds: 600,
      audit: auditEvent()
    })).rejects.toBeInstanceOf(ScorekeeperAccountUnavailablePersistenceError);

    expect(query.mock.calls.map((call) => call[0])).not.toEqual(
      expect.arrayContaining([expect.stringContaining("INSERT INTO scorekeeper_sessions")])
    );
    expect(query).toHaveBeenLastCalledWith("ROLLBACK");
    expect(release).toHaveBeenCalled();
  });

  it("rechecks session and union assignments without locking the engine match", async () => {
    const query = jest.fn()
      .mockResolvedValueOnce({ rows: [{ id: SESSION_ID }] })
      .mockResolvedValueOnce({ rows: [
        { id: ASSIGNMENT_ONE },
        { id: ASSIGNMENT_TWO }
      ] })
      .mockResolvedValueOnce({ rows: [{ id: MATCH_ID }] });
    const client = { query } as unknown as PoolClient;
    const transaction = createPostgresTransactionContext({
      id: "test-transaction",
      startedAt: "2026-11-27T12:00:00.000Z"
    }, client);
    const repository = new ScorekeeperSecurityRepository({} as PostgresDatabase);

    await expect(repository.authorizeMatch(transaction, {
      principal,
      tournamentId: TOURNAMENT_ID,
      matchId: MATCH_ID
    })).resolves.toEqual({
      scorekeeperId: SCOREKEEPER_ID,
      sessionId: SESSION_ID,
      tournamentId: TOURNAMENT_ID,
      matchId: MATCH_ID,
      assignmentIds: [ASSIGNMENT_ONE, ASSIGNMENT_TWO]
    });

    const sessionSql = query.mock.calls[0][0] as string;
    const assignmentSql = query.mock.calls[1][0] as string;
    const matchSql = query.mock.calls[2][0] as string;
    expect(sessionSql).toContain("session.credential_version = account.credential_version");
    expect(sessionSql).toContain("session.idle_expires_at > clock_timestamp()");
    expect(assignmentSql).toContain("scope_kind = 'tournament'");
    expect(assignmentSql).toContain("scope_kind = 'match'");
    expect(matchSql).toContain("NOT identity_only");
    expect(matchSql).not.toContain("FOR SHARE");
  });
});

describe("scorekeeper HTTP boundary", () => {
  it("accepts only a Bearer session and attaches the principal", async () => {
    const security = {
      authenticateSession: jest.fn().mockResolvedValue(principal)
    } as unknown as ScorekeeperSecurityService;
    const audit = {
      recordEvent: jest.fn().mockResolvedValue(undefined)
    } as unknown as ScorekeeperSecurityAuditService;
    const guard = new ScorekeeperSessionGuard(security, audit);
    const request: Record<string, unknown> = {
      headers: { authorization: "Bearer rrs_opaque" }
    };

    await expect(guard.canActivate(httpContext(request))).resolves.toBe(true);
    expect(security.authenticateSession).toHaveBeenCalledWith("rrs_opaque");
    expect(request.scorekeeperPrincipal).toBe(principal);

    await expect(guard.canActivate(httpContext({
      headers: { authorization: ["Bearer one", "Bearer two"] }
    }))).rejects.toMatchObject({ code: "UNAUTHORIZED", statusCode: 401 });
  });

  it("never includes a bearer in the current-session response", () => {
    const controller = new ScorekeeperAuthenticationController(
      {} as ScorekeeperSecurityService
    );
    const response = controller.session(principal);

    expect(response).toEqual({
      profile: { scorerId: SCOREKEEPER_ID, displayName: "Table One" },
      expiresAt: principal.expiresAt
    });
    expect(response).not.toHaveProperty("accessToken");
  });
});

describe("ScorekeeperSecurityAuditService", () => {
  it("hashes request metadata and strips nested secrets", () => {
    const repository = repositoryMock();
    const audit = new ScorekeeperSecurityAuditService(
      repository as unknown as ScorekeeperSecurityRepository,
      new ScorekeeperSecurityTokens(config)
    );
    const prepared = audit.prepareEvent({
      actorKind: "anonymous",
      eventType: "test",
      outcome: "rejected",
      networkIdentity: "192.0.2.1",
      userAgent: "secret-agent",
      details: {
        token: "do-not-store",
        safe: "kept",
        nested: { password: "do-not-store", count: 1 }
      }
    });

    expect(prepared.details).toEqual({ safe: "kept", nested: { count: 1 } });
    expect(prepared.networkKeyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(prepared.userAgentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(prepared)).not.toContain("192.0.2.1");
    expect(JSON.stringify(prepared)).not.toContain("secret-agent");
  });
});

function repositoryMock() {
  return {
    consumeRateLimit: jest.fn().mockResolvedValue({ allowed: true }),
    findCredential: jest.fn(),
    createSession: jest.fn(),
    authenticateSession: jest.fn(),
    revokeSession: jest.fn(),
    createInvitation: jest.fn(),
    revokeInvitation: jest.fn(),
    acceptInvitation: jest.fn(),
    createRecoveryToken: jest.fn(),
    activateRecovery: jest.fn(),
    disableAccount: jest.fn(),
    grantAssignment: jest.fn(),
    revokeAssignment: jest.fn(),
    authorizeMatch: jest.fn(),
    recordAuditEvent: jest.fn().mockResolvedValue(undefined)
  };
}

function passwordHasherMock() {
  return {
    hash: jest.fn().mockResolvedValue("new-password-hash"),
    verify: jest.fn().mockResolvedValue(true),
    needsRehash: jest.fn().mockReturnValue(false)
  };
}

function createService(
  repository = repositoryMock(),
  hasher = passwordHasherMock(),
  tokens = new ScorekeeperSecurityTokens(config),
  testConfig: ScorekeeperSecurityConfig = config
): ScorekeeperSecurityService {
  const audit = {
    prepareEvent: jest.fn((input) => ({ ...input, details: input.details ?? {} })),
    recordEvent: jest.fn().mockResolvedValue(undefined)
  } as unknown as ScorekeeperSecurityAuditService;
  return new ScorekeeperSecurityService(
    repository as unknown as ScorekeeperSecurityRepository,
    hasher as unknown as AdministratorPasswordHasher,
    tokens,
    audit,
    testConfig
  );
}

function auditEvent(): PreparedScorekeeperSecurityAuditEvent {
  return {
    actorKind: "scorekeeper",
    scorekeeperId: SCOREKEEPER_ID,
    eventType: "test",
    outcome: "accepted",
    details: {}
  };
}

function httpContext(request: object): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request })
  } as unknown as ExecutionContext;
}
