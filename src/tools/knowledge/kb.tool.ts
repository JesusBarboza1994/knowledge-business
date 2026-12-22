import { Injectable } from '@nestjs/common'
import { McpTool, ToolDefinition } from '../tool.interface'
import { UserProfile } from '../user-profile.type'
import { BatchCreateNoteData, KnowledgeService, ShareInput } from '@/modules/knowledge/services/knowledge.service'
import { EditOperation } from '@/modules/knowledge/services/note-edit.util'
import { LinkDirection, NoteKind } from '@/commons/enums'
import { NoteDocument } from '@/repository/schemas/note/note.schema'
import { kbSearchSchema } from './schemas/kb-search.schema'
import { kbGetSchema } from './schemas/kb-get.schema'
import { kbLinksSchema } from './schemas/kb-links.schema'
import { kbListSchema } from './schemas/kb-list.schema'
import { kbCreateSchema } from './schemas/kb-create.schema'
import { kbUpdateSchema } from './schemas/kb-update.schema'
import { kbEditSchema } from './schemas/kb-edit.schema'
import { kbMoveSchema } from './schemas/kb-move.schema'
import { kbDeleteSchema } from './schemas/kb-delete.schema'
import { kbCreateBatchSchema } from './schemas/kb-create-batch.schema'
import { kbGetAssetSchema } from './schemas/kb-get-asset.schema'
import { AssetService } from '@/modules/knowledge/services/asset.service'
import { ToolImage } from '@/commons/decorators/tool-response.interceptor'

/**
 * Anthropic's image input cap. Anything larger is rejected with its metadata instead, so the model
 * gets a usable answer rather than a transport failure.
 */
const INLINE_ASSET_MAX_BYTES = 5 * 1024 * 1024

/** Compact confirmation for create/update — avoids echoing the full body back to the caller. */
function toSummary(note: NoteDocument) {
  return {
    id: note._id.toString(),
    slug: note.slug,
    area: note.area,
    kind: note.kind,
    parent: note.parent ?? null,
    title: note.title,
    version: note.version,
    sensitivity: note.sensitivity,
  }
}

@Injectable()
export class KbTool implements McpTool {
  constructor(
    private readonly knowledgeService: KnowledgeService,
    private readonly assetService: AssetService,
  ) {}

