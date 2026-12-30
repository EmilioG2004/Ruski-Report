import { Module } from "@nestjs/common";

import { AdministratorSecurityModule } from "../admin/security/administrator-security.module";
import { PersistenceModule } from "../repositories";
import { ScorekeeperSecurityAuditService } from "./security/scorekeeper-security.audit";
import {
  loadScorekeeperSecurityConfig,
  SCOREKEEPER_SECURITY_CONFIG
} from "./security/scorekeeper-security.config";
import { ScorekeeperSecurityRepository } from "./security/scorekeeper-security.repository";
import { ScorekeeperSecurityService } from "./security/scorekeeper-security.service";
import { ScorekeeperSecurityTokens } from "./security/scorekeeper-security.tokens";
import { ScorekeeperSessionGuard } from "./security/scorekeeper-session.guard";

@Module({
  imports: [PersistenceModule, AdministratorSecurityModule],
  providers: [
    { provide: SCOREKEEPER_SECURITY_CONFIG, useFactory: loadScorekeeperSecurityConfig },
    ScorekeeperSecurityRepository,
    ScorekeeperSecurityAuditService,
    ScorekeeperSecurityService,
    ScorekeeperSecurityTokens,
    ScorekeeperSessionGuard
  ],
  exports: [
    ScorekeeperSecurityRepository,
    ScorekeeperSecurityAuditService,
    ScorekeeperSecurityService,
    ScorekeeperSessionGuard
  ]
})
export class ScorekeeperSecurityModule {}
