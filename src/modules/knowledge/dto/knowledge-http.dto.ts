import { z } from 'zod'
import { createZodDto } from 'nestjs-zod'
import { LinkDirection, Sensitivity, ShareAccess, WRITABLE_NOTE_KINDS } from '@/commons/enums'

/** One individual grant: `user` is a user id or an email of the same organization. */
const shareSchema = z.object({
  user: z.string().min(1).max(320),
  access: z.nativeEnum(ShareAccess),
})

export class ListNotesQueryDto extends createZodDto(
  z.object({
    area: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(20_000).default(5_000),
    include: z
      .string()
      .optional()
      .transform((value) => (value ?? '').split(',').map((part) => part.trim())),
  }),
) {}

export class SearchNotesQueryDto extends createZodDto(
  z.object({
    q: z.string().min(1).max(200),
    area: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
) {}

export class LinkQueryDto extends createZodDto(
  z.object({
    dir: z.nativeEnum(LinkDirection).default(LinkDirection.BOTH),
  }),
) {}

export class CreateNoteHttpDto extends createZodDto(
  z.object({
    area: z.string().min(1).max(40),
    title: z.string().min(1).max(200),
    body: z.string().max(2_000_000),
    kind: z.enum(WRITABLE_NOTE_KINDS).optional(),
    parent: z.string().max(200).nullable().optional(),
    sensitivity: z.nativeEnum(Sensitivity).optional(),
    visible_to: z.array(z.string()).optional(),
    shared_with: z.array(shareSchema).max(100).optional(),
  }),
) {}

export class UpdateNoteHttpDto extends createZodDto(
  z.object({
    base_version: z.number().int().positive(),
    title: z.string().min(1).max(200).optional(),
    body: z.string().max(2_000_000).optional(),
    kind: z.enum(WRITABLE_NOTE_KINDS).optional(),
    parent: z.string().max(200).nullable().optional(),
    sensitivity: z.nativeEnum(Sensitivity).optional(),
    visible_to: z.array(z.string()).optional(),
    shared_with: z.array(shareSchema).max(100).optional(),
  }),
) {}

export class DeleteNoteQueryDto extends createZodDto(
  z.object({
    base_version: z.coerce.number().int().positive(),
  }),
) {}

/** Multipart body: every field arrives as a string, hence the coercion on visible_to. */
export class UploadAssetDto extends createZodDto(
  z.object({
    area: z.string().min(1).max(40),
    sensitivity: z.nativeEnum(Sensitivity).optional(),
    visible_to: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .transform((value) => {
        if (value === undefined) return undefined
        const list = Array.isArray(value) ? value : value.split(',')
        return list.map((area) => area.trim()).filter(Boolean)
      }),
  }),
) {}

export class PeopleQueryDto extends createZodDto(
  z.object({
    q: z.string().max(100).default(''),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
) {}

export class RequestAccessDto extends createZodDto(
  z.object({
    access: z.nativeEnum(ShareAccess).default(ShareAccess.READ),
    message: z.string().max(500).optional(),
  }),
) {}

export class DecideAccessRequestDto extends createZodDto(
  z.object({
    approve: z.boolean(),
    /** Grant a different level than requested (e.g. read when edit was asked). */
    access: z.nativeEnum(ShareAccess).optional(),
  }),
) {}

export class ListAssetsQueryDto extends createZodDto(
  z.object({
    area: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
  }),
) {}
