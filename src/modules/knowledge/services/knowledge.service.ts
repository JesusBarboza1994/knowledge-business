import { ErrorCode, errorBody } from '@/commons/constants/error-code.constant'
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { Types } from 'mongoose'
import { NOTE_REFERENCE_FIELDS, NoteReader, NoteRepository } from '@/repository/schemas/note/note.repository'
import { UserRepository } from '@/repository/schemas/user/user.repository'
import { NoteVersionRepository } from '@/repository/schemas/note-version/note-version.repository'
import { AreaRepository } from '@/repository/schemas/area/area.repository'
import { AreaDocument } from '@/repository/schemas/area/area.schema'
import { UserProfile, isTenantAdmin, readableAreas } from '@/tools/user-profile.type'
import {
  AreaAccess,
  ContentStatus,
  LinkDirection,
  NoteKind,
  Sensitivity,
  ShareAccess,
  UserStatus,
  WRITABLE_NOTE_KINDS,
  isSystemKind,
} from '@/commons/enums'
import { PermissionService } from './permission.service'
import { ParserService } from './parser.service'
import { NameIndexService, Edge } from './name-index.service'
import { AssetService } from './asset.service'
import { EditOperation, applyEdits } from './note-edit.util'
import { Note, NoteDocument, NoteShare, Outlink } from '@/repository/schemas/note/note.schema'
import { OrganizationRepository } from '@/repository/schemas/organization/organization.repository'

function normalizeSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9áéíóúüñ]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

// ─── System page templates (area scaffold) ──────────────────────────────────

function indexTemplate(areaName: string): string {
  return `> ⚙️ System page — **Map of Content** for the "${areaName}" area. This index lists the area's **main notes**: its main branches. Every other note hangs from one of them, so everything stays reachable without listing everything here.

## How to maintain this index
- One entry per **main note** (\`kind: "main"\`): \`- [[Main Note Title]] — one-line summary of the branch.\`
- Regular notes are **not** listed here: they declare \`parent: "<main-slug>"\` and are linked from that main note instead.
- Group main notes under thematic \`##\` headings; create/rename headings as the area's subjects evolve.
- Create a new main note only for a genuinely new subject of the area — if an existing branch covers it, hang the note there.
- Update this index **every time** you create, rename, or archive a main note.
- Keep it curated, not exhaustive prose: it is a map, not an article.

## Main branches
_(no main notes yet — when you first work in this area, review existing notes with kb_list, decide the area's main branches, create them as \`kind: "main"\` and list them here)_
`
}

function logTemplate(areaName: string): string {
  return `> ⚙️ System page — **append-only activity log** for the "${areaName}" area. Newest entries at the bottom. Never rewrite or delete previous entries.

Entry format: \`- {YYYY-MM-DD} {INGEST|LINT|NOTE}: {short description}\`

## Log
`
}

/** An individual grant as callers send it: `user` is a user id or an email of the same tenant. */
export interface ShareInput {
  user: string
  access: ShareAccess | string
}

/** A user as the client sees them in authorship and sharing fields. */
export interface PersonRef {
  id: string
  name?: string
  email?: string
}

export interface CreateNoteData {
  area: string
  title: string
  body: string
  sensitivity?: string
  visible_to?: string[]
  shared_with?: ShareInput[]
  kind?: NoteKind
  /** Title, slug or alias of the MAIN note this one hangs from. */
  parent?: string | null
}

export interface BatchCreateNoteData extends CreateNoteData {
  slug?: string
  aliases?: string[]
}

export interface BatchCreateResult {
  created: NoteDocument[]
  connections: {
    resolved: number
    within_batch: number
    existing: number
    unresolved: number
    repaired_dangling: number
  }
}

export interface UpdateNotePatch {
  body?: string
  title?: string
  sensitivity?: string
  visible_to?: string[]
  /** Replaces the whole list of individual grants. Owner, tenant admins (and area managers off confidential). */
  shared_with?: ShareInput[]
  /** Promote a note to a main branch, or demote it back. Never index/log. */
  kind?: NoteKind
  /** Reattach under another MAIN note; null detaches it. */
  parent?: string | null
}

export interface MoveNotePatch {
  area?: string
  sensitivity?: string
  visible_to?: string[]
}

/** Fields that decide who can reach a note, as already resolved and normalized for storage. */
interface AccessPatch {
  sensitivity?: string
  visible_to?: string[]
  shared_with?: NoteShare[]
}

export interface GetNoteOptions {
  mode?: 'preview' | 'full'
  heading?: string
  max_chars?: number
}

export interface ListNotesOptions {
  area?: string
  limit?: number
  includeBody?: boolean
}

export interface ListFilter {
  area?: string
  limit?: number
  kind?: NoteKind
  parent?: string
  orphans?: boolean
}

export interface ListNotesResult {
  items: Record<string, unknown>[]
  total: number
  limit: number
  truncated: boolean
}

const DEFAULT_PREVIEW_CHARS = 1800
const MAX_PREVIEW_CHARS = 6000
const WIKILINK = /\[\[([^\]]+)\]\]/g
const RESTRICTED_MARKER = '🔒 *[restricted]*'

@Injectable()
export class KnowledgeService {
  constructor(
    private readonly noteRepository: NoteRepository,
    private readonly noteVersionRepository: NoteVersionRepository,
    private readonly areaRepository: AreaRepository,
    private readonly permissionService: PermissionService,
    private readonly parserService: ParserService,
    private readonly nameIndexService: NameIndexService,
    private readonly organizationRepository: OrganizationRepository,
    private readonly assetService: AssetService,
    private readonly userRepository: UserRepository,
  ) {}

  // ─── READ ────────────────────────────────────────────────────────────────

  /** The reader as the scope filter sees it. Tenant admins read every note of their tenant. */
  private resolveReader(user: UserProfile): NoteReader {
    return { areas: readableAreas(user), userId: user.id, all: isTenantAdmin(user) }
  }

  async search(query: string, user: UserProfile, limit = 10, area?: string): Promise<NoteDocument[]> {
    return this.noteRepository.search({ tenant: user.tenant, reader: this.resolveReader(user), query, limit, area })
  }

  /**
   * Navigation entry point (Obsidian/Karpathy style): returns the user's accessible
   * areas with their access level and the slug of each area's index (Map of Content)
   * and activity log. Lazily creates missing index/log pages.
   */
  async home(user: UserProfile): Promise<{
    user: { email: string; role: string; tenant: string }
    areas: {
      key: string
      name: string
      description?: string
      access: string
      index: string
      log: string
      mains: { slug: string; title: string }[]
    }[]
  }> {
    const allAreas = await this.areaRepository.findAllByTenant(user.tenant)
    const accessible = isTenantAdmin(user) ? allAreas : allAreas.filter((a) => readableAreas(user).includes(a.key))

    const areas = await Promise.all(
      accessible.map(async (a) => {
        const scaffold = await this.ensureAreaScaffold(a, user)
        const mains = (await this.noteRepository.findRootMains(user.tenant, a.key)).filter((note) =>
          this.permissionService.canView(user, note),
        )
        return {
          key: a.key,
          name: a.name,
          description: a.description,
          access: this.permissionService.accessTo(user, a.key),
          index: scaffold.index,
          log: scaffold.log,
          mains: mains.map((note) => ({ slug: note.slug, title: note.title })),
        }
      }),
    )

    return {
      user: { email: user.email, role: user.role, tenant: user.tenant },
      areas,
    }
  }

