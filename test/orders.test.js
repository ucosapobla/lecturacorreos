import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadSettings } from "../src/config.js";
import { openStore, savePdf, sha256, within, readJson, atomicJson, slug } from "../src/storage.js";
import { ingestMessage, downloadMail } from "../src/mail.js";
import { createExtractor, OrderDocument, resolveCustomer, resolveProduct, assess, validatePdf } from "../src/extract.js";
import { extractPending, organize, reviewDocument } from "../src/pipeline.js";
import { buildReport, writeReport } from "../src/report.js";
import { demoDocument, makePdf } from "../src/demo.js";

const clientA = { name: "Restaurante A", tax: "B10000001" };
function document(number = "P-1", date = "2026-11-01", lines = [["Tomate", 2]], type = "order") {
  return demoDocument(number, date, clientA, lines, type);
}
async function setup(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "uco-orders-test-"));
  const settings = { ...loadSettings({ ORDERS_DATA_DIR: root }), ...overrides };
  const store = await openStore(root);
  t.after(async () => {
    await store.close();
    const resolved = path.resolve(root);
    if (!resolved.startsWith(path.join(os.tmpdir(), "uco-orders-test-"))) throw new Error("Unsafe cleanup");
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return { store, settings, root };
}
async function extracted(store, settings, raw, label = raw.document_number) {
  const bytes = await makePdf(label);
  const saved = await savePdf(store, bytes, { from: "pedidos@cliente.es", originalFilename: label + ".pdf" }, settings);
  const record = store.state.documents[saved.id];
  record.extraction = "extractions/" + saved.id + ".json";
  await atomicJson(within(store.root, record.extraction), { pdfSha256: saved.id, data: raw, metadata: { schemaVersion: 1 } });
  await store.save();
  return saved.id;
}
function eml(pdf, subject = "Pedido", filename = "../../fuera.pdf") {
  return Buffer.from([
    "From: Cliente <pedidos@cliente.es>", "To: tic@ucosapobla.es", "Message-ID: <pedido-1@example.invalid>",
    "Subject: " + subject, "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b"', "", "--b",
    "Content-Type: text/plain", "", "Texto de correo no persistido", "--b",
    'Content-Type: application/pdf; name="' + filename + '"',
    'Content-Disposition: attachment; filename="' + filename + '"', "Content-Transfer-Encoding: base64", "",
    pdf.toString("base64"), "--b--", "",
  ].join("\r\n"));
}

test("configuration rejects inverted dates and validates ranges", () => {
  assert.throws(() => loadSettings({ MAIL_SINCE: "2026-11-02", MAIL_UNTIL: "2026-11-01" }));
  assert.throws(() => loadSettings({ MAX_MESSAGES_PER_RUN: "-1" }));
  assert.equal(loadSettings({}).user, "tic@ucosapobla.es");
});
test("sanitized folder paths cannot escape the data root or use Windows device names", () => {
  assert.throws(() => within("C:/datos", "..", "otro"));
  assert.equal(slug("CON"), "cliente-con");
  assert.equal(slug("../../Cliente: nombre?"), "cliente-nombre");
});
test("only one process can write a store at a time", async t => {
  const { root } = await setup(t);
  await assert.rejects(openStore(root), /bloqueo/);
});
test("parses real MIME attachments, ignores supplied paths and deduplicates PDF contents across messages", async t => {
  const { store, settings } = await setup(t);
  const bytes = await makePdf("Pedido MIME");
  const first = await ingestMessage(store, eml(bytes), { uid: 1, uidValidity: "1" }, settings);
  const second = await ingestMessage(store, eml(bytes), { uid: 2, uidValidity: "1" }, settings);
  assert.equal(first.pdfs, 1); assert.equal(second.duplicates, 1);
  const record = Object.values(store.state.documents)[0];
  assert.equal(Object.keys(store.state.documents).length, 1); assert.equal(record.sources.length, 2);
  assert.equal(path.basename(record.pdf), sha256(bytes) + ".pdf");
  assert.ok(!record.pdf.includes("..")); assert.ok(!JSON.stringify(store.state).includes("Texto de correo no persistido"));
});
test("keyword filtering is optional and checks attachment filename as well as subject", async t => {
  const { store, settings } = await setup(t, { matchMode: "keywords", keywords: ["factura"] });
  const bytes = await makePdf("Factura");
  assert.equal((await ingestMessage(store, eml(bytes, "Hola", "documento.pdf"), {}, settings)).pdfs, 0);
  assert.equal((await ingestMessage(store, eml(bytes, "Hola", "factura-01.pdf"), {}, settings)).pdfs, 1);
});
test("rejects fake PDFs and page/size limits before an API request", async t => {
  const { store, settings } = await setup(t);
  await assert.rejects(savePdf(store, Buffer.from("no PDF"), {}, settings), /PDF/);
  await assert.rejects(validatePdf(await makePdf(), { ...settings, maxPdfPages: 0 }), /MAX_PDF_PAGES/);
  await assert.rejects(savePdf(store, await makePdf(), {}, { ...settings, maxPdfBytes: 2 }), /MAX_PDF_MB/);
});
test("IMAP uses a read-only mailbox, bounded PEEK sources, UIDVALIDITY and persistent checkpoints", async t => {
  const { store, settings } = await setup(t);
  const source = eml(await makePdf("Lectura"));
  const requests = [];
  let validity = "100";
  const fake = {
    mailbox: null,
    async connect() {}, async logout() {},
    async getMailboxLock(folder, options) {
      assert.equal(options.readOnly, true);
      this.mailbox = { uidValidity: validity, exists: 1, readOnly: true };
      return { release() {} };
    },
    async search(_query, options) { assert.equal(options.uid, true); return [7]; },
    async fetchOne(uid, query, options) {
      assert.equal(options.uid, true); requests.push(query);
      return query.source ? { uid, source } : { uid, size: source.length, internalDate: new Date("2026-11-01") };
    },
  };
  assert.equal((await downloadMail(store, settings, fake)).pdfs, 1);
  assert.equal((await downloadMail(store, settings, fake)).messages, 0);
  validity = "101";
  assert.equal((await downloadMail(store, settings, fake)).duplicates, 1);
  assert.equal(Object.keys(store.state.messages).length, 2);
  assert.equal(Object.values(store.state.documents)[0].sources.length, 2);
  assert.equal(requests[1].source.maxLength, settings.maxEmailBytes + 1);
});
test("IMAP rejects oversized messages without fetching their body and reports remaining work", async t => {
  const { store, settings } = await setup(t, { maxMessages: 1 });
  const fake = {
    async connect() {}, async logout() {},
    async getMailboxLock() { this.mailbox = { uidValidity: "1", exists: 2, readOnly: true }; return { release() {} }; },
    async search() { return [1, 2]; },
    async fetchOne(uid, query) { assert.equal(query.source, undefined); return { uid, size: settings.maxEmailBytes + 1 }; },
  };
  const summary = await downloadMail(store, settings, fake);
  assert.equal(summary.skippedOversize, 1); assert.equal(summary.pendingMessages, 1);
});
test("OpenAI adapter uses structured PDF output, no tools, no stored response and no email body", async t => {
  const { settings } = await setup(t);
  let call;
  const raw = document();
  const extract = createExtractor(settings, { responses: { async parse(options) { call = options; return { status: "completed", output_parsed: raw, id: "response-test" }; } } });
  assert.deepEqual((await extract(await makePdf(), { sender: "cliente@example.invalid" })).data, raw);
  assert.equal(call.store, false); assert.equal(call.tools, undefined);
  assert.equal(call.text.format.type, "json_schema"); assert.equal(call.text.format.strict, true);
  assert.ok(call.input[0].content[1].file_data.startsWith("data:application/pdf;base64,"));
  const refused = createExtractor(settings, { responses: { async parse() { return { status: "incomplete", output_parsed: null }; } } });
  await assert.rejects(refused(await makePdf()), /incompleta/);
});
test("resume uses the PDF-hash extraction cache and never calls OpenAI a second time", async t => {
  const { store, settings } = await setup(t);
  const { id } = await savePdf(store, await makePdf("Cache"), {}, settings);
  let calls = 0;
  const extractor = async () => { calls++; return { data: document(), metadata: { model: "test" } }; };
  await extractPending(store, settings, { extractor });
  delete store.state.documents[id].extraction; // Simulate crash after cache commit.
  await store.save();
  const result = await extractPending(store, settings, { extractor });
  assert.equal(calls, 1); assert.equal(result.cached, 1); assert.equal(store.state.documents[id].status, "accepted");
});
test("missing dates, quantities, customer or inconsistent totals require review", async t => {
  const { settings } = await setup(t);
  const raw = document(); raw.document_date = "2026-02-30"; raw.total = 100; raw.lines[0].quantity = null;
  const reasons = assess(OrderDocument.parse(raw), settings);
  assert.ok(reasons.some(r => r.includes("Fecha"))); assert.ok(reasons.some(r => r.includes("Cantidad")));
  assert.ok(reasons.some(r => r.includes("no concuerdan")));
});
test("PDF customer identity wins over forwarding email and sectors come only from the customer catalog", () => {
  const raw = document();
  const customer = resolveCustomer(raw, { customers: [{ id: "rest-A", name: "Cliente confirmado", tax_ids: ["B10000001"], aliases: [], emails: [], sector: "restauracion" }] });
  assert.equal(customer.id, "rest-A"); assert.equal(customer.sector, "restauracion");
  const unknown = resolveCustomer(raw, { customers: [] }); assert.equal(unknown.sector, "sin_clasificar");
  raw.customer.tax_id = "B99999999";
  const other = resolveCustomer(raw, { customers: [{ id: "wrong", name: raw.customer.name, tax_ids: ["B10000001"] }] });
  assert.notEqual(other.id, "wrong");
});
test("product units convert only with an explicit catalog mapping", () => {
  const line = document().lines[0]; line.unit = "caja 5 kg"; line.quantity = 2;
  const unmapped = resolveProduct(line, { products: [] });
  assert.equal(unmapped.quantity, 2); assert.equal(unmapped.unit, "caja 5 kg");
  const mapped = resolveProduct(line, { products: [{ id: "T", name: "Tomate", codes: ["Tomate"], base_unit: "kg", conversions: { "caja 5 kg": 5 } }] });
  assert.equal(mapped.quantity, 10); assert.equal(mapped.unit, "kg");
});
test("same commercial document in different PDFs is counted once even if confidence differs", async t => {
  const { store, settings } = await setup(t);
  const raw = document(); const second = structuredClone(raw); second.confidence = 0.95; second.lines[0].source_page = 2;
  await extracted(store, settings, raw, "duplicado A"); await extracted(store, settings, second, "duplicado B");
  const docs = await organize(store, settings);
  assert.equal(docs.filter(d => d.status === "accepted").length, 1);
  assert.equal(docs.filter(d => d.status === "duplicate").length, 1);
  assert.equal(buildReport(docs).general.document_count, 1);
});
test("conflicting revisions are excluded until one exact extraction is approved", async t => {
  const { store, settings } = await setup(t);
  const id = await extracted(store, settings, document(), "revision A");
  await extracted(store, settings, document("P-1", "2026-11-01", [["Tomate", 3]]), "revision B");
  let docs = await organize(store, settings);
  assert.equal(buildReport(docs).general.document_count, 0);
  await reviewDocument(store, settings, id, "approve", "Version confirmada por el cliente");
  docs = await organize(store, settings);
  assert.equal(buildReport(docs).general.document_count, 1);
  assert.equal(docs.filter(d => d.status === "superseded").length, 1);
});
test("reports separate orders and invoices, currencies and units; absence is only an observation", async t => {
  const { store, settings } = await setup(t);
  store.customers.customers = [{ id: "A", name: "Restaurante A", tax_ids: ["B10000001"], sector: "restauracion" }];
  await extracted(store, settings, document("P-1", "2026-10-01", [["Tomate", 2], ["Lechuga", 1]]));
  await extracted(store, settings, document("P-2", "2026-11-01", [["Tomate", 3], ["Patata", 1]]));
  const usd = document("P-3", "2026-11-15"); usd.currency = "USD"; usd.total = null;
  await extracted(store, settings, usd);
  await extracted(store, settings, document("F-1", "2026-11-02", [["Tomate", 3]], "invoice"));
  const docs = await organize(store, settings), orders = buildReport(docs), invoices = buildReport(docs, { basis: "invoice" });
  assert.equal(orders.general.document_count, 3); assert.equal(invoices.general.document_count, 1);
  assert.equal(orders.general.documents_without_total, 1);
  assert.equal(orders.by_sector[0].sector, "restauracion");
  assert.equal(orders.monthly.length, 2);
  assert.equal(orders.changes[0].added_vs_previous[0].name, "Patata");
  assert.equal(orders.changes[0].not_in_next_document[0].name, "Lechuga");
  assert.equal(orders.changes[0].quantity_changes[0].difference, 1);
  assert.ok(orders.limitations.some(x => x.includes("baja definitiva")));
  const files = await writeReport(store, orders);
  assert.equal((await readJson(files.json)).pipeline_coverage.downloaded_unique_pdfs, 4);
  assert.ok((await fs.readFile(files.html, "utf8")).includes("application/json"));
});
test("report HTML escapes document data instead of executing customer-controlled markup", async t => {
  const { store } = await setup(t);
  const report = buildReport([]);
  report.limitations.push("</script><script>alert('bad')</script>");
  const files = await writeReport(store, report);
  const html = await fs.readFile(files.html, "utf8");
  assert.ok(!html.includes("</script><script>alert"));
  assert.ok(html.includes("\\u003c/script>"));
});

test("caps paid extraction calls and leaves the remaining documents pending", async t => {
  const { store, settings } = await setup(t, { maxApiDocuments: 1 });
  await savePdf(store, await makePdf("Limite A"), {}, settings);
  await savePdf(store, await makePdf("Limite B"), {}, settings);
  let calls = 0;
  const result = await extractPending(store, settings, { extractor: async () => {
    calls++; return { data: document(), metadata: {} };
  } });
  assert.equal(calls, 1); assert.equal(result.remaining, 1);
});
test("supplier invoices and credit notes cannot be counted as customer orders", async t => {
  const { store, settings } = await setup(t);
  const purchase = document("PROV-1", "2026-11-01", [["Tomate", 2]], "invoice");
  purchase.business_direction = "purchase";
  const id = await extracted(store, settings, purchase);
  await extracted(store, settings, document("AB-1", "2026-11-01", [["Tomate", 2]], "credit_note"));
  await reviewDocument(store, settings, id, "approve", "Reviewed but still a supplier invoice");
  const docs = await organize(store, settings);
  assert.equal(buildReport(docs, { basis: "invoice" }).general.document_count, 0);
  assert.equal(buildReport(docs).general.document_count, 0);
});
test("rejecting a document is audited and prevents aggregation", async t => {
  const { store, settings } = await setup(t);
  const id = await extracted(store, settings, document());
  await assert.rejects(reviewDocument(store, settings, id, "approve", ""), /reason/);
  await reviewDocument(store, settings, id, "reject", "No pertenece al periodo de negocio");
  assert.equal(store.state.documents[id].manualRejection.reason, "No pertenece al periodo de negocio");
  assert.equal(buildReport(await organize(store, settings)).general.document_count, 0);
});
test("different currencies and unmapped units remain in separate report buckets", async t => {
  const { store, settings } = await setup(t);
  await extracted(store, settings, document("P-EUR"));
  const usd = document("P-USD", "2026-11-02"); usd.currency = "USD"; usd.lines[0].unit = "caja";
  await extracted(store, settings, usd);
  const report = buildReport(await organize(store, settings));
  assert.deepEqual(report.general.amount_including_tax_by_currency, { EUR: 4, USD: 4 });
  assert.deepEqual(report.general.products[0].quantity_by_unit, { caja: 2, kg: 2 });
});
test("local HTML scripts have valid JavaScript syntax", async t => {
  const { store } = await setup(t);
  const { html } = await writeReport(store, buildReport([]));
  const text = await fs.readFile(html, "utf8");
  const { Script } = await import("node:vm");
  const code = [...text.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]).join("\n");
  assert.doesNotThrow(() => new Script(code));
});


