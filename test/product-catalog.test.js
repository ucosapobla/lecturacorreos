import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProduct } from '../src/extract.js';
import { importProductCatalog } from '../src/product-catalog.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const p = {id:'uco-09050050',name:'CHURROS LAZO 4 KG',codes:['09050050'],match_policy:'exact_code_and_description',base_unit:'kg',conversions:{caja:4,kg:1}};
const line = {product_code:'09050050',description:'CHURROS LAZO 4 KG',quantity:3,unit:'caja',unit_price:2.15};
test('Only corroborated products convert boxes; packages and prices remain literal',()=>{
 const r=resolveProduct(line,{products:[p]}); assert.equal(r.quantity,12); assert.equal(r.unit,'kg');
 assert.equal(line.quantity,3); assert.equal(line.unit_price,2.15);
 assert.equal(resolveProduct({...line,unit:'PQ'},{products:[p]}).quantity,3);
 for(const row of [{...line,description:'OTHER'},{...line,product_code:null},{...line,product_code:'CLIENT-SKU'},{...line,description:'CHURROS LAZO 10 KG'}]) {
 const v=resolveProduct(row,{products:[p]}); assert.equal(v.mapped,false); assert.equal(v.unitConversionApplied,false); assert.equal(v.quantity,3); }
});
test('Partial import retains manual changes, does not infer weights, rejects invalid input',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'uco-catalog-'));
 try {
 const input=path.join(root,'catalog.json');
 await fs.writeFile(input,JSON.stringify([{reference:'09050050',productName:'CHURROS LAZO 4 KG',format:'4 KG.',price:2.15},{reference:'123',productName:'OTHER',format:'4*2.5 KG',price:10}]));
 const store={root,state:{documents:{}},products:{products:[]}};
 const r=await importProductCatalog(store,input); assert.equal(r.added,2); assert.equal(r.verifiedPackaging,1);
 assert.equal(store.products.products[1].conversions,undefined);
 assert.equal(store.products.products[0].listed_price.basis,'not_specified');
 store.products.products[0].aliases.push('MANUAL');
 assert.equal((await importProductCatalog(store,input)).added,0);
 assert.deepEqual(store.products.products[0].aliases,['MANUAL']);
 const before=await fs.readFile(path.join(root,'config','products.json'),'utf8');
 await fs.writeFile(input,JSON.stringify([{reference:'123',productName:'BAD',format:'4 KG',price:-1}]));
 await assert.rejects(importProductCatalog(store,input));
 assert.equal(await fs.readFile(path.join(root,'config','products.json'),'utf8'),before);
 } finally { await fs.rm(root,{recursive:true,force:true}); }
});