  definitions(user: UserProfile): ToolDefinition[] {
    return [
      {
        name: 'kb_home',
        description:
          "Navigation entry point — call FIRST in a session. Returns your accessible areas with access level (read/write/manage), the slug of each area's index (Map of Content) and activity log, and its main notes — the main branches everything else hangs from. Read the relevant index with kb_get, then drill into a main note and follow [[links]]. Prefer this over blind kb_search.",
        schema: {},
        handler: async () => this.knowledgeService.home(user),
      },
      {
        name: 'kb_search',
        description:
          'Full-text search over notes. Returns ranked candidates without full body. Use as a shortcut when the area index does not cover the topic — prefer navigating from kb_home → index → [[links]] first.',
        schema: kbSearchSchema,
        handler: async ({ query, limit }: { query: string; limit?: number }) =>
          this.knowledgeService.search(query, user, limit),
      },
      {
        name: 'kb_get',
        description:
          'Retrieve a note by slug or alias. Defaults to a compact preview to control token use; pass mode: "full" only when the complete body is needed. Use heading to fetch a single section. Links to notes you cannot read appear as 🔒 [restricted].',
        schema: kbGetSchema,
        handler: async ({
          ref,
          mode,
          heading,
          max_chars,
        }: {
          ref: string
          mode?: 'preview' | 'full'
          heading?: string
          max_chars?: number
        }) => this.knowledgeService.getRedacted(ref, user, { mode, heading, max_chars }),
      },
      {
        name: 'kb_links',
        description: 'Get outgoing and/or incoming [[links]] for a note. Only returns links the caller can see.',
        schema: kbLinksSchema,
        handler: async ({ ref, dir }: { ref: string; dir: LinkDirection }) =>
          this.knowledgeService.links(ref, dir, user),
      },
      {
        name: 'kb_list',
        description:
          'List notes metadata (no body). Filtered by caller permissions. Use kind: "main" to see an area\'s main branches, parent: "<main-slug>" to see what hangs from one, or orphans: true to find notes attached to no branch.',
        schema: kbListSchema,
        handler: async (filter: {
          limit?: number
          area?: string
          kind?: NoteKind
          parent?: string
          orphans?: boolean
        }) => this.knowledgeService.list(user, filter),
      },
      {
        name: 'kb_create',
        description:
          'Create a new note. Use [[Title]] in body for internal links. Set parent to the main note this one belongs under; set kind: "main" to open a new main branch of the area. Returns a compact confirmation (id, slug, version) — not the full note body.',
        schema: kbCreateSchema,
        handler: async (data: {
          area: string
          title: string
          body: string
          kind?: NoteKind
          parent?: string
          sensitivity?: string
          visible_to?: string[]
          shared_with?: ShareInput[]
        }) => toSummary(await this.knowledgeService.create(data, user)),
      },
      {
        name: 'kb_create_batch',
        description:
          'Create a prevalidated chunk of up to 25 notes. Resolves [[links]] and parent references between notes in the same chunk directly, regardless of input order, and also links to existing notes by slug or alias — so a main note and everything hanging from it can ship together. Returns compact note summaries and connection counts.',
        schema: kbCreateBatchSchema,
        handler: async ({ notes }: { notes: BatchCreateNoteData[] }) => {
          const result = await this.knowledgeService.createBatch(notes, user)
          return {
            created: result.created.map(toSummary),
            connections: result.connections,
          }
        },
      },
      {
        name: 'kb_update',
        description:
          'Update an existing note. Also reattaches it to another main note (parent) or promotes it to a main branch (kind). Provide base_version for optimistic locking. Returns a compact confirmation (id, slug, version) — not the full note body.',
        schema: kbUpdateSchema,
        handler: async ({
          id,
          base_version,
          ...patch
        }: {
          id: string
          base_version: number
          body?: string
          title?: string
          kind?: NoteKind
          parent?: string | null
          sensitivity?: string
          visible_to?: string[]
          shared_with?: ShareInput[]
        }) => toSummary(await this.knowledgeService.update(id, patch, base_version, user)),
      },
      {
        name: 'kb_edit',
        description:
          'Edit part of a note without resending its whole body. Apply ordered operations — replace (unique or all), ' +
          'delete, insert_after/insert_before an anchor, append/prepend — matched as literal text. Prefer this over ' +
          'kb_update for small changes to long notes. A non-unique find/anchor fails unless all=true. Provide ' +
          'base_version for optimistic locking. Returns a compact confirmation (id, slug, version).',
        schema: kbEditSchema,
        handler: async ({ id, base_version, edits }: { id: string; base_version: number; edits: EditOperation[] }) =>
          toSummary(await this.knowledgeService.edit(id, edits, base_version, user)),
      },
      {
        name: 'kb_move',
        description:
          'Reclassify a note without editing its body: move it to another area and/or change its sensitivity. Moving areas needs write access in both the current and target area. Slug, aliases and [[links]] are preserved. Provide base_version for optimistic locking. Returns a compact confirmation (id, slug, area, sensitivity, version).',
        schema: kbMoveSchema,
        handler: async ({
          id,
          base_version,
          ...patch
        }: {
          id: string
          base_version: number
          area?: string
          sensitivity?: string
          visible_to?: string[]
        }) => toSummary(await this.knowledgeService.move(id, patch, base_version, user)),
      },
      {
        name: 'kb_delete',
        description:
          'Archive a note. Inbound [[links]] stay in place as pending, and notes hanging from it keep pointing at it, so recreating the note under the same name restores both. Reports detached_children when the archived note was a main. Requires manage access and base_version for optimistic locking.',
        schema: kbDeleteSchema,
        handler: async ({ id, base_version }: { id: string; base_version: number }) =>
          this.knowledgeService.delete(id, base_version, user),
      },
      {
        name: 'kb_get_asset',
        description:
          'Retrieve an image embedded in a note and look at it. Note bodies reference images as ![alt](kb:asset/<id>); pass that reference here to see the actual picture — reading the note alone only gives you the alt text. Subject to the same permissions as the note that embeds it.',
        schema: kbGetAssetSchema,
        handler: async ({ ref }: { ref: string }) => {
          const { summary, base64 } = await this.assetService.readAsImage(ref, user, INLINE_ASSET_MAX_BYTES)
          return new ToolImage(base64, summary.mime, summary)
        },
      },
    ]
  }
}
