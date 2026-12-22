import { Injectable } from '@nestjs/common'
import { Types } from 'mongoose'
import { UserProfile, isTenantAdmin, readableAreas } from '@/tools/user-profile.type'
import { AreaAccess, Sensitivity, ShareAccess } from '@/commons/enums'

type Id = Types.ObjectId | string

/** The fields any read check needs — a note, an asset, or anything else scoped the same way. */
export interface VisibilityScope {
  tenant: string
  area: string
  sensitivity: string
  visible_to?: string[]
  /** Owner: the one member-level user a confidential scope always admits. */
  created_by?: Id | null
  /** Users admitted individually, whatever the sensitivity says. */
  shared_with?: { user: Id; access: string }[]
  /** Asset-side equivalent of `shared_with` + `created_by`: individual readers. */
  viewers?: Id[]
}

/** What a note exposes to the permission checks. Plain objects work as well as documents. */
export type NoteScope = VisibilityScope

function sameId(a: Id | null | undefined, b: string): boolean {
  return a !== undefined && a !== null && a.toString() === b
}

@Injectable()
export class PermissionService {
  /** Effective access level for a user in a given area. Tenant admins manage everything in their tenant. */
  accessTo(user: UserProfile, area: string): AreaAccess | 'none' {
    if (isTenantAdmin(user)) return AreaAccess.MANAGE
    return user.memberships.find((m) => m.area === area)?.access ?? 'none'
  }

  isOwner(user: UserProfile, scope: Pick<VisibilityScope, 'created_by'>): boolean {
    return sameId(scope.created_by, user.id)
  }

  /** The user's individual grant on a note, if any. */
  shareOf(user: UserProfile, scope: Pick<VisibilityScope, 'shared_with'>): string | undefined {
    return scope.shared_with?.find((share) => sameId(share.user, user.id))?.access
  }

  canView(user: UserProfile, note: NoteScope): boolean {
    return this.canViewScope(user, note)
  }

  /**
   * Read rule for anything scoped by area + sensitivity. Notes and assets share it so an image
   * can never be more reachable than the note it illustrates.
   *
   * Must stay in step with NoteRepository.scopeFilter, which is the same rule written as a query.
   */
  canViewScope(user: UserProfile, scope: VisibilityScope): boolean {
    if (scope.tenant !== user.tenant) return false
    if (isTenantAdmin(user)) return true
    // Individual grants open the scope whatever its sensitivity.
    if (this.shareOf(user, scope)) return true
    if ((scope.viewers ?? []).some((viewer) => sameId(viewer, user.id))) return true
    // Confidential: area membership grants nothing — only the owner gets in.
    if (scope.sensitivity === Sensitivity.CONFIDENTIAL) return this.isOwner(user, scope)
    if (this.accessTo(user, scope.area) !== 'none') return true
    // Non-members can still see content shared beyond their areas, by sensitivity:
    if (scope.sensitivity === Sensitivity.PUBLIC_ORG) return true
    if (scope.sensitivity === Sensitivity.INTERNAL_AREA)
      return (scope.visible_to ?? []).some((a) => readableAreas(user).includes(a))
    return false
  }

  /**
   * An asset can be embedded from more than one area, so any of them granting access is enough.
   * Still one indexed read, not a fan-out over the notes themselves.
   */
  canViewAsset(
    user: UserProfile,
    asset: { tenant: string; areas: string[]; sensitivity: string; visible_to?: string[]; viewers?: Id[] },
  ) {
    return asset.areas.some((area) => this.canViewScope(user, { ...asset, area }))
  }

  /** Whether the user may add content to an area — the bar for uploading an asset into it. */
  canWriteTo(user: UserProfile, area: string): boolean {
    const access = this.accessTo(user, area)
    return access === AreaAccess.WRITE || access === AreaAccess.MANAGE
  }

  /**
   * Body/title edits. A write grant in `shared_with` works on any note; on a confidential note it
   * is the only way in besides the owner, since area access no longer counts.
   */
  canEdit(user: UserProfile, note: NoteScope): boolean {
    if (note.tenant !== user.tenant) return false
    if (isTenantAdmin(user)) return true
    if (this.shareOf(user, note) === ShareAccess.WRITE) return true
    if (note.sensitivity === Sensitivity.CONFIDENTIAL) return this.isOwner(user, note)
    return this.canWriteTo(user, note.area)
  }

  /**
   * Who decides *who else* can reach a note: change its sensitivity to or from confidential, edit
   * `shared_with`, move or delete a confidential note. The owner and tenant admins always; on a
   * non-confidential note the area's managers too, as they already govern the area's content.
   * A write grant is deliberately not enough — a collaborator must not be able to lock the owner out.
   */
  canAdminister(user: UserProfile, note: NoteScope): boolean {
    if (note.tenant !== user.tenant) return false
    if (isTenantAdmin(user) || this.isOwner(user, note)) return true
    if (note.sensitivity === Sensitivity.CONFIDENTIAL) return false
    return this.accessTo(user, note.area) === AreaAccess.MANAGE
  }

  /** Archiving: area managers for regular notes; owner or tenant admin for confidential ones. */
  canDelete(user: UserProfile, note: NoteScope): boolean {
    if (note.sensitivity === Sensitivity.CONFIDENTIAL) return this.canAdminister(user, note)
    return note.tenant === user.tenant && this.canManage(user, note.area)
  }

  /** Whether the user can grant/revoke other users' access to an area. */
  canManage(user: UserProfile, area: string): boolean {
    return this.accessTo(user, area) === AreaAccess.MANAGE
  }
}
