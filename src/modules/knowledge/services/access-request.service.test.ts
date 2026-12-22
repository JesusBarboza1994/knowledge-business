import { describe, expect, it, vi } from 'vitest'
import { Types } from 'mongoose'
import { AccessRequestStatus, AreaAccess, Sensitivity, ShareAccess, UserRole } from '@/commons/enums'
import { NoteDocument } from '@/repository/schemas/note/note.schema'
import { UserProfile } from '@/tools/user-profile.type'
import { AccessRequestService, noteLinkPath } from './access-request.service'
import { PermissionService } from './permission.service'

function profile(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    id: new Types.ObjectId().toString(),
    email: 'luis@mrc.com',
    name: 'Luis',
    tenant: 'mrc',
    role: UserRole.MEMBER,
    memberships: [],
    ...overrides,
  }
}

const owner = profile({ email: 'duena@mrc.com', name: 'Dueña' })
const requester = profile()

function confidentialNote(overrides: Partial<NoteDocument> = {}): NoteDocument {
  return {
    _id: new Types.ObjectId(),
    tenant: 'mrc',
    area: 'ventas',
    slug: 'plan-2027',
    title: 'Plan 2027',
    sensitivity: Sensitivity.CONFIDENTIAL,
    visible_to: [],
    created_by: new Types.ObjectId(owner.id),
    shared_with: [],
    version: 3,
    ...overrides,
  } as unknown as NoteDocument
}

function build(note: NoteDocument, pending: Record<string, unknown> | null = null) {
  const accessRequestRepository = {
    findPending: vi.fn().mockResolvedValue(pending),
    updatePending: vi.fn(async (_id, data) => ({ ...pending, ...data })),
    create: vi.fn(async (data) => ({ _id: new Types.ObjectId(), created_at: new Date(), ...data })),
    listPending: vi.fn().mockResolvedValue([]),
    findById: vi.fn(),
    decide: vi.fn(async (id, status, decided_by, access) => ({ ...pending, _id: id, status, decided_by, access })),
  }
  const noteRepository = {
    findBySlugOrAlias: vi.fn().mockResolvedValue(note),
    findById: vi.fn().mockResolvedValue(note),
  }
  const ownerDoc = { _id: new Types.ObjectId(owner.id), email: owner.email, name: owner.name, status: 'active' }
  const requesterDoc = { _id: new Types.ObjectId(requester.id), email: requester.email, name: requester.name }
  const userRepository = {
    findByIds: vi.fn(async (_tenant: string, ids: string[]) =>
      [ownerDoc, requesterDoc].filter((u) => ids.includes(u._id.toString())),
    ),
    findAreaManagers: vi.fn().mockResolvedValue([]),
    findTenantAdmins: vi.fn().mockResolvedValue([]),
  }
  const knowledgeService = {
    update: vi.fn().mockResolvedValue(note),
    getRedacted: vi.fn().mockResolvedValue({ slug: note.slug }),
  }
  const mailService = { send: vi.fn().mockResolvedValue(undefined) }
  const service = new AccessRequestService(
    accessRequestRepository as never,
    noteRepository as never,
    userRepository as never,
    new PermissionService(),
    knowledgeService as never,
    mailService as never,
    { get: () => ({ frontendUrl: 'https://app.test' }) } as never,
  )
  return { service, accessRequestRepository, userRepository, knowledgeService, mailService }
}

