
import test from "node:test";
import assert from "node:assert/strict";
import {registerLineCorrection,applyLineCorrections} from "../src/document-review.js";
const original=()=>({document_number:"PEDIDO-EJEMPLO-001",lines:[{product_code:"09050050",description:"CHURROS LAZO (pq-4kg) PQ",quantity:6,unit:"PQ",unit_price:null}]});
test("A user-confirmed correction preserves source and applies only to its document and exact input",()=>{
 const record={id:"target"},data=original();
 registerLineCorrection(record,data,{lineIndex:0,changes:{quantity:3,unit:"caja"},reason:"Usuario confirma 3 cajas",evidence:"Confirmacion en chat; caja de 4 kg segun UCO"});
 const result=applyLineCorrections(data,record);
 assert.equal(result.data.lines[0].quantity,3);assert.equal(result.data.lines[0].unit,"caja");
 assert.equal(data.lines[0].quantity,6);assert.equal(data.lines[0].unit,"PQ");
 assert.equal(result.data.lines[0].unit_price,null);
 assert.equal(applyLineCorrections(data,{...record,id:"other"}).corrections.length,0);
 assert.equal(applyLineCorrections({...data,document_number:"OTHER"},record).corrections.length,0);
 assert.equal(applyLineCorrections(result.data,record).corrections.length,0);
});
test("Line corrections reject prices, negative quantities and absent evidence",()=>{
 for(const changes of [{unit_price:2},{quantity:0},{quantity:-1},{unit:""},{quantity:NaN}]){
 assert.throws(()=>registerLineCorrection({id:"x"},original(),{lineIndex:0,changes,reason:"r",evidence:"e"}));
 }
 assert.throws(()=>registerLineCorrection({id:"x"},original(),{lineIndex:0,changes:{quantity:3},reason:"r",evidence:""}));
});

test('Issue resolutions clear one exact issue and retain unrelated or changed-data issues',async()=>{
 const {registerReviewIssue,registerIssueResolution,activeReviewIssues}=await import('../src/document-review.js');
 const d=original(),r={id:'d'};const a=registerReviewIssue(r,d,{reason:'pack',evidence:'PDF'});
 registerReviewIssue(r,d,{reason:'other',evidence:'PDF'});
 registerIssueResolution(r,d,a,{reason:'4 kg confirmed',evidence:'UCO web'});
 assert.deepEqual(activeReviewIssues(r,d).map(x=>x.reason),['other']);
 assert.throws(()=>registerIssueResolution(r,{...d,document_number:'other'},a,{reason:'r',evidence:'e'}));
});

test('A source-verified correction records provenance instead of claiming user confirmation',()=>{
const r={id:'d'},d=original();const e=registerLineCorrection(r,d,{lineIndex:0,changes:{unit:'KG',product_code:'09050050'},reason:'Columnas PDF verificadas',evidence:'Pagina 1, Codigo proveedor y U.M.',confirmation:'source_verified'});
assert.equal(e.confirmedByUser,false);assert.equal(e.verifiedFromSource,true);assert.equal(applyLineCorrections(d,r).data.lines[0].unit,'KG');
});
