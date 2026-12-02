
import test from "node:test";import assert from "node:assert/strict";
import {registerPackagingConfirmation,activePackagingConfirmations} from "../src/packaging-review.js";
import {resolveProduct} from "../src/extract.js";
const line=()=>({product_code:"09010401",description:"COLIFLOR CONG KG 1 CAJA",quantity:1,unit:"caja"});
const catalog={products:[{id:"uco-09010401",name:"Coliflor",codes:["09010401"],aliases:["COLIFLOR CONG KG 1 CAJA"],base_unit:"kg",conversions:{kilo:1,kg:1}}]};
function setup(){const d={lines:[line()]},r={id:"target"};const e=registerPackagingConfirmation(r,d,{lineIndex:0,productId:"uco-09010401",kgPerBox:10,productName:"Coliflor Floretes",sourceUrl:"https://ucosapobla.com/es/inicio/163-coliflor-floretes.html",reason:"Usuario confirma una caja y peso web",evidence:"PDF y ficha UCO"});return {d,r,e};}
test("Order-specific packaging keeps one box and derives ten kg without changing other documents",()=>{
 const {d,r,e}=setup();const result=resolveProduct(d.lines[0],catalog,{confirmedPackaging:e});
 assert.equal(d.lines[0].quantity,1);assert.equal(d.lines[0].unit,"caja");
 assert.equal(result.quantity,10);assert.equal(result.unit,"kg");assert.equal(result.name,"Coliflor Floretes");
 assert.equal(resolveProduct(d.lines[0],catalog).quantity,1);assert.equal(resolveProduct(d.lines[0],catalog).unit,"caja");
 assert.equal(activePackagingConfirmations({...r,id:"other"},d).length,0);
 assert.equal(activePackagingConfirmations(r,{lines:[{...d.lines[0],quantity:2}]}).length,0);
});
test("A kilogram line cannot be multiplied again by a packaging confirmation",()=>{
 const {e}=setup();assert.throws(()=>resolveProduct({...line(),quantity:10,unit:"KG"},catalog,{confirmedPackaging:e}));
 assert.throws(()=>resolveProduct(line(),{products:[]},{confirmedPackaging:e}));
 assert.throws(()=>registerPackagingConfirmation({id:"x"},{lines:[{...line(),unit:"KG"}]},{lineIndex:0,productId:"p",kgPerBox:10}));
 const kg=resolveProduct({...line(),quantity:12.15,unit:"KILO"},catalog);
 assert.equal(kg.quantity,12.15);assert.equal(kg.unit,"kg");
});
