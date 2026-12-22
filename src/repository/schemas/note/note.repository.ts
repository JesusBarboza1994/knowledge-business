import { Injectable } from '@nestjs/common'
import { InjectModel } from '@nestjs/mongoose'
import { FilterQuery, Model, Types } from 'mongoose'
import { Note, NoteDocument, Outlink } from './note.schema'
import { ContentStatus, NoteKind, Sensitivity } from '@/commons/enums'

/**
 * Who is reading, as the scope filter needs it. `all` is for tenant admins: they read every note
 * of the tenant, confidential ones included, so the filter drops the visibility clause entirely.
 */
export interface NoteReader {
  areas: string[]
  userId: string
  all?: boolean
}

export interface NoteSearchFilter {
  tenant: string
  reader: NoteReader
  query: string
  area?: string
  limit?: number
}

export interface ListDetailedOptions {
  area?: string
  limit?: number
  includeBody?: boolean
}

export interface ListOptions {
  area?: string
  limit?: number
  kind?: string
  /** Slug of a MAIN note: returns only the notes hanging from it. */
  parent?: string
  /** Only notes with no `parent` — the ones kb_lint reports as unattached. */
  orphans?: boolean
}

/** Projection covering everything the permission checks and link metadata need — never the body. */
export const NOTE_REFERENCE_FIELDS = 'tenant area slug title sensitivity visible_to created_by shared_with'

/** Note fields the workspace map needs: identity, permissions and connections, without any content. */
const NOTE_MAP_FIELDS =
  'tenant area slug title kind parent aliases sensitivity visible_to created_by shared_with version updated_at updated_by outlinks unresolved'

@Injectable()
export class NoteRepository {
  constructor(
    @InjectModel(Note.name)
    private readonly model: Model<NoteDocument>,
  ) {}

  /**
   * Notes the user may read, by area membership, by sensitivity or by an individual grant
   * (design doc §3.1). Single source of truth for search, list and listDetailed, and the query
   * twin of PermissionService.canViewScope — the two must change together.
   */
  private scopeFilter(tenant: string, reader: NoteReader, area?: string): FilterQuery<Note> {
    const filter: FilterQuery<Note> = { tenant, status: ContentStatus.ACTIVE }
    if (!reader.all) {
      const userId = Types.ObjectId.isValid(reader.userId) ? new Types.ObjectId(reader.userId) : null
      filter.$or = [
        // Area membership opens everything in the area except confidential notes.
        { area: { $in: reader.areas }, sensitivity: { $ne: Sensitivity.CONFIDENTIAL } },
        { sensitivity: Sensitivity.PUBLIC_ORG },
        { sensitivity: Sensitivity.INTERNAL_AREA, visible_to: { $in: reader.areas } },
        ...(userId
          ? [{ sensitivity: Sensitivity.CONFIDENTIAL, created_by: userId }, { 'shared_with.user': userId }]
          : []),
      ]
    }
    if (area) filter.area = area
    return filter
  }

  async create(data: Partial<Note>): Promise<NoteDocument> {
    return this.model.create(data)
  }

  async createMany(data: Array<Partial<Note> & { _id: Types.ObjectId }>): Promise<NoteDocument[]> {
    const notes = await this.model.insertMany(data, { ordered: true })
    return notes as NoteDocument[]
  }

  async deleteByIds(tenant: string, ids: Types.ObjectId[]): Promise<void> {
    await this.model.deleteMany({ tenant, _id: { $in: ids } }).exec()
  }

  async findBySlug(tenant: string, slug: string): Promise<NoteDocument | null> {
    return this.model.findOne({ tenant, slug, status: ContentStatus.ACTIVE }).exec()
  }

  async findById(tenant: string, id: string): Promise<NoteDocument | null> {
    return this.model.findOne({ tenant, _id: new Types.ObjectId(id), status: ContentStatus.ACTIVE }).exec()
  }

  /** `fields` defaults to the whole document; pass NOTE_REFERENCE_FIELDS when only permissions/metadata matter. */
  async findByIds(tenant: string, ids: string[], fields?: string): Promise<NoteDocument[]> {
    const query = this.model.find({
      tenant,
      _id: { $in: ids.map((id) => new Types.ObjectId(id)) },
      status: ContentStatus.ACTIVE,
    })
    return (fields ? query.select(fields) : query).exec()
  }

  async findByAreaKind(tenant: string, area: string, kind: string): Promise<NoteDocument | null> {
    return this.model.findOne({ tenant, area, kind, status: ContentStatus.ACTIVE }).exec()
  }

  async findAllActive(): Promise<NoteDocument[]> {
    return this.model
      .find({ status: ContentStatus.ACTIVE })
      .select('tenant area slug aliases sensitivity visible_to outlinks version')
      .exec()
  }

  async findBySlugOrAlias(tenant: string, ref: string): Promise<NoteDocument | null> {
    return this.model.findOne({ tenant, status: ContentStatus.ACTIVE, $or: [{ slug: ref }, { aliases: ref }] }).exec()
  }

  async findAnyBySlugOrAlias(tenant: string, ref: string): Promise<NoteDocument | null> {
    return this.model.findOne({ tenant, $or: [{ slug: ref }, { aliases: ref }] }).exec()
  }

  /** Full-text search with permission pre-filter (design doc §3.1) */
  async search(filter: NoteSearchFilter): Promise<NoteDocument[]> {
    const { tenant, reader, query, area, limit = 10 } = filter

    return this.model
      .find({ ...this.scopeFilter(tenant, reader, area), $text: { $search: query } }, { score: { $meta: 'textScore' } })
      .sort({ score: { $meta: 'textScore' } })
      .limit(limit)
      .select('tenant area slug title sensitivity created_by shared_with headings')
      .exec()
  }