const { applyOrderRules, validateOrderRules } = await import("../src/order-rules.js");
const hotelRules = { rules: [{ id: "confirmed-hotel", business_tax_ids: ["A00000001"], customer_tax_ids: ["B10000001"], currency: "EUR", confirmedByUser: true, confirmedAt: "2026-11-30", reason: "Confirmado por el usuario: pedidos a UCO en euros." }] };
function hotelOrder() {
  const d = document(); d.issuer = { name: "Hotel A", tax_id: "B10000001" }; d.recipient = { name: "UCO", tax_id: "A00000001" };
  d.customer = { name: null, tax_id: null }; d.business_direction = "purchase"; d.currency = null;
  return d;
}
test("confirmed hotel rules correct perspective, customer and absent currency without mutating the extraction", () => {
  const raw = hotelOrder(), snapshot = structuredClone(raw);
  const result = applyOrderRules(raw, hotelRules);
  assert.equal(result.data.business_direction, "sale"); assert.equal(result.data.currency, "EUR");
  assert.equal(result.data.customer.tax_id, "B10000001"); assert.equal(result.adjustments.length, 3);
  assert.deepEqual(raw, snapshot); assert.equal(result.adjustments[0].original, "purchase");
  const reverse = hotelOrder(); [reverse.issuer, reverse.recipient] = [reverse.recipient, reverse.issuer];
  assert.equal(applyOrderRules(reverse, hotelRules).data.business_direction, "sale");
});
test("hotel rules never apply to invoices, unrelated suppliers or documents without UCO identity", () => {
  const invoice = hotelOrder(); invoice.document_type = "invoice";
  assert.deepEqual(applyOrderRules(invoice, hotelRules).data, invoice);
  const supplier = hotelOrder(); supplier.issuer.tax_id = "B99999999";
  assert.deepEqual(applyOrderRules(supplier, hotelRules).data, supplier);
  const missing = hotelOrder(); missing.recipient.tax_id = null;
  assert.deepEqual(applyOrderRules(missing, hotelRules).data, missing);
});
test("explicit currency conflicts and overlapping hotel rules require review", () => {
  const usd = hotelOrder(); usd.currency = "USD";
  const changed = applyOrderRules(usd, hotelRules).data;
  assert.equal(changed.currency, "USD"); assert.match(changed.review_notes.join(), /moneda explicita/);
  assert.ok(assess(changed, loadSettings({})).length > 0);
  const overlapping = { rules: [...hotelRules.rules, { ...hotelRules.rules[0], id: "other" }] };
  assert.match(applyOrderRules(hotelOrder(), overlapping).data.review_notes.join(), /Varias reglas/);
  assert.throws(() => validateOrderRules({ rules: [{ ...hotelRules.rules[0], confirmedByUser: false }] }));
});
test("organize reapplies hotel rules locally, preserves raw cache and audits each adjustment", async t => {
  const { store, settings } = await setup(t); store.orderRules = hotelRules;
  const raw = hotelOrder(); const id = await extracted(store, settings, raw);
  const cachePath = within(store.root, store.state.documents[id].extraction);
  const originalCache = await fs.readFile(cachePath, "utf8");
  const docs = await organize(store, settings);
  assert.equal(docs[0].status, "accepted"); assert.equal(docs[0].data.currency, "EUR");
  assert.equal(store.state.documents[id].ruleAdjustments.length, 3);
  assert.equal(await fs.readFile(cachePath, "utf8"), originalCache);
  assert.equal(buildReport(docs).general.document_count, 1);
  await reviewDocument(store, settings, id, "approve", "Comprobado");
  assert.equal((await organize(store, settings))[0].approved, true);
});

