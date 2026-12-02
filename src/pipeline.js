import { activeSourceReturn } from "./verified-document.js";
import { activePackagingConfirmations } from "./packaging-review.js";
import { activeNoteReviews, activeReviewIssues, applyLineCorrections, activeLineVerifications } from "./document-review.js";
import { classifyReviewNotes } from "./review-notes.js";
import { applyOrderRules } from "./order-rules.js";
import fs from "node:fs/promises";
import path from "node:path";
import { OrderDocument, assess, createExtractor, resolveCustomer, resolveProduct, validatePdf } from "./extract.js";
import { atomicJson, readJson, sha256, slug, within } from "./storage.js";
import { fail, safeError } from "./config.js";


const legacyPdfErrors = new Set(["PDF no valido, cifrado o no compatible. Requiere revision.", "PDF supera MAX_PDF_MB.", "PDF supera MAX_PDF_PAGES o esta vacio."]);
function migratePdfBlocks(store) {
  for (const doc of Object.values(store.state.documents)) {
    if (doc.extraction || doc.extractionBlock || !legacyPdfErrors.has(doc.lastError?.message)) continue;
    doc.extractionBlock = { at: doc.lastError.at, reason: doc.lastError.message, stage: "local_pdf_validation" };
    doc.status = "blocked_pdf";
  }
}
export async function retryPdf(store, id, reason) {
  const doc = store.state.documents[id];
  if (!/^[a-f0-9]{64}$/.test(id || "") || !doc?.extractionBlock) throw fail("PDF bloqueado no encontrado.");
  if (typeof reason !== "string" || !reason.trim()) throw fail("El reintento exige --reason con una explicacion.");
  (doc.retryHistory ??= []).push({ at: new Date().toISOString(), reason, previousBlock: doc.extractionBlock });
  delete doc.extractionBlock; delete doc.lastError; doc.status = "downloaded";
  await store.save(); return { id, status: doc.status };
}