  /** List notes metadata with permission pre-filter */
  async list(tenant: string, reader: NoteReader, options: ListOptions = {}): Promise<NoteDocument[]> {
    const { area, limit = 50, kind, parent, orphans } = options
    const filter = this.scopeFilter(tenant, reader, area)
    if (kind) filter.kind = kind
    if (parent) filter.parent = parent
    // Notes predating the `parent` field have no key at all, hence the $in rather than a null match.
    if (orphans) filter.parent = { $in: [null, ''] }
    return this.model
      .find(filter)
      .limit(limit)
      .select('tenant area slug title kind parent sensitivity visible_to created_by shared_with version updated_at')
      .exec()
  }

  /**
   * The area's main branches: the MAIN notes that hang from nothing, which is exactly what the
   * area index lists. Sub-branches (a MAIN with a parent) are reached from their own parent.
   */
  async findRootMains(tenant: string, area: string): Promise<NoteDocument[]> {
    return this.model
      .find({
        tenant,
        area,
        kind: NoteKind.MAIN,
        status: ContentStatus.ACTIVE,
        parent: { $in: [null, ''] },
      })
      .select('tenant area slug title kind parent sensitivity visible_to created_by shared_with')
      .sort({ title: 1 })
      .exec()
  }

  /**
   * Workspace map for the authenticated HTTP client. Bodies are excluded unless explicitly
   * requested: without them the payload stays roughly two orders of magnitude smaller and the
   * service can skip per-note link redaction entirely. Redaction is applied in the service.
   */
  async listDetailed(tenant: string, reader: NoteReader, options: ListDetailedOptions = {}): Promise<NoteDocument[]> {
    const { area, limit = 200, includeBody = false } = options
    return this.model
      .find(this.scopeFilter(tenant, reader, area))
      .sort({ updated_at: -1 })
      .limit(limit)
      .select(includeBody ? `${NOTE_MAP_FIELDS} body` : NOTE_MAP_FIELDS)
      .exec()
  }

  /** Total readable notes, used to tell the client when a listing was cut short. */
  async countInScope(tenant: string, reader: NoteReader, area?: string): Promise<number> {
    return this.model.countDocuments(this.scopeFilter(tenant, reader, area)).exec()
  }

  /** Notes per area without loading a single document. */
  async countByArea(tenant: string, reader: NoteReader): Promise<Record<string, number>> {
    const rows = await this.model
      .aggregate<{
        _id: string
        count: number
      }>([{ $match: this.scopeFilter(tenant, reader) }, { $group: { _id: '$area', count: { $sum: 1 } } }])
      .exec()
    return Object.fromEntries(rows.map((row) => [row._id, row.count]))
  }

  /** How many live notes hang from a main note — guards demoting a branch that still carries children. */
  async countChildren(tenant: string, parentSlug: string): Promise<number> {
    return this.model.countDocuments({ tenant, parent: parentSlug, status: ContentStatus.ACTIVE }).exec()
  }

  async update(tenant: string, id: string, data: Partial<Note>): Promise<NoteDocument | null> {
    return this.model.findOneAndUpdate({ tenant, _id: new Types.ObjectId(id) }, { $set: data }, { new: true }).exec()
  }

  async softDelete(tenant: string, id: string): Promise<NoteDocument | null> {
    return this.model
      .findOneAndUpdate(
        { tenant, _id: new Types.ObjectId(id) },
        { $set: { status: ContentStatus.ARCHIVED } },
        { new: true },
      )
      .exec()
  }

  async findBacklinks(tenant: string, targetId: string): Promise<NoteDocument[]> {
    return this.model
      .find({
        tenant,
        status: ContentStatus.ACTIVE,
        'outlinks.target_id': new Types.ObjectId(targetId),
      })
      .exec()
  }

  /** Resolve dangling links pointing to a slug (used on note creation) */
  async findDanglings(tenant: string, slug: string): Promise<NoteDocument[]> {
    return this.model.find({ tenant, status: ContentStatus.ACTIVE, 'unresolved.name': slug }).exec()
  }

  /** Move a dangling entry to outlinks after the target note is created */
  async resolveDangling(noteId: string, slug: string, outlink: Outlink): Promise<void> {
    await this.model.updateOne(
      { _id: new Types.ObjectId(noteId) },
      {
        $pull: { unresolved: { name: slug } },
        $push: { outlinks: outlink },
      },
    )
  }

  /**
   * Turns every resolved link pointing at a note back into a dangling one, keeping the
   * `[[wikilink]]` in the source text. Recreating the note re-resolves them through
   * findDanglings, so archiving is reversible.
   */
  async unresolveOutlinks(tenant: string, targetId: string): Promise<{ sourceIds: string[]; connections: number }> {
    const objectId = new Types.ObjectId(targetId)
    const sources = await this.model
      .find({
        tenant,
        status: ContentStatus.ACTIVE,
        _id: { $ne: objectId },
        'outlinks.target_id': objectId,
      })
      .select('outlinks')
      .exec()

    const sourceIds: string[] = []
    let connections = 0

    for (const source of sources) {
      const inbound = source.outlinks.filter((outlink) => outlink.target_id.equals(objectId))
      if (inbound.length === 0) continue

      const byName = new Map(inbound.map((outlink) => [outlink.target_slug, outlink.source_block]))
      await this.model.updateOne(
        { _id: source._id },
        {
          $pull: { outlinks: { target_id: objectId } },
          $push: {
            unresolved: { $each: [...byName].map(([name, source_block]) => ({ name, source_block })) },
          },
        },
      )
      sourceIds.push(source._id.toString())
      connections += inbound.length
    }

    return { sourceIds, connections }
  }
}
