import { Injectable } from '@nestjs/common'
import { InjectModel } from '@nestjs/mongoose'
import { Model, Types } from 'mongoose'
import { AccessRequest, AccessRequestDocument } from './access-request.schema'
import { AccessRequestStatus } from '@/commons/enums'

@Injectable()
export class AccessRequestRepository {
  constructor(
    @InjectModel(AccessRequest.name)
    private readonly model: Model<AccessRequestDocument>,
  ) {}

  async findPending(tenant: string, noteId: Types.ObjectId, requester: Types.ObjectId) {
    return this.model.findOne({ tenant, note_id: noteId, requester, status: AccessRequestStatus.PENDING }).exec()
  }

  async create(data: Partial<AccessRequest>): Promise<AccessRequestDocument> {
    return this.model.create(data)
  }

  async updatePending(id: Types.ObjectId, data: Partial<AccessRequest>): Promise<AccessRequestDocument | null> {
    return this.model
      .findOneAndUpdate({ _id: id, status: AccessRequestStatus.PENDING }, { $set: data }, { new: true })
      .exec()
  }

  async listPending(tenant: string, noteId: Types.ObjectId): Promise<AccessRequestDocument[]> {
    return this.model
      .find({ tenant, note_id: noteId, status: AccessRequestStatus.PENDING })
      .sort({ created_at: 1 })
      .exec()
  }

  async findById(tenant: string, id: string): Promise<AccessRequestDocument | null> {
    if (!Types.ObjectId.isValid(id)) return null
    return this.model.findOne({ tenant, _id: new Types.ObjectId(id) }).exec()
  }

  /** Closes a pending request. Null when someone else already decided it. */
  async decide(
    id: Types.ObjectId,
    status: AccessRequestStatus,
    decidedBy: Types.ObjectId,
    access?: string,
  ): Promise<AccessRequestDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: AccessRequestStatus.PENDING },
        { $set: { status, decided_by: decidedBy, decided_at: new Date(), ...(access ? { access } : {}) } },
        { new: true },
      )
      .exec()
  }
}
