import { pgTable, text, timestamp, boolean, integer, uuid, jsonb, date, uniqueIndex, index } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
const time = (name: string) => timestamp(name, {withTimezone:true});
export const user = pgTable('user', {
  id: text('id').primaryKey(), name: text('name').notNull(), email: text('email').notNull().unique(),
  emailVerified: boolean('emailVerified').notNull().default(false), image: text('image'),
  createdAt: time('createdAt').notNull().defaultNow(), updatedAt: time('updatedAt').notNull().defaultNow()
});
export const session = pgTable('session', {
  id:text('id').primaryKey(), expiresAt:time('expiresAt').notNull(), token:text('token').notNull().unique(),
  createdAt:time('createdAt').notNull().defaultNow(), updatedAt:time('updatedAt').notNull().defaultNow(),
  ipAddress:text('ipAddress'), userAgent:text('userAgent'), userId:text('userId').notNull().references(()=>user.id,{onDelete:'cascade'})
});
export const account = pgTable('account', {
  id:text('id').primaryKey(), accountId:text('accountId').notNull(), providerId:text('providerId').notNull(),
  userId:text('userId').notNull().references(()=>user.id,{onDelete:'cascade'}), accessToken:text('accessToken'), refreshToken:text('refreshToken'),
  idToken:text('idToken'), accessTokenExpiresAt:time('accessTokenExpiresAt'), refreshTokenExpiresAt:time('refreshTokenExpiresAt'),
  scope:text('scope'), password:text('password'), createdAt:time('createdAt').notNull().defaultNow(), updatedAt:time('updatedAt').notNull().defaultNow()
}, t=>[uniqueIndex('account_provider_unique').on(t.providerId,t.accountId)]);
export const verification = pgTable('verification', {
  id:text('id').primaryKey(), identifier:text('identifier').notNull(), value:text('value').notNull(), expiresAt:time('expiresAt').notNull(),
  createdAt:time('createdAt').defaultNow(), updatedAt:time('updatedAt').defaultNow()
});
export const teams = pgTable('teams', {id:integer('id').primaryKey().default(1),name:text('name').notNull().default('Research Lab')});
export const members = pgTable('members', {
  userId:text('user_id').primaryKey().references(()=>user.id), teamId:integer('team_id').notNull().default(1).references(()=>teams.id),
  role:text('role').notNull().default('member'), active:boolean('active').notNull().default(true), aiEnabled:boolean('ai_enabled').notNull().default(false),
  revision:integer('revision').notNull().default(0)
});
export const invitations = pgTable('invitations', {
  id:uuid('id').defaultRandom().primaryKey(), email:text('email').notNull(), tokenHash:text('token_hash').notNull().unique(),
  role:text('role').notNull().default('member'), expiresAt:time('expires_at').notNull(), consumedAt:time('consumed_at'), revokedAt:time('revoked_at'),
  createdAt:time('created_at').notNull().defaultNow()
});
export const papers = pgTable('papers', {
  id:uuid('id').defaultRandom().primaryKey(), arxivId:text('arxiv_id').notNull().unique(), title:text('title').notNull(), abstract:text('abstract').notNull(),
  authors:text('authors').notNull(), categories:text('categories').array().notNull(), published:date('published'), updated:date('updated'),
  version:integer('version').notNull(), withdrawn:boolean('withdrawn').notNull().default(false), license:text('license'),
  raw:jsonb('raw').notNull(), sourceModified:time('source_modified'), addedAt:time('added_at').notNull().defaultNow(), fetchedAt:time('fetched_at').notNull().defaultNow()
},t=>[index('papers_dates').on(t.published,t.id),index('papers_categories').using('gin',t.categories),
  index('papers_search').using('gin',sql`to_tsvector('english', ${t.title} || ' ' || ${t.abstract})`)]);
