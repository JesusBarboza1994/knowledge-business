import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common'
import { CurrentUser } from '@/commons/decorators/current-user.decorator'
import { UserProfile } from '@/tools/user-profile.type'
import { KnowledgeService } from './services/knowledge.service'
import { AccessRequestService } from './services/access-request.service'
import {
  CreateNoteHttpDto,
  DecideAccessRequestDto,
  DeleteNoteQueryDto,
  LinkQueryDto,
  ListNotesQueryDto,
  PeopleQueryDto,
  RequestAccessDto,
  SearchNotesQueryDto,
  UpdateNoteHttpDto,
} from './dto/knowledge-http.dto'

@Controller('knowledge')
export class KnowledgeController {
  constructor(
    private readonly knowledgeService: KnowledgeService,
    private readonly accessRequestService: AccessRequestService,
  ) {}

  @Get('context')
  context(@CurrentUser() user: UserProfile) {
    return this.knowledgeService.getWorkspaceContext(user)
  }

  @Get('notes')
  notes(@CurrentUser() user: UserProfile, @Query() query: ListNotesQueryDto) {
    return this.knowledgeService.listDetailed(user, {
      area: query.area,
      limit: query.limit,
      includeBody: query.include.includes('body'),
    })
  }

  /** Directory for the share picker: active members of the caller's organization. */
  @Get('people')
  people(@CurrentUser() user: UserProfile, @Query() query: PeopleQueryDto) {
    return this.knowledgeService.searchPeople(user, query.q, query.limit)
  }

  @Get('search')
  search(@CurrentUser() user: UserProfile, @Query() query: SearchNotesQueryDto) {
    return this.knowledgeService.search(query.q, user, query.limit, query.area)
  }

  @Get('notes/:ref/links')
  links(@Param('ref') ref: string, @CurrentUser() user: UserProfile, @Query() query: LinkQueryDto) {
    return this.knowledgeService.links(ref, query.dir, user)
  }

  @Get('notes/:ref/versions')
  versions(@Param('ref') ref: string, @CurrentUser() user: UserProfile) {
    return this.knowledgeService.versions(ref, user)
  }

  /** The caller's own open request for a note they cannot open (null when there is none). */
  @Get('notes/:ref/access-requests/mine')
  myAccessRequest(@Param('ref') ref: string, @CurrentUser() user: UserProfile) {
    return this.accessRequestService.mine(ref, user)
  }

  @Post('notes/:ref/access-requests')
  requestAccess(@Param('ref') ref: string, @Body() dto: RequestAccessDto, @CurrentUser() user: UserProfile) {
    return this.accessRequestService.request(ref, dto.access, dto.message, user)
  }

  /** Pending requests, for whoever administers the note. */
  @Get('notes/:ref/access-requests')
  accessRequests(@Param('ref') ref: string, @CurrentUser() user: UserProfile) {
    return this.accessRequestService.listPending(ref, user)
  }

  @Post('access-requests/:id/decision')
  decideAccessRequest(@Param('id') id: string, @Body() dto: DecideAccessRequestDto, @CurrentUser() user: UserProfile) {
    return this.accessRequestService.decide(id, dto.approve, dto.access, user)
  }

  @Get('notes/:ref')
  note(@Param('ref') ref: string, @CurrentUser() user: UserProfile) {
    return this.knowledgeService.getRedacted(ref, user, { mode: 'full' })
  }

  @Post('notes')
  async create(@Body() dto: CreateNoteHttpDto, @CurrentUser() user: UserProfile) {
    const note = await this.knowledgeService.create(dto, user)
    return this.knowledgeService.getRedacted(note.slug, user, { mode: 'full' })
  }

  @Patch('notes/:id')
  async update(@Param('id') id: string, @Body() dto: UpdateNoteHttpDto, @CurrentUser() user: UserProfile) {
    const { base_version, ...patch } = dto
    const note = await this.knowledgeService.update(id, patch, base_version, user)
    return this.knowledgeService.getRedacted(note.slug, user, { mode: 'full' })
  }

  @Delete('notes/:id')
  async remove(@Param('id') id: string, @Query() query: DeleteNoteQueryDto, @CurrentUser() user: UserProfile) {
    return this.knowledgeService.delete(id, query.base_version, user)
  }
}
