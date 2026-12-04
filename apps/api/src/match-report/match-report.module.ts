import { Module } from '@nestjs/common'
import { TeamsModule } from '../teams/teams.module'
import { MatchReportController } from './match-report.controller'
import { MatchReportService } from './match-report.service'

@Module({
  imports: [TeamsModule],
  controllers: [MatchReportController],
  providers: [MatchReportService],
})
export class MatchReportModule {}