export const versions = pgTable('paper_versions', {
  id:uuid('id').defaultRandom().primaryKey(), paperId:uuid('paper_id').notNull().references(()=>papers.id), version:integer('version').notNull(), date:date('date')
},t=>[uniqueIndex('paper_version_unique').on(t.paperId,t.version)]);
export const events = pgTable('paper_events', {
  id:uuid('id').defaultRandom().primaryKey(), paperId:uuid('paper_id').notNull().references(()=>papers.id), version:integer('version').notNull(),
  kind:text('kind').notNull(), eventDate:date('event_date').notNull(), observedAt:time('observed_at').notNull().defaultNow(), runId:uuid('run_id').notNull()
},t=>[uniqueIndex('event_version_unique').on(t.paperId,t.version),index('events_date').on(t.eventDate,t.kind)]);
export const collections = pgTable('collection_items', {
  id:uuid('id').defaultRandom().primaryKey(), paperId:uuid('paper_id').notNull().references(()=>papers.id), ownerId:text('owner_id').notNull().references(()=>user.id),
  visibility:text('visibility').notNull().default('private'), addedAt:time('added_at').notNull().defaultNow()
},t=>[uniqueIndex('collection_unique').on(t.paperId,t.ownerId,t.visibility)]);
export const reading = pgTable('reading_states', {
  id:uuid('id').defaultRandom().primaryKey(), paperId:uuid('paper_id').notNull().references(()=>papers.id), ownerId:text('owner_id').notNull().references(()=>user.id),
  state:text('state').notNull().default('unread')
},t=>[uniqueIndex('reading_unique').on(t.paperId,t.ownerId)]);
export const notes = pgTable('notes', {
  id:uuid('id').defaultRandom().primaryKey(), paperId:uuid('paper_id').notNull().references(()=>papers.id), ownerId:text('owner_id').notNull().references(()=>user.id),
  body:text('body').notNull(), revision:integer('revision').notNull().default(1), updatedAt:time('updated_at').notNull().defaultNow()
},t=>[uniqueIndex('note_unique').on(t.paperId,t.ownerId)]);
export const tracks = pgTable('saved_searches', {
  id:uuid('id').defaultRandom().primaryKey(), ownerId:text('owner_id').notNull().references(()=>user.id), name:text('name').notNull(),
  query:text('query').notNull(), exclude:text('exclude').notNull().default(''), filters:jsonb('filters').notNull().default({}),
  enabled:boolean('enabled').notNull().default(true), revision:integer('revision').notNull().default(1), createdAt:time('created_at').notNull().defaultNow()
});
export const matches = pgTable('track_matches', {
  id:uuid('id').defaultRandom().primaryKey(), trackId:uuid('track_id').notNull().references(()=>tracks.id,{onDelete:'cascade'}), paperId:uuid('paper_id').notNull().references(()=>papers.id),
  revision:integer('revision').notNull(), evidence:text('evidence').notNull(), matchedAt:time('matched_at').notNull().defaultNow()
},t=>[uniqueIndex('match_unique').on(t.trackId,t.paperId,t.revision)]);
export const syncSettings = pgTable('sync_settings', {
  id:integer('id').primaryKey().default(1), enabled:boolean('enabled').notNull().default(true), times:text('times').array().notNull().default(['12:30','16:30']),
  subjects:text('subjects').array().notNull().default(['all']), nextRun:time('next_run'), revision:integer('revision').notNull().default(0)
});
export const syncRuns = pgTable('sync_runs', {
  id:uuid('id').defaultRandom().primaryKey(), kind:text('kind').notNull(), scope:text('scope').notNull(), status:text('status').notNull().default('queued'),
  cursor:jsonb('cursor').notNull().default({}), fetched:integer('fetched').notNull().default(0), newCount:integer('new_count').notNull().default(0),
  versionCount:integer('version_count').notNull().default(0), backfillCount:integer('backfill_count').notNull().default(0),
  error:text('error'), attempts:integer('attempts').notNull().default(0), createdAt:time('created_at').notNull().defaultNow(), finishedAt:time('finished_at')
},t=>[uniqueIndex('active_sync_unique').on(t.kind,t.scope).where(sql`${t.status} in ('queued','running')`)]);
export const checkpoints = pgTable('source_checkpoints', {
  scope:text('scope').primaryKey(), watermark:time('watermark'), backfillComplete:boolean('backfill_complete').notNull().default(false)
});
export const runtime = pgTable('runtime_state', {key:text('key').primaryKey(), value:time('value').notNull()});
export const limits = pgTable('rate_limits', {key:text('key').primaryKey(), count:integer('count').notNull(), expires:time('expires').notNull()});