const { classifyReviewNotes } = await import("../src/review-notes.js");
const { retryPdf } = await import("../src/pipeline.js");
test("known complete observations do not block, but mixed, unknown and ambiguous notes still require review", () => {
  const d = document(); d.review_notes = ["El PDF contiene un único documento.", "Unidad reproducida tal cual aparece."];
  assert.deepEqual(assess(d, loadSettings({})), []);
  assert.equal(classifyReviewNotes(d).informational.length, 2);
  d.review_notes.push("El PDF contiene un único documento. Pero faltan productos.");
  assert.equal(classifyReviewNotes(d).issues.length, 1);
  d.review_notes = ["Fecha año 2026 parece poco probable, revisar documento original."];
  assert.equal(assess(d, loadSettings({})).length, 1);
});
test("currency absence is informational only after a real currency value is available", () => {
  const d = document(); d.review_notes = ["Moneda no especificada en documento."]; d.currency = null;
  assert.equal(classifyReviewNotes(d).issues.length, 1);
  assert.ok(assess(d, loadSettings({})).includes("Moneda no identificada."));
  d.currency = "EUR"; assert.equal(classifyReviewNotes(d).informational.length, 1);
  d.review_notes = ["No se indica moneda, se asume EUR por contexto pero no es inequívoco."];
  assert.equal(classifyReviewNotes(d).issues.length, 1);
});
test("local PDF failures are blocked across runs and explicit retry is audited without API calls", async t => {
  const { store, settings } = await setup(t);
  const { id } = await savePdf(store, await makePdf("blocked"), { from: "test" }, settings);
  let calls = 0;
  const extractor = async () => { calls++; return { data: document(), metadata: {} }; };
  const first = await extractPending(store, { ...settings, maxPdfPages: 0 }, { extractor });
  assert.equal(first.errors, 1); assert.equal(first.blocked, 1); assert.equal(calls, 0);
  assert.equal(store.state.documents[id].status, "blocked_pdf");
  const second = await extractPending(store, settings, { extractor });
  assert.equal(second.blocked, 1); assert.equal(second.errors, 0); assert.equal(calls, 0);
  await assert.rejects(retryPdf(store, id, ""), /reason/);
  await retryPdf(store, id, "Limite de paginas corregido");
  assert.equal(calls, 0); assert.equal(store.state.documents[id].retryHistory.length, 1);
  assert.equal((await extractPending(store, settings, { extractor })).extracted, 1); assert.equal(calls, 1);
});
test("old local PDF errors migrate to blocks while transient provider errors remain retryable", async t => {
  const { store, settings } = await setup(t);
  const bad = await savePdf(store, await makePdf("old bad"), {}, settings);
  const network = await savePdf(store, await makePdf("network"), {}, settings);
  store.state.documents[bad.id].lastError = { at: "2026-11-30", message: "PDF no valido, cifrado o no compatible. Requiere revision." };
  store.state.documents[network.id].lastError = { at: "2026-11-30", message: "Operacion fallida (429)." };
  await organize(store, settings);
  assert.equal(store.state.documents[bad.id].status, "blocked_pdf");
  assert.equal(store.state.documents[network.id].extractionBlock, undefined);
  const report = buildReport([]); await writeReport(store, report);
  assert.equal(report.pipeline_coverage.blocked_pdfs, 1); assert.equal(report.pipeline_coverage.awaiting_extraction, 1);
});

