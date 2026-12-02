import { GUARDS_METADATA } from "@nestjs/common/constants";

import { loadAdministratorAuthConfig } from "../../config/admin-auth.config";
import { AppError } from "../../errors";
import { ScorekeeperSecurityService } from "../../live-scoring/security/scorekeeper-security.service";
import {
  AdministratorCsrfGuard,
  AdministratorPrincipal,
  AdministratorSecurityAuditService,
  AdministratorSecurityService,
  AdministratorSessionGuard
} from "../security";
import { AdminWebResponse } from "../web/admin-web.types";
import { ScorekeeperManagementController } from "./scorekeeper-management.controller";
import {
  parseScorekeeperAssignmentForm,
  parseScorekeeperDisableForm,
  parseScorekeeperInvitationForm
} from "./scorekeeper-management.form";
import { ScorekeeperManagementRepository } from "./scorekeeper-management.repository";
import { ScorekeeperManagementService } from "./scorekeeper-management.service";
import {
  ScorekeeperDisableImpact,
  ScorekeeperManagementSnapshot
} from "./scorekeeper-management.types";
import {
  renderScorekeeperDisablePage,
  renderScorekeeperManagementPage,
  renderScorekeeperTokenPage
} from "./scorekeeper-management.view";

const SCOREKEEPER_ID = "20000000-0000-4000-8000-000000000001";
const ASSIGNMENT_ID = "20000000-0000-4000-8000-000000000002";
const TOURNAMENT_ID = "20000000-0000-4000-8000-000000000003";
const MATCH_ID = "20000000-0000-4000-8000-000000000004";

const principal: AdministratorPrincipal = {
  administratorId: "20000000-0000-4000-8000-000000000010",
  loginName: "operator",
  displayName: "Operator",
  sessionId: "20000000-0000-4000-8000-000000000011",
  authenticatedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3_600_000).toISOString()
};

const config = loadAdministratorAuthConfig({
  ADMIN_AUTH_SECURITY_SECRET: "a".repeat(32),
  ADMIN_AUTH_RECENT_SECONDS: "900"
});

describe("scorekeeper management forms", () => {
  it("accepts exact invitation and assignment fields", () => {
    expect(parseScorekeeperInvitationForm({
      _csrf: "csrf",
      loginName: "table-one",
      displayName: "Table One"
    })).toEqual({ loginName: "table-one", displayName: "Table One" });

    expect(parseScorekeeperAssignmentForm({
      _csrf: "csrf",
      scopeKind: "match",
      tournamentId: TOURNAMENT_ID,
      matchId: MATCH_ID,
      expiresAt: ""
    })).toEqual({
      scopeKind: "match",
      tournamentId: TOURNAMENT_ID,
      matchId: MATCH_ID
    });
  });

  it("rejects ambiguous or contradictory form bodies", () => {
    expect(() => parseScorekeeperInvitationForm({
      _csrf: "csrf",
      loginName: ["one", "two"],
      displayName: "Table"
    })).toThrow(/exactly once/);
    expect(() => parseScorekeeperAssignmentForm({
      _csrf: "csrf",
      scopeKind: "tournament",
      tournamentId: TOURNAMENT_ID,
      matchId: MATCH_ID,
      expiresAt: ""
    })).toThrow(/cannot include a match/);
    expect(() => parseScorekeeperDisableForm({
      _csrf: "csrf",
      confirmationDigest: "a".repeat(64),
      confirmation: "DISABLE scorer",
      unexpected: "secret"
    })).toThrow(/Unexpected form field/);
  });
});