export async function extractPending(store, settings, { extractor, limit = settings.maxApiDocuments, concurrency = settings.extractionConcurrency || 1, all = false, onProgress, signal } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > settings.maxApiDocuments) throw fail("Limite API invalido.");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5) throw fail("concurrency debe estar entre 1 y 5.");
  let extract = extractor, calls = 0, index = 0, stopReason = null, fatal = null;
  const budget = all ? Infinity : limit;
  const summary = { extracted: 0, cached: 0, errors: 0, remaining: 0, blocked: 0, concurrency };
  migratePdfBlocks(store);
  const jobs = Object.values(store.state.documents).filter(doc => !doc.extraction);
  // Serialize snapshots: concurrent workers must not overwrite state.json with an older save.
  let saveQueue = Promise.resolve();
  const persist = () => {
    const save = saveQueue.then(() => store.save());
    saveQueue = save.catch(error => { fatal = error; });
    return save;
  };
  const progress = () => onProgress?.({ extracted: summary.extracted, cached: summary.cached, errors: summary.errors, apiStarted: calls, totalPending: jobs.length });
  async function worker() {
    while (index < jobs.length && !fatal && !stopReason && !signal?.aborted) {
      const doc = jobs[index++];
      try {
        const cachePath = within(store.root, "extractions", doc.id + ".json");
        const cached = await readJson(cachePath, null);
        if (cached) {
          if (cached.pdfSha256 !== doc.id || cached.metadata?.schemaVersion !== 1) throw fail("Cache de extraccion incompatible.");
          OrderDocument.parse(cached.data); summary.cached++;
        } else {
          if (doc.extractionBlock || calls >= budget || stopReason || signal?.aborted) continue;
          const originalBuffer = await fs.readFile(within(store.root, doc.pdf));
          if (sha256(originalBuffer) !== doc.id) throw fail("La huella del PDF ha cambiado.");
          let buffer = originalBuffer;
          if (doc.preparedPdf) {
            if (doc.preparedPdf.sourceSha256 !== doc.id) throw fail("La copia compatible pertenece a otro original.");
            buffer = await fs.readFile(within(store.root, doc.preparedPdf.path));
            if (sha256(buffer) !== doc.preparedPdf.sha256) throw fail("La huella de la copia compatible ha cambiado.");
          }
          const pages = await validatePdf(buffer, settings);
          // Recheck after asynchronous validation; reserve the API slot synchronously.
          if (calls >= budget || stopReason || signal?.aborted || fatal) continue;
          extract ??= createExtractor(settings);
          calls++;
          const result = await extract(buffer, { originalFilename: doc.sources[0]?.originalFilename, sender: doc.sources[0]?.from, pages });
          const data = OrderDocument.parse(result.data);
          await atomicJson(cachePath, { pdfSha256: doc.id, data, metadata: { ...result.metadata, schemaVersion: 1, pages, inputPdfSha256: sha256(buffer), inputPreparation: doc.preparedPdf || null } });
          summary.extracted++;
        }
        doc.extraction = "extractions/" + doc.id + ".json";
        delete doc.lastError; delete doc.extractionBlock;
        await persist(); progress();
      } catch (error) {
        if (fatal) break;
        doc.lastError = { at: new Date().toISOString(), message: safeError(error) };
        if (error.terminalPdf) {
          doc.extractionBlock = { at: doc.lastError.at, reason: doc.lastError.message, stage: "local_pdf_validation" };
          doc.status = "blocked_pdf";
        }
        const status = Number(error.status);
        if ([401, 403, 404, 429].includes(status) || status >= 500) stopReason = "API " + status;
        summary.errors++;
        try { await persist(); } catch (saveError) { fatal = saveError; }
        progress();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
  await saveQueue;
  if (fatal) throw fatal;
  await organize(store, settings);
  summary.blocked = Object.values(store.state.documents).filter(doc => !doc.extraction && doc.extractionBlock).length;
  summary.remaining = Object.values(store.state.documents).filter(doc => !doc.extraction && !doc.extractionBlock).length;
  if (stopReason || signal?.aborted) { summary.stopped = true; summary.stopReason = stopReason || "Interrumpido por el usuario"; }
  return summary;
}
export async function organize(store, settings) {
  migratePdfBlocks(store);
  const docs = [];
  for (const record of Object.values(store.state.documents)) {
    if (!record.extraction) continue;
    const cached = await readJson(within(store.root, record.extraction));
    const { data: ruleData, adjustments } = applyOrderRules(OrderDocument.parse(cached.data), store.orderRules);
    const { data, corrections, continuations, revisions } = applyLineCorrections(ruleData, record);
    record.activeContinuationMerges = continuations;
    record.activeDocumentRevisions = revisions;
    record.activeLineCorrections = corrections;
    if (cached.pdfSha256 !== record.id) throw fail("Extraccion asociada a otro PDF.");
    const customer = resolveCustomer(data, store.customers);
    const packaging = activePackagingConfirmations(record, data);
    record.activePackagingConfirmations = packaging;
    const lines = data.lines.map((line, index) => ({ ...line, product: resolveProduct(line, store.products, { confirmedPackaging: packaging.find(p => p.lineIndex === index) || null }) }));
    const noteReviews = activeNoteReviews(record, data);
    const resolvedNotes = [...new Set(noteReviews.flatMap(r=>r.notes))];
    const localIssues = activeReviewIssues(record, data);
    const verifications = activeLineVerifications(record, data);
    record.activeLineVerifications = verifications;
    const reasons = [...assess(data, settings, { resolvedNotes, verifiedLines: verifications.map(v => v.lineIndex) }),...localIssues.map(i=>i.reason)];
    if (customer.ambiguous) reasons.push("Cliente ambiguo en el catalogo.");
    if (lines.some(l => l.product.ambiguous)) reasons.push("Producto ambiguo en el catalogo.");
    const digest = sha256(JSON.stringify(data));
    const approved = record.manualApproval?.digest === digest;
    let status = (["other", "credit_note", "delivery_note"].includes(data.document_type) || data.business_direction === "purchase") ? "excluded" :
      reasons.length && !approved ? "needs_review" : "accepted";
    record.activeSourceReturn = activeSourceReturn(record, data);
    if (record.manualRejection || record.activeSourceReturn) status = "excluded";
    record.status = status;
    record.reviewReasons = reasons;
    record.ruleAdjustments = adjustments;
    record.informationalNotes = [...new Set([...classifyReviewNotes(data).informational,...resolvedNotes])];
    record.resolvedReviewNotes = noteReviews;
    record.activeReviewIssues = localIssues;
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
      activeSourceReturn: doc.record.activeSourceReturn, activeDocumentRevisions: doc.record.activeDocumentRevisions, activeLineVerifications: doc.record.activeLineVerifications, activeContinuationMerges: doc.record.activeContinuationMerges, activePackagingConfirmations: doc.record.activePackagingConfirmations, activeLineCorrections: doc.record.activeLineCorrections, activeReviewIssues: doc.record.activeReviewIssues, resolvedReviewNotes: doc.record.resolvedReviewNotes, informationalNotes: doc.record.informationalNotes, extraction: doc.record.extraction, ruleAdjustments: doc.record.ruleAdjustments,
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
    record.manualApproval = { digest: sha256(JSON.stringify(applyLineCorrections(applyOrderRules(OrderDocument.parse(extracted.data), store.orderRules).data, record).data)), reason, at: new Date().toISOString() };
    delete record.manualRejection;
  } else if (action === "reject") { record.manualRejection = { reason, at: new Date().toISOString() }; delete record.manualApproval; }
  else throw fail("Accion de revision invalida.");
  await organize(store, settings);
  return { id, status: record.status };
}
