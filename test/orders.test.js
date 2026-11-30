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

