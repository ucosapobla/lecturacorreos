
import { sha256 } from "./storage.js";
import { fail } from "./config.js";
export function registerPackagingConfirmation(record, document, { lineIndex, productId, kgPerBox, productName, sourceUrl, reason, evidence }) {
 const line=document.lines[lineIndex];
 if(!record.id||!Number.isInteger(lineIndex)||!line||line.unit?.toLowerCase()!=="caja"||
    typeof productId!=="string"||!productId||!Number.isFinite(kgPerBox)||kgPerBox<=0||
    typeof productName!=="string"||!productName.trim()||!reason?.trim()||!evidence?.trim()||
    typeof sourceUrl!=="string"||!sourceUrl.startsWith("https://ucosapobla.com/es/"))
  throw fail("Confirmacion de embalaje incompleta o invalida.");
 const entry={documentId:record.id,digest:sha256(JSON.stringify(document)),lineDigest:sha256(JSON.stringify(line)),
  lineIndex,productId,productName,kgPerBox,sourceUrl,reason,evidence,confirmedByUser:true,at:new Date().toISOString()};
 (record.packagingConfirmationHistory??=[]).push(entry);return entry;
}
export function activePackagingConfirmations(record, document) {
 const digest=sha256(JSON.stringify(document)), latest=new Map();
 for(const entry of record.packagingConfirmationHistory||[]){
  if(entry.documentId===record.id&&entry.digest===digest&&entry.confirmedByUser===true&&
     document.lines[entry.lineIndex]&&entry.lineDigest===sha256(JSON.stringify(document.lines[entry.lineIndex])))
   latest.set(entry.lineIndex,entry);
 }
 return [...latest.values()];
}
