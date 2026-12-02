import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseFilters,
  UseGuards
} from "@nestjs/common";

import { ADMIN_AUTH_CONFIG, AdministratorAuthConfig } from "../../config/admin-auth.config";
import { AppError } from "../../errors";
import { isStableUuid } from "../../tournament-engine/domain";
import {
  AdministratorAuthenticatedRequest,
  AdministratorCsrfGuard,
  AdministratorPrincipal,
  AdministratorSessionGuard,
  CurrentAdministratorPrincipal,
  administratorRequestContext,
  readAdministratorCookie
} from "../security";
import {
  AdministratorWebExceptionFilter,
  adminWebPageError,
  isExpectedWebError
} from "../web/admin-web.errors";
import {
  ADMIN_WEB_ROOT,
  AdminWebRequest,
  AdminWebResponse,
  redirectAdmin,
  sendAdminErrorHtml,
  sendAdminHtml
} from "../web/admin-web.types";
import {
  parseLiveScorecardHandoffForm,
  parseScorekeeperAssignmentForm,
  parseScorekeeperDisableForm,
  parseScorekeeperInvitationForm,
  parseScorekeeperRecoveryForm,
  parseScorekeeperRevocationForm
} from "./scorekeeper-management.form";
import { ScorekeeperManagementService } from "./scorekeeper-management.service";
import {
  renderScorekeeperDisablePage,
  renderScorekeeperManagementPage,
  renderScorekeeperTokenPage
} from "./scorekeeper-management.view";

type AuthenticatedAdminWebRequest = AdminWebRequest &
  AdministratorAuthenticatedRequest;

@Controller("admin/app/scorekeepers")
@UseGuards(AdministratorSessionGuard)
@UseFilters(AdministratorWebExceptionFilter)
export class ScorekeeperManagementController {
  constructor(
    private readonly management: ScorekeeperManagementService,
    @Inject(ADMIN_AUTH_CONFIG)
    private readonly config: AdministratorAuthConfig
  ) {}

  @Get()
  async page(
    @CurrentAdministratorPrincipal() principal: AdministratorPrincipal,
    @Req() request: AdminWebRequest,
    @Res() response: AdminWebResponse,
    @Query("notice") notice?: string
  ): Promise<void> {
    sendAdminHtml(response, renderScorekeeperManagementPage({
      principal,
      csrfToken: this.csrfToken(request),
      snapshot: await this.management.list(),
      ...(safeNotice(notice) === undefined ? {} : { notice: safeNotice(notice) })
    }));
  }

  @Post("invitations")
  @UseGuards(AdministratorCsrfGuard)
  async invite(
    @Body() body: unknown,
    @CurrentAdministratorPrincipal() principal: AdministratorPrincipal,
    @Req() request: AuthenticatedAdminWebRequest,
    @Res() response: AdminWebResponse
  ): Promise<void> {
    let invoked = false;
    try {
      const input = parseScorekeeperInvitationForm(body);
      invoked = true;
      const token = await this.management.invite(
        input,
        principal,
        administratorRequestContext(request)
      );
      sendAdminHtml(response, renderScorekeeperTokenPage({
        principal,
        csrfToken: this.csrfToken(request),
        kind: "invitation",
        rawToken: token.rawToken,
        expiresAt: token.expiresAt,
        displayName: input.displayName
      }));
    } catch (error) {
      if (!invoked) {
        await this.auditParseFailure(
          "scorekeeper_invitation_create",
          "scorekeeper_invitation",
          undefined,
          principal,
          request,
          error
        );
      }
      await this.renderMainError(
        principal,
        request,
        response,
        error,
        safeInviteValues(body)
      );
    }
  }

  @Post("live-scorecards/:sessionId/handoff")
  @UseGuards(AdministratorCsrfGuard)
  async handoff(
    @Param("sessionId") sessionId: string,
    @Body() body: unknown,
    @CurrentAdministratorPrincipal() principal: AdministratorPrincipal,
    @Req() request: AuthenticatedAdminWebRequest,
    @Res() response: AdminWebResponse
  ): Promise<void> {
    try {
      const input = parseLiveScorecardHandoffForm(body);
      await this.management.handoffLiveScorecard(sessionId, input, principal, administratorRequestContext(request));
      redirectAdmin(response, managementUrl("scorecard-handed-off"));
    } catch (error) {
      await this.renderMainError(principal, request, response, error);
    }
  }

