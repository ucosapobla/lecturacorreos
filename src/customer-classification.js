import { applyLineCorrections } from "./document-review.js";
import fs from "node:fs/promises";
import path from "node:path";
import { atomicJson, readJson, sha256, slug, taxKey, normalize, within } from "./storage.js";
import { OrderDocument } from "./extract.js";
import { applyOrderRules } from "./order-rules.js";
import { fail } from "./config.js";
import { writeClassificationHtml } from "./customer-classification-html.js";

const address = value => String(value || "").trim().toLowerCase();
const generic = name => /^(warehouse|almacen|sin identificar|desconocido|cliente|proveedor|cocina)( |$)/.test(normalize(name));
function tax(value) { const result = taxKey(value); return result.length >= 5 && result.length <= 20 ? result : null; }
export function sectorProposal(names, emails = []) {
  const evidence = [];
  for (const name of names) {
    const n = normalize(name);
    if (/\b(hotel|hoteles|hotels|resort|resorts|aparthotel|apartamentos|turisticas|turisticos)\b/.test(n)) evidence.push({ sector: "hosteleria", source: "nombre en PDF", value: name });
    if (/\b(restaurante|restaurant|restauracion|cafeteria|bar)\b/.test(n)) evidence.push({ sector: "restauracion", source: "nombre en PDF", value: name });
    if (/\b(supermercado|supermercados|supermarket|hipermercado)\b/.test(n)) evidence.push({ sector: "supermercados", source: "nombre en PDF", value: name });
  }
  if (!evidence.length) for (const email of emails) {
    const domain = email.split("@")[1] || "";
    if (/(?:hotels?|resorts?)/i.test(domain)) evidence.push({ sector: "hosteleria", source: "indicio en dominio; confirmar", value: domain });
  }
  const values = [...new Set(evidence.map(e => e.sector))];
  return { value: values.length === 1 ? values[0] : "sin_clasificar", status: values.length === 1 ? "propuesto" : "pendiente", evidence };
}
export function buildCustomerClassification(documents, catalog, communication, settings, orderRules = { rules: [] }) {
  const ownTaxes = new Set([...(settings.businessTaxIds || []), ...orderRules.rules.flatMap(r => r.business_tax_ids)].map(taxKey));
  const ownNames = new Set((settings.businessNames || []).map(normalize));
  const ownDomain = address(settings.user).split("@")[1];
  const own = party => (party.tax_id && ownTaxes.has(taxKey(party.tax_id))) || ownNames.has(normalize(party.name));
  const groups = new Map(), profiles = new Map(), unassigned = [], other = [], assignments = [];
  for (const item of documents) {
    const { record, data } = item, name = data.customer.name?.trim();
    let category, group = null, profile = null;
    if (data.business_direction === "purchase" || !["order", "invoice", "delivery_note", "credit_note"].includes(data.document_type)) {
      category = "other"; other.push({ id: record.id, type: data.document_type, direction: data.business_direction, status: record.status });
    } else if (data.business_direction !== "sale" || !name || own(data.customer) || generic(name)) {
      category = "review"; unassigned.push({ id: record.id, observed_name: name || null, reason: "Identidad de cliente o sentido comercial sin confirmar", status: record.status });
    } else {
      category = "customer";
      const taxId = tax(data.customer.tax_id), groupId = taxId ? "tax-" + taxId : "name-" + sha256(normalize(name)).slice(0,20);
      if (!groups.has(groupId)) groups.set(groupId, { id: groupId, tax_id: taxId, names: new Map(), document_ids: [], profile_ids: new Set(), emails: new Set(), status_counts: {} });
      group = groups.get(groupId);
      const profileId = "site-" + sha256(groupId + "|" + normalize(name)).slice(0,20);
      if (!profiles.has(profileId)) profiles.set(profileId, { id: profileId, group_id: groupId, observed_name: name, tax_id: taxId, document_ids: [], emails: new Set(), status_counts: {} });
      profile = profiles.get(profileId);
      group.names.set(name, (group.names.get(name) || 0) + 1); group.document_ids.push(record.id); group.profile_ids.add(profileId);
      profile.document_ids.push(record.id);
      for (const target of [group, profile]) target.status_counts[record.status] = (target.status_counts[record.status] || 0) + 1;
      for (const source of record.sources || []) {
        const email = address(source.from);
        if (/^[^\s@]+@[^\s@]+$/.test(email)) { group.emails.add(email); profile.emails.add(email); }
      }
    }
    assignments.push({ id: record.id, category, group_id: group?.id || null, profile_id: profile?.id || null });
  }
  const groupRows = [...groups.values()].map(g => {
    const observed = [...g.names].sort((a,b)=>b[1]-a[1] || a[0].localeCompare(b[0]));
    const confirmed = catalog.customers.filter(c => (g.tax_id && (c.tax_ids || []).some(t => taxKey(t) === g.tax_id)) || observed.some(([n]) => [c.name,...(c.aliases || [])].some(v=>normalize(v)===normalize(n))));
    const sectors = [...new Set(confirmed.map(c=>c.sector).filter(s=>s && s!=="sin_clasificar"))];
    return { id:g.id, name:observed[0][0], confirmed_name:confirmed.length===1 ? confirmed[0].name : null, business_profile:confirmed.length===1 ? confirmed[0].business_profile || null : null, name_status:"nombre observado; puede incluir establecimiento", tax_id:g.tax_id, observed_names:observed.map(([name,count])=>({name,documents:count})),
      document_ids:g.document_ids, profile_ids:[...g.profile_ids], emails:[...g.emails].sort(), status_counts:g.status_counts,
      sector:sectors.length===1 ? {value:sectors[0],status:"catalogo",evidence:[]} : sectorProposal(observed.map(([n])=>n),[...g.emails]),
      folder:"clientes/" + slug(observed[0][0]).slice(0,22) + "--" + sha256(g.id).slice(0,8) };
  }).sort((a,b)=>b.document_ids.length-a.document_ids.length || a.name.localeCompare(b.name));
  const groupById = new Map(groupRows.map(g=>[g.id,g]));
  const profileRows = [...profiles.values()].map(p => ({...p,emails:[...p.emails].sort(),sector:groupById.get(p.group_id).sector.status==="catalogo" ? groupById.get(p.group_id).sector : sectorProposal([p.observed_name],[...p.emails]),
    folder:groupById.get(p.group_id).folder + "/sedes/" + slug(p.observed_name).slice(0,22) + "--" + p.id.slice(5,13) }));
  const senderRows = (communication?.senders || []).map(sender => {
    const email = address(sender.email), observed = profileRows.filter(p=>p.emails.includes(email));
    const configured = catalog.customers.filter(c=>(c.emails || []).some(e=>address(e)===email));
    const groupIds = [...new Set(observed.map(p=>p.group_id))];
    let status = email.split("@")[1] === ownDomain ? "internal" : groupIds.length>1 ? "shared_clients" : observed.length>1 ? "shared_establishments" : observed.length===1 ? "candidate" : "unmatched";
    const configuredConflict=configured.some(c=>observed.length && !observed.some(p=>[c.name,...(c.aliases||[])].some(n=>normalize(n)===normalize(p.observed_name))));
    if(status!=="internal" && configuredConflict)status="catalog_conflict";
    else if(status!=="internal" && configured.length && groupIds.length===1 && observed.length>1)status="catalog_with_variants";
    else if (status === "candidate" && configured.some(c => [c.name,...(c.aliases || [])].some(n=>normalize(n)===normalize(observed[0].observed_name)))) status="catalog";
    return {...sender,match_status:status,group_ids:groupIds,profile_ids:observed.map(p=>p.id),catalog_confirmations:configured.map(c=>({id:c.id,name:c.name})),
      observed_names:observed.map(p=>p.observed_name)};
  });
  const senderCounts = {}; for(const s of senderRows)senderCounts[s.match_status]=(senderCounts[s.match_status]||0)+1;
  return {version:1,generated_at:new Date().toISOString(),source:communication?.provenance || null,
    counts:{documents:documents.length,customer_groups:groupRows.length,observed_establishments:profileRows.length,customer_documents:assignments.filter(a=>a.category==="customer").length,
      identity_review:unassigned.length,other_documents:other.length,senders:senderRows.length,sender_matches:senderCounts},
    groups:groupRows,profiles:profileRows,senders:senderRows,assignments,identity_review:unassigned,other_documents:other,
    limitations:["La carpeta identifica el cliente observado; no aprueba los datos financieros ni resuelve la revision del PDF.",
      "Los nombres distintos con un mismo CIF se conservan como establecimientos o variantes observadas. No se afirma que cada variante sea un hotel diferente.",
      "Los CIF proceden de la extraccion y requieren revision si son contradictorios. No se asigna un CIF a documentos que no lo contienen.",
      "Los sectores propuestos son indicios de nombres o dominios; necesitan confirmacion antes de incorporarlos al catalogo.",
      "Una direccion puede enviar pedidos de varios clientes. No se reparte su volumen de mensajes entre ellos.",
      "El ranking de correo incluye notificaciones y publicidad. Mensajes no equivale a pedidos o ventas.",
      "El informe comercial sigue incluyendo solo documentos aceptados. Las observaciones de identidad incluyen tambien PDF pendientes de revision."]};
}
async function copyChecked(source, destination, expectedHash) {
  const bytes = await fs.readFile(source);
  if (sha256(bytes)!==expectedHash) throw fail("PDF de origen modificado; no se clasifica.");
  await fs.mkdir(path.dirname(destination),{recursive:true,mode:0o700});
  await fs.writeFile(destination,bytes,{flag:"wx",mode:0o600});
}
export async function classifyCustomerFolders(store, settings) {
  const documents=[];
  for(const record of Object.values(store.state.documents)) {
    if(!record.extraction)throw fail("Termina la extraccion antes de clasificar todos los PDF.");
    const cache=await readJson(within(store.root,record.extraction));
    if(cache.pdfSha256!==record.id)throw fail("Extraccion asociada a otro original.");
    documents.push({record,data:applyLineCorrections(applyOrderRules(OrderDocument.parse(cache.data),store.orderRules).data,record).data});
  }
  const communication=await readJson(within(store.root,"contacts","communication-source.json"),null);
  const report=buildCustomerClassification(documents,store.customers,communication,settings,store.orderRules);
  const run=new Date().toISOString().replace(/[^0-9]/g,"").slice(0,14)+"-"+sha256(String(Math.random())).slice(0,6);
  const base=within(store.root,"clientes-clasificados",run);
  await fs.mkdir(base,{recursive:true,mode:0o700});
  const records=new Map(documents.map(d=>[d.record.id,d]));
  const profiles=new Map(report.profiles.map(p=>[p.id,p]));
  for(const assignment of report.assignments) {
    const {record,data}=records.get(assignment.id);
    const folder=assignment.category==="customer" ? profiles.get(assignment.profile_id).folder : assignment.category==="review" ? "_revision-identidad" : "_otros-documentos/"+slug(data.document_type+"-"+data.business_direction);
    assignment.folder=folder;
    const filename=slug(data.document_number || record.sources?.[0]?.originalFilename || "documento").slice(0,22)+"--"+record.id.slice(0,12);
    const readable=record.preparedPdf?.path || record.pdf, readableHash=record.preparedPdf?.sha256 || record.id;
    await copyChecked(within(store.root,readable),within(base,folder,"pdfs",filename+".pdf"),readableHash);
    if(record.preparedPdf)await copyChecked(within(store.root,record.pdf),within(base,folder,"originales",filename+".pdf"),record.id);
    await atomicJson(within(base,folder,"json",filename+".json"),{documentId:record.id,status:record.status,groupId:assignment.group_id,establishmentId:assignment.profile_id,
      extracted:data,activeSourceReturn:record.activeSourceReturn || null,activeDocumentRevisions:record.activeDocumentRevisions || [],activeLineVerifications:record.activeLineVerifications || [],activeContinuationMerges:record.activeContinuationMerges || [],activePackagingConfirmations:record.activePackagingConfirmations || [],activeLineCorrections:record.activeLineCorrections || [],reviewReasons:record.reviewReasons || [],sources:record.sources,originalPdf:record.pdf,preparedPdf:record.preparedPdf || null,ruleAdjustments:record.ruleAdjustments || []});
    assignment.pdf=folder+"/pdfs/"+filename+".pdf";
    assignment.json=folder+"/json/"+filename+".json";
    assignment.original_filename=record.sources?.[0]?.originalFilename || record.id+".pdf";
    assignment.document_number=data.document_number;assignment.status=record.status;
  }
  await atomicJson(within(base,"clasificacion.json"),report);
  await atomicJson(within(base,"propuestas-clientes.json"),{generated_at:report.generated_at,proposals:report.groups.map(g=>({id:g.id,name:g.name,tax_ids:g.tax_id?[g.tax_id]:[],observed_names:g.observed_names,
    proposed_sector:g.sector.value,sector_status:g.sector.status,observed_emails:g.emails,candidate_emails:report.senders.filter(s=>["candidate","catalog"].includes(s.match_status)&&s.group_ids.includes(g.id)).map(s=>s.email),confirmed:false,warning:"Confirmar identidad, establecimientos y correos antes de incorporar al catalogo"}))});
  await writeClassificationHtml(store.root,base,run,report);
  await atomicJson(within(store.root,"clientes-clasificados","actual.json"),{run,generated_at:report.generated_at,counts:report.counts});
  return {index:within(store.root,"clientes-clasificados","index.html"),folder:base,counts:report.counts};
}