const { normalizeCommunication, buildCustomerEnrichment, enrichmentHtml, importCommunication } = await import("../src/customer-enrichment.js");
test("communication summaries support legacy rankings and validate dated counts", () => {
  const old = normalizeCommunication({ ranking: [{ email: "Cliente@Hotel.es", mensajes: 3 }] });
  assert.equal(old.senders[0].email, "cliente@hotel.es"); assert.equal(old.senders[0].first_observed_date, null);
  const source = { ranking: [{ email: "cliente@hotel.es", mensajes: 3 }], evolucion_remitentes: { "cliente@hotel.es": { "2026-11-02": 2, "2026-11-01": 1 } } };
  assert.equal(normalizeCommunication(source).senders[0].first_observed_date, "2026-11-01");
  source.evolucion_remitentes["cliente@hotel.es"]["2026-11-02"] = 4;
  assert.throws(() => normalizeCommunication(source), /supera/);
  assert.throws(() => normalizeCommunication({ ranking: [{ email: "x@a.es", mensajes: -1 }] }), /invalido/);
  assert.throws(() => normalizeCommunication({ ranking: [{ email: "x@a.es", mensajes: 1 }, { email: "X@a.es", mensajes: 1 }] }), /duplicado/);
});
test("sender linkage distinguishes catalog matches, observed candidates, ambiguity and unknown senders", () => {
  const store = { customers: { customers: [{ id: "a", name: "Hotel A", emails: ["confirmado@hotel.es"] }] }, state: { documents: {
    a: { status: "accepted", customer: { id: "a", name: "Hotel A" }, sources: [{ from: "central@hotel.es" }, { from: "candidato@hotel.es" }] },
    b: { status: "accepted", customer: { id: "b", name: "Hotel B" }, sources: [{ from: "central@hotel.es" }] },
    c: { status: "needs_review", customer: { id: "b", name: "Hotel B" }, sources: [{ from: "candidato@hotel.es" }] },
  } } };
  const emails = ["confirmado@hotel.es", "candidato@hotel.es", "central@hotel.es", "otro@hotel.es", "propio@uco.es"];
  const summary = normalizeCommunication({ ranking: emails.map(email => ({ email, mensajes: 4 })) });
  const report = buildCustomerEnrichment(store, summary, ["propio@uco.es"]);
  assert.deepEqual(report.senders.map(s => s.match_status), ["catalog", "candidate", "ambiguous", "unmatched"]);
  assert.equal(report.senders[2].customers.length, 2); assert.equal(report.senders[3].customers.length, 0);
  assert.equal(store.customers.customers[0].emails.length, 1);
});
test("conflicting catalog and observed PDF associations remain ambiguous even on a shared public domain", () => {
  const store = { customers: { customers: [{ id: "a", name: "Hotel A", emails: ["central@gmail.com"] }] }, state: { documents: {
    b: { status: "accepted", customer: { id: "b", name: "Hotel B" }, sources: [{ from: "central@gmail.com" }] },
  } } };
  const source = normalizeCommunication({ ranking: [{ email: "central@gmail.com", mensajes: 1 }, { email: "other@gmail.com", mensajes: 1 }] });
  const report = buildCustomerEnrichment(store, source);
  assert.equal(report.senders[0].match_status, "ambiguous"); assert.equal(report.senders[1].match_status, "unmatched");
});
test("customer communication HTML escapes names and addresses instead of executing markup", () => {
  const store = { customers: { customers: [{ id: "a", name: "<script>alert(1)</script>", emails: ["a@hotel.es"] }] }, state: { documents: {} } };
  const html = enrichmentHtml(buildCustomerEnrichment(store, normalizeCommunication({ ranking: [{ email: "a@hotel.es", mensajes: 1 }] })));
  assert.ok(!html.includes("<script>")); assert.ok(html.includes("&lt;script&gt;"));
});
test("communication import saves a private traceable report and never changes the customer catalog", async t => {
  const { store, root } = await setup(t);
  const input = path.join(root, "resumen.json");
  const source = { ranking: [{ email: "cliente@hotel.es", mensajes: 3 }], evolucion_remitentes: { "cliente@hotel.es": { "2026-11-01": 3 } } };
  await fs.writeFile(input, "\uFEFF" + JSON.stringify(source));
  const result = await importCommunication(store, input);
  assert.equal(result.sender_count, 1); assert.equal(result.counts.unmatched, 1);
  const report = await readJson(result.json);
  assert.match(report.source.sha256, /^[a-f0-9]{64}$/); assert.equal(report.source.filename, "resumen.json");
  assert.deepEqual(store.customers.customers, []); assert.ok((await fs.readFile(result.html, "utf8")).includes("Correos y clientes"));
});

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
test("parallel extraction overlaps API requests, enforces budget and serializes state writes", async t => {
  const { store, settings, root } = await setup(t, { maxApiDocuments: 5 });
  for(let i=0;i<8;i++) await savePdf(store, await makePdf("parallel-"+i), {}, settings);
  let active=0, peak=0, calls=0, saving=0, peakSaving=0;
  const originalSave=store.save.bind(store);
  store.save=async()=>{saving++;peakSaving=Math.max(peakSaving,saving);try{await pause(3);await originalSave();}finally{saving--;}};
  const progress=[];
  const result=await extractPending(store, settings, { limit:5, concurrency:3, onProgress:p=>progress.push(p), extractor:async()=>{
    const n=++calls;active++;peak=Math.max(peak,active);try{await pause(n%2?25:5);return {data:document("PAR-"+n),metadata:{}};}finally{active--;}
  }});
  assert.equal(calls,5);assert.equal(result.extracted,5);assert.equal(result.remaining,3);
  assert.ok(peak>=2 && peak<=3);assert.equal(peakSaving,1);assert.equal(progress.length,5);
  const saved=await readJson(within(root,"state.json"));
  assert.equal(Object.values(saved.documents).filter(d=>d.extraction).length,5);
});
test("all explicitly processes every pending document beyond the normal per-run budget", async t => {
  const {store,settings}=await setup(t,{maxApiDocuments:1});
  for(let i=0;i<5;i++)await savePdf(store,await makePdf("all-"+i),{},settings);
  let calls=0;
  const result=await extractPending(store,settings,{all:true,concurrency:3,extractor:async()=>({data:document("ALL-"+(++calls)),metadata:{}})});
  assert.equal(calls,5);assert.equal(result.extracted,5);assert.equal(result.remaining,0);
  await assert.rejects(extractPending(store,settings,{concurrency:6}),/concurrency/);
});
test("provider quota or authorization failures stop new requests and leave the queue resumable", async t => {
  for(const status of [401,429,503]){
    const {store,settings}=await setup(t);
    for(let i=0;i<6;i++)await savePdf(store,await makePdf("stop-"+status+"-"+i),{},settings);
    let calls=0;
    const result=await extractPending(store,settings,{all:true,concurrency:3,extractor:async()=>{calls++;throw Object.assign(new Error("provider"),{status});}});
    assert.ok(calls>=1 && calls<=3);assert.equal(result.stopped,true);assert.equal(result.stopReason,"API "+status);
    assert.equal(result.remaining,6);assert.equal(result.blocked,0);
  }
});
test("graceful cancellation waits for in-flight work and preserves its cache", async t => {
  const {store,settings}=await setup(t);const controller=new AbortController();
  for(let i=0;i<6;i++)await savePdf(store,await makePdf("cancel-"+i),{},settings);
  let calls=0;
  const result=await extractPending(store,settings,{all:true,concurrency:2,signal:controller.signal,
    onProgress:()=>controller.abort(),extractor:async()=>{const n=++calls;await pause(10);return{data:document("CANCEL-"+n),metadata:{}};}});
  assert.equal(result.stopped,true);assert.ok(result.extracted>=1 && result.extracted<=2);
  assert.equal(result.extracted,calls);assert.equal(result.remaining,6-calls);
  for(const doc of Object.values(store.state.documents).filter(d=>d.extraction))assert.ok(await readJson(within(store.root,doc.extraction)));
});

