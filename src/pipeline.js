import fs from "node:fs/promises";
import path from "node:path";
import { OrderDocument, assess, createExtractor, resolveCustomer, resolveProduct, validatePdf } from "./extract.js";
import { atomicJson, readJson, sha256, slug, within } from "./storage.js";
import { fail, safeError } from "./config.js";

export async function extractPending(store, settings, { extractor, limit = settings.maxApiDocuments } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > settings.maxApiDocuments) throw fail("Limite API invalido.");
  let extract = extractor;
  const summary = { extracted: 0, cached: 0, errors: 0, remaining: 0 };
  let calls = 0;
  for (const doc of Object.values(store.state.documents)) {
    if (doc.extraction) continue;
    const cachePath = within(store.root, "extractions", doc.id + ".json");
    const cached = await readJson(cachePath, null);
    try {
      if (cached) {
        if (cached.pdfSha256 !== doc.id || cached.metadata?.schemaVersion !== 1) throw fail("Cache de extraccion incompatible.");
        OrderDocument.parse(cached.data); summary.cached++;
      } else {
        if (calls >= limit) { summary.remaining++; continue; }
        const buffer = await fs.readFile(within(store.root, doc.pdf));
        if (sha256(buffer) !== doc.id) throw fail("La huella del PDF ha cambiado.");
        const pages = await validatePdf(buffer, settings);
        extract ??= createExtractor(settings);
        calls++;
        const result = await extract(buffer, { originalFilename: doc.sources[0]?.originalFilename, sender: doc.sources[0]?.from, pages });
        const data = OrderDocument.parse(result.data);
        await atomicJson(cachePath, { pdfSha256: doc.id, data, metadata: { ...result.metadata, schemaVersion: 1, pages } });
        summary.extracted++;
      }
      doc.extraction = "extractions/" + doc.id + ".json";
      delete doc.lastError; await store.save();
    } catch (error) {
      doc.lastError = { at: new Date().toISOString(), message: safeError(error) };
      summary.errors++; await store.save();
    }
  }
  await organize(store, settings);
  return summary;
}
export async function organize(store, settings) {
  const docs = [];
  for (const record of Object.values(store.state.documents)) {
    if (!record.extraction) continue;
    const cached = await readJson(within(store.root, record.extraction));
    const data = OrderDocument.parse(cached.data);
    if (cached.pdfSha256 !== record.id) throw fail("Extraccion asociada a otro PDF.");
    const customer = resolveCustomer(data, store.customers);
    const lines = data.lines.map(line => ({ ...line, product: resolveProduct(line, store.products) }));
    const reasons = assess(data, settings);
    if (customer.ambiguous) reasons.push("Cliente ambiguo en el catalogo.");
    if (lines.some(l => l.product.ambiguous)) reasons.push("Producto ambiguo en el catalogo.");
    const digest = sha256(JSON.stringify(data));
    const approved = record.manualApproval?.digest === digest;
    let status = (["other", "credit_note", "delivery_note"].includes(data.document_type) || data.business_direction === "purchase") ? "excluded" :
      reasons.length && !approved ? "needs_review" : "accepted";
    if (record.manualRejection) status = "excluded";
    record.status = status;
    record.reviewReasons = reasons;
    docs.push({ id: record.id, record, data, customer, lines, approved, digest, status });
  }
  const groups = new Map();
  for (const doc of docs) {
    if (!["order", "invoice"].includes(doc.data.document_type) || !doc.data.document_number || doc.record.manualRejection) continue;
    const key = [doc.customer.id, doc.data.document_type, doc.data.document_date?.slice(0, 4), doc.data.document_number.trim().toUpperCase()].join("|");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(doc);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const fingerprints = new Set(group.map(d => sha256(JSON.stringify({
      customer: d.customer.id, type: d.data.document_type, number: d.data.document_number, date: d.data.document_date,
      currency: d.data.currency, subtotal: d.data.subtotal, tax: d.data.tax, total: d.data.total,
      lines: d.data.lines.map(l => ({ product_code: l.product_code, description: l.description, quantity: l.quantity,
        unit: l.unit, unit_price: l.unit_price, line_net: l.line_net })),
    }))));
    if (fingerprints.size === 1) {
      group.sort((a, b) => a.id.localeCompare(b.id));
      for (const duplicate of group.slice(1)) { duplicate.status = "duplicate"; duplicate.record.duplicateOf = group[0].id; }
    } else {
      const approved = group.filter(d => d.approved);
      for (const doc of group) {
        if (approved.length === 1) doc.status = doc === approved[0] ? "accepted" : "superseded";
        else { doc.status = "needs_review"; doc.record.reviewReasons.push("Versiones diferentes del mismo numero de documento; seleccionar una mediante revision."); }
      }
    }
  }
  for (const doc of docs) {
    doc.record.status = doc.status;
    doc.record.customer = doc.customer;
    const folder = "clientes/" + slug(doc.customer.name) + "--" + sha256(doc.customer.id).slice(0, 10);
    const organizedPdf = folder + "/pdfs/" + doc.id + ".pdf";
    const destination = within(store.root, organizedPdf);
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    if (path.resolve(destination) !== path.resolve(within(store.root, doc.record.pdf))) {
      try { await fs.copyFile(within(store.root, doc.record.pdf), destination, fs.constants.COPYFILE_EXCL); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    doc.record.organizedPdf = organizedPdf;
    await atomicJson(within(store.root, folder, "json", doc.id + ".json"), {
      documentId: doc.id, status: doc.status, customer: doc.customer, document: doc.data,
      lines: doc.lines, reviewReasons: doc.record.reviewReasons, pdf: organizedPdf, sources: doc.record.sources,
    });
  }
  await store.save();
  return docs;
}
export async function reviewDocument(store, settings, id, action, reason) {
  if (!/^[a-f0-9]{64}$/.test(id) || !store.state.documents[id]?.extraction) throw fail("ID de documento no encontrado.");
  if (!reason?.trim()) throw fail("La revision exige --reason con una explicacion.");
  const record = store.state.documents[id];
  const extracted = await readJson(within(store.root, record.extraction));
  if (action === "approve") {
    record.manualApproval = { digest: sha256(JSON.stringify(OrderDocument.parse(extracted.data))), reason, at: new Date().toISOString() };
    delete record.manualRejection;
  } else if (action === "reject") { record.manualRejection = { reason, at: new Date().toISOString() }; delete record.manualApproval; }
  else throw fail("Accion de revision invalida.");
  await organize(store, settings);
  return { id, status: record.status };
}
