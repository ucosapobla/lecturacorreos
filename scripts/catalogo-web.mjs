
import fs from "node:fs/promises";
import { loadSettings } from "../src/config.js";
import { atomicJson, readJson, sha256, within } from "../src/storage.js";
const root=loadSettings().dataDir, base="https://ucosapobla.com";
const out=within(root,"reports","catalogo","web");
await fs.mkdir(out,{recursive:true});
const decode=s=>s.replace(/&nbsp;/gi," ").replace(/&amp;/gi,"&").replace(/&quot;/gi,'"').replace(/&#0?39;|&apos;/gi,"'").replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n)));
const text=s=>decode(s.replace(/<[^>]*>/g," ")).replace(/\s+/g," ").trim();
async function get(url){
 const r=await fetch(url,{signal:AbortSignal.timeout(20000),headers:{"User-Agent":"UCO-Catalog-Review/1.0"}});
 if(!r.ok||new URL(r.url).hostname!=="ucosapobla.com")throw Error("HTTP "+r.status+" "+url);
 return r.text();
}
const links=h=>[...h.matchAll(/href=["']([^"']+)["']/g)].map(m=>decode(m[1]));
const pages=new Set([base+"/es/16-productos"]),products=new Set(), errors=[];
for(const url of pages){
 if(pages.size>20)throw Error("Unexpected pagination");
 const h=await get(url);
 for(const link of links(h)){
  let u;try{u=new URL(link,base);}catch{continue;}
  if(u.origin!==base)continue;
  if(u.pathname==="/es/16-productos"&&(!u.search||/^\?page=\d+$/.test(u.search)))pages.add(u.href);
  if(/^\/es\/[^/?]+\/\d+-[^/?]+\.html$/.test(u.pathname)&&!u.search)products.add(u.href);
 }
}
if(products.size>600)throw Error("Unexpected product count");
const urls=[...products],rows=[];let cursor=0;
await Promise.all(Array.from({length:3},async()=>{
 while(cursor<urls.length){
 const url=urls[cursor++]; const cache=within(out,sha256(url)+".json");
 try{
 const saved=await readJson(cache,null);
 if(saved){rows.push(saved);continue;}
 const h=await get(url);
 const reference=h.match(/<span[^>]*itemprop=["']sku["'][^>]*>([^<]+)<\/span>/i)?.[1]?.trim();
 const name=text(h.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1]||"");
 const desc=h.match(/<div class="product-description">([\s\S]*?)<\/div>/i)?.[1]||"";
 if(!reference||!name)throw Error("Missing sku/title");
 const description=text(desc);
 const row={reference,name,url,description,checkedAt:new Date().toISOString(),htmlSha256:sha256(h)};
 await atomicJson(cache,row);rows.push(row);
 }catch(e){errors.push({url,error:e.message});}
 if((rows.length+errors.length)%25===0)console.log("Fichas revisadas: "+rows.length+"; errores: "+errors.length);
 await new Promise(r=>setTimeout(r,150));
 }
}));
const result={generatedAt:new Date().toISOString(),category:base+"/es/16-productos",categoryPages:pages.size,discoveredProducts:urls.length,products:rows.sort((a,b)=>a.reference.localeCompare(b.reference)),errors};
await atomicJson(within(root,"reports","catalogo","web-catalog.json"),result);
console.log(JSON.stringify({categoryPages:pages.size,products:rows.length,errors,formats:rows.map(r=>({code:r.reference,name:r.name,description:r.description}))},null,2));
