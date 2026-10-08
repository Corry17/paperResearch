import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { filterSchema, listSchema, type Filters, type Paper } from '../lib/contracts';
import { pool } from './db';
import { HttpError } from './auth';
const aliases=[['agent','智能体'],['rag','检索增强'],['optics','光学'],['multimodal','多模态'],['memory','记忆'],['lora','低秩']];
export function groups(query:string) {return query.toLowerCase().split(/\s+/).filter(Boolean).slice(0,30).map(w=>aliases.find(g=>g.includes(w))??[w]);}
const escapeLike=(s:string)=>s.replace(/[\\%_]/g,'\\$&');
export function conditions(filters:Filters,owner:string,params:unknown[]) {
  const bind=(value:unknown)=>{params.push(value);return '$'+params.length;};
  const where:string[]=[];
  for(const g of groups(filters.q)) where.push('('+g.map(w=>`(p.title || ' ' || p.abstract || ' ' || p.authors) ILIKE ${bind('%'+escapeLike(w)+'%')}`).join(' OR ')+')');
  for(const w of filters.exclude.split(/[\s,，]+/).filter(Boolean).slice(0,20)) where.push(`(p.title || ' ' || p.abstract) NOT ILIKE ${bind('%'+escapeLike(w)+'%')}`);
  if(filters.author)where.push(`p.authors ILIKE ${bind('%'+escapeLike(filters.author)+'%')}`);
  if(filters.subject!=='all') {
    const prefix=filters.subject==='physics'?['astro-ph','cond-mat','gr-qc','hep-ex','hep-lat','hep-ph','hep-th','math-ph','nucl-ex','nucl-th','physics','quant-ph']:[filters.subject];
    where.push(`EXISTS(SELECT 1 FROM unnest(p.categories) cat WHERE split_part(cat,'.',1)=ANY(${bind(prefix)}::text[]))`);
  }
  const date={published:'p.published',updated:'p.updated',added:"(p.added_at AT TIME ZONE 'Asia/Shanghai')::date"}[filters.dateType];
  if(filters.from)where.push(`${date}>=${bind(filters.from)}::date`);
  if(filters.to)where.push(`${date}<=${bind(filters.to)}::date`);
  if(filters.read!=='all')where.push(`COALESCE((SELECT state FROM reading_states WHERE paper_id=p.id AND owner_id=${bind(owner)}),'unread')=${bind(filters.read)}`);
  if(filters.pdf==='yes')where.push('p.withdrawn=false');
  return where;
}
export async function listPapers(input:unknown,owner:string) {
  const f=listSchema.parse(input),params:unknown[]=[];
  const bind=(value:unknown)=>{params.push(value);return '$'+params.length;};
  const where=conditions(f,owner,params);
  if(f.view==='classics')where.push('false');
  if(f.view==='daily') {
    where.push(`EXISTS(SELECT 1 FROM paper_events e WHERE e.paper_id=p.id AND e.event_date=${bind(f.feedDate)}::date ${f.event!=='all'?'AND e.kind='+bind(f.event):''})`);
  }
  if(f.view==='collections')where.push(`EXISTS(SELECT 1 FROM collection_items c WHERE c.paper_id=p.id AND c.visibility=${bind(f.collection)} ${f.collection==='private'?'AND c.owner_id='+bind(owner):''})`);
  if(f.track)where.push(`EXISTS(SELECT 1 FROM track_matches m JOIN saved_searches s ON s.id=m.track_id WHERE m.paper_id=p.id AND s.id=${bind(f.track)} AND s.owner_id=${bind(owner)} AND m.revision=s.revision AND s.enabled)`);
  const fingerprint=createHash('sha256').update(JSON.stringify({...f,cursor:'',limit:0,owner})).digest('hex');
  const score=f.sort==='relevance'&&f.q?`ts_rank_cd(to_tsvector('english',p.title || ' ' || p.abstract),plainto_tsquery('english',${bind(f.q)}))::float8`:'0::float8';
  const ownerParam=bind(owner);
  const base=`SELECT p.id,p.arxiv_id,p.title,p.abstract,p.authors,p.categories,p.published,p.updated,p.version,p.withdrawn,p.added_at,
    ${score} AS score,COALESCE(p.published,'0001-01-01'::date)::text AS sort_date,
    EXISTS(SELECT 1 FROM collection_items c WHERE c.paper_id=p.id AND c.owner_id=${ownerParam} AND c.visibility='private') AS saved,
    EXISTS(SELECT 1 FROM collection_items c WHERE c.paper_id=p.id AND c.owner_id=${ownerParam} AND c.visibility='team') AS shared,
    COALESCE((SELECT state FROM reading_states r WHERE r.paper_id=p.id AND r.owner_id=${ownerParam}),'unread') AS reading,
    (SELECT kind FROM paper_events e WHERE e.paper_id=p.id ORDER BY observed_at DESC LIMIT 1) AS event
    FROM papers p WHERE ${where.join(' AND ')||'true'}`;
  let pageWhere='';
  if(f.cursor) {
    let cursor;try{cursor=z.object({id:z.uuid(),score:z.number().finite(),date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),hash:z.string()}).parse(JSON.parse(Buffer.from(f.cursor,'base64url').toString()));}catch{throw new HttpError(400,'INVALID_CURSOR','分页游标无效');}
    if(cursor.hash!==fingerprint)throw new HttpError(400,'INVALID_CURSOR','条件已改变，请从第一页开始');
    pageWhere=`WHERE (score,sort_date,id)<(${bind(cursor.score)}::float8,${bind(cursor.date)},${bind(cursor.id)}::uuid)`;
  }
  const result=await pool().query<Paper&{sort_date:string}>(`WITH candidates AS (${base}) SELECT * FROM candidates ${pageWhere} ORDER BY score DESC,sort_date DESC,id DESC LIMIT ${bind(f.limit+1)}`,params);
  const more=result.rows.length>f.limit,items=result.rows.slice(0,f.limit),last=items.at(-1);
  return {papers:items,next_cursor:more&&last?Buffer.from(JSON.stringify({id:last.id,date:last.sort_date,score:last.score,hash:fingerprint})).toString('base64url'):null,coverage:'仅当前已采集的 arXiv 元数据',precision_excluded_count:0};
}
export async function matchTracks(c:PoolClient,trackId?:string,after?:string) {
  const tracks=await c.query('SELECT s.* FROM saved_searches s JOIN members m ON m.user_id=s.owner_id WHERE s.enabled AND m.active AND ($1::uuid IS NULL OR s.id=$1)',[trackId??null]);
  const page=await c.query('SELECT id FROM papers WHERE ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT 200',[after??null]);
  if(!page.rowCount)return null;
  const ids=page.rows.map(r=>r.id);
  for(const t of tracks.rows) {
    const f=filterSchema.parse({...t.filters,q:t.query,exclude:t.exclude}),params:unknown[]=[t.id,t.revision,t.query,ids];
    const where=conditions(f,t.owner_id,params);
    await c.query(`INSERT INTO track_matches(track_id,paper_id,revision,evidence)
      SELECT $1,p.id,$2,$3 FROM papers p WHERE p.id=ANY($4::uuid[]) AND ${where.join(' AND ')||'true'}
      AND EXISTS(SELECT 1 FROM saved_searches s WHERE s.id=$1 AND s.revision=$2 AND s.enabled)
      ON CONFLICT DO NOTHING`,params);
  }
  return page.rows.at(-1).id as string;
}
