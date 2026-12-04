import { Body, Controller, Get, Param, Post, Put, UseGuards } from '@nestjs/common'
import { matchStatInputSchema, motmVoteInputSchema } from '@anstoss/shared'
import { ClerkAuthGuard } from '../auth/clerk.guard'
import { AgeGateGuard } from '../auth/age-gate.guard'
import { CurrentUser } from '../auth/user.decorator'
import { RateLimit } from '../rate-limit/rate-limit.guard'
import { MatchReportService } from './match-report.service'

@Controller('clubs/:clubId/events/:eventId/match-report')
@UseGuards(ClerkAuthGuard, AgeGateGuard)
export class MatchReportController {
  constructor(private readonly reports: MatchReportService) {}

  /** GET — goals, assists and Man of the Match votes for a match. */
  @Get()
  get(
    @CurrentUser() user: { id: string },
    @Param('clubId') clubId: string,
    @Param('eventId') eventId: string,
  ) {
    return this.reports.getReport(clubId, eventId, user.id)
  }

  /** PUT me — a player's own numbers, within two days of the match. */
  @Put('me')
  @RateLimit('write')
  saveOwn(
    @CurrentUser() user: { id: string },
    @Param('clubId') clubId: string,
    @Param('eventId') eventId: string,
    @Body() body: unknown,
  ) {
    return this.reports.saveOwn(clubId, eventId, user.id, matchStatInputSchema.parse(body))
  }

  /** PUT players/:userId — a coach or admin correcting a player, any time. */
  @Put('players/:playerUserId')
  @RateLimit('write')
  saveForPlayer(
    @CurrentUser() user: { id: string },
    @Param('clubId') clubId: string,
    @Param('eventId') eventId: string,
    @Param('playerUserId') playerUserId: string,
    @Body() body: unknown,
  ) {
    return this.reports.saveForPlayer(
      clubId,
      eventId,
      user.id,
      playerUserId,
      matchStatInputSchema.parse(body),
    )
  }

  /** POST motm — cast or move the caller's Man of the Match vote. */
  @Post('motm')
  @RateLimit('write')
  vote(
    @CurrentUser() user: { id: string },
    @Param('clubId') clubId: string,
    @Param('eventId') eventId: string,
    @Body() body: unknown,
  ) {
    return this.reports.vote(clubId, eventId, user.id, motmVoteInputSchema.parse(body).playerUserId)
  }
}
