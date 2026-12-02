
import { normalize, sha256 } from "./storage.js";
export const referenceKey = code => /^\d+$/.test(String(code || "")) ? String(code).replace(/^0+(?=\d)/,"") : String(code || "");
export function productNameKey(value) {
  const clean=String(value||"").replace(/\b\d+(?:[.,]\d+)?\s*[*xX]\s*\d+(?:[.,]\d+)?\s*kg[s.]*/gi," ")
    .replace(/\b\d+(?:[.,]\d+)?\s*kg[s.]*/gi," ");
  return normalize(clean).split(" ").filter(t=>t&&!/^(de|del|la|las|el|los|y|en|kg|kgs|kilo|kilos|cong|congelado|congelada|congelados|congeladas|pq|caja|cajas|bolsa|bolsas|bls)$/.test(t))
    .map(t=>t.length>4&&t.endsWith("s")?t.slice(0,-1):t).sort().join(" ");
}
export function declaredMasses(value) {
 const s=String(value||''), values=[];
 for(const m of s.matchAll(/(\d+(?:[.,]\d+)?)\s*kg/gi))values.push(Number(m[1].replace(',','.')));
 for(const m of s.matchAll(/(\d+)\s*[*xX]\s*(\d+(?:[.,]\d+)?)\s*kg/gi))values.push(Number(m[1])*Number(m[2].replace(',','.')));
 return [...new Set(values)];
}
export function jsonMass(format) {
 const s=String(format).trim();
 let m=s.match(/^(\d+(?:[.,]\d+)?)\s*kg\.?$/i);
 if(m)return Number(m[1].replace(",","."));
 m=s.match(/^(\d+)\s*[*xX]\s*(\d+(?:[.,]\d+)?)\s*kg\.?$/i);
 return m?Number(m[1])*Number(m[2].replace(",",".")):null;
}
export function parsePackaging(description) {
 const s=String(description);
 const factors={}; const evidence=[];
 for(const m of s.matchAll(/\b(cajas?|bolsas?|sacos?|cubos?|bandejas?)\s+de\s+(\d+(?:[.,]\d+)?)\s*(kg|gr(?:amos)?\.?)\b/gi)){
  const unit=normalize(m[1]).replace(/s$/,""),kg=Number(m[2].replace(",","."))*(/^kg$/i.test(m[3])?1:0.001);
  if(!Number.isFinite(kg)||kg<=0||kg>1000)continue;
  if(factors[unit]!==undefined&&factors[unit]!==kg)factors[unit]=null;else if(factors[unit]!==null)factors[unit]=kg;
  evidence.push(m[0]);
 }
 return {factors,evidence};
}
export function unitFactor(unit,packaging) {
 const n=normalize(unit);
 if(/^(kg|kgs|kilo|kilos|kilogram|kilogramo|kilogramos)$/.test(n))return 1;
 const direct={caja:"caja",cajas:"caja",saco:"saco",sacos:"saco",bolsa:"bolsa",bolsas:"bolsa",cubo:"cubo",cubos:"cubo",bandeja:"bandeja",bandejas:"bandeja"}[n];
 if(direct)return packaging.factors[direct]||null;
 // Explicit packaging labels must agree with the website, including repeated UMP weights.
 const raw=String(unit||"").trim();
 const m=raw.match(/^(CAJA|CJA|CA|BOLSA|BLS|SACO)\s*(\d+(?:[.,]\d+)?)\s*KG\s*(?:\(\s*\2\s*\)|\2\s*KILO)?$/i);
 if(!m)return null;
 const kind=/^(CAJA|CJA|CA)$/i.test(m[1])?"caja":/^(BOLSA|BLS)$/i.test(m[1])?"bolsa":"saco";
 const kg=Number(m[2].replace(",","."));
 return packaging.factors[kind]===kg?kg:null;
}
export function prepareCatalogReconciliation(catalog,web,documents) {
 const next=structuredClone(catalog), conflicts=[], findings=[], updates=[];
 const webGroups=new Map();
 for(const w of web.products){const k=referenceKey(w.reference);if(!webGroups.has(k))webGroups.set(k,[]);webGroups.get(k).push(w);}
 for(const [key,rows] of webGroups){
  if(rows.length!==1){conflicts.push({type:"duplicate_web_reference",reference:key,rows});continue;}
  const w=rows[0], matches=next.products.filter(p=>(p.codes||[]).some(c=>referenceKey(c)===key));
  if(matches.length>1){conflicts.push({type:"multiple_catalog_references",reference:key});continue;}
  let p=matches[0];
  if(!p){p={id:"uco-"+w.reference,name:w.name,codes:[w.reference],aliases:[],match_policy:"exact_code_and_description",source:{url:w.url,checkedAt:w.checkedAt}};next.products.push(p);}
  p.aliases??=[];p.codes??=[];
  if(!p.codes.includes(w.reference))p.codes.push(w.reference);
  const a=productNameKey(p.name).split(' ').filter(Boolean),b=productNameKey(w.name).split(' ').filter(Boolean);
  const nameDifference=!!p.format_raw && !(a.every(t=>b.includes(t))||b.every(t=>a.includes(t)));
  if(nameDifference)conflicts.push({type:'source_name_difference',reference:w.reference,jsonName:p.name,webName:w.name,url:w.url});
  if(!nameDifference&&w.name!==p.name&&!p.aliases.includes(w.name))p.aliases.push(w.name);
  const packaging=parsePackaging(w.description), mass=jsonMass(p.format_raw);
  const inner=Object.entries(packaging.factors).filter(([u,v])=>u!=="caja"&&v!==null).map(([,v])=>v);
  const massConflict=mass!==null&&mass>0&&packaging.factors.caja&&Math.abs(mass-packaging.factors.caja)>1e-8&&!inner.some(v=>Math.abs(v-mass)<1e-8);
  p.web_packaging={...w,...packaging,json_mass:mass,format_difference:!!massConflict,source_name_difference:nameDifference};
  if(massConflict)conflicts.push({type:"format_difference",reference:w.reference,name:p.name,jsonFormat:p.format_raw,webDescription:w.description,url:w.url});
  p.base_unit??="kg";
  p.conversions??={};
  for(const u of ["kg","kgs","kilo","kilos","kilogram","kilogramo","kilogramos"])p.conversions[u]=1;
  if(!massConflict&&!nameDifference)for(const [unit,factor]of Object.entries(packaging.factors))if(factor){
   for(const u of [unit,unit+"s"]){
    if(p.conversions[u]!==undefined&&p.conversions[u]!==factor){conflicts.push({type:"existing_conversion_conflict",reference:w.reference,unit:u,existing:p.conversions[u],web:factor});continue;}
    p.conversions[u]=factor;
   }
  }
  updates.push({id:p.id,reference:w.reference,formatDifference:!!massConflict});
 }
 const byRef=new Map();
 for(const p of next.products)for(const c of p.codes||[]){const k=referenceKey(c);if(!byRef.has(k))byRef.set(k,new Set());byRef.get(k).add(p);}
 let matchedLines=0,explicitConversions=0;
 for(const {record,data}of documents)for(const [index,line]of data.lines.entries()){
  const candidates=[...(byRef.get(referenceKey(line.product_code))||[])];
  if(candidates.length!==1){findings.push({documentId:record.id,line:index+1,status:candidates.length?"multiple_products":"no_reference",description:line.description,code:line.product_code});continue;}
  const p=candidates[0], key=productNameKey(line.description);
  const names=[p.name,...(p.aliases||[])];
  const declared=declaredMasses(line.description),allowed=declaredMasses([p.name,p.format_raw,p.web_packaging?.description].join(' '));
  if(declared.length&&allowed.length&&!declared.every(v=>allowed.some(a=>Math.abs(a-v)<1e-8))){findings.push({documentId:record.id,line:index+1,status:'line_format_difference',code:line.product_code,description:line.description,candidate:p.id,declared,allowed});continue;}
  const direct=names.some(n=>normalize(n)===normalize(line.description));
  const equivalent=key&&names.some(n=>productNameKey(n)===key);
  if(!direct&&!equivalent){findings.push({documentId:record.id,line:index+1,status:"name_mismatch",description:line.description,code:line.product_code,candidate:p.id,catalogName:p.name});continue;}
  if(!p.aliases.includes(line.description)&&normalize(p.name)!==normalize(line.description))p.aliases.push(line.description);
  if(line.product_code&&!p.codes.includes(line.product_code))p.codes.push(line.product_code);
  matchedLines++;
  let factor=null;
  if(p.web_packaging&&!p.web_packaging.format_difference&&!p.web_packaging.source_name_difference)factor=unitFactor(line.unit,p.web_packaging);
  const existing=Object.entries(p.conversions||{}).find(([u])=>normalize(u)===normalize(line.unit));
  if(factor&&(!existing||existing[1]===factor)){
   p.conversions[line.unit]=factor;if(factor!==1)explicitConversions++;
  }
  findings.push({documentId:record.id,line:index+1,status:"matched",productId:p.id,description:line.description,code:line.product_code,quantity:line.quantity,unit:line.unit,factor:factor||existing?.[1]||null,source:p.web_packaging?.url||p.source.filename});
 }
 return {catalog:next,conflicts,updates,matchedLines,explicitConversions,findings};
}
