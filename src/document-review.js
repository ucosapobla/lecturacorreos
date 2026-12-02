import { applyDocumentRevisions } from "./verified-document.js";
import { sha256 } from "./storage.js";
import { fail } from "./config.js";
export function registerNoteReview(record, document, { notes, reason, evidence }) {
  if (!Array.isArray(notes) || !notes.length || notes.some(n=>typeof n!=="string"||!document.review_notes.includes(n))) throw fail("Las notas revisadas deben coincidir exactamente con las de la extraccion.");
  if (typeof reason!=="string"||!reason.trim()||typeof evidence!=="string"||!evidence.trim()) throw fail("La revision de notas exige motivo y evidencia.");
  const entry={digest:sha256(JSON.stringify(document)),at:new Date().toISOString(),reviewer:"assistant_local_review",notes:[...new Set(notes)],reason,evidence};
  (record.noteReviewHistory??=[]).push(entry);
  return entry;
}
export function activeNoteReviews(record, document) {
  const digest=sha256(JSON.stringify(document));
  return (record.noteReviewHistory||[]).filter(r=>r.digest===digest).map(r=>({...r,notes:r.notes.filter(n=>document.review_notes.includes(n))}));
}

export function registerReviewIssue(record, document, { reason, evidence }) {
  if(typeof reason!=="string"||!reason.trim()||typeof evidence!=="string"||!evidence.trim())throw fail("La incidencia exige motivo y evidencia.");
  const entry={digest:sha256(JSON.stringify(document)),at:new Date().toISOString(),reviewer:"assistant_local_review",reason,evidence};
  (record.manualReviewIssueHistory??=[]).push(entry);return entry;
}
export function activeReviewIssues(record, document) {
  const digest=sha256(JSON.stringify(document));return (record.manualReviewIssueHistory||[]).filter(r=>r.digest===digest && !(record.reviewIssueResolutionHistory||[]).some(x=>x.digest===digest&&x.issueDigest===sha256(JSON.stringify(r))));
}

function validateLineChanges(changes) {
  return changes && Object.keys(changes).length > 0 &&
    Object.keys(changes).every(k => ["quantity", "unit", "product_code"].includes(k)) &&
    (!Object.hasOwn(changes, "product_code") || (typeof changes.product_code === "string" && Boolean(changes.product_code.trim()))) &&
    (!Object.hasOwn(changes, "quantity") || (Number.isFinite(changes.quantity) && changes.quantity > 0)) &&
    (!Object.hasOwn(changes, "unit") || (typeof changes.unit === "string" && Boolean(changes.unit.trim())));
}
export function registerLineCorrection(record, document, { lineIndex, changes, reason, evidence, confirmation = "user" }) {
  if (!Number.isInteger(lineIndex) || !document.lines[lineIndex] || !validateLineChanges(changes) ||
      !["user","source_verified"].includes(confirmation) || !record.id || typeof reason !== "string" || !reason.trim() || typeof evidence !== "string" || !evidence.trim())
    throw fail("Correccion de linea incompleta o invalida.");
  const entry = { documentId: record.id, baseDigest: sha256(JSON.stringify(document)),
    at: new Date().toISOString(), confirmedByUser: confirmation === "user", verifiedFromSource: confirmation === "source_verified", lineIndex,
    original: structuredClone(document.lines[lineIndex]), changes: structuredClone(changes), reason, evidence };
  (record.lineCorrectionHistory ??= []).push(entry);
  return entry;
}
export function applyLineCorrections(document, record) {
  const digest = sha256(JSON.stringify(document));
  const { data, revisions } = applyDocumentRevisions(document, record);
  const corrections = (record.lineCorrectionHistory || []).filter(c =>
    c.documentId === record.id && c.baseDigest === digest && (c.confirmedByUser === true || c.verifiedFromSource === true));
  if(revisions.some(r=>r.changes.lines)&&corrections.length)throw fail("No se pueden mezclar cambios de filas con una relectura completa.");
  for (const c of corrections) {
    if (!data.lines[c.lineIndex] || JSON.stringify(document.lines[c.lineIndex]) !== JSON.stringify(c.original) ||
        !validateLineChanges(c.changes) || !c.reason?.trim() || !c.evidence?.trim())
      throw fail("La correccion no coincide con la linea original.");
    Object.assign(data.lines[c.lineIndex], c.changes);
  }
  const continuations=(record.continuationMergeHistory||[]).filter(c=>c.documentId===record.id&&c.baseDigest===digest&&c.verifiedFromSource===true);
  const removed=new Set();
  for(const c of continuations){
   const from=document.lines[c.fromIndex],to=document.lines[c.toIndex];
   if(!from||!to||c.toIndex!==c.fromIndex-1||JSON.stringify(from)!==JSON.stringify(c.from)||JSON.stringify(to)!==JSON.stringify(c.to)||
      from.product_code!==null||from.quantity!==null||from.unit!==null||!/^\d+\s+CAJAS?$/i.test(from.description.trim())||
      !c.reason?.trim()||!c.evidence?.trim()||removed.has(c.fromIndex))throw fail("Continuacion incompatible con el documento.");
   data.lines[c.toIndex].description+=" "+from.description.trim();removed.add(c.fromIndex);
  }
  data.lines=data.lines.filter((_,i)=>!removed.has(i));
  return { data, corrections, continuations, revisions };
}

