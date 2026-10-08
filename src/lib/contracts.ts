import { z } from 'zod';
export const SUBJECTS = {all:'全部学科',cs:'计算机与 AI',physics:'物理与光学',math:'数学',stat:'统计学','q-bio':'生命科学','q-fin':'计量金融',econ:'经济学',eess:'电气与系统'};
export type Subject = keyof typeof SUBJECTS;
export const subject = z.enum(['all','cs','physics','math','stat','q-bio','q-fin','econ','eess']);
export function localDay(now=new Date()) { return new Date(now.getTime()+8*3600_000).toISOString().slice(0,10); }
export function validDate(value:string) { return /^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value; }
const dateInput=z.string().refine(v=>!v||validDate(v),'请输入有效日期');
export const filterSchema=z.object({
  q:z.string().max(300).default(''),exclude:z.string().max(100).default(''),author:z.string().max(100).default(''),
  subject:subject.default('all'),from:dateInput.default(''),to:dateInput.default(''),dateType:z.enum(['published','updated','added']).default('published'),
  read:z.enum(['all','unread','reading','read']).default('all'),pdf:z.enum(['all','yes']).default('all'),sort:z.enum(['relevance','newest']).default('newest')
}).refine(v=>!v.from||!v.to||v.from<=v.to,{message:'开始日期不能晚于结束日期',path:['from']});
export type Filters=z.infer<typeof filterSchema>;
export const listSchema=filterSchema.extend({
  view:z.enum(['daily','search','collections','classics']).default('daily'),feedDate:dateInput.default(localDay()),
  event:z.enum(['all','new','version','backfill']).default('all'),collection:z.enum(['private','team']).default('private'),
  cursor:z.string().max(3000).default(''),limit:z.coerce.number().int().min(1).max(100).default(20),track:z.uuid().optional()
});
export const settingsSchema=z.object({
  enabled:z.boolean(),times:z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)).length(2).refine(v=>new Set(v).size===2,'两个时间不能相同'),
  subjects:z.array(subject).min(1).max(9).refine(v=>new Set(v).size===v.length&&(!v.includes('all')||v.length===1),'全部学科不能与其他学科同时选择'),revision:z.number().int().nonnegative()
});
export const trackSchema=z.object({name:z.string().trim().min(1).max(60),query:z.string().trim().min(1).max(300),exclude:z.string().max(100).default(''),filters:filterSchema,enabled:z.boolean().default(true)});
export type Paper={id:string;arxiv_id:string;title:string;abstract:string;authors:string;categories:string[];published:string|null;updated:string|null;version:number;withdrawn:boolean;added_at:string;saved:boolean;shared:boolean;reading:string;event?:string;score:number};
export type Me={id:string;name:string;email:string;role:'admin'|'member';ai_enabled:boolean;revision:number};
export type Track={id:string;name:string;query:string;exclude:string;filters:Filters;enabled:boolean;revision:number;count:number};
export type Run={id:string;kind:string;scope:string;status:string;fetched:number;new_count:number;version_count:number;backfill_count:number;error:string|null;created_at:string;finished_at:string|null};
export type SyncStatus={settings:z.infer<typeof settingsSchema>&{next_run:string|null};runs:Run[];total:number;last_success:string|null;heartbeat:string|null;coverage:{scope:string;watermark:string|null;backfill_complete:boolean}[]};
