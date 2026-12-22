import { Module } from '@nestjs/common'
import { MongooseModule } from '@nestjs/mongoose'
import { Organization, OrganizationSchema } from './schemas/organization/organization.schema'
import { OrganizationRepository } from './schemas/organization/organization.repository'
import { Area, AreaSchema } from './schemas/area/area.schema'
import { AreaRepository } from './schemas/area/area.repository'
import { User, UserSchema } from './schemas/user/user.schema'
import { UserRepository } from './schemas/user/user.repository'
import { Note, NoteSchema } from './schemas/note/note.schema'
import { NoteRepository } from './schemas/note/note.repository'
import { NoteVersion, NoteVersionSchema } from './schemas/note-version/note-version.schema'
import { NoteVersionRepository } from './schemas/note-version/note-version.repository'
import { Asset, AssetSchema } from './schemas/asset/asset.schema'
import { AssetRepository } from './schemas/asset/asset.repository'
import { AuthToken, AuthTokenSchema } from './schemas/auth-token/auth-token.schema'
import { AuthTokenRepository } from './schemas/auth-token/auth-token.repository'
import { AccessRequest, AccessRequestSchema } from './schemas/access-request/access-request.schema'
import { AccessRequestRepository } from './schemas/access-request/access-request.repository'

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Organization.name, schema: OrganizationSchema },
      { name: Area.name, schema: AreaSchema },
      { name: User.name, schema: UserSchema },
      { name: Note.name, schema: NoteSchema },
      { name: NoteVersion.name, schema: NoteVersionSchema },
      { name: Asset.name, schema: AssetSchema },
      { name: AuthToken.name, schema: AuthTokenSchema },
      { name: AccessRequest.name, schema: AccessRequestSchema },
    ]),
  ],
  providers: [
    OrganizationRepository,
    AreaRepository,
    UserRepository,
    NoteRepository,
    NoteVersionRepository,
    AssetRepository,
    AuthTokenRepository,
    AccessRequestRepository,
  ],
  exports: [
    OrganizationRepository,
    AreaRepository,
    UserRepository,
    NoteRepository,
    NoteVersionRepository,
    AssetRepository,
    AuthTokenRepository,
    AccessRequestRepository,
  ],
})
export class RepositoryModule {}