test("prepared PDF extraction keeps original identity and records the actual input fingerprint", async t => {
  const {store,settings}=await setup(t);
  const original=await makePdf("original retained"),prepared=await makePdf("normalized test copy");
  const {id}=await savePdf(store,original,{},settings);
  const relative="recovered/"+id+".pdf";await fs.mkdir(within(store.root,"recovered"));await fs.writeFile(within(store.root,relative),prepared);
  store.state.documents[id].preparedPdf={path:relative,sha256:sha256(prepared),sourceSha256:id,method:"test-verified-copy"};
  let received;
  const result=await extractPending(store,settings,{extractor:async buffer=>{received=buffer;return{data:document(),metadata:{}};}});
  assert.equal(result.extracted,1);assert.deepEqual(received,prepared);
  assert.deepEqual(await fs.readFile(within(store.root,store.state.documents[id].pdf)),original);
  const cached=await readJson(within(store.root,store.state.documents[id].extraction));
  assert.equal(cached.pdfSha256,id);assert.equal(cached.metadata.inputPdfSha256,sha256(prepared));
  assert.equal(Object.keys(store.state.documents).length,1);
});
test("prepared copies with changed fingerprints or unrelated original identities never reach the API", async t => {
  for(const wrong of ["hash","source"]){
    const {store,settings}=await setup(t);const original=await makePdf("guard-"+wrong),prepared=await makePdf("normalized-"+wrong);
    const {id}=await savePdf(store,original,{},settings);await fs.mkdir(within(store.root,"recovered"));const relative="recovered/"+id+".pdf";await fs.writeFile(within(store.root,relative),prepared);
    store.state.documents[id].preparedPdf={path:relative,sha256:wrong==="hash"?"0".repeat(64):sha256(prepared),sourceSha256:wrong==="source"?"0".repeat(64):id};
    let calls=0;const result=await extractPending(store,settings,{extractor:async()=>{calls++;return{data:document(),metadata:{}};}});
    assert.equal(calls,0);assert.equal(result.errors,1);assert.equal(result.remaining,1);
  }
});

