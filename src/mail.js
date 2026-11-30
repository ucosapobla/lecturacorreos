import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { sha256, savePdf } from "./storage.js";
import { fail } from "./config.js";

export async function ingestMessage(store, raw, provenance, settings) {
  if (raw.length > settings.maxEmailBytes) throw fail("Correo supera MAX_EMAIL_MB.");
  const mail = await simpleParser(raw, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
  const from = mail.from?.value?.[0]?.address?.toLowerCase() || "";
  const received = provenance.received || mail.date?.toISOString() || null;
  const result = { pdfs: 0, duplicates: 0, skipped: 0, errors: 0 };
  let index = 0;
  for (const attachment of mail.attachments || []) {
    index++;
    if (attachment.contentType !== "application/pdf" && !/\.pdf$/i.test(attachment.filename || "")) continue;
    const candidateText = (mail.subject || "") + " " + (attachment.filename || "");
    if (settings.matchMode === "keywords" && !settings.keywords.some(k => candidateText.toLowerCase().includes(k.toLowerCase()))) { result.skipped++; continue; }
    try {
      const saved = await savePdf(store, attachment.content, {
        ...provenance, messageId: mail.messageId || null, from, subject: (mail.subject || "").slice(0, 500),
        received, attachmentIndex: index, originalFilename: (attachment.filename || "documento.pdf").slice(0, 300),
      }, settings);
      result.pdfs++; if (saved.duplicate) result.duplicates++;
    } catch (error) { if (!error.safe) throw error; result.errors++; }
  }
  return result;
}
export function createImap(settings) {
  if (!settings.user || (!settings.password && !settings.accessToken)) throw fail("Configura MAIL_USER y MAIL_PASSWORD o MAIL_ACCESS_TOKEN en .env.");
  const client = new ImapFlow({ host: settings.host, port: settings.port, secure: true, logger: false,
    auth: settings.accessToken ? { user: settings.user, accessToken: settings.accessToken } : { user: settings.user, pass: settings.password },
    tls: { rejectUnauthorized: true }, connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 60000 });
  client.on("error", () => {}); // The command boundary emits sanitized errors only.
  return client;
}
export async function downloadMail(store, settings, client = createImap(settings), checkOnly = false) {
  const summary = { messages: 0, pdfs: 0, duplicates: 0, skippedOversize: 0, errors: 0, pendingMessages: 0, folders: [] };
  const accountKey = sha256(settings.host + ":" + settings.port + ":" + settings.user.toLowerCase()).slice(0, 24);
  await client.connect();
  try {
    let remaining = settings.maxMessages;
    for (const folder of settings.folders) {
      const lock = await client.getMailboxLock(folder, { readOnly: true });
      try {
        if (!client.mailbox || !client.mailbox.readOnly) throw fail("El servidor no abrio el buzon en modo de solo lectura.");
        const validity = String(client.mailbox.uidValidity);
        summary.folders.push({ folder, messages: client.mailbox.exists, readOnly: true });
        if (checkOnly) continue;
        const since = settings.since || new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
        const query = { since: new Date(since + "T00:00:00Z") };
        if (settings.until) query.before = new Date(Date.parse(settings.until) + 86400000);
        const uids = await client.search(query, { uid: true });
        const pending = (uids || []).filter(uid => !store.state.messages[accountKey + ":" + folder + ":" + validity + ":" + uid]).sort((a, b) => a - b);
        const selected = pending.slice(0, remaining);
        summary.pendingMessages += pending.length - selected.length;
        for (const uid of selected) {
          remaining--;
          const key = accountKey + ":" + folder + ":" + validity + ":" + uid;
          const meta = await client.fetchOne(uid, { uid: true, size: true, internalDate: true }, { uid: true });
          if (!meta) { summary.errors++; continue; }
          if (!Number.isFinite(meta.size) || meta.size > settings.maxEmailBytes) {
            store.state.messages[key] = { status: "oversize", uid, folder, at: new Date().toISOString() };
            summary.skippedOversize++; await store.save(); continue;
          }
          const message = await client.fetchOne(uid, { uid: true, source: { start: 0, maxLength: settings.maxEmailBytes + 1 } }, { uid: true });
          if (!message?.source) { summary.errors++; continue; }
          const result = await ingestMessage(store, message.source, { accountKey, folder, uid, uidValidity: validity,
            received: meta.internalDate ? new Date(meta.internalDate).toISOString() : null }, settings);
          summary.messages++; summary.pdfs += result.pdfs; summary.duplicates += result.duplicates; summary.errors += result.errors;
          store.state.messages[key] = { status: result.errors ? "attachment_errors" : "processed", uid, folder, at: new Date().toISOString(), result };
          await store.save();
        }
      } finally { lock.release(); }
    }
    return summary;
  } finally { await client.logout().catch(() => client.close()); }
}
