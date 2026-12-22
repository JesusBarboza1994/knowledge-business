import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { Types } from 'mongoose'
import { AccessRequestStatus, Sensitivity, ShareAccess } from '@/commons/enums'
import { AccessRequestRepository } from '@/repository/schemas/access-request/access-request.repository'
import { AccessRequestDocument } from '@/repository/schemas/access-request/access-request.schema'
import { NoteRepository } from '@/repository/schemas/note/note.repository'
import { NoteDocument } from '@/repository/schemas/note/note.schema'
import { UserRepository } from '@/repository/schemas/user/user.repository'
import { MailService } from '@/providers/mail/mail.service'
import { accessDecisionTemplate, accessRequestTemplate } from '@/providers/mail/templates/note-access.templates'
import { AppConfig } from '@/settings/settings.model'
import { UserProfile } from '@/tools/user-profile.type'
import { KnowledgeService, PersonRef } from './knowledge.service'
import { PermissionService } from './permission.service'

/** Front route that opens one note. Keep in sync with the front router (`/n/:slug`). */
export function noteLinkPath(slug: string): string {
  return `/n/${encodeURIComponent(slug)}`
}

/** What a requester learns about their own request — never anything about the note itself. */
export interface MyAccessRequest {
  id: string
  status: string
  access: string
  created_at?: Date
}

export interface PendingAccessRequest {
  id: string
  requester: PersonRef
  access: string
  message?: string
  created_at?: Date
}

/**
 * Access requests for notes reached by link. A user who cannot open a note may ask for read or
 * write access; whoever administers the note (owner, tenant admins, and area managers when the
 * note is not confidential) is emailed and decides from the note's sharing panel.
 *
 * Nothing here reveals a note to someone who cannot see it: the requester side answers with the
 * request's own status only, and emails mention the title only to people who can already read it.
 */
@Injectable()
export class AccessRequestService {
  private readonly logger = new Logger(AccessRequestService.name)
  private readonly frontendUrl: string

  constructor(
    private readonly accessRequestRepository: AccessRequestRepository,
    private readonly noteRepository: NoteRepository,
    private readonly userRepository: UserRepository,
    private readonly permissionService: PermissionService,
    private readonly knowledgeService: KnowledgeService,
    private readonly mailService: MailService,
    configService: ConfigService,
  ) {
    this.frontendUrl = configService.get<AppConfig>('app')?.frontendUrl ?? 'http://localhost:5173'
  }

  /** The note behind a link, whether or not the caller can read it. */
  private async findNote(ref: string, user: UserProfile): Promise<NoteDocument> {
    const note = await this.noteRepository.findBySlugOrAlias(user.tenant, ref)
    if (!note) throw new NotFoundException(`Note not found: ${ref}`)
    return note
  }

  private hasAccess(user: UserProfile, note: NoteDocument, access: string): boolean {
    return access === ShareAccess.WRITE
      ? this.permissionService.canEdit(user, note)
      : this.permissionService.canView(user, note)
  }

  /** The caller's open request for a note, if any — drives the "request sent" state of the no-access screen. */
  async mine(ref: string, user: UserProfile): Promise<MyAccessRequest | null> {
    const note = await this.findNote(ref, user)
    const request = await this.accessRequestRepository.findPending(user.tenant, note._id, new Types.ObjectId(user.id))
    return request ? this.toMine(request) : null
  }

  /**
   * Opens a request, or updates the caller's open one. Approvers are only emailed for a new
   * request: asking twice must not turn into a way of spamming them.
   */
  async request(ref: string, access: ShareAccess, message: string | undefined, user: UserProfile) {
    const note = await this.findNote(ref, user)
    if (this.hasAccess(user, note, access)) {
      throw new ConflictException('You already have this access to the note')
    }
    const requester = new Types.ObjectId(user.id)
    const text = message?.trim() || undefined

    const existing = await this.accessRequestRepository.findPending(user.tenant, note._id, requester)
    if (existing) {
      const updated = await this.accessRequestRepository.updatePending(existing._id, { access, message: text })
      return this.toMine(updated ?? existing)
    }

    let created: AccessRequestDocument
    try {
      created = await this.accessRequestRepository.create({
        tenant: user.tenant,
        note_id: note._id,
        requester,
        access,
        message: text,
        status: AccessRequestStatus.PENDING,
      })
    } catch (error) {
      // Two clicks racing past findPending: the unique index keeps one, report that one.
      if ((error as { code?: number }).code === 11000) {
        const winner = await this.accessRequestRepository.findPending(user.tenant, note._id, requester)
        if (winner) return this.toMine(winner)
      }
      throw error
    }

    await this.notifyApprovers(note, created, user)
    return this.toMine(created)
  }

