import Decimal from "decimal.js";
import { atomicJson, within } from "./storage.js";
import { fail, validDate } from "./config.js";
import fs from "node:fs/promises";

const add = (map, key, value) => map.set(key, new Decimal(map.get(key) || 0).plus(value).toString());
const amounts = map => Object.fromEntries([...map].sort().map(([k, v]) => [k, new Decimal(v).toNumber()]));
function accumulator() { return { documents: 0, unknownTotals: 0, totals: new Map(), totalCounts: new Map(), customers: new Set(), products: new Map() }; }
function append(a, doc) {
  a.documents++; a.customers.add(doc.customer.id);
  if (doc.data.total !== null) { add(a.totals, doc.data.currency || "UNKNOWN", doc.data.total); add(a.totalCounts, doc.data.currency || "UNKNOWN", 1); } else a.unknownTotals++;
  for (const line of doc.lines) {
    const p = line.product;
    if (!a.products.has(p.id)) a.products.set(p.id, { id: p.id, name: p.name, mapped: p.mapped, quantities: new Map(), netAmounts: new Map(), unknownAmountLines: 0, documents: new Set(), unknownQuantityLines: 0 });
    const item = a.products.get(p.id); item.documents.add(doc.id);
    if (line.line_net === null) item.unknownAmountLines++; else add(item.netAmounts, doc.data.currency || "UNKNOWN", line.line_net);
    if (p.quantity === null) item.unknownQuantityLines++; else add(item.quantities, p.unit, p.quantity);
  }
}
function serialized(a) {
  return { document_count: a.documents, customer_count: a.customers.size, amount_including_tax_by_currency: amounts(a.totals),
    mean_known_document_amount_by_currency: Object.fromEntries([...a.totals].map(([currency, amount]) => [currency, new Decimal(amount).div(a.totalCounts.get(currency)).toNumber()])),
    documents_without_total: a.unknownTotals, products: [...a.products.values()].map(p => ({
      id: p.id, name: p.name, mapped: p.mapped, quantity_by_unit: amounts(p.quantities), net_amount_by_currency: amounts(p.netAmounts), unknown_amount_lines: p.unknownAmountLines,
      document_count: p.documents.size, unknown_quantity_lines: p.unknownQuantityLines,
    })).sort((a, b) => b.document_count - a.document_count || a.name.localeCompare(b.name)) };
}
function basket(doc) {
  const map = new Map();
  for (const line of doc.lines) {
    const key = line.product.id + "|" + line.product.unit;
    if (!map.has(key)) map.set(key, { id: line.product.id, name: line.product.name, unit: line.product.unit, quantity: new Decimal(0), known: true });
    const item = map.get(key);
    if (line.product.quantity === null) item.known = false; else item.quantity = item.quantity.plus(line.product.quantity);
  }
  return map;
}
export function buildReport(documents, { basis = "order", from = null, to = null, demo = false } = {}) {
  if (!["order", "invoice"].includes(basis)) throw fail("basis debe ser order o invoice.");
  if ((from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to)) throw fail("Intervalo de informe invalido.");
  const selected = documents.filter(d => d.status === "accepted" && d.data.document_type === basis && d.data.business_direction === "sale" && validDate(d.data.document_date) &&
    (!from || d.data.document_date >= from) && (!to || d.data.document_date <= to));
  const global = accumulator(), customers = new Map(), sectors = new Map(), monthly = new Map(), histories = new Map();
  for (const doc of selected) {
    const customerId = doc.customer.id, sector = doc.customer.sector, month = doc.data.document_date.slice(0, 7);
    if (!customers.has(customerId)) customers.set(customerId, { info: doc.customer, agg: accumulator(), dates: [], monthly: new Map() });
    if (!sectors.has(sector)) sectors.set(sector, { ...accumulator(), monthly: new Map() });
    if (!sectors.get(sector).monthly.has(month)) sectors.get(sector).monthly.set(month, accumulator());
    if (!monthly.has(month)) monthly.set(month, accumulator());
    const customer = customers.get(customerId);
    if (!customer.monthly.has(month)) customer.monthly.set(month, accumulator());
    append(global, doc); append(customer.agg, doc); append(sectors.get(sector), doc); append(sectors.get(sector).monthly.get(month), doc); append(monthly.get(month), doc); append(customer.monthly.get(month), doc);
    customer.dates.push(doc.data.document_date);
    if (!histories.has(customerId)) histories.set(customerId, []);
    histories.get(customerId).push(doc);
  }
  const changes = [];
  for (const [customerId, history] of histories) {
    history.sort((a, b) => a.data.document_date.localeCompare(b.data.document_date) || String(a.data.document_number).localeCompare(String(b.data.document_number)) || a.id.localeCompare(b.id));
    for (let i = 1; i < history.length; i++) {
      const previous = history[i - 1], current = history[i], before = basket(previous), after = basket(current);
      const change = { customer_id: customerId, customer_name: current.customer.name, sector: current.customer.sector,
        previous_document: previous.data.document_number, previous_date: previous.data.document_date,
        current_document: current.data.document_number, current_date: current.data.document_date,
        added_vs_previous: [], not_in_next_document: [], quantity_changes: [] };
      for (const [key, p] of after) {
        if (!before.has(key)) change.added_vs_previous.push({ id: p.id, name: p.name, unit: p.unit });
        else {
          const old = before.get(key);
          if (old.known && p.known && !old.quantity.equals(p.quantity)) change.quantity_changes.push({
            id: p.id, name: p.name, unit: p.unit, previous: old.quantity.toNumber(), current: p.quantity.toNumber(),
            difference: p.quantity.minus(old.quantity).toNumber(),
          });
        }
      }
      for (const [key, p] of before) if (!after.has(key)) change.not_in_next_document.push({ id: p.id, name: p.name, unit: p.unit });
      changes.push(change);
    }
  }
  const statusCounts = {};
  for (const d of documents) statusCounts[d.status] = (statusCounts[d.status] || 0) + 1;
  const byCustomer = [...customers.values()].map(c => {
    const days = [...new Set(c.dates)].sort();
    const gaps = days.slice(1).map((date, i) => (Date.parse(date) - Date.parse(days[i])) / 86400000);
    return { customer: c.info, ...serialized(c.agg), first_document_date: days[0], last_document_date: days.at(-1),
      mean_days_between_observed_purchase_days: gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null,
      monthly: [...c.monthly].sort().map(([month, value]) => ({ month, ...serialized(value) })) };
  }).sort((a, b) => b.document_count - a.document_count);
  return { schema_version: 1, generated_at: new Date().toISOString(), synthetic_data: demo,
    basis, date_range: { from, to }, status_counts: statusCounts, general: serialized(global),
    by_customer: byCustomer, by_sector: [...sectors].sort().map(([sector, value]) => ({ sector, ...serialized(value), monthly: [...value.monthly].sort().map(([month, agg]) => ({ month, ...serialized(agg) })) })),
    monthly: [...monthly].sort().map(([month, value]) => ({ month, ...serialized(value) })), changes,
    limitations: [
      "Solo se cuentan documentos aceptados de un tipo: order o invoice. No se suman pedidos con sus facturas.",
      "Los importes documentales no prueban cobros. Abonos y albaranes quedan fuera; este informe no calcula ingresos netos contables.",
      "La ausencia en el siguiente documento no demuestra una baja definitiva del producto; tampoco la primera aparicion prueba un alta de catalogo.",
      "Solo se convierten unidades mediante equivalencias expresamente configuradas. Las monedas no se suman entre si.",
      "Los sectores proceden del catalogo de clientes. Un cliente sin clasificar no se asigna automaticamente por su nombre.",
      "Los datos dependen de los PDF recibidos, el intervalo de descarga y la revision de la extraccion; no representan necesariamente todas las compras.",
    ] };
}
export async function writeReport(store, report) {
  report.pipeline_coverage = {
    downloaded_unique_pdfs: Object.keys(store.state.documents).length,
    awaiting_extraction: Object.values(store.state.documents).filter(d => !d.extraction && !d.extractionBlock).length,
    blocked_pdfs: Object.values(store.state.documents).filter(d => d.extractionBlock).length,
    documents_with_extraction_errors: Object.values(store.state.documents).filter(d => d.lastError && !d.extractionBlock).length,
    oversized_messages: Object.values(store.state.messages).filter(m => m.status === "oversize").length,
    messages_with_attachment_errors: Object.values(store.state.messages).filter(m => m.status === "attachment_errors").length,
  };
  const dir = within(store.root, "reports", report.basis);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await atomicJson(within(dir, "report.json"), report);
  const html = [
    "<!doctype html><html lang='es'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>",
    "<title>UCO - Analisis de pedidos</title><style>body{font:16px system-ui;background:#f3f5f7;color:#172b3a;margin:0;padding:32px;max-width:1280px}h1{margin-top:0}section{background:white;padding:24px;border-radius:12px;margin:20px 0;overflow:auto}table{border-collapse:collapse;width:100%;font-size:14px}td,th{padding:10px;text-align:left;border-bottom:1px solid #ddd}select{padding:8px}small{color:#566}#demo{color:#a20;font-weight:bold}.metric{font-size:25px}</style>",
    "<h1>UCO · Analisis documental</h1><p id='demo'></p><p id='context'></p><section id='summary'></section>",
    "<section><h2>Clientes y sectores</h2><label>Sector <select id='sector'><option value=''>Todos</option></select></label><div id='customers'></div></section>",
    "<section><h2>Resumen por sector</h2><div id='sectors'></div></section>",
    "<section><h2>Evolucion mensual</h2><div id='monthly'></div></section><section><h2>Productos observados</h2><div id='products'></div></section>",
    "<section><h2>Cambios entre documentos consecutivos</h2><p>Observaciones del historial, no bajas definitivas.</p><div id='changes'></div></section>",
    "<section><h2>Interpretacion y limites</h2><ul id='limits'></ul></section>",
    "<script id='data' type='application/json'>" + JSON.stringify(report).replaceAll("<", "\\u003c") + "</script>",
    "<script>",
    "const d=JSON.parse(document.getElementById('data').textContent);",
    "const el=id=>document.getElementById(id);const fmt=o=>Object.entries(o||{}).map(([k,v])=>v+' '+k).join('; ')||'Sin importe';",
    "function table(target,headers,rows){const t=document.createElement('table'),tr=document.createElement('tr');for(const h of headers){const c=document.createElement('th');c.textContent=h;tr.append(c);}t.append(tr);for(const row of rows){const r=document.createElement('tr');for(const value of row){const c=document.createElement('td');c.textContent=value??'Sin dato';r.append(c);}t.append(r);}el(target).replaceChildren(t);}",
    "el('demo').textContent=d.synthetic_data?'DEMOSTRACION: todos los documentos son ficticios.':'';",
    "el('context').textContent='Base: '+(d.basis==='order'?'pedidos':'facturas')+' · Generado: '+d.generated_at;",
    "el('summary').textContent=d.general.document_count+' documentos aceptados · '+d.general.customer_count+' clientes · Importes: '+fmt(d.general.amount_including_tax_by_currency)+' · Sin total: '+d.general.documents_without_total+' · PDF pendientes de extraer: '+d.pipeline_coverage.awaiting_extraction+' · Errores de extraccion: '+d.pipeline_coverage.documents_with_extraction_errors;",
    "for(const s of d.by_sector){const option=document.createElement('option');option.value=s.sector;option.textContent=s.sector;el('sector').append(option);}",
    "function render(){const sector=el('sector').value;const customers=d.by_customer.filter(c=>!sector||c.customer.sector===sector);table('customers',['Cliente','Sector','Documentos','Importe con impuestos','Primero','Ultimo','Dias medios entre compras observadas'],customers.map(c=>[c.customer.name,c.customer.sector,c.document_count,fmt(c.amount_including_tax_by_currency),c.first_document_date,c.last_document_date,c.mean_days_between_observed_purchase_days?.toFixed(1)]));table('changes',['Cliente','Anterior','Siguiente','Aparecen','No incluidos','Cambian cantidad'],d.changes.filter(c=>!sector||c.sector===sector).slice(-200).map(c=>[c.customer_name,c.previous_date+' '+c.previous_document,c.current_date+' '+c.current_document,c.added_vs_previous.map(p=>p.name).join('; '),c.not_in_next_document.map(p=>p.name).join('; '),c.quantity_changes.map(p=>p.name+': '+p.previous+' → '+p.current+' '+p.unit).join('; ')]));}",
    "el('sector').addEventListener('change',render);render();",
    "table('sectors',['Sector','Clientes','Documentos','Importe con impuestos'],d.by_sector.map(s=>[s.sector,s.customer_count,s.document_count,fmt(s.amount_including_tax_by_currency)]));",
    "table('monthly',['Mes','Documentos','Clientes','Importe con impuestos'],d.monthly.map(m=>[m.month,m.document_count,m.customer_count,fmt(m.amount_including_tax_by_currency)]));",
    "table('products',['Producto','Documentos','Cantidades por unidad','Importe neto','Catalogado'],d.general.products.map(p=>[p.name,p.document_count,fmt(p.quantity_by_unit),fmt(p.net_amount_by_currency),p.mapped?'Si':'No']));",
    "for(const note of d.limitations){const li=document.createElement('li');li.textContent=note;el('limits').append(li);}",
    "</script></html>",
  ].join("\n");
  await fs.writeFile(within(dir, "informe.html"), html, { mode: 0o600 });
  return { json: within(dir, "report.json"), html: within(dir, "informe.html") };
}
