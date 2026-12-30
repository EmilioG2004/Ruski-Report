import { DynamicModule, Module } from "@nestjs/common";

import { LiveScoringConfig } from "../config/live-scoring.config";
import { PostgresDatabase } from "../database";
import { RealtimeModule } from "../realtime/realtime.module";
import { PersistenceModule } from "../repositories";
import { PostgresLiveScoringRepository } from "../tournament-engine/persistence/postgres-live-scoring.repository";
import { PostgresProjectionRepository } from "../tournament-engine/persistence/postgres-projection.repository";
import { PostgresLiveProjectionWriter } from "../tournament-engine/public-projection/postgres-live-projection.writer";
import { LiveScoringCommandController } from "./commands/live-scoring-command.controller";
import { LiveScoringCommandQueryRepository } from "./commands/live-scoring-command-query.repository";
import { LIVE_SCORING_COMMAND_REPOSITORY, LiveScoringCommandService } from "./commands/live-scoring-command.service";
import { LiveScoringAvailabilityController } from "./live-scoring-availability.controller";
import { LIVE_SCORING_PROJECTION_WRITER } from "./materialization/contracts";
import { PostgresLiveScoringMaterializer } from "./materialization/postgres-live-scoring.materializer";
import { ScorekeeperSecurityModule } from "./scorekeeper-security.module";
import { ScorekeeperAuthenticationController } from "./security/scorekeeper-authentication.controller";

@Module({})
export class LiveScoringModule {
  static register(config: LiveScoringConfig): DynamicModule {
    if (!config.enabled) {
      return { module: LiveScoringModule };
    }

    return {
      module: LiveScoringModule,
      imports: [PersistenceModule, RealtimeModule, ScorekeeperSecurityModule],
      controllers: [LiveScoringAvailabilityController, ScorekeeperAuthenticationController, LiveScoringCommandController],
      providers: [
        LiveScoringCommandQueryRepository,
        LiveScoringCommandService,
        {
          provide: LIVE_SCORING_PROJECTION_WRITER,
          inject: [PostgresDatabase, PostgresProjectionRepository],
          useFactory: (database: PostgresDatabase, projections: PostgresProjectionRepository) =>
            new PostgresLiveProjectionWriter(database, projections)
        },
        {
          provide: LIVE_SCORING_COMMAND_REPOSITORY,
          inject: [PostgresDatabase, LIVE_SCORING_PROJECTION_WRITER],
          useFactory: (database: PostgresDatabase, writer: PostgresLiveProjectionWriter) =>
            new PostgresLiveScoringRepository(
              database,
              new PostgresLiveScoringMaterializer(database, writer)
            )
        }
      ],
      exports: [ScorekeeperSecurityModule]
    };
  }
}
