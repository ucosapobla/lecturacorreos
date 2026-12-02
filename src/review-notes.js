import { normalize } from "./storage.js";

// Only complete, known informational statements are exempted. Unknown text stays in review.
const observations = [
  "El PDF contiene un único documento.", "El pedido consta de una sola página.",
  "No se combinan documentos, único pedido identificado.",
  "Unidad reproducida tal cual aparece.", "Cantidad detectada en unidad 'KILO' tal cual en documento.",
  "Unidad 'KILOS' copiada tal cual del documento.",
  "Las unidades y cantidades extraídas son tal cual en el documento, sin asumir conversiones.",
  "Cantidades y unidades extraídas con buena confianza.",
  "Fecha de entrega aparece pero no considerada como fecha de documento.",
  "Fecha de entrega distinta a la fecha de pedido, indicada pero no incluida en el resumen.",
];
const saleObservations = [
  "El documento es un pedido de compra emitido por cliente Protur Safari Park a UCO, por tanto es venta (sale) para UCO.",
  "Se considera que 'Pedido de compra' en contexto emisor cliente y receptor UCO supone venta para UCO.",
  "Cliente y emisor identificados claramente, documento pedido de cliente a UCO, por tanto para UCO es venta (sale).",
  "Documento clasificado como pedido de compra emitido por cliente a UCO (venta para UCO).",
  "Documento es un pedido de compra emitido por cliente hacia UCO, por lo tanto negocio direccion venta para UCO.",
  "Documento es un pedido de venta de UCO a un cliente (hotel).",
  "El documento es un pedido emitido por cliente hacia UCO, por tanto negocio sale para UCO.",
  "Documento claramente un pedido emitido por un cliente hacia UCO, por tanto business_direction es sale.",
  "Documento claramente identificado como pedido de venta emitido por UCO a cliente Protur Badia Park.",
  "El documento es un pedido de compra emitido por un cliente (Protur Turo Pins Aparthotel) a UCO, por tanto es venta desde la perspectiva de UCO.",
];
const missingCurrency = [
  "Moneda no especificada, se toma como null.", "No se indica moneda.", "Moneda no indicada.",
  "No se especifica moneda claramente, asumido null.", "No se tiene moneda explícita en el documento.",
  "No se especifica la moneda del pedido, se setea a null.", "No se especifica moneda explícitamente.",
  "Moneda no especificada en documento.", "Moneda no indicada en el documento, por lo que queda en null.",
];
const known = new Set(observations.map(normalize));
const sales = new Set(saleObservations.map(normalize));
const currency = new Set(missingCurrency.map(normalize));
export function classifyReviewNotes(document) {
  const informational = [], issues = [];
  for (const note of document.review_notes) {
    const key = normalize(note);
    const info = known.has(key) || (document.business_direction === "sale" && sales.has(key)) ||
      (typeof document.currency === "string" && /^[A-Z]{3}$/.test(document.currency) && currency.has(key));
    (info ? informational : issues).push(note);
  }
  return { informational, issues };
}
