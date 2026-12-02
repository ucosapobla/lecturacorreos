import { importProductCatalog } from "./product-catalog.js";
import { classifyCustomerFolders } from "./customer-classification.js";
import { importCommunication } from "./customer-enrichment.js";
import fs from "node:fs/promises";
import path from "node:path";
import { loadSettings, projectDir, fail, safeError } from "./config.js";
import { initConfig, openStore, savePdf, within } from "./storage.js";
import { downloadMail, ingestMessage } from "./mail.js";
import { extractPending, organize, reviewDocument, retryPdf } from "./pipeline.js";
import { buildReport, writeReport } from "./report.js";
import { runDemo } from "./demo.js";

function options(argv) {
  const [command = "help", ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const part = rest[i];
    if (!part.startsWith("--")) throw fail("Argumento no reconocido: " + part);
    const split = part.indexOf("=");
    const key = part.slice(2, split < 0 ? undefined : split);
    if (Object.hasOwn(flags, key)) throw fail("Opcion repetida: " + key);
    flags[key] = split < 0 ? (rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i] : true) : part.slice(split + 1);
  }
  const allowed = ["input", "limit", "concurrency", "all", "basis", "from", "to", "id", "approve", "reject", "reason"];
  for (const key of Object.keys(flags)) if (!allowed.includes(key)) throw fail("Opcion desconocida: --" + key);
  return { command, flags };
}
async function main() {
  const { command, flags } = options(process.argv.slice(2));
  if (command === "help") {
    console.log([
      "Pedidos UCO - JavaScript / IMAP / OpenAI",
      "init         Crea catalogos editables sin sobrescribirlos",
      "check-mail   Comprueba acceso IMAP de solo lectura, sin descargar",
      "download     Descarga adjuntos PDF; sin llamadas a OpenAI",
      "import       --input=CARPETA  Importa PDF o .eml locales (no recursivo)",
      "extract      [--limit=20 | --all] [--concurrency=3] Extrae PDF en paralelo",
      "retry-pdf    --id=SHA256 --reason=EXPLICACION Habilita un PDF bloqueado",
      "classify-customers Organiza PDF por cliente y prepara clasificacion desde correos",
      "enrich-customers --input=RESUMEN_JSON Cruza remitentes con clientes, sin API",
      "import-products --input=CATALOGO_JSON Importa referencias y equivalencias verificadas",
      "organize     Reaplica catalogos y revisiones, sin llamar a la API",
      "report       [--basis=order|invoice] [--from=YYYY-MM-DD] [--to=YYYY-MM-DD]",
      "run          Descarga, extrae hasta el limite y genera informe",
      "status       Muestra pendientes y documentos por estado",
      "review       --id=SHA256 --approve|--reject --reason=EXPLICACION",
      "demo         Demostracion ficticia completa; no requiere correo ni API",
      "Configurar .env. Nunca pegar contrasenas o API keys en comandos.",
    ].join("\n")); return;
  }
  const commands = ["init", "check-mail", "download", "import", "extract", "organize", "report", "run", "status", "review", "demo", "retry-pdf", "enrich-customers", "classify-customers", "import-products"];
  if (!commands.includes(command)) throw fail("Comando desconocido.");
  const settings = loadSettings();
  if (command === "demo") settings.dataDir = path.join(projectDir, "data-demo");
  const store = await openStore(settings.dataDir);
  try {
    await initConfig(store.root);
    let result;
    if (command === "init") result = { dataDir: store.root, customerCatalog: within(store.root, "config", "customers.json"), productCatalog: within(store.root, "config", "products.json") };
    if (command === "check-mail" || command === "download") result = await downloadMail(store, settings, undefined, command === "check-mail");
    if (command === "run") {
      if (!settings.apiKey) throw fail("Configura OPENAI_API_KEY antes de run; puedes usar download sin ella.");
      result = { download: await downloadMail(store, settings) };
      if (result.download.pendingMessages > 0) result.next = "Quedan correos por descargar: repetir download o run antes de extraer."; 
      else {
        result.extraction = await extractPending(store, settings);
        result.report = await writeReport(store, buildReport(await organize(store, settings), { basis: settings.basis }));
      }
    }
    if (command === "extract") {
      if (flags.all !== undefined && flags.all !== true) throw fail("--all es una opcion sin valor.");
      if (flags.all && flags.limit !== undefined) throw fail("Usa --all o --limit, no ambos.");
      const controller = new AbortController();
      const stop = () => { console.error("Terminando las llamadas en curso y guardando progreso. Espera al resumen."); controller.abort(); };
      process.once("SIGINT", stop);
      try {
        result = await extractPending(store, settings, {
          ...(flags.limit !== undefined ? { limit: Number(flags.limit) } : {}),
          ...(flags.concurrency !== undefined ? { concurrency: Number(flags.concurrency) } : {}),
          all: Boolean(flags.all), signal: controller.signal,
          onProgress: p => console.error("Progreso: " + p.extracted + " extraidos, " + p.cached + " recuperados, " + p.errors + " errores; " + p.apiStarted + " documentos enviados a API."),
        });
      } finally { process.removeListener("SIGINT", stop); }
    }
    if (command === "classify-customers") {
      await organize(store, settings);
      result = await classifyCustomerFolders(store, settings);
    }
    if (command === "enrich-customers") {
      await organize(store, settings);
      result = await importCommunication(store, flags.input, [settings.user]);
    }
    if (command === "import-products") result = await importProductCatalog(store, flags.input);
    if (command === "organize") result = { documents: (await organize(store, settings)).length };
    if (command === "report") result = await writeReport(store, buildReport(await organize(store, settings),
      { basis: flags.basis || settings.basis, from: flags.from || null, to: flags.to || null }));
    if (command === "retry-pdf") result = await retryPdf(store, flags.id, flags.reason);
    if (command === "status") {
      const counts = {};
      for (const doc of Object.values(store.state.documents)) counts[doc.status] = (counts[doc.status] || 0) + 1;
      result = { blockedPdfs: Object.values(store.state.documents).filter(d => d.extractionBlock).map(d => ({ id: d.id, pdf: within(store.root, d.pdf), ...d.extractionBlock })), dataDir: store.root, documents: Object.keys(store.state.documents).length, counts,
        pendingReview: Object.values(store.state.documents).filter(d => d.status === "needs_review").map(d => ({ id: d.id, reasons: d.reviewReasons })),
        extractionErrors: Object.values(store.state.documents).filter(d => d.lastError && !d.extractionBlock).map(d => ({ id: d.id, ...d.lastError })) };
    }
    if (command === "import") {
      if (typeof flags.input !== "string") throw fail("Falta --input=CARPETA.");
      const input = path.resolve(flags.input), stat = await fs.stat(input);
      const files = stat.isFile() ? [input] : (await fs.readdir(input, { withFileTypes: true })).filter(e => e.isFile()).map(e => path.join(input, e.name));
      result = { files: 0, errors: 0 };
      for (const file of files.filter(f => /\.(pdf|eml)$/i.test(f))) {
        const size = (await fs.stat(file)).size;
        if (size > settings.maxEmailBytes) { result.errors++; continue; }
        try {
          const bytes = await fs.readFile(file);
          if (/\.eml$/i.test(file)) await ingestMessage(store, bytes, { importedFile: path.basename(file) }, settings);
          else await savePdf(store, bytes, { from: "importacion-local", originalFilename: path.basename(file) }, settings);
          result.files++;
        } catch (error) { if (!error.safe) throw error; result.errors++; }
      }
    }
    if (command === "review") {
      if (Boolean(flags.approve) === Boolean(flags.reject)) throw fail("Elegir --approve o --reject.");
      result = await reviewDocument(store, settings, flags.id, flags.approve ? "approve" : "reject", flags.reason);
    }
    if (command === "demo") result = await runDemo(store, settings);
    console.log(JSON.stringify(result, null, 2));
    if (result?.errors > 0 || result?.extraction?.errors > 0 || result?.download?.errors > 0) process.exitCode = 2;
  } finally { await store.close(); }
}
main().catch(error => { console.error(safeError(error)); process.exitCode = 1; });
