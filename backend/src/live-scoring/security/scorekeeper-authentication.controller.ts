import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards
} from "@nestjs/common";

import {
  IssuedLiveScorerSession,
  LiveScorerActivation,
  LiveScorerLogin,
  LiveScorerSession
} from "../live-scoring-wire";
import {
  CurrentScorekeeperPrincipal,
  ScorekeeperAuthenticatedRequest,
  scorekeeperRequestContext
} from "./scorekeeper-authenticated-request";
import { ScorekeeperSecurityService } from "./scorekeeper-security.service";
import { ScorekeeperPrincipal } from "./scorekeeper-security.types";
import { ScorekeeperSessionGuard } from "./scorekeeper-session.guard";

@Controller("scoring/v1/auth")
export class ScorekeeperAuthenticationController {
  constructor(private readonly security: ScorekeeperSecurityService) {}

  @Post("activate")
  @HttpCode(HttpStatus.OK)
  @Header("Cache-Control", "no-store")
  async activate(
    @Body() body: Partial<LiveScorerActivation> | null | undefined,
    @Req() request: ScorekeeperAuthenticatedRequest
  ): Promise<IssuedLiveScorerSession> {
    const issued = await this.security.activate(
      body,
      scorekeeperRequestContext(request)
    );
    return issuedResponse(issued.principal, issued.rawSessionToken);
  }

  @Post("login")
  @HttpCode(HttpStatus.OK)
  @Header("Cache-Control", "no-store")
  async login(
    @Body() body: Partial<LiveScorerLogin> | null | undefined,
    @Req() request: ScorekeeperAuthenticatedRequest
  ): Promise<IssuedLiveScorerSession> {
    const issued = await this.security.login(
      body,
      scorekeeperRequestContext(request)
    );
    return issuedResponse(issued.principal, issued.rawSessionToken);
  }

  @Get("session")
  @Header("Cache-Control", "no-store")
  @UseGuards(ScorekeeperSessionGuard)
  session(
    @CurrentScorekeeperPrincipal() principal: ScorekeeperPrincipal
  ): LiveScorerSession {
    return sessionResponse(principal);
  }

  @Delete("session")
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header("Cache-Control", "no-store")
  @UseGuards(ScorekeeperSessionGuard)
  logout(
    @CurrentScorekeeperPrincipal() principal: ScorekeeperPrincipal,
    @Req() request: ScorekeeperAuthenticatedRequest
  ): Promise<void> {
    return this.security.logout(principal, scorekeeperRequestContext(request));
  }
}

function issuedResponse(
  principal: ScorekeeperPrincipal,
  accessToken: string
): IssuedLiveScorerSession {
  return { ...sessionResponse(principal), accessToken };
}

function sessionResponse(principal: ScorekeeperPrincipal): LiveScorerSession {
  return {
    profile: {
      scorerId: principal.scorekeeperId,
      displayName: principal.displayName
    },
    expiresAt: principal.expiresAt
  };
}