  @Post(":scorekeeperId/recovery")
  @UseGuards(AdministratorCsrfGuard)
  async recover(
    @Param("scorekeeperId") scorekeeperId: string,
    @Body() body: unknown,
    @CurrentAdministratorPrincipal() principal: AdministratorPrincipal,
    @Req() request: AuthenticatedAdminWebRequest,
    @Res() response: AdminWebResponse
  ): Promise<void> {
    let invoked = false;
    try {
      parseScorekeeperRecoveryForm(body);
      const impact = await this.management.disableImpact(scorekeeperId);
      invoked = true;
      const token = await this.management.recover(
        scorekeeperId,
        principal,
        administratorRequestContext(request)
      );
      sendAdminHtml(response, renderScorekeeperTokenPage({
        principal,
        csrfToken: this.csrfToken(request),
        kind: "recovery",
        rawToken: token.rawToken,
        expiresAt: token.expiresAt,
        displayName: impact.scorekeeper.displayName
      }));
    } catch (error) {
      if (!invoked) {
        await this.auditParseFailure(
          "scorekeeper_recovery_create",
          "scorekeeper_account",
          safeId(scorekeeperId),
          principal,
          request,
          error
        );
      }
      await this.renderMainError(principal, request, response, error);
    }
  }

  @Post(":scorekeeperId/assignments")
  @UseGuards(AdministratorCsrfGuard)
  async grant(
    @Param("scorekeeperId") scorekeeperId: string,
    @Body() body: unknown,
    @CurrentAdministratorPrincipal() principal: AdministratorPrincipal,
    @Req() request: AuthenticatedAdminWebRequest,
    @Res() response: AdminWebResponse
  ): Promise<void> {
    let invoked = false;
    try {
      const input = parseScorekeeperAssignmentForm(body);
      invoked = true;
      await this.management.grant(
        scorekeeperId,
        input,
        principal,
        administratorRequestContext(request)
      );
      redirectAdmin(response, managementUrl("assignment-granted"));
    } catch (error) {
      if (!invoked) {
        await this.auditParseFailure(
          "scorekeeper_assignment_grant",
          "scorekeeper_account",
          safeId(scorekeeperId),
          principal,
          request,
          error
        );
      }
      await this.renderMainError(principal, request, response, error);
    }
  }

  @Post(":scorekeeperId/assignments/:assignmentId/revoke")
  @UseGuards(AdministratorCsrfGuard)
  async revoke(
    @Param("scorekeeperId") scorekeeperId: string,
    @Param("assignmentId") assignmentId: string,
    @Body() body: unknown,
    @CurrentAdministratorPrincipal() principal: AdministratorPrincipal,
    @Req() request: AuthenticatedAdminWebRequest,
    @Res() response: AdminWebResponse
  ): Promise<void> {
    let invoked = false;
    try {
      const reason = parseScorekeeperRevocationForm(body);
      invoked = true;
      await this.management.revoke(
        scorekeeperId,
        assignmentId,
        reason,
        principal,
        administratorRequestContext(request)
      );
      redirectAdmin(response, managementUrl("assignment-revoked"));
    } catch (error) {
      if (!invoked) {
        await this.auditParseFailure(
          "scorekeeper_assignment_revoke",
          "scorekeeper_assignment",
          safeId(assignmentId),
          principal,
          request,
          error
        );
      }
      await this.renderMainError(principal, request, response, error);
    }
  }

  @Get(":scorekeeperId/disable")
  async disablePage(
    @Param("scorekeeperId") scorekeeperId: string,
    @CurrentAdministratorPrincipal() principal: AdministratorPrincipal,
    @Req() request: AdminWebRequest,
    @Res() response: AdminWebResponse
  ): Promise<void> {
    sendAdminHtml(response, renderScorekeeperDisablePage({
      principal,
      csrfToken: this.csrfToken(request),
      impact: await this.management.disableImpact(scorekeeperId)
    }));
  }