export function registerIssueResolution(record,document,issue,{reason,evidence}) {
 const digest=sha256(JSON.stringify(document));
 if(issue.digest!==digest || !(record.manualReviewIssueHistory||[]).some(r=>JSON.stringify(r)===JSON.stringify(issue)) || !reason?.trim() || !evidence?.trim())throw fail('Resolucion de incidencia invalida.');
 const entry={digest,issueDigest:sha256(JSON.stringify(issue)),at:new Date().toISOString(),reason,evidence};
 (record.reviewIssueResolutionHistory??=[]).push(entry);return entry;
}

export function registerLineVerification(record,document,{lineIndex,reason,evidence}) {
 const line=document.lines[lineIndex];
 if(!record.id||!Number.isInteger(lineIndex)||!line||!line.description?.trim()||!Number.isFinite(line.quantity)||line.quantity<=0||!line.unit?.trim()||!reason?.trim()||!evidence?.trim())
  throw fail("Verificacion de linea incompleta.");
 const entry={documentId:record.id,digest:sha256(JSON.stringify(document)),lineDigest:sha256(JSON.stringify(line)),lineIndex,
 fields:["product_code","description","quantity","unit"],at:new Date().toISOString(),verifiedFromSource:true,reason,evidence};
 (record.lineVerificationHistory??=[]).push(entry);return entry;
}
export function activeLineVerifications(record,document) {
 const digest=sha256(JSON.stringify(document));
 return (record.lineVerificationHistory||[]).filter(e=>e.documentId===record.id&&e.digest===digest&&e.verifiedFromSource===true&&
 document.lines[e.lineIndex]&&e.lineDigest===sha256(JSON.stringify(document.lines[e.lineIndex])));
}
export function registerContinuationMerge(record,document,{fromIndex,toIndex,reason,evidence}) {
 const from=document.lines[fromIndex],to=document.lines[toIndex];
 if(!record.id||!Number.isInteger(fromIndex)||!Number.isInteger(toIndex)||toIndex!==fromIndex-1||!from||!to||
 from.product_code!==null||from.quantity!==null||from.unit!==null||!/^\d+\s+CAJAS?$/i.test(from.description.trim())||
 !to.product_code||!Number.isFinite(to.quantity)||!reason?.trim()||!evidence?.trim())throw fail("La fila no es una continuacion de embalaje comprobada.");
 const entry={documentId:record.id,baseDigest:sha256(JSON.stringify(document)),fromIndex,toIndex,from:structuredClone(from),to:structuredClone(to),
 reason,evidence,at:new Date().toISOString(),verifiedFromSource:true};
 (record.continuationMergeHistory??=[]).push(entry);return entry;
}
