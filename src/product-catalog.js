import fs from "node:fs/promises";
import path from "node:path";
import { fail } from "./config.js";
import { atomicJson, normalize, sha256, validateCatalogs, within } from "./storage.js";
import { resolveProduct } from "./extract.js";

export async function importProductCatalog(store, input) {
  if (typeof input !== "string") throw fail("Falta --input=CATALOGO_JSON.");
  const bytes = await fs.readFile(path.resolve(input));
  const rows = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  if (!Array.isArray(rows) || !rows.length) throw fail("Se esperaba un catalogo no vacio.");
  const references = new Set();
  for (const row of rows) {
    if (!row || typeof row.reference !== "string" || !/^\d+$/.test(row.reference) ||
        references.has(row.reference) || typeof row.productName !== "string" || !row.productName.trim() ||
        typeof row.format !== "string" || typeof row.price !== "number" || !Number.isFinite(row.price) || row.price < 0)
      throw fail("Referencia, nombre, formato o precio invalido/duplicado en catalogo.");
    references.add(row.reference);
  }
  const verified = JSON.parse(await fs.readFile(new URL("../resources/uco-packaging-verified.json", import.meta.url), "utf8"));
  const importedAt = new Date().toISOString(), sourceHash = sha256(bytes);
  const next = structuredClone(store.products);
  let added = 0, retained = 0;
  for (const row of rows) {
    const id = "uco-" + row.reference;
    // Existing entries may carry manual aliases or historical packaging; never overwrite them.
    if (next.products.some(p => p.id === id || (p.codes || []).some(c => normalize(c) === normalize(row.reference)))) { retained++; continue; }
    const pack = verified.find(p => p.reference === row.reference);
    next.products.push({
      id, name: row.productName, codes: [row.reference], aliases: [],
      match_policy: "exact_code_and_description",
      format_raw: row.format,
      listed_price: { value: row.price, currency: "EUR", basis: "not_specified" },
      source: { filename: path.basename(input), sha256: sourceHash, importedAt },
      ...(pack ? {
        base_unit: "kg",
        conversions: { kg: 1, kilo: 1, kilos: 1, caja: pack.kgPerBox, cajas: pack.kgPerBox },
        packaging: pack,
      } : {}),
    });
    added++;
  }
  validateCatalogs({ customers: [] }, next);
  const findings = [];
  let matched = 0, converted = 0, candidates = 0;
  for (const record of Object.values(store.state.documents)) {
    if (!record.extraction) continue;
    const cache = JSON.parse(await fs.readFile(within(store.root, record.extraction), "utf8"));
    for (const [index, line] of cache.data.lines.entries()) {
      const resolved = resolveProduct(line, next);
      if (resolved.mapped) matched++;
      if (resolved.unitConversionApplied) converted++;
      if (resolved.catalogCandidate) {
        candidates++;
        findings.push({ documentId: record.id, line: index + 1, code: line.product_code,
          description: line.description, quantity: line.quantity, unit: line.unit,
          candidateId: resolved.catalogCandidate, reason: "Codigo coincidente sin descripcion exacta; no se aplica conversion." });
      }
    }
  }
  const backup = within(store.root, "config", "backups", "products-" + sha256(JSON.stringify(store.products)) + ".json");
  await atomicJson(backup, store.products);
  await atomicJson(within(store.root, "config", "products.json"), next);
  store.products = next;
  const report = { importedAt, sourceHash, partialCatalog: true, added, retained, products: next.products.length,
    verifiedPackaging: next.products.filter(p => p.packaging).length,
    matchedLines: matched, convertedLines: converted, candidateLines: candidates,
    notes: ["Precios de referencia sin base identificada; no sustituyen precios de pedidos.",
      "Solo se convierte con codigo y descripcion exactos. PQ/paquete no equivale automaticamente a caja.",
      "Las fichas web son actuales; los cambios historicos de embalaje requieren revision."], findings };
  const reportPath = within(store.root, "reports", "catalogo", "revision.json");
  await atomicJson(reportPath, report);
  return { added, retained, products: next.products.length, verifiedPackaging: report.verifiedPackaging,
    matchedLines: matched, convertedLines: converted, candidateLines: candidates, report: reportPath };
}
