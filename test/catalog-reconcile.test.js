
import test from "node:test";import assert from "node:assert/strict";
import {parsePackaging,jsonMass,unitFactor,productNameKey,prepareCatalogReconciliation} from "../src/catalog-reconcile.js";
test("Packaging distinguishes minimum order, case and inner bags",()=>{
 assert.deepEqual(parsePackaging("1 caja de 4 kg Caja de 4 bolsas de 1 kg").factors,{caja:4,bolsa:1});
 assert.deepEqual(parsePackaging("Unidad Mínima: 6 Sacos Sacos de 1kg").factors,{saco:1});
 assert.equal(parsePackaging("1 caja de 6 Unidades").factors.caja,undefined);
 assert.equal(jsonMass("4*2.5 KG."),10);assert.equal(jsonMass("4*2.5*80 KG"),null);
 assert.equal(unitFactor("CAJA10KG (10)",{factors:{caja:10}}),10);
 assert.equal(unitFactor("CAJA6KG (6)",{factors:{caja:10}}),null);
 assert.equal(unitFactor("PQ",{factors:{caja:4}}),null);
});
test("A numeric reference needs matching description; incompatible formats stay blocked",()=>{
 const catalog={products:[{id:"uco-09010156",name:"BONIATO DADOS 20x20",codes:["09010156"],aliases:[]},
 {id:"uco-09050100",name:"LECHE FRITA 1 KG",format_raw:"1 KG.",codes:["09050100"],aliases:[]}]};
 const web={products:[{reference:"09050100",name:"Leche Frita 45 gr.",description:"1 caja de 5 kg",url:"https://ucosapobla.com/es/x/1-a.html"}]};
 const docs=[{record:{id:"a"},data:{lines:[{product_code:"9010156",description:"ROMANESCU COL",unit:"CAJA",quantity:2}]}}];
 const r=prepareCatalogReconciliation(catalog,web,docs);
 assert.equal(r.findings[0].status,"name_mismatch");assert.equal(r.matchedLines,0);
 assert.equal(r.catalog.products[1].conversions.caja,undefined);
 assert.equal(r.conflicts[0].type,"format_difference");assert.equal(catalog.products[1].conversions,undefined);
 assert.notEqual(productNameKey("PATATA 3/8"),productNameKey("PATATA 10/10"));
});

test('A different pack weight in the order cannot acquire a catalog conversion',()=>{
const c={products:[{id:'p',name:'PATATA 25 KG',format_raw:'25 KG.',codes:['10'],aliases:[]}]};
const w={products:[{reference:'10',name:'Patata 25 kg',description:'1 saco de 25 kg',url:'https://ucosapobla.com/es/x/1-a.html'}]};
const r=prepareCatalogReconciliation(c,w,[{record:{id:'d'},data:{lines:[{product_code:'10',description:'PATATA 2 KG',quantity:3,unit:'saco'}]}}]);
assert.equal(r.findings[0].status,'line_format_difference');assert.equal(r.matchedLines,0);
});
