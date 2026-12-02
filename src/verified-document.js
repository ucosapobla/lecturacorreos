
import { sha256 } from "./storage.js";
import { fail } from "./config.js";
import { OrderDocument } from "./extract.js";
const allowed=new Set(["currency","subtotal","tax","total","order_reference","lines"]);
export function registerDocumentRevision(record,document,{changes,reason,evidence}) {
 if(!record.id||!changes||!Object.keys(changes).length||Object.keys(changes).some(k=>!allowed.has(k))||!reason?.trim()||!evidence?.trim())
  throw fail("Revision documental incompleta.");
 const parsed=OrderDocument.parse({...structuredClone(document),...structuredClone(changes)});
 const entry={documentId:record.id,baseDigest:sha256(JSON.stringify(document)),changes:Object.fromEntries(Object.keys(changes).map(k=>[k,parsed[k]])),
 reason,evidence,verifiedFromSource:true,at:new Date().toISOString()};
 (record.documentRevisionHistory??=[]).push(entry);return entry;
}
export function applyDocumentRevisions(document,record) {
 const baseDigest=sha256(JSON.stringify(document)),data=structuredClone(document);
 const revisions=(record.documentRevisionHistory||[]).filter(r=>r.documentId===record.id&&r.baseDigest===baseDigest&&r.verifiedFromSource===true);
 for(const r of revisions){
  if(Object.keys(r.changes).some(k=>!allowed.has(k))||!r.reason?.trim()||!r.evidence?.trim())throw fail("Revision documental invalida.");
  Object.assign(data,OrderDocument.parse({...data,...structuredClone(r.changes)}));
 }
 return {data,revisions};
}
export function registerSourceReturn(record,document,{reason,evidence}) {
 if(!record.id||document.document_type!=="order"||!document.lines.length||!document.lines.every(l=>Number.isFinite(l.quantity)&&l.quantity<0)||!reason?.trim()||!evidence?.trim())
  throw fail("La devolucion debe ser un pedido negativo verificado.");
 const entry={documentId:record.id,digest:sha256(JSON.stringify(document)),kind:"return_request",verifiedFromSource:true,reason,evidence,at:new Date().toISOString()};
 (record.sourceReturnHistory??=[]).push(entry);return entry;
}
export function activeSourceReturn(record,document) {
 const digest=sha256(JSON.stringify(document));
 return (record.sourceReturnHistory||[]).findLast(r=>r.documentId===record.id&&r.digest===digest&&r.verifiedFromSource===true&&r.kind==="return_request"&&
 document.document_type==="order"&&document.lines.length&&document.lines.every(l=>Number.isFinite(l.quantity)&&l.quantity<0))||null;
}