describe('AccessRequestService', () => {
  it('crea la solicitud y avisa al dueño con el enlace a la nota', async () => {
    const note = confidentialNote()
    const { service, mailService } = build(note)

    const result = await service.request('plan-2027', ShareAccess.READ, 'Lo necesito para la reunión', requester)

    expect(result.status).toBe(AccessRequestStatus.PENDING)
    expect(mailService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ['duena@mrc.com'],
        replyTo: requester.email,
        text: expect.stringContaining(`https://app.test${noteLinkPath('plan-2027')}?solicitudes=1`),
      }),
    )
  })

  it('no le devuelve al solicitante nada sobre la nota', async () => {
    const { service } = build(confidentialNote())

    const result = await service.request('plan-2027', ShareAccess.READ, undefined, requester)

    expect(Object.keys(result).sort()).toEqual(['access', 'created_at', 'id', 'status'])
  })

  it('pedir de nuevo actualiza la solicitud abierta sin volver a enviar correos', async () => {
    const pending = { _id: new Types.ObjectId(), status: AccessRequestStatus.PENDING, access: ShareAccess.READ }
    const { service, mailService, accessRequestRepository } = build(confidentialNote(), pending)

    await service.request('plan-2027', ShareAccess.WRITE, undefined, requester)

    expect(accessRequestRepository.updatePending).toHaveBeenCalledWith(
      pending._id,
      expect.objectContaining({ access: ShareAccess.WRITE }),
    )
    expect(accessRequestRepository.create).not.toHaveBeenCalled()
    expect(mailService.send).not.toHaveBeenCalled()
  })

  it('rechaza la solicitud si ya se tiene ese acceso', async () => {
    const { service } = build(confidentialNote())
    await expect(service.request('plan-2027', ShareAccess.READ, undefined, owner)).rejects.toThrow(/already/)
  })

  it('en una nota no confidencial también avisa a los managers del área', async () => {
    const { service, userRepository, mailService } = build(confidentialNote({ sensitivity: Sensitivity.INTERNAL_AREA }))
    userRepository.findAreaManagers.mockResolvedValue([{ _id: new Types.ObjectId(), email: 'jefe@mrc.com' }])

    await service.request('plan-2027', ShareAccess.READ, undefined, requester)

    expect(mailService.send.mock.calls[0][0].to.sort()).toEqual(['duena@mrc.com', 'jefe@mrc.com'])
  })

  it('al aprobar agrega al solicitante a shared_with por la vía normal de update', async () => {
    const note = confidentialNote()
    const pending = {
      _id: new Types.ObjectId(),
      note_id: note._id,
      requester: new Types.ObjectId(requester.id),
      status: AccessRequestStatus.PENDING,
      access: ShareAccess.WRITE,
    }
    const { service, accessRequestRepository, knowledgeService, mailService } = build(note, pending)
    accessRequestRepository.findById.mockResolvedValue(pending)

    await service.decide(pending._id.toString(), true, ShareAccess.READ, owner)

    expect(knowledgeService.update).toHaveBeenCalledWith(
      note._id.toString(),
      { shared_with: [{ user: requester.id, access: ShareAccess.READ }] },
      3,
      owner,
    )
    expect(mailService.send).toHaveBeenCalledWith(expect.objectContaining({ to: requester.email }))
  })

  it('al rechazar no toca la nota y el correo no incluye el título', async () => {
    const note = confidentialNote()
    const pending = {
      _id: new Types.ObjectId(),
      note_id: note._id,
      requester: new Types.ObjectId(requester.id),
      status: AccessRequestStatus.PENDING,
      access: ShareAccess.READ,
    }
    const { service, accessRequestRepository, knowledgeService, mailService } = build(note, pending)
    accessRequestRepository.findById.mockResolvedValue(pending)

    await service.decide(pending._id.toString(), false, undefined, owner)

    expect(knowledgeService.update).not.toHaveBeenCalled()
    expect(JSON.stringify(mailService.send.mock.calls[0][0])).not.toContain('Plan 2027')
  })

  it('solo quien administra la nota puede ver o decidir solicitudes', async () => {
    const note = confidentialNote()
    const manager = profile({ memberships: [{ area: 'ventas', access: AreaAccess.MANAGE }] })
    const pending = { _id: new Types.ObjectId(), note_id: note._id, status: AccessRequestStatus.PENDING }
    const { service, accessRequestRepository } = build(note, pending)
    accessRequestRepository.findById.mockResolvedValue(pending)

    await expect(service.listPending('plan-2027', manager)).rejects.toThrow()
    await expect(service.decide(pending._id.toString(), true, undefined, manager)).rejects.toThrow()
  })
})