const { buildCustomerClassification, classifyCustomerFolders, sectorProposal } = await import("../src/customer-classification.js");
function observedDoc(id,name,taxId,email,status="needs_review",direction="sale",type="order") {
  const data=document(id);data.customer={name,tax_id:taxId};data.business_direction=direction;data.document_type=type;
  return {record:{id,status,sources:[{from:email}]},data};
}
test("client classification preserves establishments under shared CIF and never accepts their financial data", () => {
  const docs=[observedDoc("1","Hotel A","B10000001","central@hotels.es"),observedDoc("2","Hotel B","B10000001","central@hotels.es"),observedDoc("3","Hotel A",null,"a@hotels.es")];
  const report=buildCustomerClassification(docs,{customers:[]},{senders:[{email:"central@hotels.es",received_messages:1000}]},loadSettings({}));
  assert.equal(report.groups.length,2);assert.equal(report.profiles.length,3);
  assert.equal(report.groups.find(g=>g.tax_id==="B10000001").profile_ids.length,2);
  assert.equal(report.senders[0].match_status,"shared_establishments");
  assert.equal(docs[0].record.status,"needs_review");assert.equal(report.groups[0].sector.status,"propuesto");
});
test("unknown identities, internal company and supplier documents are kept outside customer folders", () => {
  const docs=[observedDoc("1","Warehouse-IPP",null,"x@hotel.es"),observedDoc("2","UCO SA POBLA","A00000001","x@hotel.es"),observedDoc("3","Proveedor","B30000001","proveedor@x.es","excluded","purchase","invoice")];
  const report=buildCustomerClassification(docs,{customers:[]},null,loadSettings({BUSINESS_TAX_IDS:"A00000001"}));
  assert.equal(report.counts.identity_review,2);assert.equal(report.counts.other_documents,1);assert.equal(report.groups.length,0);
  assert.equal(report.assignments.length,docs.length);
});
test("communication classification flags shared senders, internal UCO and catalog conflicts", () => {
  const docs=[observedDoc("1","Hotel A","B10000001","central@hotel.es"),observedDoc("2","Hotel B","B20000001","central@hotel.es"),observedDoc("3","Hotel A","B10000001","jefe@ucosapobla.es"),observedDoc("4","Hotel A","B10000001","a@hotel.es")];
  const source={senders:[{email:"central@hotel.es",received_messages:30},{email:"jefe@ucosapobla.es",received_messages:40},{email:"a@hotel.es",received_messages:10},{email:"nobody@gmail.com",received_messages:100}]};
  const catalog={customers:[{id:"wrong",name:"Hotel C",tax_ids:["B30000001"],emails:["a@hotel.es"]}]};
  const report=buildCustomerClassification(docs,catalog,source,loadSettings({}));
  assert.deepEqual(report.senders.map(s=>s.match_status),["shared_clients","internal","catalog_conflict","unmatched"]);
  assert.equal(catalog.customers[0].name,"Hotel C");
});
test("sector suggestions remain proposals and preserve conflicting evidence", () => {
  assert.equal(sectorProposal(["Hotel Ejemplo"]).value,"hosteleria");
  assert.equal(sectorProposal(["Restaurante Ejemplo"]).value,"restauracion");
  assert.equal(sectorProposal(["Supermercado Ejemplo"]).value,"supermercados");
  assert.equal(sectorProposal(["Hotel y Restaurante Ejemplo"]).value,"sin_clasificar");
  assert.equal(sectorProposal(["Empresa"],["a@unknown.es"]).value,"sin_clasificar");
});
test("classification writes every PDF exactly once per snapshot with JSON, originals and valid HTML links", async t => {
  const {store,settings,root}=await setup(t);
  const good=document("FOLDER-1"),review=document("FOLDER-2");review.currency=null;review.customer={name:"Hotel B",tax_id:"B10000001"};
  const a=await extracted(store,settings,good),b=await extracted(store,settings,review);
  const source=await fs.readFile(within(root,store.state.documents[b].pdf));
  await fs.mkdir(within(root,"recovered"));const preparedPath="recovered/"+b+".pdf";await fs.writeFile(within(root,preparedPath),source);
  store.state.documents[b].preparedPdf={path:preparedPath,sha256:sha256(source),sourceSha256:b};
  await organize(store,settings);
  const before=JSON.stringify(store.customers),result=await classifyCustomerFolders(store,settings);
  const report=await readJson(within(result.folder,"clasificacion.json"));
  assert.equal(report.assignments.length,2);assert.equal(report.counts.documents,2);
  for(const entry of report.assignments){
    const output=await fs.readFile(within(result.folder,entry.pdf));assert.equal(sha256(output),entry.id);
    assert.equal((await readJson(within(result.folder,entry.json))).documentId,entry.id);
    assert.ok(within(result.folder,entry.pdf).length<260);
  }
  assert.ok(await fs.stat(within(result.folder,report.assignments.find(x=>x.id===b).folder,"originales",path.basename(report.assignments.find(x=>x.id===b).pdf))));
  assert.equal(JSON.stringify(store.customers),before);assert.equal(store.state.documents[b].status,"needs_review");
  const html=await fs.readFile(result.index,"utf8");const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length);const vm=await import("node:vm");for(const script of scripts)new vm.Script(script[1]);
  assert.equal((await fs.readFile(within(root,store.state.documents[a].pdf))).length>0,true);
});

