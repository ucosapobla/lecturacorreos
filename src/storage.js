import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fail } from "./config.js";

export const sha256 = value => createHash("sha256").update(value).digest("hex");
export const normalize = value => String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export const taxKey = value => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
export function slug(value) {
  let s = normalize(value).replaceAll(" ", "-").slice(0, 65) || "sin-nombre";
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(s)) s = "cliente-" + s;
  return s;
}
export function within(root, ...parts) {
  const destination = path.resolve(root, ...parts);
  const rel = path.relative(path.resolve(root), destination);
  if (rel.startsWith(".." + path.sep) || rel === ".." || path.isAbsolute(rel)) throw fail("Ruta fuera de la carpeta de datos.");
  return destination;
}
export async function atomicJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  await fs.writeFile(temp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  await fs.rename(temp, file);
}
export async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT" && fallback !== undefined) return fallback; throw error; }
}
export const emptyState = () => ({ version: 1, documents: {}, messages: {} });
export function validateCatalogs(customers, products) {
  for (const [label, rows] of [["customers", customers.customers], ["products", products.products]]) {
    if (!Array.isArray(rows)) throw fail("Catalogo " + label + " invalido: se esperaba una lista.");
    const ids = new Set();
    for (const row of rows) {
      if (!row || typeof row.id !== "string" || !row.id.trim() || typeof row.name !== "string" || !row.name.trim() || ids.has(row.id)) throw fail("Catalogo " + label + ": nombre o id invalido/duplicado.");
      ids.add(row.id);
      for (const key of ["aliases", "tax_ids", "emails", "codes"]) if (row[key] !== undefined && (!Array.isArray(row[key]) || row[key].some(v => typeof v !== "string"))) throw fail("Lista invalida en catalogo " + label + ".");
      if (row.conversions && Object.values(row.conversions).some(n => typeof n !== "number" || !Number.isFinite(n) || n <= 0)) throw fail("Las conversiones deben ser numeros positivos.");
    }
  }
}
export async function openStore(root) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const lockPath = within(root, ".run.lock");
  let lock;
  try { lock = await fs.open(lockPath, "wx", 0o600); }
  catch (error) { if (error.code === "EEXIST") throw fail("Ya hay una ejecucion o un bloqueo pendiente en " + lockPath + ". Revisar el PID antes de retirar un bloqueo tras un cierre inesperado."); throw error; }
  await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  try {
    const store = {
      root, state: await readJson(within(root, "state.json"), emptyState()),
      customers: await readJson(within(root, "config", "customers.json"), { customers: [] }),
      products: await readJson(within(root, "config", "products.json"), { products: [] }),
      orderRules: await readJson(within(root, "config", "order-rules.json"), { rules: [] }),
      async save() { await atomicJson(within(root, "state.json"), this.state); },
      async close() { try { await lock.close(); } finally { await fs.unlink(lockPath); } },
    };
    validateCatalogs(store.customers, store.products);
    if (store.state.version !== 1) throw fail("Version de estado incompatible.");
    return store;
  } catch (error) { await lock.close(); await fs.unlink(lockPath); throw error; }
}
export async function initConfig(root) {
  for (const [name, data] of [
    ["order-rules", { rules: [] }],
    ["customers", { customers: [], example: { id: "cliente-001", name: "Nombre del cliente", tax_ids: ["CIF_CLIENTE"], emails: ["pedidos@cliente.es"], aliases: [], sector: "restauracion" }, sectors: ["hosteleria", "restauracion", "supermercados", "otros", "sin_clasificar"] }],
    ["products", { products: [], example: { id: "producto-001", name: "Nombre de producto", codes: ["CODIGO"], aliases: ["descripcion exacta"], base_unit: "kg", conversions: { kg: 1, "caja 5 kg": 5 } } }],
  ]) {
    const file = within(root, "config", name + ".json");
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try { await fs.writeFile(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
}
export async function savePdf(store, buffer, source, settings) {
  if (buffer.length > settings.maxPdfBytes) throw fail("PDF supera MAX_PDF_MB.");
  if (!buffer.subarray(0, 1024).includes(Buffer.from("%PDF-"))) throw fail("Adjunto no es un PDF.");
  const id = sha256(buffer);
  const existing = store.state.documents[id];
  const sourceKey = sha256(JSON.stringify(source));
  if (existing) {
    if (!existing.sources.some(item => item.key === sourceKey)) existing.sources.push({ key: sourceKey, ...source });
    await store.save(); return { id, duplicate: true };
  }
  const sender = (source.from || "sin-remitente").toLowerCase();
  const customer = store.customers.customers.filter(c => (c.emails || []).some(e => e.toLowerCase() === sender));
  const provisional = customer.length === 1 ? "clientes/" + slug(customer[0].name) + "--" + sha256(customer[0].id).slice(0, 10) :
    "_pendientes/" + slug(sender.split("@")[0]) + "--" + sha256(sender).slice(0, 10);
  const relative = provisional + "/pdfs/" + id + ".pdf";
  const file = within(store.root, relative);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  try { await fs.writeFile(file, buffer, { flag: "wx", mode: 0o600 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  store.state.documents[id] = { id, sha256: id, pdf: relative, status: "downloaded", downloadedAt: new Date().toISOString(),
    sources: [{ key: sourceKey, ...source }], provisionalCustomer: customer.length === 1 ? customer[0].id : null };
  await store.save(); return { id, duplicate: false };
}
