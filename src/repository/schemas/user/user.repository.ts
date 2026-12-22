import { Injectable } from '@nestjs/common'
import { InjectModel } from '@nestjs/mongoose'
import { Model } from 'mongoose'
import { User, UserDocument } from './user.schema'
import { AreaAccess, UserRole, UserStatus } from '@/commons/enums'
import { Types } from 'mongoose'

@Injectable()
export class UserRepository {
  constructor(
    @InjectModel(User.name)
    private readonly model: Model<UserDocument>,
  ) {}

  async create(data: Partial<User>): Promise<UserDocument> {
    return this.model.create(data)
  }

  async findByEmail(tenant: string, email: string): Promise<UserDocument | null> {
    return this.model.findOne({ tenant, email: email.toLowerCase(), status: UserStatus.ACTIVE }).exec()
  }

  async findByEmailAnyStatus(tenant: string, email: string): Promise<UserDocument | null> {
    return this.model.findOne({ tenant, email: email.toLowerCase() }).exec()
  }

  /** Lookup by email alone — used at SSE connection time when tenant is not yet known */
  async findByEmailGlobal(email: string): Promise<UserDocument | null> {
    return this.model.findOne({ email: email.toLowerCase(), status: UserStatus.ACTIVE }).exec()
  }

  /** Any status, any tenant — the global-uniqueness check for an email. */
  async existsByEmail(email: string): Promise<boolean> {
    return (await this.model.exists({ email: email.toLowerCase() })) !== null
  }

  async findAllByTenant(tenant: string): Promise<UserDocument[]> {
    return this.model.find({ tenant, status: { $in: [UserStatus.ACTIVE, UserStatus.INVITED] } }).exec()
  }

  async findById(tenant: string, id: string): Promise<UserDocument | null> {
    return this.model.findOne({ tenant, _id: new Types.ObjectId(id) }).exec()
  }

  /** Any status: authorship must still resolve to a name after a user is deactivated. */
  async findByIds(tenant: string, ids: string[]): Promise<UserDocument[]> {
    const objectIds = ids.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id))
    if (objectIds.length === 0) return []
    return this.model
      .find({ tenant, _id: { $in: objectIds } })
      .select('name email status')
      .exec()
  }

  /** Active members matching a name or email fragment — the directory behind the share picker. */
  async searchActive(tenant: string, query: string, limit = 20): Promise<UserDocument[]> {
    const filter: Record<string, unknown> = { tenant, status: UserStatus.ACTIVE }
    const term = query.trim()
    if (term) {
      const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      filter.$or = [{ name: pattern }, { email: pattern }]
    }
    return this.model.find(filter).select('name email').sort({ name: 1, email: 1 }).limit(limit).exec()
  }

  /**
   * Who can approve access to a note of `area`: its managers (when the note is not confidential)
   * and, as a fallback, the tenant admins. Active users only — an email to nobody is a lost request.
   */
  async findAreaManagers(tenant: string, area: string): Promise<UserDocument[]> {
    return this.model
      .find({ tenant, status: UserStatus.ACTIVE, memberships: { $elemMatch: { area, access: AreaAccess.MANAGE } } })
      .select('name email')
      .exec()
  }

  async findTenantAdmins(tenant: string): Promise<UserDocument[]> {
    return this.model
      .find({ tenant, status: UserStatus.ACTIVE, role: { $in: [UserRole.ADMIN, UserRole.SUPERADMIN] } })
      .select('name email')
      .exec()
  }

  async updateById(tenant: string, id: string, data: Partial<User>): Promise<UserDocument | null> {
    return this.model.findOneAndUpdate({ tenant, _id: new Types.ObjectId(id) }, { $set: data }, { new: true }).exec()
  }

  async update(tenant: string, email: string, data: Partial<User>): Promise<UserDocument | null> {
    return this.model.findOneAndUpdate({ tenant, email }, { $set: data }, { new: true }).exec()
  }

  /** Returns user including password_hash — only for authentication */
  async findByEmailWithPassword(email: string): Promise<UserDocument | null> {
    return this.model.findOne({ email: email.toLowerCase(), status: UserStatus.ACTIVE }).select('+password_hash').exec()
  }

  async findByIdGlobal(id: string): Promise<UserDocument | null> {
    if (!Types.ObjectId.isValid(id)) return null
    return this.model.findById(id).exec()
  }

  async updateByIdGlobal(id: string, data: Partial<User>): Promise<UserDocument | null> {
    return this.model.findByIdAndUpdate(id, { $set: data }, { new: true }).exec()
  }

  async setPasswordHash(tenant: string, email: string, password_hash: string): Promise<void> {
    await this.model.updateOne({ tenant, email: email.toLowerCase() }, { $set: { password_hash } })
  }
}