test("confirmed client sectors and business profile persist in classification without changing document status", () => {
  const docs=[observedDoc("1","Hotel A","B10000001","a@hotel.es")];
  const catalog={customers:[{id:"tax-B10000001",name:"Sociedad Hotelera SL",tax_ids:["B10000001"],emails:[],sector:"hosteleria",business_profile:{brand_network:"Marca comercial"}}]};
  const report=buildCustomerClassification(docs,catalog,null,loadSettings({}));
  assert.equal(report.groups[0].confirmed_name,"Sociedad Hotelera SL");assert.equal(report.groups[0].business_profile.brand_network,"Marca comercial");
  assert.equal(report.profiles[0].sector.status,"catalogo");assert.equal(docs[0].record.status,"needs_review");
});

const {registerNoteReview,activeNoteReviews}=await import("../src/document-review.js");
test("reviewed notes are scoped to exact document contents and cannot bypass numerical checks", async t=>{
 const {store,settings}=await setup(t);const data=document("NOTE-1");
 data.review_notes=["No se especifica moneda."];data.subtotal=999;
 const id=await extracted(store,settings,data);const record=store.state.documents[id];
 registerNoteReview(record,data,{notes:[data.review_notes[0]],reason:"Moneda confirmada",evidence:"Cliente confirmado en EUR; dato efectivo EUR"});
 let docs=await organize(store,settings);assert.equal(docs[0].status,"needs_review");
 assert.ok(!record.reviewReasons.includes(data.review_notes[0]));assert.ok(record.reviewReasons.some(r=>/subtotal|Subtotal/.test(r)));
 const changed=structuredClone(data);changed.lines[0].quantity++;
 assert.equal(activeNoteReviews(record,changed).length,0);
 await assert.rejects(async()=>registerNoteReview(record,data,{notes:["Nota ajena"],reason:"x",evidence:"x"}),/exactamente/);
});
test("an informational note can be resolved without altering the cached extraction", async t=>{
 const {store,settings,root}=await setup(t);const data=document("NOTE-2");data.review_notes=["No constan precios."];
 const id=await extracted(store,settings,data);const cachePath=within(root,store.state.documents[id].extraction);const before=await fs.readFile(cachePath,"utf8");
 registerNoteReview(store.state.documents[id],data,{notes:data.review_notes,reason:"Observacion sin incidencia",evidence:"Los datos se conservan; no se inventan importes"});
 const docs=await organize(store,settings);assert.equal(docs[0].status,"accepted");assert.equal(store.state.documents[id].resolvedReviewNotes.length,1);
 assert.equal(await fs.readFile(cachePath,"utf8"),before);
});

