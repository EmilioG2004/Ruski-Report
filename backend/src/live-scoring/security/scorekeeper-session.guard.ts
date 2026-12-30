import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";

import {
  readScorekeeperBearer,
  ScorekeeperAuthenticatedRequest,
  scorekeeperRequestContext
} from "./scorekeeper-authenticated-request";
import { ScorekeeperSecurityAuditService } from "./scorekeeper-security.audit";
import { scorekeeperUnauthorizedError } from "./scorekeeper-security.errors";
import { ScorekeeperSecurityService } from "./scorekeeper-security.service";

@Injectable()
export class ScorekeeperSessionGuard implements CanActivate {
  constructor(
    private readonly security: ScorekeeperSecurityService,
    private readonly audit: ScorekeeperSecurityAuditService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp()
      .getRequest<ScorekeeperAuthenticatedRequest>();
    const rawToken = readScorekeeperBearer(request);
    if (rawToken === undefined) {
      await this.recordRejected(request, "missing_or_malformed_session");
      throw scorekeeperUnauthorizedError();
    }

    try {
      request.scorekeeperPrincipal = await this.security.authenticateSession(
        rawToken
      );
      return true;
    } catch (error) {
      await this.recordRejected(request, "inactive_session");
      throw error;
    }
  }

  private async recordRejected(
    request: ScorekeeperAuthenticatedRequest,
    reasonCode: string
  ): Promise<void> {
    try {
      await this.audit.recordEvent({
        actorKind: "anonymous",
        eventType: "scorekeeper_session_authenticated",
        outcome: "rejected",
        reasonCode,
        ...scorekeeperRequestContext(request)
      });
    } catch {
      // Authentication remains denied if audit storage is unavailable.
    }
  }
}
