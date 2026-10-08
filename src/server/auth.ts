import { betterAuth } from 'better-auth';
import { hashPassword } from 'better-auth/crypto';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { config, pool, tx } from './db';
import type { Me } from '../lib/contracts';
export class HttpError extends Error { constructor(public status:number, public code:string, message:string) {super(message);} }
let instance:ReturnType<typeof betterAuth>|undefined;
export function auth() {
  const {secret,origin}=config();
  return instance ??= betterAuth({database:pool(),secret,baseURL:origin,trustedOrigins:[origin],
    emailAndPassword:{enabled:true,disableSignUp:true,minPasswordLength:12,maxPasswordLength:128},
    advanced:{useSecureCookies:origin.startsWith('https:')},session:{cookieCache:{enabled:false}}});
}
export async function currentUser(request:Request):Promise<Me> {
  const session=await auth().api.getSession({headers:request.headers});
  if(!session) throw new HttpError(401,'UNAUTHENTICATED','请先登录');
  const result=await pool().query('SELECT u.id,u.name,u.email,m.role,m.ai_enabled,m.revision FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=$1 AND m.active=true',[session.user.id]);
  if(!result.rowCount) throw new HttpError(403,'MEMBER_DISABLED','成员资格已停用');
  return result.rows[0];
}
export function admin(me:Me) {if(me.role!=='admin') throw new HttpError(403,'FORBIDDEN','仅管理员可以执行此操作');}
export function checkOrigin(request:Request) {
  if(request.headers.get('origin')!==config().origin) throw new HttpError(403,'ORIGIN_REJECTED','请求来源不受信任');
}
export async function body(request:Request) {
  if(!request.headers.get('content-type')?.startsWith('application/json')) throw new HttpError(415,'JSON_REQUIRED','请使用 JSON 请求');
  if(Number(request.headers.get('content-length'))>24000) throw new HttpError(413,'BODY_TOO_LARGE','请求过大');
  const reader=request.body?.getReader(); if(!reader) throw new HttpError(400,'EMPTY_BODY','请求为空');
  let length=0; const chunks:Uint8Array[]=[];
  try { for(;;) {const {done,value}=await reader.read();if(done)break; length+=value.byteLength;if(length>24000){await reader.cancel();throw new HttpError(413,'BODY_TOO_LARGE','请求过大');}chunks.push(value);} }
  finally {reader.releaseLock();}
  try {return JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {throw new HttpError(400,'INVALID_JSON','JSON 格式无效');}
}
export async function rateLimit(key:string,max=60,seconds=60) {
  const result=await pool().query(`INSERT INTO rate_limits(key,count,expires) VALUES($1,1,now()+$2*interval '1 second')
    ON CONFLICT(key) DO UPDATE SET count=CASE WHEN rate_limits.expires<now() THEN 1 ELSE rate_limits.count+1 END,
    expires=CASE WHEN rate_limits.expires<now() THEN excluded.expires ELSE rate_limits.expires END RETURNING count`,[key,seconds]);
  if(result.rows[0].count>max) throw new HttpError(429,'RATE_LIMITED','操作过于频繁，请稍后重试');
}
export async function createInvitation(email:string,bootstrap=false) {
  const normalized=z.email().max(254).parse(email).toLowerCase();
  const token=randomBytes(32).toString('base64url');
  const result=await tx(async c=>{
    await c.query('SELECT pg_advisory_xact_lock(901001)');
    if(bootstrap) {
      const existing=await c.query("SELECT 1 FROM members WHERE role='admin' UNION ALL SELECT 1 FROM invitations WHERE role='admin' AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>now()");
      if(existing.rowCount) throw new HttpError(409,'INITIALIZED','已经有管理员或有效初始化邀请');
    }
    if((await c.query('SELECT 1 FROM "user" WHERE email=$1',[normalized])).rowCount) throw new HttpError(409,'ACCOUNT_EXISTS','账号已存在');
    return (await c.query("INSERT INTO invitations(email,token_hash,role,expires_at) VALUES($1,$2,$3,now()+interval '7 days') RETURNING id",[normalized,createHash('sha256').update(token).digest('hex'),bootstrap?'admin':'member'])).rows[0];
  });
  // 令牌放在 fragment，避免进入代理访问日志；前端通过 POST 消费。
  return {...result,url:config().origin+'/join#'+token};
}
export const joinSchema=z.object({token:z.string().regex(/^[\w-]{43}$/),email:z.email().max(254),name:z.string().trim().min(1).max(80),password:z.string().min(12).max(128)});
export async function acceptInvitation(input:z.infer<typeof joinSchema>) {
  const value=joinSchema.parse(input), password=await hashPassword(value.password);
  return tx(async c=>{
    const result=await c.query('SELECT * FROM invitations WHERE token_hash=$1 FOR UPDATE',[createHash('sha256').update(value.token).digest('hex')]);
    const invite=result.rows[0];
    if(!invite||invite.consumed_at||invite.revoked_at||new Date(invite.expires_at)<=new Date()||invite.email!==value.email.toLowerCase()) throw new HttpError(400,'INVALID_INVITATION','邀请无效、已使用、已过期或邮箱不匹配');
    const id=randomUUID();
    await c.query('INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,$2,$3,false)',[id,value.name,invite.email]);
    await c.query('INSERT INTO account(id,"accountId","providerId","userId",password) VALUES($1,$2,\'credential\',$2,$3)',[randomUUID(),id,password]);
    await c.query('INSERT INTO members(user_id,role) VALUES($1,$2)',[id,invite.role]);
    await c.query('UPDATE invitations SET consumed_at=now() WHERE id=$1',[invite.id]);
    return {id};
  });
}
export function failure(error:unknown,requestId:string) {
  if(error instanceof z.ZodError) return Response.json({error:{code:'INVALID_INPUT',message:error.issues[0]?.message||'输入无效',retryable:false},request_id:requestId},{status:400});
  const known=error instanceof HttpError;
  if(!known) console.error('接口失败',requestId,(error as {code?:string}).code||'INTERNAL');
  return Response.json({error:{code:known?error.code:'INTERNAL',message:known?error.message:'服务暂不可用，请稍后重试',retryable:!known||error.status>=500||error.status===429},request_id:requestId},{status:known?error.status:503,headers:{'Cache-Control':'no-store'}});
}
