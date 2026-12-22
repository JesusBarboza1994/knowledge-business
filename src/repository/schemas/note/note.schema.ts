import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose'
import { HydratedDocument, Types } from 'mongoose'
import { ContentStatus, NoteKind, Sensitivity } from '@/commons/enums'

export class Heading {
  id: string
  text: string
  level: number
}

export class Block {
  id: string
  text: string
}

export class Outlink {
  target_id: Types.ObjectId
  target_slug: string
  display: string
  source_heading: string
  source_block: string
  target_anchor: string | null
  count: number
}

export class Unresolved {
  name: string
  source_block: string
}

/** A per-user grant. Kept as a subdocument so one indexed path (`shared_with.user`) answers "shared with me". */
export class NoteShare {
  user: Types.ObjectId
  access: string
}

export type NoteDocument = HydratedDocument<Note>

@Schema({ collection: 'notes', timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } })
export class Note {
  created_at?: Date
  updated_at?: Date

  @Prop({ required: true, trim: true, lowercase: true })
  tenant: string

  @Prop({ required: true, trim: true, lowercase: true })
  area: string

  @Prop({ required: true, trim: true, lowercase: true })
  slug: string

  @Prop({ required: true, trim: true })
  title: string

  /** See NoteKind docs in commons/enums. Index slug: "{area}-index", log slug: "{area}-log". */
  @Prop({ default: NoteKind.NOTE, enum: Object.values(NoteKind) })
  kind: string

  /**
   * Slug of the MAIN note this one hangs from — the backbone the index navigates by.
   *
   * Stored as a slug, not an ObjectId, for the same reason links are name-based: the slug is
   * stable across renames and area moves, and it survives the parent being archived and
   * recreated. Null is a legitimate state (a top-level main, or a note not yet attached to a
   * branch); kb_lint reports the latter as an orphan rather than the server rejecting it.
   */
  @Prop({ type: String, default: null, trim: true, lowercase: true })
  parent: string | null

  @Prop({ type: [String], default: [] })
  aliases: string[]

  @Prop({ required: true })
  body: string

  @Prop({ default: Sensitivity.PUBLIC_ORG, enum: Object.values(Sensitivity) })
  sensitivity: string

  @Prop({ type: [String], default: [] })
  visible_to: string[]

  /**
   * Owner of the note. On a confidential note it is the only member-level user who can see,
   * edit and administer it. Missing on notes created before ownership existed (see the
   * backfill script); those can only be administered by tenant admins or area managers.
   */
  @Prop({ type: Types.ObjectId })
  created_by?: Types.ObjectId

  /** Users granted access individually, on top of whatever the sensitivity allows. */
  @Prop({
    type: [{ _id: false, user: { type: Types.ObjectId, required: true }, access: { type: String, required: true } }],
    default: [],
  })
  shared_with: NoteShare[]

  // Derived layer (regenerated on every create/update)
  @Prop({ type: [Object], default: [] })
  headings: Heading[]

  @Prop({ type: [Object], default: [] })
  blocks: Block[]

  @Prop({ type: [Object], default: [] })
  outlinks: Outlink[]

  @Prop({ type: [Object], default: [] })
  unresolved: Unresolved[]

  @Prop({ required: true, default: 1 })
  version: number

  @Prop({ type: Types.ObjectId })
  updated_by: Types.ObjectId

  @Prop({ default: ContentStatus.ACTIVE, enum: Object.values(ContentStatus) })
  status: string
}

export const NoteSchema = SchemaFactory.createForClass(Note)

/**
 * Uniqueness applies to live notes only: every lookup filters by ACTIVE, so an archived note
 * must not keep reserving its slug — otherwise recreating it fails with a raw duplicate-key
 * error and the pending links it left behind can never be restored.
 *
 * Named explicitly so it can be built alongside the old `tenant_1_slug_1` during migration:
 * both exist for a moment, then the old one is dropped, leaving no window without uniqueness.
 */
export const ACTIVE_SLUG_INDEX = 'notes_active_slug_unique'
NoteSchema.index(
  { tenant: 1, slug: 1 },
  { unique: true, partialFilterExpression: { status: ContentStatus.ACTIVE }, name: ACTIVE_SLUG_INDEX },
)
NoteSchema.index({ tenant: 1, status: 1, updated_at: -1 })
NoteSchema.index({ tenant: 1, aliases: 1 })
NoteSchema.index({ tenant: 1, area: 1, sensitivity: 1 })
NoteSchema.index({ tenant: 1, area: 1, kind: 1 })
NoteSchema.index({ tenant: 1, parent: 1 })
NoteSchema.index({ tenant: 1, 'shared_with.user': 1 })
NoteSchema.index({ tenant: 1, created_by: 1 })
NoteSchema.index({ tenant: 1, 'outlinks.target_id': 1 })
NoteSchema.index({ tenant: 1, 'unresolved.name': 1 })
NoteSchema.index(
  { title: 'text', body: 'text', 'headings.text': 'text' },
  { weights: { title: 10, 'headings.text': 5, body: 1 }, name: 'text_search' },
)