const {registerReviewIssue}=await import("../src/document-review.js");
test("a locally verified business ambiguity stays in review after an unrelated model note is resolved",async t=>{
 const {store,settings}=await setup(t);const data=document("LOCAL-ISSUE");data.review_notes=["Fecha futura segun modelo"];
 const id=await extracted(store,settings,data),record=store.state.documents[id];
 registerNoteReview(record,data,{notes:data.review_notes,reason:"Fecha comprobada",evidence:"La fecha coincide con el original y es anterior al dia de revision"});
 registerReviewIssue(record,data,{reason:"Cajas en comentarios y paquetes en tabla requieren aclaracion",evidence:"Revision de pagina 1"});
 const docs=await organize(store,settings);assert.equal(docs[0].status,"needs_review");assert.equal(record.activeReviewIssues.length,1);
 assert.ok(record.reviewReasons.some(r=>r.includes("Cajas")));assert.ok(!record.reviewReasons.includes(data.review_notes[0]));
});

const globalEurOrders={rules:[],order_currency:{id:"all-orders-eur",currency:"EUR",confirmedByUser:true,reason:"Usuario confirma todos los pedidos en EUR"}};
test("global order currency fills missing values for every client without changing buyer or business direction",()=>{
 for(const direction of ["sale","purchase","unknown"]){const d=document();d.currency=null;d.business_direction=direction;const original=structuredClone(d);
  const applied=applyOrderRules(d,globalEurOrders);assert.equal(applied.data.currency,"EUR");assert.equal(applied.data.business_direction,direction);assert.deepEqual(applied.data.customer,d.customer);
  assert.deepEqual(d,original);assert.equal(applied.adjustments[0].original,null);assert.equal(applied.adjustments[0].ruleId,"all-orders-eur");}
});
test("global order currency does not overwrite explicit foreign currencies or change invoice data",()=>{
 const d=document();d.currency="USD";const applied=applyOrderRules(d,globalEurOrders);assert.equal(applied.data.currency,"USD");assert.ok(applied.data.review_notes.some(n=>n.includes("moneda general")));
 const invoice=document("INV-GLOBAL","2026-11-01",[["Tomate",2]],"invoice");invoice.currency=null;assert.deepEqual(applyOrderRules(invoice,globalEurOrders).data,invoice);
 assert.throws(()=>validateOrderRules({rules:[],order_currency:{...globalEurOrders.order_currency,confirmedByUser:false}}));
});

test("explicit euro symbols and equivalent labels normalize to EUR with original value recorded",()=>{
 for(const value of ["€","EURO","EUROS","eur"]){const d=document();d.currency=value;const applied=applyOrderRules(d,globalEurOrders);
 assert.equal(applied.data.currency,"EUR");assert.equal(applied.adjustments[0].original,value);assert.ok(!applied.data.review_notes.some(n=>n.includes("moneda general")));}
});