  @Post(":scorekeeperId/disable")
  @UseGuards(AdministratorCsrfGuard)
  async disable(
    @Param("scorekeeperId") scorekeeperId: string,
    @Body() body: unknown,
    @CurrentAdministratorPrincipal() principal: AdministratorPrincipal,
    @Req() request: AuthenticatedAdminWebRequest,
    @Res() response: AdminWebResponse
  ): Promise<void> {
    let invoked = false;
    try {
      const input = parseScorekeeperDisableForm(body);
      invoked = true;
      await this.management.disable(
        scorekeeperId,
        input.confirmationDigest,
        input.confirmation,
        principal,
        administratorRequestContext(request)
      );
      redirectAdmin(response, managementUrl("account-disabled"));
    } catch (error) {
      if (!invoked) {
        await this.auditParseFailure(
          "scorekeeper_account_disable",
          "scorekeeper_account",
          safeId(scorekeeperId),
          principal,
          request,
          error
        );
      }
      if (!isExpectedWebError(error)) {
        throw error;
      }
      const impact = await this.management.disableImpact(scorekeeperId);
      const pageError = adminWebPageError(error);
      sendAdminErrorHtml(response, renderScorekeeperDisablePage({
        principal,
        csrfToken: this.csrfToken(request),
        impact,
        error: pageError
      }), pageError);
    }
  }

  private async renderMainError(
    principal: AdministratorPrincipal,
    request: AdminWebRequest,
    response: AdminWebResponse,
    error: unknown,
    inviteValues?: { loginName?: string; displayName?: string }
  ): Promise<void> {
    if (!isExpectedWebError(error)) {
      throw error;
    }
    const pageError = adminWebPageError(error);
    sendAdminErrorHtml(response, renderScorekeeperManagementPage({
      principal,
      csrfToken: this.csrfToken(request),
      snapshot: await this.management.list(),
      error: pageError,
      ...(inviteValues === undefined ? {} : { inviteValues })
    }), pageError);
  }

  private auditParseFailure(
    action: string,
    targetType: string,
    targetId: string | undefined,
    principal: AdministratorPrincipal,
    request: AuthenticatedAdminWebRequest,
    error: unknown
  ): Promise<void> {
    return this.management.recordRejectedCommand(
      action,
      targetType,
      targetId,
      principal,
      administratorRequestContext(request),
      error,
      { boundary: "administrator_web_form" }
    );
  }

  private csrfToken(request: AdminWebRequest): string {
    const token = readAdministratorCookie(request, this.config.csrfCookieName);
    if (token === undefined) {
      throw new AppError({
        code: "UNAUTHORIZED",
        message: "Sign in as an administrator to continue.",
        statusCode: 401
      });
    }
    return token;
  }
}

function safeNotice(value: string | undefined): string | undefined {
  switch (value) {
    case "assignment-granted":
      return "Scoring assignment granted.";
    case "assignment-revoked":
      return "Scoring assignment revoked.";
    case "account-disabled":
      return "Scoring account disabled and its sessions revoked.";
    case "scorecard-handed-off":
      return "Scoring for this match can now continue in Excel.";
    default:
      return undefined;
  }
}

function managementUrl(notice: string): string {
  return `${ADMIN_WEB_ROOT}/scorekeepers?notice=${encodeURIComponent(notice)}`;
}

function safeId(value: string): string | undefined {
  const normalized = value.toLowerCase();
  return isStableUuid(normalized) ? normalized : undefined;
}

function safeInviteValues(body: unknown): {
  loginName?: string;
  displayName?: string;
} {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return {};
  }
  const value = body as Record<string, unknown>;
  return {
    ...(typeof value.loginName === "string"
      ? { loginName: value.loginName.slice(0, 64) }
      : {}),
    ...(typeof value.displayName === "string"
      ? { displayName: value.displayName.slice(0, 80) }
      : {})
  };
}
