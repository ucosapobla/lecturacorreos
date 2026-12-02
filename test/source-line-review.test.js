
import test from "node:test";import assert from "node:assert/strict";
import {registerLineVerification,activeLineVerifications,registerContinuationMerge,applyLineCorrections} from "../src/document-review.js";
import {assess} from "../src/extract.js";
const doc=()=>({document_type:"order",business_direction:"sale",document_number:"P1",document_date:"2026-09-10",currency:"EUR",confidence:.95,review_notes:[],
 customer:{name:"Hotel",tax_id:"B123"},subtotal:null,tax:null,total:null,
 lines:[{product_code:"9012900",description:"MAZORCA",quantity:10,unit:"KILO",confidence:.8,line_net:null}]});
const settings={minConfidence:.85,businessNames:["UCO"],businessTaxIds:[]};
test("Verified source reading resolves only its line confidence; quantities and totals remain checked",()=>{
 const d=doc(),r={id:"target"};registerLineVerification(r,d,{lineIndex:0,reason:"Vista PDF",evidence:"p.1 10 KILO"});
 const verifiedLines=activeLineVerifications(r,d).map(x=>x.lineIndex);
 assert.equal(assess(d,settings,{verifiedLines}).length,0);assert.equal(d.lines[0].confidence,.8);
 assert.equal(activeLineVerifications({...r,id:"other"},d).length,0);
 const changed=structuredClone(d);changed.lines[0].quantity=0;
 assert.equal(activeLineVerifications(r,changed).length,0);
 assert.ok(assess(changed,settings,{verifiedLines}).some(n=>n.includes("Cantidad")));
 const money=structuredClone(d);money.subtotal=100;money.lines[0].line_net=10;
 assert.ok(assess(money,settings,{verifiedLines}).some(n=>n.includes("suma de lineas")));
});
test("Packaging continuation merges preserve evidence and cannot delete a product row",()=>{
 const d=doc();d.lines.push({product_code:null,description:"5 CAJAS",quantity:null,unit:null,confidence:.5});
 const r={id:"d"};registerContinuationMerge(r,d,{fromIndex:1,toIndex:0,reason:"Texto anidado PDF",evidence:"Pagina 1"});
 const result=applyLineCorrections(d,r);
 assert.equal(result.data.lines.length,1);assert.equal(result.data.lines[0].quantity,10);
 assert.equal(result.data.lines[0].description,"MAZORCA 5 CAJAS");assert.equal(d.lines.length,2);
 assert.equal(result.continuations.length,1);
 const real=doc();real.lines.push({...real.lines[0],description:"5 CAJAS"});
 assert.throws(()=>registerContinuationMerge({id:"x"},real,{fromIndex:1,toIndex:0,reason:"r",evidence:"e"}));
 assert.equal(applyLineCorrections(d,{...r,id:"other"}).data.lines.length,2);
});