  /** Creates the area's index (MOC) and log pages if missing. Idempotent. */
  private async ensureAreaScaffold(area: AreaDocument, user: UserProfile): Promise<{ index: string; log: string }> {
    const indexSlug = `${area.key}-index`
    const logSlug = `${area.key}-log`
    const sensitivity = area.default_sensitivity ?? Sensitivity.PUBLIC_ORG

    const [existingIndex, existingLog] = await Promise.all([
      this.noteRepository.findByAreaKind(user.tenant, area.key, NoteKind.INDEX),
      this.noteRepository.findByAreaKind(user.tenant, area.key, NoteKind.LOG),
    ])

    // Slug collisions with pre-existing regular notes are tolerated: the slug
    // simply points at that note until it is renamed or re-kinded.
    if (!existingIndex) {
      try {
        await this.insertNote(
          {
            area: area.key,
            title: `${area.name} — Index`,
            body: indexTemplate(area.name),
            sensitivity,
            slug: indexSlug,
            kind: NoteKind.INDEX,
          },
          user,
        )
      } catch (err) {
        if (!(err instanceof ConflictException)) throw err
      }
    }

    if (!existingLog) {
      try {
        await this.insertNote(
          {
            area: area.key,
            title: `${area.name} — Log`,
            body: logTemplate(area.name),
            sensitivity,
            slug: logSlug,
            kind: NoteKind.LOG,
          },
          user,
        )
      } catch (err) {
        if (!(err instanceof ConflictException)) throw err
      }
    }

    return {
      index: existingIndex?.slug ?? indexSlug,
      log: existingLog?.slug ?? logSlug,
    }
  }

  /**
   * Note served for display: links to unauthorized targets are redacted in the body and
   * reported as `restricted` in the outlinks, matching the shape of the workspace listing.
   */
  async getRedacted(ref: string, user: UserProfile, options: GetNoteOptions = {}): Promise<Record<string, unknown>> {
    const note = await this.get(ref, user)

    const idByName = this.resolveLinkTargets(note.body, user.tenant)
    const referenceIds = [
      ...new Set([...(note.outlinks ?? []).map((outlink) => outlink.target_id.toString()), ...idByName.values()]),
    ]
    const references = referenceIds.length
      ? await this.noteRepository.findByIds(user.tenant, referenceIds, NOTE_REFERENCE_FIELDS)
      : []
    const referencesById = new Map(references.map((reference) => [reference._id.toString(), reference]))

    const body = this.redactBodyWith(note.body, idByName, this.deniedIds(references, user))
    const selected = options.heading ? this.extractHeadingSection(body, options.heading) : body
    if (selected === null) throw new NotFoundException(`Heading not found: ${options.heading}`)

    const people = await this.peopleById(user.tenant, [
      note.updated_by,
      note.created_by,
      ...(note.shared_with ?? []).map((share) => share.user),
    ])
    return this.serializeNote(note, selected, options, body.length, user, referencesById, people)
  }

  /**
   * Resolves user ids to display names in one query, so authorship and history show who did
   * something rather than an opaque id. Users that no longer exist come back id-only.
   */
  private async peopleById(
    tenant: string,
    ids: Array<Types.ObjectId | string | null | undefined>,
  ): Promise<Map<string, PersonRef>> {
    const unique = [...new Set(ids.filter((id): id is Types.ObjectId | string => !!id).map((id) => id.toString()))]
    if (unique.length === 0) return new Map()
    const users = await this.userRepository.findByIds(tenant, unique)
    return new Map(users.map((u) => [u._id.toString(), { id: u._id.toString(), name: u.name, email: u.email }]))
  }

  private personRef(id: Types.ObjectId | string | null | undefined, people: Map<string, PersonRef>): PersonRef | null {
    if (!id) return null
    const key = id.toString()
    return people.get(key) ?? { id: key }
  }

  private sharesFor(note: { shared_with?: NoteShare[] }, people: Map<string, PersonRef>) {
    return (note.shared_with ?? []).map((share) => ({
      user: this.personRef(share.user, people),
      access: share.access,
    }))
  }

  /**
   * Members of the tenant a note can be shared with. Open to every member — not only admins — so
   * a note owner can pick a colleague; it exposes names and emails only, never roles or areas.
   */
  async searchPeople(user: UserProfile, query = '', limit = 20): Promise<PersonRef[]> {
    const users = await this.userRepository.searchActive(user.tenant, query, limit)
    return users.map((u) => ({ id: u._id.toString(), name: u.name, email: u.email }))
  }

  private serializeNote(
    note: NoteDocument,
    selectedBody: string,
    options: GetNoteOptions,
    fullBodyLength: number,
    user: UserProfile,
    referencesById: Map<string, NoteDocument>,
    people: Map<string, PersonRef> = new Map(),
  ): Record<string, unknown> {
    const raw = note.toObject() as unknown as Record<string, unknown>
    const { body: _body, blocks, __v: _versionKey, ...rest } = raw
    const mode = options.mode ?? 'preview'
    const metadata = {
      ...rest,
      id: note._id.toString(),
      updated_by: this.personRef(note.updated_by, people),
      created_by: this.personRef(note.created_by, people),
      shared_with: this.sharesFor(note, people),
      permissions: {
        can_edit: this.permissionService.canEdit(user, note),
        can_admin: this.permissionService.canAdminister(user, note),
      },
      outlinks: this.outlinksFor(note, user, referencesById),
    }

    if (mode === 'full') {
      return {
        ...metadata,
        body: selectedBody,
        body_length: selectedBody.length,
        full_body_length: fullBodyLength,
        block_count: Array.isArray(blocks) ? blocks.length : 0,
        body_truncated: false,
      }
    }

    const maxChars = Math.min(options.max_chars ?? DEFAULT_PREVIEW_CHARS, MAX_PREVIEW_CHARS)
    const body = this.truncateMarkdown(selectedBody, maxChars)

    return {
      ...metadata,
      body,
      body_length: selectedBody.length,
      full_body_length: fullBodyLength,
      block_count: Array.isArray(blocks) ? blocks.length : 0,
      body_truncated: body.length < selectedBody.length,
      read_more: options.heading
        ? 'Call kb_get with mode: "full" and the same heading to read the complete section.'
        : 'Call kb_get with mode: "full", or pass heading to read only one section.',
    }
  }

