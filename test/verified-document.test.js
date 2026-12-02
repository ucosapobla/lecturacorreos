
import test from "node:test";import assert from "node:assert/strict";
import {OrderDocument,assess} from "../src/extract.js";
import {registerDocumentRevision,applyDocumentRevisions,registerSourceReturn,activeSourceReturn} from "../src/verified-document.js";
import {applyOrderRules} from "../src/order-rules.js";
const doc=()=>({document_type:"invoice",business_direction:"sale",document_number:"I1",order_reference:null,document_date:"2026-07-31",currency:null,
 issuer:{name:"UCO",tax_id:"A07478365"},recipient:{name:"Hotel",tax_id:"B123"},customer:{name:"Hotel",tax_id:"B123"},subtotal:10,tax:1,total:11,
 lines:[{product_code:"A",description:"Producto",quantity:10,unit:"KG",unit_price:1,line_net:10,source_page:1,confidence:.95}],confidence:.95,review_notes:[]});
const rule={rules:[],invoice_currency:{id:"eur-invoice",currency:"EUR",business_tax_ids:["A07478365"],confirmedByUser:true,reason:"Usuario confirma facturas UCO EUR"}};
test("Invoice currency applies only to confirmed own issuer and preserves foreign conflicts",()=>{
 const d=doc();assert.equal(applyOrderRules(d,rule).data.currency,"EUR");assert.equal(d.currency,null);
 assert.equal(applyOrderRules({...d,issuer:{name:"Provider",tax_id:"B123"}},rule).data.currency,null);
 const foreign=applyOrderRules({...d,currency:"USD"},rule).data;assert.equal(foreign.currency,"USD");assert.ok(foreign.review_notes.length);
});
test("A full source revision preserves its extraction and never bypasses financial assessment",()=>{
 const d=doc(),r={id:"target"};
 registerDocumentRevision(r,d,{changes:{lines:[{...d.lines[0],quantity:5,line_net:5}]},reason:"PDF complete",evidence:"p.1"});
 const result=applyDocumentRevisions(d,r);assert.equal(d.lines[0].quantity,10);assert.equal(result.data.lines[0].quantity,5);
 assert.equal(applyDocumentRevisions(d,{...r,id:"other"}).data.lines[0].quantity,10);
 assert.ok(assess({...result.data,currency:"EUR"},{minConfidence:.85,businessNames:["UCO"],businessTaxIds:["A07478365"]}).some(x=>x.includes("suma de lineas")));
 assert.throws(()=>registerDocumentRevision(r,d,{changes:{business_direction:"purchase"},reason:"x",evidence:"x"}));
});
test("An explicit negative order is separated as a return request, never converted into a positive sale or credit note",()=>{
 const d=doc();d.document_type="order";d.lines[0].quantity=-20;const r={id:"r"};
 registerSourceReturn(r,d,{reason:"Devolucion",evidence:"PDF dice devolucion de 2 cajas"});
 assert.equal(activeSourceReturn(r,d).kind,"return_request");assert.equal(d.document_type,"order");assert.equal(d.lines[0].quantity,-20);
 assert.equal(activeSourceReturn({...r,id:"other"},d),null);
 assert.throws(()=>registerSourceReturn(r,{...d,lines:[{...d.lines[0],quantity:20}]},{reason:"x",evidence:"x"}));
});
