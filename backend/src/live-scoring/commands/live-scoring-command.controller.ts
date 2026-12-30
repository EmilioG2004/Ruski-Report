import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards
} from "@nestjs/common";

import {
  CurrentScorekeeperPrincipal
} from "../security/scorekeeper-authenticated-request";
import type { ScorekeeperPrincipal } from "../security/scorekeeper-security.types";
import { ScorekeeperSessionGuard } from "../security/scorekeeper-session.guard";
import type {
  LiveScoringAssignment,
  LiveScoringHistoryPage,
  LiveScoringLease,
  LiveScoringLeaseRelease,
  LiveScoringReceipt,
  LiveScoringSessionView,
  LiveScoringUndoPreview
} from "../live-scoring-wire";
import { LiveScoringCommandService } from "./live-scoring-command.service";

@Controller("scoring/v1")
@UseGuards(ScorekeeperSessionGuard)
export class LiveScoringCommandController {
  constructor(private readonly commands: LiveScoringCommandService) {}

  @Get("assignments")
  @Header("Cache-Control", "no-store")
  assignments(
    @CurrentScorekeeperPrincipal() principal: ScorekeeperPrincipal
  ): Promise<readonly LiveScoringAssignment[]> {
    return this.commands.listAssignments(principal);
  }

  @Post("matches/:matchId/claim")
  @HttpCode(HttpStatus.OK)
  @Header("Cache-Control", "no-store")
  claim(
    @CurrentScorekeeperPrincipal() principal: ScorekeeperPrincipal,
    @Param("matchId") matchId: string
  ): Promise<LiveScoringSessionView> {
    return this.commands.claim(principal, matchId);
  }

  @Get("sessions/:sessionId")
  @Header("Cache-Control", "no-store")
  session(
    @CurrentScorekeeperPrincipal() principal: ScorekeeperPrincipal,
    @Param("sessionId") sessionId: string
  ): Promise<LiveScoringSessionView> {
    return this.commands.readSession(principal, sessionId);
  }

  @Post("sessions/:sessionId/heartbeat")
  @HttpCode(HttpStatus.OK)
  @Header("Cache-Control", "no-store")
  heartbeat(
    @CurrentScorekeeperPrincipal() principal: ScorekeeperPrincipal,
    @Param("sessionId") sessionId: string,
    @Body() body: unknown
  ): Promise<LiveScoringLease> {
    return this.commands.heartbeat(principal, sessionId, body);
  }

  @Post("sessions/:sessionId/release")
  @HttpCode(HttpStatus.OK)
  @Header("Cache-Control", "no-store")
  release(
    @CurrentScorekeeperPrincipal() principal: ScorekeeperPrincipal,
    @Param("sessionId") sessionId: string,
    @Body() body: unknown
  ): Promise<LiveScoringLeaseRelease> {
    return this.commands.release(principal, sessionId, body);
  }

  @Post("sessions/:sessionId/commands")
  @HttpCode(HttpStatus.OK)
  @Header("Cache-Control", "no-store")
  command(
    @CurrentScorekeeperPrincipal() principal: ScorekeeperPrincipal,
    @Param("sessionId") sessionId: string,
    @Body() body: unknown
  ): Promise<LiveScoringReceipt> {
    return this.commands.submitCommand(principal, sessionId, body);
  }

  @Get("sessions/:sessionId/receipts/:commandId")
  @Header("Cache-Control", "no-store")
  receipt(
    @CurrentScorekeeperPrincipal() principal: ScorekeeperPrincipal,
    @Param("sessionId") sessionId: string,
    @Param("commandId") commandId: string
  ): Promise<LiveScoringReceipt> {
    return this.commands.readReceipt(principal, sessionId, commandId);
  }

  @Get("sessions/:sessionId/history")
  @Header("Cache-Control", "no-store")
  history(
    @CurrentScorekeeperPrincipal() principal: ScorekeeperPrincipal,
    @Param("sessionId") sessionId: string,
    @Query("cursor") cursor: unknown
  ): Promise<LiveScoringHistoryPage> {
    return this.commands.readHistory(principal, sessionId, cursor);
  }

  @Get("sessions/:sessionId/undo-preview")
  @Header("Cache-Control", "no-store")
  undoPreview(
    @CurrentScorekeeperPrincipal() principal: ScorekeeperPrincipal,
    @Param("sessionId") sessionId: string
  ): Promise<LiveScoringUndoPreview> {
    return this.commands.readUndoPreview(principal, sessionId);
  }
}
