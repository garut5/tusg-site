// 本物と同じ作りの D1（wrangler に入っている miniflare。手元だけ）で、2つの公開の口を動かし、読み取り行数を測る。
// 使い方：npm ci のあと node docs/2026-12-23_点検の抜けを埋める/measure-rows.mjs
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync } from 'node:fs';
const W = fileURLToPath(new URL('../../', import.meta.url)); // リポジトリの根元
const { Miniflare } = createRequire(W)('miniflare');
const { onRequestPost: contact } = await import(W+'functions/api/contact.js');
const { onRequestPost: consult } = await import(W+'functions/api/consultations.js');
const { PRIVACY_VERSION } = await import(W+'functions/_legal.js');
const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("")}}', compatibilityDate:'2025-01-01', d1Databases: ['DB'] });
const real = await mf.getD1Database('DB');
const run = async (f) => { for (const s of readFileSync(f,'utf8').replace(/--.*$/gm,'').split(';')) if (s.trim()) await real.prepare(s).run(); };
const M=W+'migrations/pay-forward/';
for (const f of readdirSync(M).sort()) await run(M+f);
await run(M+'0006_site_inquiries.sql'); await run(M+'0006_site_inquiries.sql');
await real.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20000)
 INSERT INTO site_inquiries (id,kind,name,email,policy_version,consented_at,dedupe_key,created_at,updated_at)
 SELECT 'x'||i,'contact','n','e','v',0,'k'||i,${Date.now()}-i,0 FROM n`).run();
let read=0, wrote=0;
const add=(m)=>{read+=m.rows_read;wrote+=m.rows_written;};
const wrap=(s)=>({bind:(...a)=>wrap(s.bind(...a)),run:async()=>{const r=await s.run();add(r.meta);return r;},all:async()=>{const r=await s.all();add(r.meta);return r;},first:async()=>{const r=await s.all();add(r.meta);return r.results[0]??null;}});
const env={TUSG_DB:{prepare:(q)=>wrap(real.prepare(q))},RESEND_API_KEY:'x',RESEND_FROM_EMAIL:'a@example.com',CONTACT_FROM_EMAIL:'a@example.com',CONTACT_TO_EMAIL:'t@example.com'};
globalThis.fetch=async()=>new Response('{}');
const C={name:'a',email:'a@example.com',message:'x',consent:'on',policy_version:PRIVACY_VERSION};
const D={policy_version:PRIVACY_VERSION,primary_issue:'hp_create',elapsed_ms:9000,contact:{companyName:'c',contactName:'n',email:'a@example.com'},consent:{privacy:true,marketing:true}};
const step=async(n,f)=>{read=wrote=0;const r=await f();console.log(n,r.status,'rows_read',read,'rows_written',wrote);};
const c=()=>contact({env,request:new Request('https://tusg.co.jp/api/contact',{method:'POST',body:new URLSearchParams(C)})});
const d=()=>consult({env,request:new Request('https://tusg.co.jp/api/consultations',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(D)})});
await step('お問い合わせ',c); await step('お問い合わせ（もう一度）',c); await step('診断',d); await step('診断（もう一度）',d);
await real.prepare("UPDATE site_inquiries SET mail_status = 'failed' WHERE mail_status = 'sent'").run();
await step('お問い合わせ（メールに失敗した分の送り直し）',c); await step('診断（同）',d);
console.log(await real.prepare("SELECT kind,mail_status,count(*) n FROM site_inquiries WHERE name<>'n' OR kind='consultation' GROUP BY 1,2").all().then(r=>r.results));
await mf.dispose();
