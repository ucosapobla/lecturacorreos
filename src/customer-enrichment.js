import fs from "node:fs/promises";
import path from "node:path";
import { atomicJson, sha256, within } from "./storage.js";
import { fail, validDate } from "./config.js";

const emailKey = value => String(value || "").trim().toLowerCase();
export function normalizeCommunication(source) {
  if (!source || !Array.isArray(source.ranking)) throw fail("El resumen debe contener ranking de remitentes.");
  const seen = new Set();
  const senders = source.ranking.map(row => {
    const email = emailKey(row.email);
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || seen.has(email) || !Number.isSafeInteger(row.mensajes) || row.mensajes < 0) throw fail("Ranking de remitentes invalido o duplicado.");
    seen.add(email);
    const daily = source.evolucion_remitentes?.[row.email] || source.evolucion_remitentes?.[email] || null;
    const dates = daily ? Object.entries(daily).map(([date, count]) => {
      if (!validDate(date) || !Number.isSafeInteger(count) || count < 0) throw fail("Serie diaria de remitente invalida.");
      return { date, count };
    }).filter(row => row.count > 0).sort((a,b) => a.date.localeCompare(b.date)) : [];
    const dated = dates.reduce((n, row) => n + row.count, 0);
    if (!Number.isSafeInteger(dated) || dated > row.mensajes) throw fail("La serie diaria supera el total del remitente.");
    return { email, domain: email.split("@")[1], received_messages: row.mensajes, first_observed_date: dates[0]?.date || null,
      last_observed_date: dates.at(-1)?.date || null, messages_with_dates: dated, daily: dates };
  });
  return { schema_version: 1, senders };
}
export function buildCustomerEnrichment(store, source, ownEmails = []) {
  const ignored = new Set(ownEmails.map(emailKey));
  const customerInfo = new Map(), observations = new Map(), configured = new Map();
  const add = (map, email, id) => { if (!map.has(email)) map.set(email, new Set()); map.get(email).add(id); };
  for (const c of store.customers.customers) {
    customerInfo.set(c.id, { id: c.id, name: c.name, sector: c.sector || "sin_clasificar" });
    for (const email of c.emails || []) add(configured, emailKey(email), c.id);
  }
  for (const d of Object.values(store.state.documents)) {
    if (d.status !== "accepted" || !d.customer) continue;
    if (!customerInfo.has(d.customer.id)) customerInfo.set(d.customer.id, d.customer);
    for (const s of d.sources) if (s.from) add(observations, emailKey(s.from), d.customer.id);
  }
  const rows = source.senders.filter(s => !ignored.has(s.email)).map(s => {
    const explicit = configured.get(s.email) || new Set(), observed = observations.get(s.email) || new Set();
    const all = new Set([...explicit, ...observed]);
    const match_status = all.size > 1 ? "ambiguous" : explicit.size === 1 ? "catalog" : observed.size === 1 ? "candidate" : "unmatched";
    return { ...s, match_status, customers: [...all].sort().map(id => customerInfo.get(id)),
      basis: match_status === "catalog" ? "Correo configurado en el catalogo" : match_status === "candidate" ? "Remitente asociado a un unico cliente entre los PDF aceptados; requiere confirmacion" : match_status === "ambiguous" ? "Direccion asociada a varios clientes; no atribuir automaticamente" : "Sin coincidencia exacta" };
  });
  const counts = {};
  for (const row of rows) counts[row.match_status] = (counts[row.match_status] || 0) + 1;
  return { schema_version: 1, generated_at: new Date().toISOString(), source: source.provenance || null, counts, senders: rows,
    limitations: ["Mensajes recibidos no equivale a pedidos, ventas ni clientes activos.", "Los nombres proceden del catalogo y los PDF, no se inventan desde una direccion de correo.",
      "Un dominio compartido no identifica una empresa. No se agrupan empresas por Gmail ni por similitud de nombre.", "Las coincidencias candidatas requieren confirmacion en customers.json. Una direccion puede reenviar pedidos de distintos clientes.",
      "El periodo del resumen de correos puede diferir del periodo descargado de pedidos. No se comparan tasas entre periodos automaticamente.", "Las fechas describen comunicacion observada. Varios remitentes pueden pertenecer al mismo mensaje; no sumar sus recuentos como mensajes unicos."] };
}
const escape = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
export function enrichmentHtml(report) {
  const labels = { catalog: "Catalogo", candidate: "Candidato: confirmar", ambiguous: "Ambiguo", unmatched: "Sin asociar" };
  const rows = report.senders.map(s => "<tr>" + [s.email, s.domain, s.customers.map(c=>c.name).join(" / "), labels[s.match_status], s.received_messages, s.first_observed_date, s.last_observed_date].map(v=>"<td>"+escape(v)+"</td>").join("") + "</tr>").join("");
  return "<!doctype html><html lang='es'><meta charset='utf-8'><title>UCO · Correos y clientes</title><style>body{font:16px system-ui;margin:32px;color:#172b3a}table{border-collapse:collapse}td,th{padding:10px;border-bottom:1px solid #ddd;text-align:left}li{margin:10px}</style><h1>Correos y clientes</h1><p>Coincidencias con el catalogo y los PDF aceptados. Los candidatos necesitan confirmacion.</p><table><thead><tr>" + ["Correo","Dominio","Cliente observado","Vinculo","Mensajes recibidos","Primera fecha","Ultima fecha"].map(h=>"<th>"+h+"</th>").join("") + "</tr></thead><tbody>" + rows + "</tbody></table><h2>Interpretacion</h2><ul>" + report.limitations.map(l=>"<li>"+escape(l)+"</li>").join("") + "</ul></html>";
}
export async function importCommunication(store, input, ownEmails = []) {
  if (typeof input !== "string") throw fail("Falta --input con la ruta de resumen.json.");
  const file = path.resolve(input), stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 30 * 1024 * 1024) throw fail("El resumen debe ser un JSON de hasta 30 MB.");
  const raw = await fs.readFile(file);
  let parsed; try { parsed = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, "")); } catch { throw fail("resumen.json no contiene JSON valido."); }
  const source = normalizeCommunication(parsed);
  source.provenance = { filename: path.basename(file), sha256: sha256(raw), imported_at: new Date().toISOString() };
  const report = buildCustomerEnrichment(store, source, ownEmails);
  await atomicJson(within(store.root, "contacts", "communication-source.json"), source);
  const json = within(store.root, "reports", "clients", "communication.json"), html = within(store.root, "reports", "clients", "clientes-correos.html");
  await atomicJson(json, report); await fs.writeFile(html, enrichmentHtml(report), { mode: 0o600 });
  return { json, html, sender_count: report.senders.length, counts: report.counts };
}
