import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

export const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export function loadSettings(source) {
  const env = source ?? { ...dotenv.config({ path: path.join(projectDir, ".env"), quiet: true }).parsed, ...process.env };
  const integer = (key, fallback, minimum = 1, maximum = 100000) => {
    const n = Number(env[key] || fallback);
    if (!Number.isInteger(n) || n < minimum || n > maximum) throw new Error("Valor invalido: " + key);
    return n;
  };
  const list = (key, fallback = "") => String(env[key] || fallback).split(",").map(s => s.trim()).filter(Boolean);
  const date = (key) => {
    if (!env[key]) return null;
    if (!validDate(env[key])) throw new Error("Fecha invalida en " + key + "; usar YYYY-MM-DD");
    return env[key];
  };
  const since = date("MAIL_SINCE");
  const until = date("MAIL_UNTIL");
  if (since && until && since > until) throw new Error("MAIL_SINCE posterior a MAIL_UNTIL");
  const mode = env.MAIL_MATCH_MODE || "all_pdfs";
  if (!["all_pdfs", "keywords"].includes(mode)) throw new Error("MAIL_MATCH_MODE invalido");
  const basis = env.REPORT_BASIS || "order";
  if (!["order", "invoice"].includes(basis)) throw new Error("REPORT_BASIS invalido");
  const confidence = Number(env.MIN_CONFIDENCE || 0.85);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error("MIN_CONFIDENCE invalido");
  return {
    dataDir: path.resolve(env.ORDERS_DATA_DIR || path.join(os.homedir(), "Documents", "Pedidos-UCO")),
    host: env.MAIL_HOST || "imap.serviciodecorreo.es", port: integer("MAIL_PORT", 993, 1, 65535),
    user: env.MAIL_USER || "tic@ucosapobla.es", password: env.MAIL_PASSWORD || "", accessToken: env.MAIL_ACCESS_TOKEN || "",
    folders: list("MAIL_FOLDERS", "INBOX"), since, until, matchMode: mode, keywords: list("MAIL_KEYWORDS", "pedido,factura,order,invoice,albaran"),
    maxMessages: integer("MAX_MESSAGES_PER_RUN", 200, 1, 10000),
    maxEmailBytes: integer("MAX_EMAIL_MB", 25, 1, 50) * 1024 * 1024,
    maxPdfBytes: integer("MAX_PDF_MB", 15, 1, 25) * 1024 * 1024,
    maxPdfPages: integer("MAX_PDF_PAGES", 30, 1, 100),
    businessNames: list("BUSINESS_NAMES", "UCO SA POBLA,UCO ALIMENTACIO,UCO ALIMENTACIÓ"),
    businessTaxIds: list("BUSINESS_TAX_IDS"),
    apiKey: env.OPENAI_API_KEY || "", model: env.OPENAI_MODEL || "gpt-4.1-mini",
    maxOutputTokens: integer("OPENAI_MAX_OUTPUT_TOKENS", 12000, 1024, 32000),
    extractionConcurrency: integer("EXTRACTION_CONCURRENCY", 2, 1, 5),
    maxApiDocuments: integer("MAX_API_DOCUMENTS_PER_RUN", 20, 1, 1000), minConfidence: confidence, basis,
  };
}
export function validDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
}
export function safeError(error) {
  const code = error?.status ?? error?.code;
  if (code) return "Operacion fallida (" + String(code).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 50) + ").";
  if (error?.safe === true) return error.message;
  return "Operacion fallida. Revisar configuracion, permisos, conexion o formato de entrada.";
}
export function fail(message) { const e = new Error(message); e.safe = true; return e; }