  private truncateMarkdown(body: string, maxChars: number): string {
    if (body.length <= maxChars) return body

    const truncated = body.slice(0, maxChars)
    const lastBreak = Math.max(truncated.lastIndexOf('\n\n'), truncated.lastIndexOf('\n'))
    const cut = lastBreak >= Math.floor(maxChars * 0.6) ? truncated.slice(0, lastBreak) : truncated
    return `${cut.trimEnd()}\n\n[truncated]`
  }

  private extractHeadingSection(body: string, heading: string): string | null {
    const lines = body.split('\n')
    const target = this.normalizeHeading(heading)

    let start = -1
    let level = 0

    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(/^(#{1,6})\s+(.+)$/)
      if (!match) continue
      if (this.normalizeHeading(match[2]) === target) {
        start = i
        level = match[1].length
        break
      }
    }

    if (start === -1) return null

    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
      const match = lines[i].match(/^(#{1,6})\s+(.+)$/)
      if (match && match[1].length <= level) {
        end = i
        break
      }
    }

    return lines.slice(start, end).join('\n').trim()
  }

  private normalizeHeading(value: string): string {
    return value
      .trim()
      .toLowerCase()
      .replace(/^#+\s*/, '')
      .replace(/[^a-z0-9áéíóúüñ]+/g, '-')
      .replace(/^-+|-+$/g, '')
  }

  /** Resolves every [[wikilink]] name in a body to its target id, skipping dangling ones. */
  private resolveLinkTargets(body: string, tenant: string, into = new Map<string, string>()): Map<string, string> {
    for (const match of body.matchAll(WIKILINK)) {
      const name = normalizeSlug(match[1].split('#')[0])
      if (into.has(name)) continue
      const id = this.nameIndexService.resolveSlug(tenant, name)
      if (id) into.set(name, id)
    }
    return into
  }

  /**
   * Replaces [[wikilinks]] whose target the reader cannot view with a restricted marker.
   * Pure — the caller supplies the resolved targets, so a listing can redact many bodies
   * from a single lookup. Applied only to the served copy; the stored body is never modified.
   * Dangling links (target does not exist yet) are left untouched.
   */
  private redactBodyWith(body: string, idByName: Map<string, string>, denied: Set<string>): string {
    if (denied.size === 0) return body
    return body.replace(WIKILINK, (full, inner: string) => {
      const id = idByName.get(normalizeSlug(inner.split('#')[0]))
      return id && denied.has(id) ? RESTRICTED_MARKER : full
    })
  }

  /**
   * The slug check and the insert are not atomic, so a concurrent create can still lose the
   * race against the unique index. Report that as the conflict it is, not as a 500.
   */
  private async createOrConflict(data: Partial<Note>): Promise<NoteDocument> {
    try {
      return await this.noteRepository.create(data)
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        throw new ConflictException(`A note with slug "${data.slug}" already exists`)
      }
      throw error
    }
  }

  private deniedIds(notes: NoteDocument[], user: UserProfile): Set<string> {
    return new Set(
      notes.filter((note) => !this.permissionService.canView(user, note)).map((note) => note._id.toString()),
    )
  }

  async get(ref: string, user: UserProfile): Promise<NoteDocument> {
    const note = await this.noteRepository.findBySlugOrAlias(user.tenant, ref)
    if (!note) throw new NotFoundException(`Note not found: ${ref}`)
    if (!this.permissionService.canView(user, note)) throw new ForbiddenException()
    return note
  }

  async links(
    ref: string,
    dir: LinkDirection,
    user: UserProfile,
  ): Promise<{ out: (Edge | null)[]; in: (Edge | null)[] }> {
    const note = await this.get(ref, user)
    const noteId = note._id.toString()

    const out = dir !== LinkDirection.IN ? this.nameIndexService.getOutEdges(noteId) : []
    const inn = dir !== LinkDirection.OUT ? this.nameIndexService.getInEdges(noteId) : []

    // One lookup for every edge on both sides, instead of one per edge.
    const ids = [...new Set([...out, ...inn].map((edge) => edge.target_id.toString()))]
    const reachable = ids.length ? await this.noteRepository.findByIds(user.tenant, ids, NOTE_REFERENCE_FIELDS) : []
    const visible = new Set(
      reachable.filter((target) => this.permissionService.canView(user, target)).map((target) => target._id.toString()),
    )
    const keep = (edges: Edge[]) => edges.filter((edge) => visible.has(edge.target_id.toString()))

    return { out: keep(out), in: keep(inn) }
  }

  async list(user: UserProfile, filter: ListFilter = {}): Promise<NoteDocument[]> {
    return this.noteRepository.list(user.tenant, this.resolveReader(user), { ...filter, limit: filter.limit ?? 50 })
  }

  /**
   * Workspace map. Resolves every referenced note — outlink targets plus, when bodies are
   * requested, the targets of every [[wikilink]] — in a single lookup, so the cost is constant
   * in the number of notes returned instead of one query per note.
   */
  async listDetailed(user: UserProfile, options: ListNotesOptions = {}): Promise<ListNotesResult> {
    const { area, limit = 200, includeBody = false } = options
    const reader = this.resolveReader(user)

    const [notes, total] = await Promise.all([
      this.noteRepository.listDetailed(user.tenant, reader, { area, limit, includeBody }),
      this.noteRepository.countInScope(user.tenant, reader, area),
    ])
    const visible = notes.filter((note) => this.permissionService.canView(user, note))

    const idByName = new Map<string, string>()
    if (includeBody) {
      for (const note of visible) this.resolveLinkTargets(note.body ?? '', user.tenant, idByName)
    }

    const referenceIds = [
      ...new Set([
        ...visible.flatMap((note) => (note.outlinks ?? []).map((outlink) => outlink.target_id.toString())),
        ...idByName.values(),
      ]),
    ]
    const references = referenceIds.length
      ? await this.noteRepository.findByIds(user.tenant, referenceIds, NOTE_REFERENCE_FIELDS)
      : []
    const referencesById = new Map(references.map((reference) => [reference._id.toString(), reference]))
    const denied = this.deniedIds(references, user)

    const items = visible.map((note) =>
      this.toHttpNote(
        note,
        user,
        referencesById,
        includeBody ? this.redactBodyWith(note.body ?? '', idByName, denied) : undefined,
      ),
    )

    return { items, total, limit, truncated: total > notes.length }
  }

  /** History is redacted like the live note: a reader must not recover a restricted link from it. */
  async versions(ref: string, user: UserProfile): Promise<Record<string, unknown>[]> {
    const note = await this.get(ref, user)
    const versions = await this.noteVersionRepository.findByNoteId(note._id.toString())
    const uniqueVersions = versions.filter(
      (version, index) => versions.findIndex((candidate) => candidate.version === version.version) === index,
    )

    const idByName = new Map<string, string>()
    for (const version of uniqueVersions) this.resolveLinkTargets(version.body ?? '', user.tenant, idByName)
    const targets = idByName.size
      ? await this.noteRepository.findByIds(user.tenant, [...new Set(idByName.values())], NOTE_REFERENCE_FIELDS)
      : []
    const denied = this.deniedIds(targets, user)

    // One lookup for every author and grantee across the whole history.
    const people = await this.peopleById(
      user.tenant,
      uniqueVersions.flatMap((version) => [version.edited_by, ...(version.shared_with ?? []).map((s) => s.user)]),
    )

    return uniqueVersions.map((version) => ({
      version: version.version,
      title: version.title,
      body: this.redactBodyWith(version.body ?? '', idByName, denied),
      sensitivity: version.sensitivity,
      visible_to: version.visible_to,
      shared_with: this.sharesFor(version, people),
      edited_at: version.edited_at,
      edited_by: this.personRef(version.edited_by, people),
    }))
  }

  async getWorkspaceContext(user: UserProfile): Promise<{
    organization: { slug: string; name: string }
    user: { id: string; email: string; name?: string; role: string; tenant: string }
    areas: {
      key: string
      name: string
      description?: string
      access: string
      default_sensitivity?: string
      note_count: number
    }[]
  }> {
    const context = await this.getMyContext(user)
    const organization = await this.organizationRepository.findBySlug(user.tenant)
    return {
      organization: { slug: user.tenant, name: organization?.name ?? user.tenant },
      user: { id: user.id, email: user.email, name: user.name, role: user.role, tenant: user.tenant },
      areas: context.areas.map((area) => ({
        key: area.key,
        name: area.name,
        description: area.description,
        access: area.can_manage ? AreaAccess.MANAGE : area.can_write ? AreaAccess.WRITE : AreaAccess.READ,
        default_sensitivity: area.default_sensitivity,
        note_count: context.note_counts[area.key] ?? 0,
      })),
    }
  }

  /** `body` is omitted entirely when the caller did not ask for content. */
  private toHttpNote(
    note: NoteDocument,
    user: UserProfile,
    targetsById: Map<string, NoteDocument>,
    body?: string,
  ): Record<string, unknown> {
    return {
      id: note._id.toString(),
      area: note.area,
      slug: note.slug,
      title: note.title,
      kind: note.kind,
      parent: note.parent ?? null,
      aliases: note.aliases ?? [],
      ...(body === undefined ? {} : { body }),
      sensitivity: note.sensitivity,
      visible_to: note.visible_to,
      created_by: note.created_by?.toString() ?? null,
      shared_with: (note.shared_with ?? []).map((share) => ({ user: share.user.toString(), access: share.access })),
      version: note.version,
      updated_at: note.updated_at,
      updated_by: note.updated_by?.toString(),
      outlinks: this.outlinksFor(note, user, targetsById),
      unresolved: note.unresolved,
    }
  }

  /**
   * Outlinks as the client sees them. A target the reader cannot view is reported as
   * `restricted` with its identity stripped — never as a usable reference.
   */
  private outlinksFor(
    note: NoteDocument,
    user: UserProfile,
    targetsById: Map<string, NoteDocument>,
  ): Record<string, unknown>[] {
    return (note.outlinks ?? []).map((outlink) => {
      const target = targetsById.get(outlink.target_id.toString())
      if (!target) {
        return { display: outlink.display, target_id: null, target_slug: null, access: 'missing' }
      }
      if (!this.permissionService.canView(user, target)) {
        return { display: outlink.display, target_id: null, target_slug: null, access: 'restricted' }
      }
      return {
        display: outlink.display,
        target_id: target._id.toString(),
        target_slug: target.slug,
        target_title: target.title,
        target_area: target.area,
        access: 'accessible',
      }
    })
  }

  // ─── WRITE ───────────────────────────────────────────────────────────────

  /**
   * A caller may only mint `note` or `main`. The index and the log are area-scoped singletons
   * scaffolded by the server; a second one would fork navigation with no way to tell which is real.
   */
  private assertWritableKind(kind: NoteKind | undefined, title: string): void {
    if (kind && !WRITABLE_NOTE_KINDS.includes(kind as (typeof WRITABLE_NOTE_KINDS)[number])) {
      throw new BadRequestException(
        `Note "${title}": kind "${kind}" is reserved for system pages — use "note" or "main"`,
      )
    }
  }

  /**
   * Resolves a declared parent to the slug of an existing MAIN note.
   *
   * Deliberately asymmetric: **omitting** a parent is allowed — the note is simply unattached and
   * kb_lint reports it — but a parent that is present and wrong is rejected. A typo'd parent is
   * worse than no parent: it reads as attached while being reachable from nothing.
   *
   * `candidates` carries the notes of the current batch, so a chunk can declare its own main note
   * as parent regardless of the order the notes arrive in.
   */
  private async resolveParent(
    parent: string | null | undefined,
    ownSlug: string,
    tenant: string,
    candidates?: Map<string, { slug: string; kind: string }>,
  ): Promise<string | null> {
    if (parent === undefined || parent === null || parent.trim() === '') return null

    const ref = normalizeSlug(parent)
    if (!ref) throw new BadRequestException(`Cannot derive a parent reference from "${parent}"`)
    if (ref === ownSlug) throw new BadRequestException(`A note cannot be its own parent ("${ownSlug}")`)

    const inBatch = candidates?.get(ref)
    const target = inBatch ?? (await this.noteRepository.findBySlugOrAlias(tenant, ref))
    if (!target) {
      throw new BadRequestException(`Parent note "${parent}" does not exist — create the main note first`)
    }
    if (target.kind !== NoteKind.MAIN) {
      throw new BadRequestException(
        `Parent note "${parent}" is a "${target.kind}", not a main note — notes can only hang from kind "main"`,
      )
    }
    return target.slug
  }

  async create(data: CreateNoteData, user: UserProfile): Promise<NoteDocument> {
    const access = this.permissionService.accessTo(user, data.area)
    if (access !== AreaAccess.WRITE && access !== AreaAccess.MANAGE) {
      throw new ForbiddenException('Insufficient permissions to create notes in this area')
    }

    this.assertWritableKind(data.kind, data.title)

    // Missing and archived areas are both unusable: a membership can outlive its area.
    const areaDoc = await this.areaRepository.findByKey(user.tenant, data.area)
    if (!areaDoc) throw new NotFoundException(errorBody(ErrorCode.AREA_NOT_FOUND, `Area not found: ${data.area}`))
    const sensitivity = data.sensitivity ?? areaDoc.default_sensitivity ?? Sensitivity.PUBLIC_ORG
    const parent = await this.resolveParent(data.parent, normalizeSlug(data.title), user.tenant)
    const shared_with = await this.resolveShares(user.tenant, data.shared_with, user.id)

    return this.insertNote({ ...data, sensitivity, parent, shared_with }, user)
  }

  // ─── ACCESS ──────────────────────────────────────────────────────────────

  /**
   * Turns caller grants (user id or email) into stored ones. Every grantee must be an active user
   * of the same tenant — a typo must fail loudly rather than silently share with nobody. The owner
   * is dropped (they already hold every right) and a user listed twice keeps the stronger grant.
   */
  private async resolveShares(
    tenant: string,
    shares: ShareInput[] | undefined,
    ownerId?: string | null,
  ): Promise<NoteShare[]> {
    if (!shares?.length) return []
    for (const share of shares) {
      if (share.access !== ShareAccess.READ && share.access !== ShareAccess.WRITE) {
        throw new BadRequestException(`Invalid share access "${share.access}" — use "read" or "write"`)
      }
    }

    const refs = [...new Set(shares.map((share) => share.user.trim().toLowerCase()))]
    const ids = refs.filter((ref) => Types.ObjectId.isValid(ref) && !ref.includes('@'))
    const emails = refs.filter((ref) => !ids.includes(ref))
    const found = [
      ...(ids.length ? await this.userRepository.findByIds(tenant, ids) : []),
      ...(await Promise.all(emails.map((email) => this.userRepository.findByEmail(tenant, email)))).filter(
        (u): u is NonNullable<typeof u> => !!u,
      ),
    ].filter((u) => u.status === UserStatus.ACTIVE)

    const byRef = new Map<string, Types.ObjectId>()
    for (const u of found) {
      byRef.set(u._id.toString(), u._id)
      byRef.set(u.email.toLowerCase(), u._id)
    }
    const missing = refs.filter((ref) => !byRef.has(ref))
    if (missing.length) {
      throw new BadRequestException(`Cannot share with unknown or inactive users: ${missing.join(', ')}`)
    }

    const access = new Map<string, NoteShare>()
    for (const share of shares) {
      const userId = byRef.get(share.user.trim().toLowerCase())!
      if (ownerId && userId.toString() === ownerId.toString()) continue
      const current = access.get(userId.toString())
      if (current?.access === ShareAccess.WRITE) continue
      access.set(userId.toString(), { user: userId, access: share.access })
    }
    return [...access.values()]
  }

  /**
   * Drops the access fields a patch sends unchanged. The editor resends sensitivity and grants on
   * every autosave; without this, a collaborator saving a typo fix would look like an access
   * change and be refused.
   */
  private effectiveAccessChange(note: NoteDocument, patch: AccessPatch): AccessPatch {
    const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((value) => b.includes(value))
    const grants = (list: NoteShare[] = []) => list.map((share) => `${share.user.toString()}:${share.access}`)
    const change: AccessPatch = {}
    if (patch.sensitivity !== undefined && patch.sensitivity !== note.sensitivity)
      change.sensitivity = patch.sensitivity
    if (patch.visible_to !== undefined && !sameSet(patch.visible_to, note.visible_to ?? [])) {
      change.visible_to = patch.visible_to
    }
    if (patch.shared_with !== undefined && !sameSet(grants(patch.shared_with), grants(note.shared_with))) {
      change.shared_with = patch.shared_with
    }
    return change
  }

  /**
   * Who may change who can reach a note. Granting individual access, entering or leaving
   * confidential, and any reclassification of a confidential note are the owner's call (or a
   * tenant admin's — or an area manager's while the note is not confidential). Ordinary
   * sensitivity edits between public and internal stay with whoever can edit the note.
   */
  private assertAccessChangeAllowed(user: UserProfile, note: NoteDocument, change: AccessPatch, movesArea = false) {
    const wasConfidential = note.sensitivity === Sensitivity.CONFIDENTIAL
    const becomesConfidential = change.sensitivity === Sensitivity.CONFIDENTIAL
    const touchesSharing = change.shared_with !== undefined
    const togglesConfidential = change.sensitivity !== undefined && wasConfidential !== becomesConfidential
    const reclassifiesConfidential =
      wasConfidential && (change.sensitivity !== undefined || change.visible_to !== undefined || movesArea)

    if (becomesConfidential && isSystemKind(note.kind)) {
      throw new BadRequestException('System notes (index/log) cannot be confidential')
    }
    if (
      (touchesSharing || togglesConfidential || reclassifiesConfidential) &&
      !this.permissionService.canAdminister(user, note)
    ) {
      throw new ForbiddenException('Only the note owner or a tenant admin can change who can access this note')
    }
  }

  async createBatch(data: BatchCreateNoteData[], user: UserProfile): Promise<BatchCreateResult> {
    const areaKeys = [...new Set(data.map((note) => note.area))]
    const areas = new Map<string, AreaDocument>()

    for (const areaKey of areaKeys) {
      const access = this.permissionService.accessTo(user, areaKey)
      if (access !== AreaAccess.WRITE && access !== AreaAccess.MANAGE) {
        throw new ForbiddenException(`Insufficient permissions to create notes in area "${areaKey}"`)
      }
      const area = await this.areaRepository.findByKey(user.tenant, areaKey)
      if (!area) throw new NotFoundException(errorBody(ErrorCode.AREA_NOT_FOUND, `Area not found: ${areaKey}`))
      areas.set(areaKey, area)
    }

    const sharesByIndex = await Promise.all(
      data.map((note) => this.resolveShares(user.tenant, note.shared_with, user.id)),
    )

    const drafts = data.map((note, index) => {
      this.assertWritableKind(note.kind, note.title)
      const slug = normalizeSlug(note.slug ?? note.title)
      if (!slug) throw new BadRequestException(`Cannot derive a slug for note "${note.title}"`)
      const aliases = [...new Set((note.aliases ?? []).map(normalizeSlug).filter((alias) => alias && alias !== slug))]
      return {
        id: new Types.ObjectId(),
        data: note,
        slug,
        aliases,
        kind: note.kind ?? NoteKind.NOTE,
        parsed: this.parserService.parse(note.body),
        sensitivity: note.sensitivity ?? areas.get(note.area)?.default_sensitivity ?? Sensitivity.PUBLIC_ORG,
        shared_with: sharesByIndex[index],
      }
    })

    const draftByName = new Map<string, (typeof drafts)[number]>()
    for (const draft of drafts) {
      for (const name of [draft.slug, ...draft.aliases]) {
        const owner = draftByName.get(name)
        if (owner) {
          throw new ConflictException(`Name "${name}" is shared by "${owner.data.title}" and "${draft.data.title}"`)
        }
        draftByName.set(name, draft)
      }
    }

    const existingNames = await Promise.all(
      [...draftByName.keys()].map(async (name) => ({
        name,
        note: await this.noteRepository.findAnyBySlugOrAlias(user.tenant, name),
      })),
    )
    const collision = existingNames.find((entry) => entry.note)
    if (collision) throw new ConflictException(`A note already uses slug or alias "${collision.name}"`)

    /**
     * Parents are resolved against the chunk first, so a batch can ship a main note together with
     * the notes hanging from it in any order — the same guarantee createBatch already gives [[links]].
     */
    const parentCandidates = new Map(
      [...draftByName].map(([name, draft]) => [name, { slug: draft.slug, kind: draft.kind }]),
    )
    const parentBySlug = new Map<string, string | null>()
    for (const draft of drafts) {
      parentBySlug.set(
        draft.slug,
        await this.resolveParent(draft.data.parent, draft.slug, user.tenant, parentCandidates),
      )
    }

    const existingTargetIdByName = new Map<string, string>()
    for (const draft of drafts) {
      for (const link of draft.parsed.links) {
        if (draftByName.has(link.name) || existingTargetIdByName.has(link.name)) continue
        const targetId = this.nameIndexService.resolveSlug(user.tenant, link.name)
        if (targetId) existingTargetIdByName.set(link.name, targetId)
      }
    }

    const existingTargetIds = [...new Set(existingTargetIdByName.values())]
    const existingTargets = existingTargetIds.length
      ? await this.noteRepository.findByIds(user.tenant, existingTargetIds)
      : []
    const existingTargetById = new Map(existingTargets.map((note) => [note._id.toString(), note]))
    let withinBatch = 0
    let existing = 0
    let unresolved = 0

    const records = drafts.map((draft) => {
      const outlinks: Outlink[] = []
      const unresolvedLinks: { name: string; source_block: string }[] = []

      for (const link of draft.parsed.links) {
        const batchTarget = draftByName.get(link.name)
        const existingTargetId = existingTargetIdByName.get(link.name)
        const existingTarget = existingTargetId ? existingTargetById.get(existingTargetId) : undefined
        const targetId = batchTarget?.id ?? existingTarget?._id
        const targetSlug = batchTarget?.slug ?? existingTarget?.slug

        if (targetId && targetSlug) {
          outlinks.push({
            target_id: targetId,
            target_slug: targetSlug,
            display: link.display,
            source_heading: link.source_heading,
            source_block: link.source_block,
            target_anchor: link.anchor,
            count: 1,
          })
          if (batchTarget) withinBatch += 1
          else existing += 1
        } else {
          unresolvedLinks.push({ name: link.name, source_block: link.source_block })
          unresolved += 1
        }
      }

      return {
        _id: draft.id,
        tenant: user.tenant,
        area: draft.data.area,
        slug: draft.slug,
        title: draft.data.title,
        kind: draft.kind,
        parent: parentBySlug.get(draft.slug) ?? null,
        aliases: draft.aliases,
        body: draft.data.body,
        sensitivity: draft.sensitivity,
        visible_to: draft.data.visible_to ?? [],
        created_by: new Types.ObjectId(user.id),
        shared_with: draft.shared_with,
        headings: draft.parsed.headings,
        blocks: draft.parsed.blocks,
        outlinks,
        unresolved: unresolvedLinks,
        version: 1,
        updated_by: new Types.ObjectId(user.id),
        status: ContentStatus.ACTIVE,
      }
    })

    let created: NoteDocument[]
    try {
      created = await this.noteRepository.createMany(records)
      await this.noteVersionRepository.appendMany(
        created.map((note) => ({
          note_id: note._id,
          tenant: user.tenant,
          version: 1,
          title: note.title,
          body: note.body,
          sensitivity: note.sensitivity,
          visible_to: note.visible_to,
          shared_with: note.shared_with ?? [],
          edited_by: new Types.ObjectId(user.id),
        })),
      )
    } catch (error) {
      const ids = drafts.map((draft) => draft.id)
      await Promise.allSettled([
        this.noteVersionRepository.deleteByNoteIds(ids),
        this.noteRepository.deleteByIds(user.tenant, ids),
      ])
      throw error
    }

    let repairedDangling = 0
    for (const draft of drafts) {
      for (const name of [draft.slug, ...draft.aliases]) {
        const danglingNotes = await this.noteRepository.findDanglings(user.tenant, name)
        for (const dangling of danglingNotes) {
          const unresolvedLink = dangling.unresolved.find((link) => link.name === name)
          await this.noteRepository.resolveDangling(dangling._id.toString(), name, {
            target_id: draft.id,
            target_slug: draft.slug,
            display: name,
            source_heading: '',
            source_block: unresolvedLink?.source_block ?? '',
            target_anchor: null,
            count: 1,
          })
          repairedDangling += 1
        }
      }
    }

    await this.nameIndexService.rebuild()

    // Drafts and created records line up by index: createMany preserves the input order.
    for (const [index, note] of created.entries()) {
      const assets = drafts[index]?.parsed.assets.map((asset) => asset.id) ?? []
      if (assets.length > 0) await this.assetService.syncNoteUsage(note, assets)
    }

    return {
      created,
      connections: {
        resolved: withinBatch + existing,
        within_batch: withinBatch,
        existing,
        unresolved,
        repaired_dangling: repairedDangling,
      },
    }
  }

  /**
   * Inserts a note without permission checks — create() validates before delegating;
   * ensureAreaScaffold() uses it to create system pages (index/log) on behalf of the system.
   */
  private async insertNote(
    data: Omit<CreateNoteData, 'kind' | 'parent' | 'shared_with'> & {
      sensitivity: string
      slug?: string
      kind?: string
      parent?: string | null
      shared_with?: NoteShare[]
    },
    user: UserProfile,
  ): Promise<NoteDocument> {
    const slug = data.slug ?? normalizeSlug(data.title)

    const existing = await this.noteRepository.findBySlug(user.tenant, slug)
    if (existing) throw new ConflictException(`A note with slug "${slug}" already exists`)

    const parsed = this.parserService.parse(data.body)

    const outlinks: Outlink[] = []
    const unresolved: { name: string; source_block: string }[] = []

    for (const link of parsed.links) {
      const targetId = this.nameIndexService.resolveSlug(user.tenant, link.name)
      if (targetId) {
        outlinks.push({
          target_id: new Types.ObjectId(targetId),
          target_slug: link.name,
          display: link.display,
          source_heading: link.source_heading,
          source_block: link.source_block,
          target_anchor: link.anchor,
          count: 1,
        })
      } else {
        unresolved.push({ name: link.name, source_block: link.source_block })
      }
    }

    const note = await this.createOrConflict({
      tenant: user.tenant,
      area: data.area,
      slug,
      title: data.title,
      kind: data.kind ?? NoteKind.NOTE,
      parent: data.parent ?? null,
      aliases: [],
      body: data.body,
      sensitivity: data.sensitivity,
      visible_to: data.visible_to ?? [],
      created_by: new Types.ObjectId(user.id),
      shared_with: data.shared_with ?? [],
      headings: parsed.headings,
      blocks: parsed.blocks,
      outlinks,
      unresolved,
      version: 1,
      updated_by: new Types.ObjectId(user.id),
      status: ContentStatus.ACTIVE,
    })

    await this.noteVersionRepository.append({
      note_id: note._id,
      tenant: user.tenant,
      version: 1,
      title: note.title,
      body: note.body,
      sensitivity: note.sensitivity,
      visible_to: note.visible_to,
      shared_with: note.shared_with ?? [],
      edited_by: new Types.ObjectId(user.id),
    })

    // Repair pending links under every name this note answers to, as createBatch does.
    for (const name of [slug, ...(note.aliases ?? [])]) {
      const danglings = await this.noteRepository.findDanglings(user.tenant, name)
      for (const dangling of danglings) {
        const unresolvedLink = dangling.unresolved.find((link) => link.name === name)
        await this.noteRepository.resolveDangling(dangling._id.toString(), name, {
          target_id: note._id,
          target_slug: slug,
          display: name,
          source_heading: '',
          source_block: unresolvedLink?.source_block ?? '',
          target_anchor: null,
          count: 1,
        })
      }
    }

    const edges: Edge[] = outlinks.map((o) => ({
      target_id: o.target_id,
      target_slug: o.target_slug,
      display: o.display,
      source_heading: o.source_heading,
      source_block: o.source_block,
      target_anchor: o.target_anchor,
    }))
    this.nameIndexService.addNote(user.tenant, note._id.toString(), slug, [], edges)

    await this.assetService.syncNoteUsage(
      note,
      parsed.assets.map((asset) => asset.id),
    )

    return note
  }

  async update(id: string, patch: UpdateNotePatch, baseVersion: number, user: UserProfile): Promise<NoteDocument> {
    const note = await this.noteRepository.findById(user.tenant, id)
    if (!note) throw new NotFoundException()
    // An access-only patch (granting a share, approving a request) is the administrator's call and
    // must not also demand write access: an owner may only hold read on the area.
    const touchesContent =
      patch.body !== undefined || patch.title !== undefined || patch.kind !== undefined || patch.parent !== undefined
    const allowed = touchesContent
      ? this.permissionService.canEdit(user, note)
      : this.permissionService.canEdit(user, note) || this.permissionService.canAdminister(user, note)
    if (!allowed) throw new ForbiddenException()
    if (note.version !== baseVersion) throw new ConflictException('Version conflict — reload and retry')

    const { kind, parent, sensitivity, visible_to, shared_with, ...rest } = patch

    const access = this.effectiveAccessChange(note, {
      sensitivity,
      visible_to,
      shared_with:
        shared_with === undefined
          ? undefined
          : await this.resolveShares(user.tenant, shared_with, note.created_by?.toString()),
    })
    this.assertAccessChangeAllowed(user, note, access)

    const updateData: Partial<Note> = {
      ...rest,
      ...access,
      version: note.version + 1,
      updated_by: new Types.ObjectId(user.id),
    }
    // A note predating ownership gets one the moment it turns confidential: whoever locks it
    // down keeps it, instead of it becoming reachable by tenant admins only.
    if (access.sensitivity === Sensitivity.CONFIDENTIAL && !note.created_by) {
      updateData.created_by = new Types.ObjectId(user.id)
    }

    /**
     * Re-kinding is limited to the note ↔ main axis: the index and the log stay what they are, and
     * nothing else can become one of them. Demoting a main that still carries children is allowed —
     * a main is a note like any other, and the children stay reachable through it; kb_lint reports
     * the branch as pointing at a non-main so it can be re-filed deliberately.
     */
    if (kind !== undefined && kind !== note.kind) {
      this.assertWritableKind(kind, note.title)
      if (isSystemKind(note.kind)) throw new BadRequestException('System notes cannot change kind')
      updateData.kind = kind
    }

    if (parent !== undefined) {
      updateData.parent = await this.resolveParent(parent, note.slug, user.tenant)
    }

    /**
     * Only recomputed when the body changed. A patch that only touches sensitivity still has to
     * reach syncNoteUsage, so the existing embeds are reused rather than left unsynced — that is
     * what makes "raise an asset's visibility with its note" work on a visibility-only edit.
     */
    let embeddedAssets = this.parserService.parse(note.body).assets.map((asset) => asset.id)

    if (patch.body !== undefined) {
      const parsed = this.parserService.parse(patch.body)
      const outlinks: Outlink[] = []
      const unresolved: { name: string; source_block: string }[] = []

      for (const link of parsed.links) {
        const targetId = this.nameIndexService.resolveSlug(user.tenant, link.name)
        if (targetId) {
          outlinks.push({
            target_id: new Types.ObjectId(targetId),
            target_slug: link.name,
            display: link.display,
            source_heading: link.source_heading,
            source_block: link.source_block,
            target_anchor: link.anchor,
            count: 1,
          })
        } else {
          unresolved.push({ name: link.name, source_block: link.source_block })
        }
      }
      updateData.headings = parsed.headings
      updateData.blocks = parsed.blocks
      updateData.outlinks = outlinks
      updateData.unresolved = unresolved
      embeddedAssets = parsed.assets.map((asset) => asset.id)
    }

    const updated = await this.noteRepository.update(user.tenant, id, updateData)
    if (!updated) throw new NotFoundException()

    await this.noteVersionRepository.append({
      note_id: updated._id,
      tenant: user.tenant,
      version: updated.version,
      title: updated.title,
      body: updated.body,
      sensitivity: updated.sensitivity,
      visible_to: updated.visible_to,
      shared_with: updated.shared_with ?? [],
      edited_by: new Types.ObjectId(user.id),
    })

    const edges: Edge[] = (updated.outlinks ?? []).map((o) => ({
      target_id: o.target_id,
      target_slug: o.target_slug,
      display: o.display,
      source_heading: o.source_heading,
      source_block: o.source_block,
      target_anchor: o.target_anchor,
    }))
    this.nameIndexService.updateNote(user.tenant, id, updated.slug, updated.aliases ?? [], edges)

    await this.assetService.syncNoteUsage(updated, embeddedAssets)

    return updated
  }

  /**
   * Partial-body edit: applies a list of literal find/insert/delete operations to the current body
   * and persists the result through the normal update path, so link resolution, backlinks, version
   * history and asset usage are recomputed exactly as for a full-body edit. Lets a caller change part
   * of a long note without resending the whole body. The optimistic lock is enforced by update().
   */
  async edit(id: string, edits: EditOperation[], baseVersion: number, user: UserProfile): Promise<NoteDocument> {
    const note = await this.noteRepository.findById(user.tenant, id)
    if (!note) throw new NotFoundException()
    if (!this.permissionService.canEdit(user, note)) throw new ForbiddenException()
    if (note.version !== baseVersion) throw new ConflictException('Version conflict — reload and retry')

    const body = applyEdits(note.body, edits)
    if (body === note.body) throw new BadRequestException('Edits produced no change to the note body')

    return this.update(id, { body }, baseVersion, user)
  }

  /**
   * Reclassifies a note without touching its body: change the area it belongs to and/or its
   * sensitivity. Moving to another area requires write access in *both* the source (current) and
   * the target area, so a note can never be pushed into an area the caller could not write to
   * directly. The slug, aliases and [[link]] graph are name-scoped per tenant, not per area, so a
   * move leaves them — and every inbound backlink — untouched.
   */
  async move(id: string, patch: MoveNotePatch, baseVersion: number, user: UserProfile): Promise<NoteDocument> {
    const note = await this.noteRepository.findById(user.tenant, id)
    if (!note) throw new NotFoundException()
    if (!this.permissionService.canEdit(user, note)) throw new ForbiddenException()
    if (note.version !== baseVersion) throw new ConflictException('Version conflict — reload and retry')

    const access = this.effectiveAccessChange(note, { sensitivity: patch.sensitivity, visible_to: patch.visible_to })
    const movesArea = patch.area !== undefined && patch.area !== note.area
    this.assertAccessChangeAllowed(user, note, access, movesArea)

    const updateData: Partial<Note> = {
      ...access,
      version: note.version + 1,
      updated_by: new Types.ObjectId(user.id),
    }
    if (access.sensitivity === Sensitivity.CONFIDENTIAL && !note.created_by) {
      updateData.created_by = new Types.ObjectId(user.id)
    }

    if (movesArea && patch.area !== undefined) {
      if (isSystemKind(note.kind)) throw new ForbiddenException('System notes cannot be moved between areas')
      const target = await this.areaRepository.findByKey(user.tenant, patch.area)
      if (!target) throw new NotFoundException(errorBody(ErrorCode.AREA_NOT_FOUND, `Area not found: ${patch.area}`))
      if (!this.permissionService.canWriteTo(user, target.key)) {
        throw new ForbiddenException(`Write access is required in target area "${target.key}" to move a note into it`)
      }
      updateData.area = target.key
    }

    const updated = await this.noteRepository.update(user.tenant, id, updateData)
    if (!updated) throw new NotFoundException()

    await this.noteVersionRepository.append({
      note_id: updated._id,
      tenant: user.tenant,
      version: updated.version,
      title: updated.title,
      body: updated.body,
      sensitivity: updated.sensitivity,
      visible_to: updated.visible_to,
      shared_with: updated.shared_with ?? [],
      edited_by: new Types.ObjectId(user.id),
    })

    // A move can tighten visibility; the images it embeds must follow.
    if (movesArea || Object.keys(access).length > 0) {
      await this.assetService.syncNoteUsage(
        updated,
        this.parserService.parse(updated.body ?? '').assets.map((asset) => asset.id),
      )
    }

    return updated
  }

  async getMyContext(user: UserProfile): Promise<{
    email: string
    role: string
    tenant: string
    areas: {
      key: string
      name: string
      description?: string
      default_sensitivity?: string
      can_read: boolean
      can_write: boolean
      can_manage: boolean
    }[]
    writable_areas: string[]
    note_counts: Record<string, number>
  }> {
    const allAreas = await this.areaRepository.findAllByTenant(user.tenant)

    const accessibleAreas = isTenantAdmin(user) ? allAreas : allAreas.filter((a) => readableAreas(user).includes(a.key))

    // Counted in Mongo: loading documents to count them capped every area at the page size.
    const counts = await this.noteRepository.countByArea(user.tenant, this.resolveReader(user))

    const note_counts: Record<string, number> = {}
    for (const area of accessibleAreas) {
      note_counts[area.key] = counts[area.key] ?? 0
    }

    // Access levels mirror PermissionService.accessTo: read < write < manage.
    const areas = accessibleAreas.map((a) => {
      const access = this.permissionService.accessTo(user, a.key)
      return {
        key: a.key,
        name: a.name,
        description: a.description,
        default_sensitivity: a.default_sensitivity,
        can_read: access !== 'none',
        can_write: access === AreaAccess.WRITE || access === AreaAccess.MANAGE,
        can_manage: access === AreaAccess.MANAGE,
      }
    })

    return {
      email: user.email,
      role: user.role,
      tenant: user.tenant,
      areas,
      writable_areas: areas.filter((a) => a.can_write).map((a) => a.key),
      note_counts,
    }
  }

  /**
   * Archives a note and leaves every inbound [[wikilink]] in place as a pending one, so the
   * graph rebuilds itself if the note is recreated under the same name. The source texts are
   * never rewritten — only the derived edges change.
   *
   * A main note archives like any other. Its children keep pointing at its slug, exactly as
   * inbound links keep pointing at its name: recreating the main restores the whole branch.
   * The count of children left hanging is reported so the caller can re-file them instead of
   * discovering the gap later through kb_lint.
   */
  async delete(
    id: string,
    baseVersion: number,
    user: UserProfile,
  ): Promise<{
    archived: true
    pending_connections: number
    updated_notes: number
    detached_children: number
  }> {
    const note = await this.noteRepository.findById(user.tenant, id)
    if (!note) throw new NotFoundException()
    if (!this.permissionService.canDelete(user, note)) {
      throw new ForbiddenException(
        note.sensitivity === Sensitivity.CONFIDENTIAL
          ? 'Only the owner or a tenant admin can delete a confidential note'
          : 'Manage access is required to delete notes',
      )
    }
    if (isSystemKind(note.kind)) throw new ForbiddenException('System notes cannot be deleted')
    if (note.version !== baseVersion) throw new ConflictException('Version conflict')

    const detachedChildren =
      note.kind === NoteKind.MAIN ? await this.noteRepository.countChildren(user.tenant, note.slug) : 0

    const backlinks = (await this.noteRepository.findBacklinks(user.tenant, id)).filter(
      (source) => source._id.toString() !== id,
    )
    const unauthorized = backlinks.find((source) => !this.permissionService.canEdit(user, source))
    if (unauthorized) {
      throw new ForbiddenException(
        `Cannot leave a reference pending in area "${unauthorized.area}" without write access`,
      )
    }

    const { sourceIds, connections } = await this.noteRepository.unresolveOutlinks(user.tenant, id)

    await this.noteRepository.softDelete(user.tenant, id)
    this.nameIndexService.removeNote(user.tenant, id, note.slug, note.aliases ?? [])
    this.nameIndexService.detachEdgesTo(sourceIds, id)
    await this.assetService.detachNote(user.tenant, note._id)

    return {
      archived: true,
      pending_connections: connections,
      updated_notes: sourceIds.length,
      detached_children: detachedChildren,
    }
  }
}
