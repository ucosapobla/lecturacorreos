import { PDFDocument, StandardFonts } from "pdf-lib";
import { atomicJson, savePdf, within } from "./storage.js";
import { extractPending, organize } from "./pipeline.js";
import { writeReport, buildReport } from "./report.js";

export function demoDocument(number, date, customer, lines, type = "order") {
  const subtotal = lines.reduce((n, l) => n + l[1] * 2, 0);
  return { document_type: type, business_direction: "sale", document_number: number, order_reference: null, document_date: date,
    currency: "EUR", issuer: { name: "UCO ALIMENTACIO", tax_id: null }, recipient: { name: customer.name, tax_id: customer.tax },
    customer: { name: customer.name, tax_id: customer.tax }, subtotal, tax: 0, total: subtotal,
    lines: lines.map(([name, quantity]) => ({ product_code: name, description: name, quantity, unit: "kg", unit_price: 2,
      line_net: quantity * 2, source_page: 1, confidence: 0.99 })), confidence: 0.99, review_notes: [] };
}
export async function makePdf(text = "Documento sintetico de prueba") {
  const pdf = await PDFDocument.create(); const page = pdf.addPage([595, 842]); const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText(text, { x: 40, y: 790, font, size: 12 }); return Buffer.from(await pdf.save());
}
export async function runDemo(store, settings) {
  const customers = [{ id: "demo-restaurante", name: "Restaurante ficticio", tax: "DEMO001", sector: "restauracion" },
    { id: "demo-hotel", name: "Hotel ficticio", tax: "DEMO002", sector: "hosteleria" },
    { id: "demo-super", name: "Supermercado ficticio", tax: "DEMO003", sector: "supermercados" }];
  store.customers = { customers: customers.map(c => ({ id: c.id, name: c.name, tax_ids: [c.tax], aliases: [], emails: [], sector: c.sector })) };
  store.products = { products: ["Tomate", "Lechuga", "Patata"].map(name => ({ id: "demo-" + name.toLowerCase(), name, aliases: [name], codes: [name], base_unit: "kg", conversions: { kg: 1 } })) };
  await atomicJson(within(store.root, "config", "customers.json"), store.customers);
  await atomicJson(within(store.root, "config", "products.json"), store.products);
  const documents = [
    demoDocument("P-001", "2026-10-01", customers[0], [["Tomate", 5], ["Lechuga", 2]]),
    demoDocument("P-002", "2026-11-01", customers[0], [["Tomate", 8], ["Patata", 4]]),
    demoDocument("P-003", "2026-11-15", customers[0], [["Tomate", 10], ["Patata", 6]]),
    demoDocument("P-004", "2026-11-02", customers[1], [["Tomate", 20], ["Lechuga", 10]]),
    demoDocument("P-005", "2026-11-03", customers[2], [["Patata", 50]]),
    demoDocument("F-001", "2026-11-04", customers[0], [["Tomate", 8], ["Patata", 4]], "invoice"),
  ];
  const responseByHash = new Map();
  for (const document of documents) {
    const pdf = await makePdf("DEMO FICTICIA - " + document.document_number);
    const saved = await savePdf(store, pdf, { from: "demo@example.invalid", originalFilename: document.document_number + ".pdf", synthetic: true }, settings);
    responseByHash.set(saved.id, document);
  }
  await extractPending(store, settings, { extractor: async buffer => {
    const { sha256 } = await import("./storage.js"); return { data: responseByHash.get(sha256(buffer)), metadata: { model: "simulated-no-api", schemaVersion: 1, synthetic: true } };
  } });
  const docs = await organize(store, settings);
  return writeReport(store, buildReport(docs, { basis: "order", demo: true }));
}
