import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose'
import { HydratedDocument, Types } from 'mongoose'
import { AccessRequestStatus, ShareAccess } from '@/commons/enums'

export type AccessRequestDocument = HydratedDocument<AccessRequest>

/**
 * A user asking to be let into a note they reached by link but cannot open. Approving it adds the
 * requester to the note's `shared_with` through the normal update path, so the grant also lands in
 * the note's version history; the request itself keeps who decided and when.
 */
@Schema({ collection: 'access_requests', timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } })
export class AccessRequest {
  created_at?: Date
  updated_at?: Date

  @Prop({ required: true, trim: true, lowercase: true })
  tenant: string

  @Prop({ type: Types.ObjectId, required: true })
  note_id: Types.ObjectId

  @Prop({ type: Types.ObjectId, required: true })
  requester: Types.ObjectId

  @Prop({ required: true, enum: Object.values(ShareAccess) })
  access: string

  /** Optional context for the approver. Plain text, capped by the DTO. */
  @Prop({ trim: true })
  message?: string

  @Prop({ default: AccessRequestStatus.PENDING, enum: Object.values(AccessRequestStatus) })
  status: string

  @Prop({ type: Types.ObjectId })
  decided_by?: Types.ObjectId

  @Prop({ type: Date })
  decided_at?: Date
}

export const AccessRequestSchema = SchemaFactory.createForClass(AccessRequest)

/** One open request per user and note: asking again updates it instead of spamming the approvers. */
AccessRequestSchema.index(
  { note_id: 1, requester: 1 },
  {
    unique: true,
    partialFilterExpression: { status: AccessRequestStatus.PENDING },
    name: 'access_requests_one_pending',
  },
)
AccessRequestSchema.index({ tenant: 1, note_id: 1, status: 1 })
