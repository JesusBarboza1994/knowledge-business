import { describe, expect, it } from 'vitest'
import { Types } from 'mongoose'
import { AreaAccess, Sensitivity, ShareAccess, UserRole } from '@/commons/enums'
import { UserProfile } from '@/tools/user-profile.type'
import { NoteScope, PermissionService } from './permission.service'

const permissions = new PermissionService()

function member(area: string | null, access: AreaAccess = AreaAccess.WRITE, role = UserRole.MEMBER): UserProfile {
  return {
    id: new Types.ObjectId().toString(),
    email: `${Math.random()}@mente2.com`,
    tenant: 'mente2',
    role,
    memberships: area ? [{ area, access }] : [],
  }
}

function scope(overrides: Partial<NoteScope> = {}): NoteScope {
  return { tenant: 'mente2', area: 'develop', sensitivity: Sensitivity.INTERNAL_AREA, visible_to: [], ...overrides }
}

describe('PermissionService — acceso por área (por defecto)', () => {
  it('los miembros del área leen y, con escritura, editan', () => {
    const reader = member('develop', AreaAccess.READ)
    const writer = member('develop', AreaAccess.WRITE)
    const note = scope()

    expect(permissions.canView(reader, note)).toBe(true)
    expect(permissions.canEdit(reader, note)).toBe(false)
    expect(permissions.canEdit(writer, note)).toBe(true)
  })

  it('los managers del área administran una nota no confidencial ajena', () => {
    const manager = member('develop', AreaAccess.MANAGE)
    expect(permissions.canAdminister(manager, scope({ created_by: new Types.ObjectId() }))).toBe(true)
  })
})

describe('PermissionService — notas confidenciales', () => {
  const owner = member('develop', AreaAccess.READ)
  const shareReader = member(null)
  const shareWriter = member(null)
  const note = scope({
    sensitivity: Sensitivity.CONFIDENTIAL,
    created_by: new Types.ObjectId(owner.id),
    shared_with: [
      { user: new Types.ObjectId(shareReader.id), access: ShareAccess.READ },
      { user: new Types.ObjectId(shareWriter.id), access: ShareAccess.WRITE },
    ],
  })

  it('el creador ve, edita y administra aunque su membresía sea de solo lectura', () => {
    expect(permissions.canView(owner, note)).toBe(true)
    expect(permissions.canEdit(owner, note)).toBe(true)
    expect(permissions.canAdminister(owner, note)).toBe(true)
    expect(permissions.canDelete(owner, note)).toBe(true)
  })

  it('la membresía del área no da acceso, ni siquiera con manage', () => {
    const manager = member('develop', AreaAccess.MANAGE)
    expect(permissions.canView(manager, note)).toBe(false)
    expect(permissions.canEdit(manager, note)).toBe(false)
    expect(permissions.canAdminister(manager, note)).toBe(false)
    expect(permissions.canDelete(manager, note)).toBe(false)
  })

  it('un usuario compartido con lectura solo puede leer', () => {
    expect(permissions.canView(shareReader, note)).toBe(true)
    expect(permissions.canEdit(shareReader, note)).toBe(false)
    expect(permissions.canAdminister(shareReader, note)).toBe(false)
  })

  it('un usuario compartido con escritura edita pero no decide quién accede', () => {
    expect(permissions.canEdit(shareWriter, note)).toBe(true)
    expect(permissions.canAdminister(shareWriter, note)).toBe(false)
    expect(permissions.canDelete(shareWriter, note)).toBe(false)
  })

  it('el admin del tenant la ve y la administra', () => {
    const admin = member(null, AreaAccess.READ, UserRole.ADMIN)
    expect(permissions.canView(admin, note)).toBe(true)
    expect(permissions.canAdminister(admin, note)).toBe(true)
  })

  it('nunca cruza de organización', () => {
    expect(permissions.canView({ ...owner, tenant: 'otra' }, note)).toBe(false)
  })
})

describe('PermissionService — compartir fuera del área', () => {
  it('shared_with abre una nota interna a alguien sin membresía en el área', () => {
    const outsider = member('finance')
    const note = scope({ shared_with: [{ user: outsider.id, access: ShareAccess.READ }] })
    expect(permissions.canView(outsider, note)).toBe(true)
    expect(permissions.canEdit(outsider, note)).toBe(false)
  })

  it('un asset confidencial solo lo ven sus viewers', () => {
    const viewer = member('develop')
    const other = member('develop')
    const asset = {
      tenant: 'mente2',
      areas: ['develop'],
      sensitivity: Sensitivity.CONFIDENTIAL,
      viewers: [new Types.ObjectId(viewer.id)],
    }
    expect(permissions.canViewAsset(viewer, asset)).toBe(true)
    expect(permissions.canViewAsset(other, asset)).toBe(false)
  })
})