  async listPending(ref: string, user: UserProfile): Promise<PendingAccessRequest[]> {
    const note = await this.findNote(ref, user)
    if (!this.permissionService.canAdminister(user, note)) throw new ForbiddenException()
    const requests = await this.accessRequestRepository.listPending(user.tenant, note._id)
    const users = await this.userRepository.findByIds(
      user.tenant,
      requests.map((request) => request.requester.toString()),
    )
    const byId = new Map(users.map((u) => [u._id.toString(), u]))
    return requests.map((request) => {
      const requester = byId.get(request.requester.toString())
      return {
        id: request._id.toString(),
        requester: { id: request.requester.toString(), name: requester?.name, email: requester?.email },
        access: request.access,
        message: request.message,
        created_at: request.created_at,
      }
    })
  }

  /**
   * Approves (optionally with a different access than asked) or rejects a request. Approval goes
   * through KnowledgeService.update, so the grant is versioned like any other access change, and
   * returns the note as the editor needs it to refresh.
   */
  async decide(id: string, approve: boolean, access: ShareAccess | undefined, user: UserProfile) {
    const request = await this.accessRequestRepository.findById(user.tenant, id)
    if (!request) throw new NotFoundException(`Access request not found: ${id}`)
    if (request.status !== AccessRequestStatus.PENDING) {
      throw new ConflictException(`This request was already ${request.status}`)
    }
    const note = await this.noteRepository.findById(user.tenant, request.note_id.toString())
    if (!note) throw new NotFoundException('The note no longer exists')
    if (!this.permissionService.canAdminister(user, note)) throw new ForbiddenException()

    const granted = access ?? (request.access as ShareAccess)
    if (approve && granted !== ShareAccess.READ && granted !== ShareAccess.WRITE) {
      throw new BadRequestException(`Invalid access "${granted}"`)
    }

    if (approve) await this.grant(note, request.requester, granted, user)

    const decided = await this.accessRequestRepository.decide(
      request._id,
      approve ? AccessRequestStatus.APPROVED : AccessRequestStatus.REJECTED,
      new Types.ObjectId(user.id),
      approve ? granted : undefined,
    )
    if (!decided) throw new ConflictException('This request was decided by someone else meanwhile')

    await this.notifyRequester(note, decided, approve)
    return {
      request: { id: decided._id.toString(), status: decided.status, access: decided.access },
      note: await this.knowledgeService.getRedacted(note.slug, user, { mode: 'full' }),
    }
  }

  /** Adds or upgrades the requester's share, never downgrading an existing write grant. */
  private async grant(note: NoteDocument, requester: Types.ObjectId, access: ShareAccess, user: UserProfile) {
    const shares = (note.shared_with ?? []).map((share) => ({ user: share.user.toString(), access: share.access }))
    const current = shares.find((share) => share.user === requester.toString())
    if (current?.access === ShareAccess.WRITE) return
    const next = current
      ? shares.map((share) => (share.user === requester.toString() ? { ...share, access } : share))
      : [...shares, { user: requester.toString(), access }]
    await this.knowledgeService.update(note._id.toString(), { shared_with: next }, note.version, user)
  }

  /** Owner first; area managers only off confidential notes; tenant admins when nobody else can decide. */
  private async approvers(note: NoteDocument, exclude: string) {
    const owner = note.created_by ? await this.userRepository.findByIds(note.tenant, [note.created_by.toString()]) : []
    const managers =
      note.sensitivity === Sensitivity.CONFIDENTIAL
        ? []
        : await this.userRepository.findAreaManagers(note.tenant, note.area)
    let people = [...owner.filter((u) => u.status === 'active'), ...managers]
    if (people.length === 0) people = await this.userRepository.findTenantAdmins(note.tenant)
    const emails = new Set(people.filter((u) => u._id.toString() !== exclude).map((u) => u.email))
    return [...emails]
  }

  /** Best-effort: the request is stored and visible in the sharing panel even if the email fails. */
  private async notifyApprovers(note: NoteDocument, request: AccessRequestDocument, user: UserProfile) {
    try {
      const to = await this.approvers(note, user.id)
      if (to.length === 0) return
      await this.mailService.send({
        to,
        replyTo: user.email,
        ...accessRequestTemplate({
          requesterName: user.name || user.email,
          requesterEmail: user.email,
          noteTitle: note.title,
          access: request.access,
          message: request.message,
          link: `${this.frontendUrl}${noteLinkPath(note.slug)}?solicitudes=1`,
        }),
      })
    } catch (error) {
      this.logger.warn(`Access request ${request._id.toString()} stored but not emailed: ${String(error)}`)
    }
  }

  private async notifyRequester(note: NoteDocument, request: AccessRequestDocument, approved: boolean) {
    try {
      const [requester] = await this.userRepository.findByIds(note.tenant, [request.requester.toString()])
      if (!requester?.email) return
      await this.mailService.send({
        to: requester.email,
        ...accessDecisionTemplate({
          approved,
          noteTitle: approved ? note.title : undefined,
          access: request.access,
          link: `${this.frontendUrl}${noteLinkPath(note.slug)}`,
        }),
      })
    } catch (error) {
      this.logger.warn(`Access decision ${request._id.toString()} not emailed: ${String(error)}`)
    }
  }

  private toMine(request: AccessRequestDocument): MyAccessRequest {
    return {
      id: request._id.toString(),
      status: request.status,
      access: request.access,
      created_at: request.created_at,
    }
  }
}
