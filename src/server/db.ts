import { Pool, types, type PoolClient } from 'pg';
types.setTypeParser(1082, value => value);
try { process.loadEnvFile('.env'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
const globalDb = globalThis as unknown as {paperhubPool?:Pool};
export function config() {
  const databaseURL=process.env.DATABASE_URL, secret=process.env.AUTH_SECRET, origin=process.env.APP_URL;
  if(!databaseURL || !secret || secret.length<32 || !origin) throw new Error('请配置 DATABASE_URL、至少 32 字符的 AUTH_SECRET 和 APP_URL');
  const url = new URL(origin);
  if(url.origin!==origin || (url.protocol!=='https:' && !(url.protocol==='http:' && ['localhost','127.0.0.1'].includes(url.hostname)))) throw new Error('APP_URL 必须是 HTTPS origin（本机可用 HTTP）');
  return {databaseURL,secret,origin};
}
export function pool() {
  return globalDb.paperhubPool ??= new Pool({connectionString:config().databaseURL,max:10,connectionTimeoutMillis:5000,statement_timeout:30000});
}
export async function tx<T>(fn:(client:PoolClient)=>Promise<T>) {
  const client=await pool().connect();
  try { await client.query('BEGIN'); const result=await fn(client); await client.query('COMMIT'); return result; }
  catch(error) {await client.query('ROLLBACK');throw error;} finally {client.release();}
}
export async function seed() {
  await pool().query('INSERT INTO teams(id) VALUES(1) ON CONFLICT DO NOTHING');
  await pool().query('INSERT INTO sync_settings(id) VALUES(1) ON CONFLICT DO NOTHING');
}