describe("ScorekeeperManagementService", () => {
  it("requires recent administrator authentication before provisioning", async () => {
    const mocks = serviceMocks();
    const service = createService(mocks);
    const stale = {
      ...principal,
      authenticatedAt: new Date(Date.now() - 3_600_000).toISOString()
    };

    await expect(service.invite({
      loginName: "table-one",
      displayName: "Table One"
    }, stale, {})).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403
    });

    expect(mocks.administratorSecurity.enforceSensitiveOperatorAction)
      .not.toHaveBeenCalled();
    expect(mocks.scorekeeperSecurity.createInvitation).not.toHaveBeenCalled();
    expect(mocks.administratorAudit.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "scorekeeper_invitation_create",
        outcome: "rejected",
        reasonCode: "admin_recent_authentication_required"
      })
    );
  });

  it("uses the sensitive-action gate and isolated scorekeeper service", async () => {
    const mocks = serviceMocks();
    mocks.scorekeeperSecurity.createInvitation.mockResolvedValue({
      id: "invite-id",
      rawToken: "rri_once",
      expiresAt: "2030-01-01T00:00:00.000Z"
    });
    const service = createService(mocks);

    await expect(service.invite({
      loginName: "table-one",
      displayName: "Table One"
    }, principal, { requestId: "request" })).resolves.toMatchObject({
      rawToken: "rri_once"
    });

    expect(mocks.administratorSecurity.enforceSensitiveOperatorAction)
      .toHaveBeenCalledWith({
        action: "scorekeeper_invitation_create",
        targetType: "scorekeeper_invitation",
        targetId: undefined
      }, principal, { requestId: "request" });
    expect(mocks.scorekeeperSecurity.createInvitation).toHaveBeenCalledWith({
      loginName: "table-one",
      displayName: "Table One"
    }, principal, { requestId: "request" });
  });

  it("refuses a stale disable impact and preserves the account", async () => {
    const mocks = serviceMocks();
    mocks.repository.disableImpact.mockResolvedValue(disableImpact());
    const service = createService(mocks);

    await expect(service.disable(
      SCOREKEEPER_ID,
      "b".repeat(64),
      "DISABLE table-one",
      principal,
      {}
    )).rejects.toMatchObject({ code: "CONFLICT", statusCode: 409 });

    expect(mocks.scorekeeperSecurity.disableAccount).not.toHaveBeenCalled();
    expect(mocks.administratorAudit.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "scorekeeper_account_disable",
        outcome: "rejected",
        reasonCode: "scorer_disable_impact_changed"
      })
    );
  });

  it("disables only after exact impact and typed confirmation", async () => {
    const mocks = serviceMocks();
    mocks.repository.disableImpact.mockResolvedValue(disableImpact());
    const service = createService(mocks);

    await service.disable(
      SCOREKEEPER_ID,
      "a".repeat(64),
      "DISABLE table-one",
      principal,
      { networkIdentity: "test-network" }
    );

    expect(mocks.administratorSecurity.enforceSensitiveOperatorAction)
      .toHaveBeenCalledWith(expect.objectContaining({
        action: "scorekeeper_account_disable",
        targetId: SCOREKEEPER_ID
      }), principal, { networkIdentity: "test-network" });
    expect(mocks.scorekeeperSecurity.disableAccount).toHaveBeenCalledWith(
      SCOREKEEPER_ID,
      principal,
      { networkIdentity: "test-network" }
    );
  });

  it("cannot revoke an assignment through another account URL", async () => {
    const mocks = serviceMocks();
    mocks.repository.assignmentBelongsTo.mockResolvedValue(false);
    const service = createService(mocks);

    await expect(service.revoke(
      SCOREKEEPER_ID,
      ASSIGNMENT_ID,
      "Wrong account path",
      principal,
      {}
    )).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });

    expect(mocks.scorekeeperSecurity.revokeAssignment).not.toHaveBeenCalled();
    expect(mocks.administratorAudit.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "scorekeeper_assignment_revoke",
        outcome: "rejected"
      })
    );
  });
});

describe("scorekeeper management pages", () => {
  it("escapes roster data and embeds only CSRF, not bearer or activation secrets", () => {
    const snapshot = managementSnapshot();
    const html = renderScorekeeperManagementPage({
      principal,
      csrfToken: "csrf-value",
      snapshot: {
        ...snapshot,
        scorekeepers: [{
          ...snapshot.scorekeepers[0],
          displayName: `<script>alert("x")</script>`
        }]
      }
    });

    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("csrf-value");
    expect(html).not.toContain("rrs_");
    expect(html).not.toContain("rri_");
    expect(html).not.toContain("rrr_");
    expect(html).not.toContain("__CSRF_PLACEHOLDER__");
  });

  it("shows a one-time token only on its no-history result page", () => {
    const html = renderScorekeeperTokenPage({
      principal,
      csrfToken: "csrf-value",
      kind: "invitation",
      rawToken: "rri_raw-secret-once",
      expiresAt: "2030-01-01T00:00:00.000Z",
      displayName: "Table One"
    });

    expect(html.match(/rri_raw-secret-once/g)).toHaveLength(1);
    expect(html).toContain("Shown once");
    expect(html).not.toContain("name=\"token\"");
  });

  it("renders session, assignment, and active-writer impact before disable", () => {
    const html = renderScorekeeperDisablePage({
      principal,
      csrfToken: "csrf-value",
      impact: disableImpact()
    });

    expect(html).toContain("Active sessions");
    expect(html).toContain("Effective assignments");
    expect(html).toContain("Active live writer leases");
    expect(html).toContain("Qualification 1");
    expect(html).toContain("DISABLE table-one");
    expect(html).toContain("a".repeat(64));
    expect(html).not.toContain("session-id");
  });
});

