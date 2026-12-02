import { taxKey } from "./storage.js";
import { fail } from "./config.js";

export function validateOrderRules(config) {
  if (!config || !Array.isArray(config.rules)) throw fail("Configuracion de reglas de pedidos invalida.");
  if (config.order_currency && (!config.order_currency.id || !config.order_currency.confirmedByUser || !config.order_currency.reason?.trim() || !/^[A-Z]{3}$/.test(config.order_currency.currency))) throw fail("Regla general de moneda de pedidos invalida.");
  if(config.invoice_currency && (!config.invoice_currency.id||!config.invoice_currency.confirmedByUser||!config.invoice_currency.reason?.trim()||!/^[A-Z]{3}$/.test(config.invoice_currency.currency)||
    !Array.isArray(config.invoice_currency.business_tax_ids)||!config.invoice_currency.business_tax_ids.length||config.invoice_currency.business_tax_ids.some(t=>typeof t!=="string"||!taxKey(t))))
    throw fail("Regla de moneda de facturas invalida.");
  const ids = new Set();
  for (const rule of config.rules) {
    if (!rule.id || ids.has(rule.id) || !rule.confirmedByUser || !rule.reason?.trim() ||
        !Array.isArray(rule.business_tax_ids) || !rule.business_tax_ids.length ||
        !Array.isArray(rule.customer_tax_ids) || !rule.customer_tax_ids.length ||
        [...rule.business_tax_ids, ...rule.customer_tax_ids].some(id => typeof id !== "string" || !taxKey(id)) ||
        rule.customer_tax_ids.some(id => rule.business_tax_ids.some(own => taxKey(own) === taxKey(id))) ||
        !/^[A-Z]{3}$/.test(rule.currency)) throw fail("Regla de pedidos incompleta o ambigua.");
    ids.add(rule.id);
  }
}
export function applyOrderRules(original, config = { rules: [] }) {
  validateOrderRules(config);
  const data = structuredClone(original), adjustments = [];
  if(data.document_type==="invoice"){
   const rule=config.invoice_currency;
   if(rule&&rule.business_tax_ids.some(t=>taxKey(t)===taxKey(data.issuer.tax_id))){
    if(data.currency===null||(rule.currency==="EUR"&&["€","EURO","EUROS","eur"].includes(data.currency))){
     adjustments.push({ruleId:rule.id,reason:rule.reason,confirmedAt:rule.confirmedAt||null,field:"currency",original:data.currency,value:rule.currency});
     data.currency=rule.currency;
    }else if(data.currency!==rule.currency)data.review_notes.push("La moneda explicita contradice la moneda de facturas UCO confirmada por el usuario.");
   }
   return {data,adjustments};
  }
  if (data.document_type !== "order") return { data, adjustments };
  const globalCurrency = config.order_currency;
  if (globalCurrency) {
    if (data.currency === null || (globalCurrency.currency === "EUR" && ["€","EURO","EUROS","eur"].includes(data.currency))) {
      const originalCurrency=data.currency;
      adjustments.push({ ruleId:globalCurrency.id, reason:globalCurrency.reason, confirmedAt:globalCurrency.confirmedAt||null, field:"currency", original:originalCurrency, value:globalCurrency.currency });
      data.currency = globalCurrency.currency;
    } else if (data.currency !== globalCurrency.currency) data.review_notes.push("La moneda explicita contradice la moneda general de pedidos confirmada por el usuario.");
  }
  const matches = config.rules.filter(rule => {
    const parties = [data.issuer, data.recipient];
    return parties.some(p => rule.business_tax_ids.some(id => taxKey(id) === taxKey(p.tax_id))) &&
      parties.some(p => rule.customer_tax_ids.some(id => taxKey(id) === taxKey(p.tax_id)));
  });
  if (matches.length > 1) {
    data.review_notes.push("Varias reglas comerciales coinciden: revisar configuracion.");
    return { data, adjustments };
  }
  if (!matches.length) return { data, adjustments };
  const rule = matches[0];
  const set = (field, value) => {
    if (JSON.stringify(data[field]) === JSON.stringify(value)) return;
    adjustments.push({ ruleId: rule.id, reason: rule.reason, confirmedAt: rule.confirmedAt || null, field, original: data[field], value });
    data[field] = value;
  };
  const external = [data.issuer, data.recipient].find(p => rule.customer_tax_ids.some(id => taxKey(id) === taxKey(p.tax_id)));
  set("business_direction", "sale");
  if (!rule.customer_tax_ids.some(id => taxKey(id) === taxKey(data.customer.tax_id))) set("customer", structuredClone(external));
  if (data.currency === null) set("currency", rule.currency);
  else if (data.currency !== rule.currency) data.review_notes.push("La moneda explicita contradice la regla confirmada del cliente.");
  return { data, adjustments };
}
