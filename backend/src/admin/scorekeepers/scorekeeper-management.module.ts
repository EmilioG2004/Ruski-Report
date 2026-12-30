import { Module } from "@nestjs/common";

import { ScorekeeperSecurityModule } from "../../live-scoring/scorekeeper-security.module";
import { PersistenceModule } from "../../repositories";
import { AdministratorSecurityModule } from "../security";
import { AdministratorWebExceptionFilter } from "../web/admin-web.errors";
import { ScorekeeperManagementController } from "./scorekeeper-management.controller";
import { ScorekeeperManagementRepository } from "./scorekeeper-management.repository";
import { ScorekeeperManagementService } from "./scorekeeper-management.service";

@Module({
  imports: [
    AdministratorSecurityModule,
    PersistenceModule,
    ScorekeeperSecurityModule
  ],
  controllers: [ScorekeeperManagementController],
  providers: [
    AdministratorWebExceptionFilter,
    ScorekeeperManagementRepository,
    ScorekeeperManagementService
  ],
  exports: [ScorekeeperManagementService]
})
export class ScorekeeperManagementModule {}