describe("ScorekeeperManagementController", () => {
  it("requires an administrator session and CSRF on every mutation", () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ScorekeeperManagementController))
      .toContain(AdministratorSessionGuard);
    for (const method of ["invite", "recover", "grant", "revoke", "disable"] as const) {
      const guards = Reflect.getMetadata(
        GUARDS_METADATA,
        ScorekeeperManagementController.prototype[method]
      ) as unknown[];
      expect(guards).toContain(AdministratorCsrfGuard);
    }
  });

  it("returns a one-time invitation page with no-store", async () => {
    const management = {
      invite: jest.fn().mockResolvedValue({
        id: "invitation-id",
        rawToken: "rri_once-only",
        expiresAt: "2030-01-01T00:00:00.000Z"
      })
    } as unknown as ScorekeeperManagementService;
    const controller = new ScorekeeperManagementController(management, config);
    const response = responseRecorder();

    await controller.invite({
      _csrf: "csrf-value",
      loginName: "table-one",
      displayName: "Table One"
    }, principal, request(), response);

    expect(response.headers["Cache-Control"]).toBe("no-store");
    expect(response.body).toContain("rri_once-only");
    expect(response.body.match(/rri_once-only/g)).toHaveLength(1);
    expect(management.invite).toHaveBeenCalledWith(
      { loginName: "table-one", displayName: "Table One" },
      principal,
      expect.objectContaining({ networkIdentity: "127.0.0.1" })
    );
  });

  it("audits malformed provisioning without reflecting unexpected secrets", async () => {
    const management = {
      list: jest.fn().mockResolvedValue(managementSnapshot()),
      recordRejectedCommand: jest.fn().mockResolvedValue(undefined)
    } as unknown as ScorekeeperManagementService;
    const controller = new ScorekeeperManagementController(management, config);
    const response = responseRecorder();

    await controller.invite({
      _csrf: "csrf-value",
      loginName: "table-one",
      displayName: "Table One",
      password: "must-not-be-reflected"
    }, principal, request(), response);

    expect(management.recordRejectedCommand).toHaveBeenCalledWith(
      "scorekeeper_invitation_create",
      "scorekeeper_invitation",
      undefined,
      principal,
      expect.objectContaining({ networkIdentity: "127.0.0.1" }),
      expect.any(AppError),
      { boundary: "administrator_web_form" }
    );
    expect(response.body).not.toContain("must-not-be-reflected");
    expect(response.status).toHaveBeenCalledWith(400);
  });
});

function serviceMocks() {
  return {
    repository: {
      list: jest.fn(),
      disableImpact: jest.fn(),
      assignmentBelongsTo: jest.fn()
    },
    scorekeeperSecurity: {
      createInvitation: jest.fn(),
      createRecoveryToken: jest.fn(),
      grantAssignment: jest.fn(),
      revokeAssignment: jest.fn(),
      disableAccount: jest.fn()
    },
    administratorSecurity: {
      enforceSensitiveOperatorAction: jest.fn().mockResolvedValue(undefined)
    },
    administratorAudit: {
      recordEvent: jest.fn().mockResolvedValue(undefined)
    }
  };
}

function createService(mocks: ReturnType<typeof serviceMocks>) {
  return new ScorekeeperManagementService(
    mocks.repository as unknown as ScorekeeperManagementRepository,
    mocks.scorekeeperSecurity as unknown as ScorekeeperSecurityService,
    mocks.administratorSecurity as unknown as AdministratorSecurityService,
    mocks.administratorAudit as unknown as AdministratorSecurityAuditService,
    config
  );
}

function managementSnapshot(): ScorekeeperManagementSnapshot {
  return {
    scorekeepers: [disableImpact().scorekeeper],
    invitations: [{
      id: "invitation-id",
      loginName: "pending-one",
      displayName: "Pending One",
      state: "invited",
      createdAt: "2029-01-01T00:00:00.000Z",
      expiresAt: "2030-01-01T00:00:00.000Z"
    }],
    tournaments: [{
      id: TOURNAMENT_ID,
      name: "Tournament",
      lifecycle: "pod_play",
      matches: [{ id: MATCH_ID, label: "Qualification 1", status: "scheduled" }]
    }]
  };
}

function disableImpact(): ScorekeeperDisableImpact {
  return {
    confirmationDigest: "a".repeat(64),
    scorekeeper: {
      id: SCOREKEEPER_ID,
      loginName: "table-one",
      displayName: "Table One",
      state: "active",
      createdAt: "2029-01-01T00:00:00.000Z",
      lastAuthenticatedAt: "2029-01-02T00:00:00.000Z",
      activeSessionCount: 2,
      assignments: [{
        id: ASSIGNMENT_ID,
        scopeKind: "match",
        tournamentId: TOURNAMENT_ID,
        tournamentName: "Tournament",
        matchId: MATCH_ID,
        matchLabel: "Qualification 1",
        effective: true
      }],
      writerImpact: [{
        tournamentId: TOURNAMENT_ID,
        tournamentName: "Tournament",
        matchId: MATCH_ID,
        matchLabel: "Qualification 1",
        expiresAt: "2030-01-01T00:05:00.000Z"
      }]
    }
  };
}

function request() {
  return {
    headers: {
      cookie: `${config.csrfCookieName}=csrf-value`,
      "user-agent": "jest"
    },
    ip: "127.0.0.1"
  };
}

function responseRecorder(): AdminWebResponse & {
  body: string;
  headers: Record<string, string>;
} {
  const response = {
    body: "",
    headers: {} as Record<string, string>,
    status: jest.fn().mockReturnThis(),
    type: jest.fn().mockReturnThis(),
    send: jest.fn(function(this: { body: string }, body: string) {
      this.body = body;
    }),
    redirect: jest.fn(),
    setHeader: jest.fn(function(
      this: { headers: Record<string, string> },
      name: string,
      value: string
    ) {
      this.headers[name] = value;
    }),
    append: jest.fn()
  };
  return response as unknown as AdminWebResponse & {
    body: string;
    headers: Record<string, string>;
  };
}
