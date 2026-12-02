import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { supabase } from "./supabase";
import {
  listOrders, insertOrder, updateOrder as dbUpdateOrder, deleteOrder,
  listStudents, listStaff,
  createStudent, createTeacher, deleteAccount, resetPassword,
  archiveOrder,
  listDocuments, insertDocument, updateDocument, deleteDocument,
  countInspectionsBy,
  listTariffs, insertTariff, updateTariff, deleteTariff,
  listVehicleHistory, insertVehicleHistory, updateVehicleHistory, deleteVehicleHistory,
  listReminders, insertReminder, updateReminder, deleteReminder,
  listAppointments, insertAppointment, updateAppointment, deleteAppointment, listClosures, closeDay, reopenDay, accueillirRdv,
  sendDocsByMail, listSettings, saveSettings,
  listClients, insertClient, updateClient, deleteClient, rememberClient,
  listClientVehicles, deleteClientVehicle, rememberVehicle,
  listOrderPhotos, listPhotoIndex, insertOrderPhoto, updateOrderPhoto, deleteOrderPhoto, uploadPhoto,
} from "./data";

// Montants / TVA
const num = (v) => { const n = Number(String(v ?? "").replace(/\s/g, "").replace(",", ".")); return Number.isFinite(n) ? n : 0; };
const eur = (n) => num(n).toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
// Quantité à la française sur les documents : 1.5 → « 1,5 », 650 → « 650 ».
const qte = (q) => { const n = Number(q); return (q === "" || q == null || !Number.isFinite(n)) ? String(q ?? "") : n.toLocaleString("fr-FR"); };
function docTotals(doc) {
  const somme = (doc.items || []).reduce((s, it) => s + num(it.qty) * num(it.unitPrice), 0);
  const taux = num(doc.tvaRate);
  if (doc.priceMode === "ttc") {
    // prix payés par le client : on retrouve le HT par division (« dont TVA »)
    const ttc = somme, ht = taux ? ttc / (1 + taux / 100) : ttc;
    return { ht, tva: ttc - ht, ttc, ttcMode: true };
  }
  const tva = somme * taux / 100;
  return { ht: somme, tva, ttc: somme + tva, ttcMode: false };
}
const isTTC = (doc) => doc?.priceMode === "ttc";
const DOC_LABEL = { estimate: "Estimation", invoice: "Facture" };

// Mention portée en bas de chaque document imprimé. La facture reste un
// document constatant une prestation : on y rappelle le cadre pédagogique
// sans nier sa valeur, contrairement à l'OR et à l'estimation.
const MENTION_PEDA = "Document établi par des étudiants en formation, dans le cadre des travaux pratiques du BTS Maintenance des Véhicules. Il revêt un caractère exclusivement pédagogique, sans valeur contractuelle, et n'engage la responsabilité ni du lycée Joseph Gallieni ni des enseignants.";
const MENTION_FACTURE = "Prestation réalisée par des étudiants en formation, sous la supervision d'un enseignant, dans le cadre des activités pédagogiques du lycée Joseph Gallieni.";
const mentionHTML = (texte) => `<div class="mention">${texte}</div>`;

// Historique d'entretien : une plaque = une clé, quelle que soit sa ponctuation
// (« AB-123-CD », « ab 123 cd » et « AB123CD » désignent le même véhicule).
const plateKey = (p) => String(p ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
// Affichage canonique : « ab 123 cd » → « AB-123-CD ». Les plaques d'un autre
// format (anciennes, étrangères) sont simplement mises en majuscules.
const plateFmt = (p) => {
  const k = plateKey(p);
  const m = /^([A-Z]{2})(\d{3})([A-Z]{2})$/.exec(k);
  return m ? m[1] + "-" + m[2] + "-" + m[3] : String(p ?? "").toUpperCase().trim();
};
// À quel suivi appartient un devis / une facture ? L'ordre de réparation lié
// fait foi ; à défaut on cherche un OR portant la même plaque ; sinon « client ».
const docVtype = (d, orders) => {
  const lie = d.orderId && (orders || []).find(o => o.id === d.orderId);
  if (lie) return lie.vtype;
  const k = plateKey(d.plate);
  const parPlaque = k && (orders || []).find(o => plateKey(o.plate) === k);
  return parPlaque ? parPlaque.vtype : "client";
};
const SCOPES = [
  { v:"client", lbl:"Clients",               ico:"👤", sub:"Véhicules de clients",            col:"#1d4ed8", bg:"#dbeafe" },
  { v:"peda",   lbl:"Véhicules pédagogiques", ico:"🎓", sub:"Véhicules de l'établissement",   col:"#c2410c", bg:"#ffedd5" },
];

const VH_KINDS = [
  { v:"entretien",  l:"Entretien périodique", ico:"🛠", col:"#1d4ed8", bg:"#dbeafe" },
  { v:"reparation", l:"Réparation",           ico:"🔧", col:"#b45309", bg:"#fef3c7" },
  { v:"controle",   l:"Contrôle technique",   ico:"✅", col:"#15803d", bg:"#dcfce7" },
  { v:"diagnostic", l:"Diagnostic",           ico:"🔎", col:"#7c3aed", bg:"#ede9fe" },
  { v:"pneus",      l:"Pneumatiques",         ico:"🛞", col:"#0f766e", bg:"#ccfbf1" },
  { v:"autre",      l:"Autre",                ico:"📌", col:"#475569", bg:"#f1f5f9" },
];
const vhKind = (v) => VH_KINDS.find(k => k.v === v) || VH_KINDS[VH_KINDS.length - 1];
// « 95000 » → « 95 000 » ; une valeur non numérique est laissée telle quelle.
const kmTxt = (k) => {
  const n = Number(String(k ?? "").replace(/\s/g, ""));
  return (k && Number.isFinite(n) && n > 0) ? n.toLocaleString("fr-FR") : String(k ?? "");
};

// Fiche de chaque véhicule connu de l'atelier, reconstituée depuis les ordres,
// les documents et les interventions saisies à la main. Les informations les
// plus récentes l'emportent.
function buildVehicles(orders, documents, history) {
  const rows = [];
  (orders || []).forEach(o => rows.push({ plate:o.plate, date:o.exitDate||o.entryDate||o.createdAt||"",
    brand:o.brand, model:o.model, year:o.year, km:o.km, vin:vinOf(o), vtype:o.vtype,
    client:o.vtype === "peda" ? "Véhicule pédagogique" : (o.clientName || ""), src:"or" }));
  (documents || []).forEach(d => rows.push({ plate:d.plate, date:(d.createdAt||"").slice(0,10),
    brand:d.brand, model:d.model, year:d.year, km:d.km, vin:d.vin, client:d.clientName || "", src:"doc" }));
  (history || []).forEach(h => rows.push({ plate:h.plate, date:h.date||(h.createdAt||"").slice(0,10),
    brand:h.brand, model:h.model, year:"", km:h.km, vin:h.vin, client:"", src:"vh" }));
  const map = new Map();
  rows.filter(r => plateKey(r.plate))
      .sort((a, b) => String(a.date).localeCompare(String(b.date)))   // du plus ancien au plus récent
      .forEach(r => {
        const k = plateKey(r.plate);
        const v = map.get(k) || { key:k, plate:r.plate, brand:"", model:"", year:"", km:"", vin:"", client:"",
                                  vtype:"", last:"", nOrders:0, nDocs:0, nNotes:0 };
        if (r.plate) v.plate = plateFmt(r.plate);
        for (const f of ["brand", "model", "year", "km", "vin", "client", "vtype"]) if (r[f]) v[f] = r[f];
        if (String(r.date) > String(v.last)) v.last = r.date;
        if (r.src === "or") v.nOrders++; else if (r.src === "doc") v.nDocs++; else v.nNotes++;
        map.set(k, v);
      });
  return [...map.values()].sort((a, b) => String(b.last).localeCompare(String(a.last)));
}

// ── État d'entrée du véhicule : tour photo ──────────────────────────────────
// Huit vues extérieures, dans l'ordre d'un tour du véhicule (sens horaire en
// partant de l'avant) ; x/y = position du repère sur le schéma vu de dessus.
const VUES = [
  { id:"avant",          n:1, lbl:"Avant",              x:150, y:30  },
  { id:"avant_droit",    n:2, lbl:"3/4 avant droit",    x:248, y:70  },
  { id:"droit",          n:3, lbl:"Côté droit",         x:266, y:190 },
  { id:"arriere_droit",  n:4, lbl:"3/4 arrière droit",  x:248, y:310 },
  { id:"arriere",        n:5, lbl:"Arrière",            x:150, y:350 },
  { id:"arriere_gauche", n:6, lbl:"3/4 arrière gauche", x:52,  y:310 },
  { id:"gauche",         n:7, lbl:"Côté gauche",        x:34,  y:190 },
  { id:"avant_gauche",   n:8, lbl:"3/4 avant gauche",   x:52,  y:70  },
];
const VUES_PLUS = [
  { id:"compteur",  n:9,  lbl:"Compteur",  hint:"kilométrage · carburant · voyants", ico:"🎛" },
  { id:"interieur", n:10, lbl:"Intérieur", hint:"sièges · planche de bord",          ico:"💺" },
];
const vueDe = (zone) => VUES.find(v => v.id === zone) || VUES_PLUS.find(v => v.id === zone);
// Ordre d'affichage : les vues du tour, puis les dommages, chacun par heure de prise.
const triPhotos = (list) => [...(list || [])].sort((a, b) => {
  const ra = (vueDe(a.zone) || { n: 99 }).n, rb = (vueDe(b.zone) || { n: 99 }).n;
  return ra - rb || String(a.takenAt).localeCompare(String(b.takenAt));
});
const hm = (iso) => iso ? new Date(iso).toTimeString().slice(0, 5) : "";

// Dossier Drive des photos : <client> / <véhicule> / <date>
//   ex. « DUPOND Claire / Clio ER134DE / 2026-11-14 »
const photoPath = (o) => [
  orderFolder(o),
  [(o.model || "").trim(), plateKey(o.plate)].filter(Boolean).join(" ") || "Véhicule",
  o.entryDate || today(),
];
const slugNom = (s) => String(s || "").normalize("NFD").replace(/\p{Diacritic}/gu, "")
  .replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const hhmmss = (iso) => { const d = new Date(iso); return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, "0")).join(""); };
// Nom du fichier : « OR-2026-0045_01-Avant », « OR-2026-0045_D083241-rayure-aile ».
// `bis` : la vue existe déjà sur le Drive — on n'écrase jamais une preuve déposée.
const photoName = (o, ph) => {
  const v = vueDe(ph.zone);
  const rang = v ? String(v.n).padStart(2, "0") : "D" + hhmmss(ph.takenAt);
  const nom = slugNom(v ? v.lbl : (ph.note || "Dommage")) || "photo";
  return o.orderNum + "_" + rang + "-" + nom + (v && ph.bis ? "-reprise-" + hhmmss(ph.takenAt).slice(0, 4) : "");
};
// Bandeau incrusté dans l'image : date, heure, plaque et vue.
const photoLegende = (plate, label, d) =>
  d.toLocaleDateString("fr-FR") + " " + d.toTimeString().slice(0, 5) + "  ·  " + (plateFmt(plate) || "—") +
  "  ·  " + label + "  ·  Lycée Gallieni – état à l'entrée";

// Lecture du fichier en respectant l'orientation de l'appareil.
function chargerImage(file) {
  const viaImg = () => new Promise((res, rej) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); res(img); };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error("image illisible")); };
    img.src = url;
  });
  return window.createImageBitmap
    ? window.createImageBitmap(file, { imageOrientation: "from-image" }).catch(viaImg)
    : viaImg();
}
// Photo prête à l'envoi : réduite à 1600 px, horodatage incrusté, + miniature.
async function preparerPhoto(file, legende) {
  const img = await chargerImage(file);
  const r = Math.min(1, 1600 / Math.max(img.width, img.height));
  const w = Math.round(img.width * r), h = Math.round(img.height * r);
  const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
  const ctx = cv.getContext("2d");
  ctx.drawImage(img, 0, 0, w, h);
  const fs = Math.max(13, Math.round(w / 48)), pad = Math.round(fs * 0.7), bh = fs + pad * 2;
  ctx.fillStyle = "rgba(0,0,0,.62)"; ctx.fillRect(0, h - bh, w, bh);
  ctx.fillStyle = "#fff"; ctx.font = "600 " + fs + "px system-ui,-apple-system,Arial,sans-serif";
  ctx.textBaseline = "middle";
  ctx.fillText(legende, pad, h - bh / 2, w - pad * 2);
  const full = cv.toDataURL("image/jpeg", 0.82);
  const tr = Math.min(1, 480 / w), tc = document.createElement("canvas");
  tc.width = Math.round(w * tr); tc.height = Math.round(h * tr);
  tc.getContext("2d").drawImage(cv, 0, 0, tc.width, tc.height);
  return { full, thumb: tc.toDataURL("image/jpeg", 0.7) };
}

// Envoie les photos sur le Drive puis les enregistre. Tant que le dossier
// n'existe pas, les envois se font un par un (pour ne créer l'arborescence
// qu'une fois) ; ensuite ils partent trois par trois. Trois essais par photo.
async function envoyerPhotos(order, liste, auteur, onProgress, aLaReception) {
  const faites = [], echecs = [];
  let dossier = { path: photoPath(order) }, folderUrl = "", n = 0;
  const une = async (ph) => {
    let err = null;
    for (let essai = 0; essai < 3; essai++) {
      try {
        const r = await uploadPhoto({ ...dossier, name: photoName(order, ph), dataUrl: ph.full });
        if (r.folderId) { dossier = { folderId: r.folderId }; folderUrl = r.folderUrl || folderUrl; }
        faites.push(await insertOrderPhoto({
          orderId: order.id, zone: ph.zone, label: ph.label, damage: !!ph.damage, note: ph.note || "",
          thumb: ph.thumb, driveId: r.id, driveUrl: r.url, folderUrl: r.folderUrl || folderUrl,
          takenAt: ph.takenAt, createdBy: auteur, atIntake: !!aLaReception,
        }));
        err = null; break;
      } catch (e) {
        err = e;
        // erreur de configuration : réessayer ne changerait rien
        if (/script Google|Non authentifié|Réservé|order_photos/.test(e.message || "")) break;
      }
    }
    if (err) echecs.push({ ph, error: err.message || String(err) });
    n++; if (onProgress) onProgress(n, liste.length);
  };
  if (onProgress) onProgress(0, liste.length);
  let i = 0;
  while (i < liste.length && !dossier.folderId) await une(liste[i++]);
  for (; i < liste.length; i += 3) await Promise.all(liste.slice(i, i + 3).map(une));
  return { faites, echecs, folderUrl };
}

// Groupes de tarifs présents dans le catalogue, dans l'ordre d'affichage.
const tarifGroups = (list) => (list||[]).reduce((a,t) => a.includes(t.group) ? a : [...a, t.group], []);
// Archive un OR en PDF sur le Drive (asynchrone, non bloquant).
function archiveToDrive(order, notify, photos) {
  archiveOrder({ html: orderHTML(order, photos), folder: orderFolder(order), orderNum: order.orderNum })
    .then(() => notify && notify("Ordre archivé sur le Drive"))
    .catch((e) => { console.error("[DMS] archivage Drive", e); notify && notify("Archivage Drive non effectué : " + (e.message || e), "error"); });
}

// Domaine interne des identifiants (doit correspondre à l'Edge Function).
const STUDENT_DOMAIN = "eleve.gallieni.local";
// Logo de l'établissement affiché dans l'app (écran de connexion, barre latérale, en-tête)
const LOGO = import.meta.env.BASE_URL + "logo.png";
// Normalise un identifiant (nom complet) en partie locale d'email. DOIT être
// identique au slugId() de l'Edge Function. « Jean Martin » → « jean.martin ».
const slugId = (s) => String(s).normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.+|\.+$/g, "");
// Un email (avec @) est laissé tel quel ; sinon on dérive depuis l'identifiant/nom.
const toLoginEmail = (v) => v.includes("@") ? v.trim() : slugId(v) + "@" + STUDENT_DOMAIN;

const VS = {
  en_attente: { label: "En attente", col: "#F59E0B" },
  en_cours:   { label: "En cours",   col: "#60A5FA" },
  termine:    { label: "Terminé",   col: "#34D399" },
};
const C = {
  bg:"#eff6ff", card:"#ffffff", side:"#dbeafe", hdr:"#e0f2fe",
  acc:"#2563eb", bdr:"#bfdbfe", txt:"#102a43", sub:"#334155", mut:"#64748b"
};
const ROLE_STYLE = {
  admin:      { bg:"#fee2e2", cl:"#b91c1c" },
  enseignant: { bg:"#dbeafe", cl:"#1d4ed8" },
  eleve:      { bg:"#dcfce7", cl:"#15803d" },
};
const ROLE_LABEL = { admin:"Administrateur", enseignant:"Enseignant", eleve:"Étudiant Technicien" };
const roleLabel = (r) => ROLE_LABEL[r] || r;
// Classes des étudiants (BTS Maintenance des Véhicules)
const CLASSES = ["STS 1 VL", "STS 2 VL", "STS 1 VTR", "STS 2 VTR"];

const gid   = () => Date.now().toString(36) + Math.random().toString(36).slice(2,5);
const today = () => new Date().toISOString().slice(0,10);
const tNow  = () => new Date().toTimeString().slice(0,5);
const fD    = (d) => d ? new Date(d).toLocaleDateString("fr-FR") : "—";
const esc   = (s) => String(s == null ? "" : s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");

const TASKS0 = [
  "Vidange moteur + filtre à huile","Remplacement filtre à air",
  "Contrôle plaquettes frein AV","Contrôle plaquettes frein AR",
  "Contrôle des niveaux","Diagnostic électronique OBD",
  "Contrôle pneumatiques","Contrôle éclairage / signalisation",
  "Contrôle batterie / charge","Climatisation : contrôle / recharge",
  "Remplacement courroie de distribution","Contrôle géométrie",
];

// ── Véhicules électriques / hybrides (VE/VH) ────────────────────────────────
// Trame « OR VE VH » : §5 « Type d'opération » + traçabilité de la mise en
// sécurité électrique de la batterie de traction (consignation BCL).
// Un OR standard porte `ev = null` ; un OR VE/VH porte l'objet ci-dessous.
const EV_ENERGIES = [
  "", "Électrique (EL)", "Hybride rechargeable (EE / GL)",
  "Hybride non rechargeable (EH / GH)", "Hydrogène – pile à combustible (H2)", "Autre",
];
const EV_OPS = [
  { v:"non_elec",     l:"Opération non électrique",            s:"Aucune intervention sur le circuit haute tension.",   col:"#15803d", bg:"#dcfce7" },
  { v:"hors_tension", l:"Opération électrique – hors tension", s:"Consignation obligatoire avant toute intervention.",  col:"#1d4ed8", bg:"#dbeafe" },
  { v:"voisinage",    l:"Opération électrique – au voisinage", s:"Zone de voisinage HT : habilitation B2VL requise.",   col:"#b45309", bg:"#fef3c7" },
  { v:"sous_tension", l:"Opération électrique – sous tension", s:"Opération à haut risque : encadrement obligatoire.",  col:"#b91c1c", bg:"#fee2e2" },
];
const evOp = (v) => EV_OPS.find(o => o.v === v) || EV_OPS[0];
// Les 6 lignes de traçabilité de la trame, dans l'ordre chronologique.
const EV_STEPS = [
  { id:"b2vl",      lbl:"Chargé de travaux B2VL",               who:"Chargé de travaux (B2VL)",
    txt:"est désigné pour conduire l'intervention et encadrer le personnel." },
  { id:"consign",   lbl:"Consignation / Mise hors tension",     who:"Chargé de consignation (BCL)",
    txt:"atteste avoir consigné / mis hors tension le véhicule désigné." },
  { id:"interrupt", lbl:"Interruption des travaux",
    txt:"Le chargé de travaux avise que les travaux sont interrompus et que son personnel est informé." },
  { id:"resume",    lbl:"Reprise des travaux",
    txt:"Le chargé de travaux avise que les travaux sont repris et que son personnel est informé." },
  { id:"endwork",   lbl:"Fin de travaux",
    txt:"Le chargé de travaux avise que les travaux sont terminés et que son personnel est informé." },
  { id:"deconsign", lbl:"Déconsignation / Remise sous tension", who:"Chargé de consignation (BCL)",
    txt:"atteste avoir déconsigné / remis sous tension le véhicule désigné." },
];
const evStep0 = () => ({ name:"", date:"", time:"", visa:"" });
const EV0 = () => ({
  energy:"",
  clientContact:"",
  opType:"non_elec", quoteAmount:"", returnDate:"", returnTime:"",
  steps: EV_STEPS.reduce((a, st) => { a[st.id] = evStep0(); return a; }, {}),
});
const evStep  = (ev, id) => (ev && ev.steps && ev.steps[id]) || evStep0();
const evDone  = (st) => !!(st && (st.date || st.visa));
// Consigné mais pas encore déconsigné → la batterie de traction est hors tension.
const evOpen  = (ev) => !!ev && ev.opType !== "non_elec" && evDone(evStep(ev,"consign")) && !evDone(evStep(ev,"deconsign"));
// Opération électrique dont la consignation n'est pas horodatée → interdiction d'intervenir.
const evTodo  = (ev) => !!ev && ev.opType !== "non_elec" && !evDone(evStep(ev,"consign"));
const evWhen  = (st) => evDone(st) ? fD(st.date) + (st.time ? " à " + st.time : "") : "";
// VIN de l'ordre ; les OR VE/VH antérieurs le portaient dans `ev`.
const vinOf = (o) => (o && (o.vin || (o.ev && o.ev.vin))) || "";
// 1re mise en circulation ; les OR VE/VH antérieurs la portaient dans `ev`.
const mecOf = (o) => (o && (o.firstReg || (o.ev && o.ev.firstReg))) || "";
// Affichage : la date complète si on l'a, sinon l'année seule des anciens OR.
const mecTxt = (o) => mecOf(o) ? fD(mecOf(o)) : (o && o.year ? o.year : "");
// Adresse du client ; les OR VE/VH antérieurs la portaient dans `ev`.
const mailOf = (o) => (o && (o.clientEmail || (o.ev && o.ev.clientEmail))) || "";
const isMail = (v) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(v || "").trim());
// Client de la base portant ce nom (insensible à la casse et aux espaces).
const findClient = (list, name) => {
  const n = String(name || "").trim().toLowerCase();
  return n ? (list || []).find(c => c.name.trim().toLowerCase() === n) : undefined;
};
// Véhicules d'un client, et propriétaire d'une plaque.
const clientVehicles = (list, clientId) => (list || []).filter(v => v.clientId === clientId);
const vehicleOwner = (list, plate) => {
  const k = plateKey(plate);
  return k ? (list || []).find(v => plateKey(v.plate) === k) : undefined;
};

// ── Fichier client : échéances et travaux à prévoir ─────────────────────────
// Intervalles proposés à la saisie (modifiables) : ordres de grandeur, à adapter
// aux préconisations du constructeur. `vh` : nature reportée dans l'historique
// d'entretien du véhicule quand l'échéance est réalisée.
const ECH_TYPES = [
  { v:"controle_technique", l:"Contrôle technique",       ico:"✅", mois:24,   km:null,   vh:"controle"   },
  { v:"revision",           l:"Entretien / révision",     ico:"🛠", mois:12,   km:15000,  vh:"entretien"  },
  { v:"courroie",           l:"Courroie de distribution", ico:"⚙️", mois:72,   km:120000, vh:"entretien"  },
  { v:"liquide_frein",      l:"Liquide de frein",         ico:"💧", mois:24,   km:null,   vh:"entretien"  },
  { v:"climatisation",      l:"Climatisation",            ico:"❄️", mois:24,   km:null,   vh:"entretien"  },
  { v:"freins",             l:"Freinage",                 ico:"🛑", mois:null, km:null,   vh:"reparation" },
  { v:"pneus",              l:"Pneumatiques",             ico:"🛞", mois:null, km:null,   vh:"pneus"      },
  { v:"autre",              l:"Autre",                    ico:"📌", mois:null, km:null,   vh:"autre"      },
];
const echType = (v) => ECH_TYPES.find(t => t.v === v) || ECH_TYPES[ECH_TYPES.length - 1];
// Une échéance passe à l'orange à moins de 30 jours ou de 1 500 km, au rouge une fois dépassée.
const ECH_JOURS = 30, ECH_KM = 1500;
const NIV = {
  retard:  { l:"En retard",   ico:"🔴", col:"#b91c1c", bg:"#fef2f2", bd:"#fca5a5", r:0 },
  bientot: { l:"Bientôt",     ico:"🟠", col:"#c2410c", bg:"#fff7ed", bd:"#fdba74", r:1 },
  ok:      { l:"À jour",      ico:"🟢", col:"#15803d", bg:"#f0fdf4", bd:"#86efac", r:2 },
  aucun:   { l:"Sans rappel", ico:"⚪", col:"#64748b", bg:"#ffffff", bd:C.bdr,     r:3 },
};
// Dates « AAAA-MM-JJ » en heure locale : `today()` (UTC) retarde d'un jour après minuit.
const isoJour = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const aujourdhui = () => isoJour(new Date());
const jourNum = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split("-").map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
const ecartJours = (de, a) => Math.round(jourNum(a) - jourNum(de));
// + n mois, en restant sur le dernier jour du mois si besoin (31/01 + 1 mois → 28/02).
const plusMois = (iso, n) => {
  const [y, m, d] = String(iso).slice(0, 10).split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const fin = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return t.getUTCFullYear() + "-" + String(t.getUTCMonth() + 1).padStart(2, "0") + "-" + String(Math.min(d, fin)).padStart(2, "0");
};
const estDate = (s) => /^\d{4}-\d\d-\d\d/.test(String(s || ""));
const kmNum = (v) => { const n = parseInt(String(v ?? "").replace(/\D/g, ""), 10); return Number.isFinite(n) && n > 0 ? n : null; };
const dureeTxt = (j) => j < 60 ? j + " j" : j < 730 ? Math.round(j / 30.44) + " mois" : Math.round(j / 365.25) + " ans";

// Relevés kilométriques d'un véhicule (ordres, documents, historique, échéances
// réalisées), du plus ancien au plus récent.
function relevesKm(k, { orders, documents, history, reminders }) {
  const r = [];
  (orders || []).forEach(o => { if (plateKey(o.plate) === k) r.push({ d: o.entryDate || (o.createdAt || "").slice(0, 10), km: kmNum(o.km) }); });
  (documents || []).forEach(x => { if (plateKey(x.plate) === k) r.push({ d: (x.createdAt || "").slice(0, 10), km: kmNum(x.km) }); });
  (history || []).forEach(h => { if (plateKey(h.plate) === k) r.push({ d: h.date || (h.createdAt || "").slice(0, 10), km: kmNum(h.km) }); });
  (reminders || []).forEach(x => { if (x.done && plateKey(x.plate) === k) r.push({ d: x.doneAt, km: kmNum(x.doneKm) }); });
  // Un compteur ne recule pas : un relevé inférieur à un relevé antérieur est une
  // erreur de saisie (« 1 », un zéro oublié…) et ne doit pas faire croire l'échéance lointaine.
  let max = 0;
  return r.filter(x => x.km && estDate(x.d)).sort((a, b) => a.d.localeCompare(b.d) || a.km - b.km)
    .filter(x => x.km >= max && (max = x.km, true));
}
// Kilométrage du jour : le dernier relevé, prolongé au rythme observé entre le
// premier et le dernier relevé quand ils sont espacés d'au moins deux mois.
// Sans cela, une échéance au kilométrage ne bougerait qu'au passage à l'atelier.
function kmDuJour(rel, ref) {
  if (!rel.length) return null;
  const pre = rel[0], der = rel[rel.length - 1];
  const jours = ecartJours(pre.d, der.d);
  const parJour = jours >= 60 ? (der.km - pre.km) / jours : 0;
  const rythme = parJour > 0 && parJour < 300 ? parJour : 0;      // > 300 km/j : relevé erroné
  const ecart = Math.max(0, ecartJours(der.d, ref));
  return { km: Math.round(der.km + rythme * ecart), releve: der.km, date: der.d,
           parAn: rythme ? Math.round(rythme * 365) : 0, estime: rythme > 0 && ecart > 0 };
}
// État d'une échéance à la date `ref` : niv (retard | bientot | ok), texte et
// rang de tri (jours restants, le kilométrage converti au rythme du véhicule).
function etatEch(x, kmJour, ref) {
  const j = estDate(x.dueDate) ? ecartJours(ref, x.dueDate) : null;
  const kmR = x.dueKm && kmJour ? x.dueKm - kmJour.km : null;
  const env = kmJour && kmJour.estime ? "≈ " : "";
  const parts = [];
  if (j != null) parts.push(j < 0 ? "dépassée de " + dureeTxt(-j) : j === 0 ? "aujourd'hui" : "dans " + dureeTxt(j));
  if (kmR != null) parts.push(kmR < 0 ? "dépassée de " + env + kmTxt(-kmR) + " km" : kmR === 0 ? "kilométrage atteint" : "encore " + env + kmTxt(kmR) + " km");
  const retard = (j != null && j < 0) || (kmR != null && kmR <= 0);
  const bientot = (j != null && j <= ECH_JOURS) || (kmR != null && kmR <= ECH_KM);
  const parJourKm = kmJour && kmJour.parAn ? kmJour.parAn / 365 : 1000 / 30;
  const rang = Math.min(j != null ? j : Infinity, kmR != null ? kmR / parJourKm : Infinity);
  return { niv: retard ? "retard" : bientot ? "bientot" : "ok", rang,
           txt: parts.join(" · ") || (x.dueKm ? "kilométrage du véhicule inconnu" : "") };
}
// Prochain contrôle technique probable : 2 ans après le dernier contrôle connu,
// sinon 4 ans après la 1re mise en circulation, puis tous les 2 ans.
function ctProbable(firstReg, dernierCT, ref) {
  if (estDate(dernierCT)) return plusMois(dernierCT, 24);
  if (!estDate(firstReg)) return "";
  for (let n = 48; n < 48 + 24 * 40; n += 24) { const d = plusMois(firstReg, n); if (ecartJours(ref, d) >= 0) return d; }
  return "";
}
// Dossier de chaque client : véhicules (rattachés ou vus sur ses ordres),
// ordres, documents, historique, échéances avec leur état, état global = le pire.
// Un ordre ou un document est à lui s'il porte son nom, ou l'une de ses plaques
// sans nommer un autre client de la base.
function dossiersClients({ clients, cVehicles, orders, documents, history, reminders }, ref) {
  const cle = (s) => String(s || "").trim().toLowerCase();
  const noms = new Set((clients || []).map(c => cle(c.name)));
  const fiches = new Map(buildVehicles(orders, documents, history).map(v => [v.key, v]));
  const kmCache = new Map();
  const kmDe = (plate) => {
    const k = plateKey(plate);
    if (!k) return null;
    if (!kmCache.has(k)) kmCache.set(k, kmDuJour(relevesKm(k, { orders, documents, history, reminders }), ref));
    return kmCache.get(k);
  };
  const liste = (clients || []).map(c => {
    const n = cle(c.name);
    const cvs = clientVehicles(cVehicles, c.id);
    const plaques = new Set(cvs.map(v => plateKey(v.plate)).filter(Boolean));
    const aLui = (nom, plate) => cle(nom) === n || (plaques.has(plateKey(plate)) && !(cle(nom) && noms.has(cle(nom))));
    const ors = (orders || []).filter(o => o.vtype !== "peda" && aLui(o.clientName, o.plate));
    const docs = (documents || []).filter(d => aLui(d.clientName, d.plate));
    [...ors, ...docs].forEach(x => { const k = plateKey(x.plate); if (k) plaques.add(k); });
    const hist = (history || []).filter(h => plaques.has(plateKey(h.plate)));
    const ech = (reminders || []).filter(x => x.clientId === c.id);
    const vehicules = [...plaques].map(k => {
      const cv = cvs.find(v => plateKey(v.plate) === k), f = fiches.get(k) || {};
      const dernierOr = ors.filter(o => plateKey(o.plate) === k && mecOf(o))
        .sort((a, b) => String(b.entryDate).localeCompare(String(a.entryDate)))[0];
      return { key: k, plate: plateFmt((cv && cv.plate) || f.plate || k),
               brand: (cv && cv.brand) || f.brand || "", model: (cv && cv.model) || f.model || "",
               vin: (cv && cv.vin) || f.vin || "", firstReg: (cv && cv.firstReg) || (dernierOr ? mecOf(dernierOr) : "") };
    });
    const actives = ech.filter(x => !x.done).map(x => ({ ...x, etat: etatEch(x, kmDe(x.plate), ref) }))
      .sort((a, b) => NIV[a.etat.niv].r - NIV[b.etat.niv].r || a.etat.rang - b.etat.rang);
    const faites = ech.filter(x => x.done).sort((a, b) => String(b.doneAt).localeCompare(String(a.doneAt)));
    const dates = [...ors.map(o => o.entryDate), ...docs.map(d => (d.createdAt || "").slice(0, 10)), ...hist.map(h => h.date)].filter(estDate).sort();
    return { c, vehicules, ors, docs, hist, ech, actives, faites,
             niv: actives.length ? actives[0].etat.niv : "aucun", top: actives[0] || null, dernier: dates[dates.length - 1] || "" };
  });
  return { liste, kmDe };
}
// ── Planning des rendez-vous ────────────────────────────────────────────────
// L'atelier reçoit les véhicules clients du lundi au vendredi, 3 au plus par jour.
// Les textes et l'affichage du planning suivent cette liste.
const ATELIER_JOURS = [1, 2, 3, 4, 5];   // 0 = dimanche, 1 = lundi … 5 = vendredi
const ATELIER_MAX = 3;
const JOURS_FR = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
// « du lundi au vendredi » (jours qui se suivent) ou « le mercredi, jeudi et vendredi ».
const ATELIER_JOURS_TXT = (lien) => {
  const j = [...ATELIER_JOURS].sort((a, b) => a - b), l = j.map(x => JOURS_FR[x]);
  if (j.length >= 3 && j.every((x, i) => i === 0 || x === j[i - 1] + 1)) return "du " + l[0] + " au " + l[l.length - 1];
  return "le " + (l.length > 1 ? l.slice(0, -1).join(", ") + " " + lien + " " + l[l.length - 1] : l[0]);
};
const MOIS_FR = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const jourSem = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
const plusJours = (iso, n) => { const [y, m, d] = String(iso).slice(0, 10).split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const estJourAtelier = (iso) => estDate(iso) && ATELIER_JOURS.includes(jourSem(iso));
// « mercredi 18 novembre » (`an` : avec l'année)
const jourTxt = (iso, an) => { const [y, m, d] = String(iso).slice(0, 10).split("-").map(Number);
  return JOURS_FR[jourSem(iso)] + " " + d + (d === 1 ? "er" : "") + " " + MOIS_FR[m - 1] + (an ? " " + y : ""); };
const maj1 = (s) => s ? s[0].toUpperCase() + s.slice(1) : s;
// Les n jours d'atelier à partir de `depuis` (inclus).
const joursAtelier = (depuis, n) => {
  const r = [];
  for (let d = depuis, i = 0; r.length < n && i < 1000; d = plusJours(d, 1), i++) if (estJourAtelier(d)) r.push(d);
  return r;
};
// Véhicules clients présents à l'atelier : ordres « client » non terminés.
const vehiculesPresents = (orders) => (orders || []).filter(o => o.vtype === "client" && o.status !== "termine");
// Premier jour d'atelier ouvert à partir de `ref` : c'est lui qu'occupent les
// véhicules encore à l'atelier.
const premierJourOuvert = (ref, fermes) => joursAtelier(ref, 120).find(d => !fermes.has(d)) || "";
// Charge d'un jour d'atelier : ses rendez-vous non annulés, plus, le premier jour
// ouvert à venir, les véhicules clients encore à l'atelier (OR non terminés) qui
// n'ont pas de rendez-vous ce jour-là. `sauf` : le rendez-vous en cours de modification.
function chargeJour(day, { rdvs, presents, prochain, sauf }) {
  const rdv = (rdvs || []).filter(r => r.day === day && r.status !== "annule" && r.id !== sauf);
  const plaques = new Set(rdv.map(r => plateKey(r.plate)).filter(Boolean));
  const enPlace = day === prochain ? (presents || []).filter(o => !plaques.has(plateKey(o.plate))) : [];
  return { rdv, enPlace, n: rdv.length + enPlace.length };
}
const chargeNiv = (n) => n > ATELIER_MAX ? NIV.retard : n === ATELIER_MAX ? NIV.bientot : NIV.ok;
const chargeTxt = (c) => c.n + " / " + ATELIER_MAX + " véhicule" + (c.n > 1 ? "s" : "") + " client" + (c.n > 1 ? "s" : "") +
  (c.enPlace.length ? " (" + c.rdv.length + " RDV + " + c.enPlace.length + " encore à l'atelier)" : "");

// Échéances qu'on pourrait programmer : contrôle technique probable de chaque
// véhicule qui n'en a pas, ventes additionnelles notées sur ses ordres.
function suggestionsClient(d, ref) {
  const s = [];
  d.vehicules.forEach(v => {
    if (d.actives.some(x => x.kind === "controle_technique" && plateKey(x.plate) === v.key)) return;
    const faits = [...d.hist.filter(h => h.kind === "controle" && plateKey(h.plate) === v.key).map(h => h.date),
                   ...d.faites.filter(x => x.kind === "controle_technique" && plateKey(x.plate) === v.key).map(x => x.doneAt)]
      .filter(estDate).sort();
    const dernier = faits[faits.length - 1] || "";
    const date = ctProbable(v.firstReg, dernier, ref);
    if (!date) return;
    s.push({ id: "ct-" + v.key, ico: "✅", titre: "Contrôle technique " + v.plate + " — vers le " + fD(date),
      detail: dernier ? "Deux ans après le dernier contrôle connu (" + fD(dernier) + ")."
                      : "Estimé d'après la 1re mise en circulation (" + fD(v.firstReg) + ") : à vérifier sur le dernier procès-verbal.",
      init: { kind: "controle_technique", label: "Contrôle technique", plate: v.plate, dueDate: date, dueKm: "", note: "" } });
  });
  d.ors.forEach(o => {
    const t = String(o.additionalSales || "").trim();
    if (!t || t === "—" || d.ech.some(x => (x.note || "").includes(o.orderNum))) return;
    const l1 = t.split(/\n/)[0].trim().slice(0, 80);
    s.push({ id: "vs-" + o.id, ico: "🛒", titre: l1,
      detail: "Vente additionnelle notée sur " + o.orderNum + " (" + fD(o.entryDate) + ", " + plateFmt(o.plate) + ").",
      init: { kind: "autre", label: l1, plate: plateFmt(o.plate), dueDate: plusMois(ref, 1), dueKm: "", note: "Suite à " + o.orderNum + " : " + t } });
  });
  return s;
}

// ── Données Supabase (remplace localStorage) ──
// Collection générique : fetch initial + abonnement realtime (refetch sur
// changement) pour synchroniser tous les postes connectés.
// `dep` (ex. l'id de l'utilisateur connecté) : recharge dès qu'il change, pour
// éviter un 1er chargement non authentifié (qui renvoie vide via RLS) au démarrage.
function useCollection(listFn, table, dep) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const reload = useCallback(() => {
    listFn()
      .then(setItems)
      .catch((e) => console.error("[DMS] chargement " + table, e))
      .finally(() => setLoading(false));
  }, [listFn, table]);
  useEffect(() => {
    reload();
    const ch = supabase
      .channel("rt-" + table)
      .on("postgres_changes", { event: "*", schema: "public", table }, reload)
      .subscribe();
    return () => { supabase.removeChannel(ch); };
  }, [reload, table, dep]);
  return { items, setItems, loading, reload };
}

function useOrders(dep) {
  const { items, loading, reload } = useCollection(listOrders, "orders", dep);
  const addOrder = useCallback(async (o) => { const r = await insertOrder(o); reload(); return r; }, [reload]);
  const editOrder = useCallback(async (id, patch) => { const r = await dbUpdateOrder(id, patch); reload(); return r; }, [reload]);
  const removeOrder = useCallback(async (id) => { await deleteOrder(id); reload(); }, [reload]);
  return { orders: items, loading, addOrder, editOrder, removeOrder, reload };
}

// Élèves = profils role='eleve'. Gérés via l'Edge Function (admin) ; reload après mutation.
function useStudents(dep) {
  const { items, loading, reload } = useCollection(listStudents, "profiles", dep);
  return { students: items, loading, reloadStudents: reload };
}

function useTariffs(dep) {
  const { items, reload } = useCollection(listTariffs, "tariffs", dep);
  return { tariffs: items, reloadTariffs: reload };
}
// Index léger des photos d'état d'entrée : { [orderId]: { n, d } }.
// `pret` vaut false tant que la table `order_photos` n'existe pas (SQL non exécuté).
function usePhotoIndex(dep) {
  const [idx, setIdx] = useState({ pret: null, parOrdre: {} });
  const reload = useCallback(() => {
    listPhotoIndex()
      .then(rows => {
        const m = {};
        rows.forEach(r => { const e = m[r.orderId] || (m[r.orderId] = { n: 0, d: 0 }); e.n++; if (r.damage) e.d++; });
        setIdx({ pret: true, parOrdre: m });
      })
      .catch(e => { console.warn("[DMS] photos d'état d'entrée indisponibles", e?.message || e); setIdx({ pret: false, parOrdre: {} }); });
  }, []);
  useEffect(() => {
    reload();
    const ch = supabase.channel("rt-order_photos")
      .on("postgres_changes", { event: "*", schema: "public", table: "order_photos" }, reload).subscribe();
    return () => { supabase.removeChannel(ch); };
  }, [reload, dep]);
  return idx;
}
function useClients(dep) {
  const { items, reload } = useCollection(listClients, "clients", dep);
  return { clients: items, reloadClients: reload };
}
function useClientVehicles(dep) {
  const { items, reload } = useCollection(listClientVehicles, "client_vehicles", dep);
  return { clientVehicles: items, reloadClientVehicles: reload };
}
function useVehicleHistory(dep) {
  const { items, reload } = useCollection(listVehicleHistory, "vehicle_history", dep);
  const addVh    = useCallback(async (v) => { const r = await insertVehicleHistory(v); reload(); return r; }, [reload]);
  const editVh   = useCallback(async (id, patch) => { const r = await updateVehicleHistory(id, patch); reload(); return r; }, [reload]);
  const removeVh = useCallback(async (id) => { await deleteVehicleHistory(id); reload(); }, [reload]);
  return { vehicleHistory: items, addVh, editVh, removeVh };
}
function useAppointments(dep) {
  const { items, reload } = useCollection(listAppointments, "appointments", dep);
  const addRdv    = useCallback(async (x) => { const r = await insertAppointment(x); reload(); return r; }, [reload]);
  const editRdv   = useCallback(async (id, patch) => { const r = await updateAppointment(id, patch); reload(); return r; }, [reload]);
  const removeRdv = useCallback(async (id) => { await deleteAppointment(id); reload(); }, [reload]);
  return { rdvs: items, addRdv, editRdv, removeRdv };
}
function useClosures(dep) {
  const { items, reload } = useCollection(listClosures, "workshop_closures", dep);
  const fermer  = useCallback(async (day, reason, by) => { await closeDay(day, reason, by); reload(); }, [reload]);
  const rouvrir = useCallback(async (day) => { await reopenDay(day); reload(); }, [reload]);
  return { fermetures: items, fermer, rouvrir };
}
function useReminders(dep) {
  const { items, reload } = useCollection(listReminders, "reminders", dep);
  const addRem    = useCallback(async (x) => { const r = await insertReminder(x); reload(); return r; }, [reload]);
  const editRem   = useCallback(async (id, patch) => { const r = await updateReminder(id, patch); reload(); return r; }, [reload]);
  const removeRem = useCallback(async (id) => { await deleteReminder(id); reload(); }, [reload]);
  return { reminders: items, addRem, editRem, removeRem };
}
function useDocuments(dep) {
  const { items, loading, reload } = useCollection(listDocuments, "documents", dep);
  const addDocument = useCallback(async (o) => { const r = await insertDocument(o); reload(); return r; }, [reload]);
  const editDocument = useCallback(async (id, patch) => { const r = await updateDocument(id, patch); reload(); return r; }, [reload]);
  const removeDocument = useCallback(async (id) => { await deleteDocument(id); reload(); }, [reload]);
  return { documents: items, loading, addDocument, editDocument, removeDocument };
}

// Session : compte staff connecté → { id, name, role }.
function useSession() {
  const [user, setUser] = useState(null);
  const [ready, setReady] = useState(false);
  const [recovery, setRecovery] = useState(false);
  useEffect(() => {
    let active = true;
    const loadProfile = async (session) => {
      if (!session) { if (active) { setUser(null); setReady(true); } return; }
      const { data } = await supabase.from("profiles").select("*").eq("id", session.user.id).single();
      if (!active) return;
      setUser({
        id: session.user.id,
        name: data?.name || session.user.email,
        role: data?.role || "enseignant",
      });
      setReady(true);
    };
    supabase.auth.getSession().then(({ data }) => loadProfile(data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "PASSWORD_RECOVERY") setRecovery(true);
      loadProfile(session);
    });
    return () => { active = false; sub.subscription.unsubscribe(); };
  }, []);
  return { user, ready, recovery, clearRecovery: () => setRecovery(false) };
}

// Largeur de la fenêtre, suivie au redimensionnement.
function useLargeur() {
  const [l, sl] = useState(window.innerWidth);
  useEffect(() => {
    const f = () => sl(window.innerWidth);
    window.addEventListener("resize", f);
    return () => window.removeEventListener("resize", f);
  }, []);
  return l;
}
function useDesktop() {
  const [d, sd] = useState(window.innerWidth >= 1024);
  useEffect(() => {
    const f = () => sd(window.innerWidth >= 1024);
    window.addEventListener("resize", f);
    return () => window.removeEventListener("resize", f);
  }, []);
  return d;
}

// ── CSV Export ──
function csvExport(rows, fname) {
  const csv = rows.map(r => r.map(c => `"${String(c == null ? "" : c).replace(/"/g,'""')}"`).join(";")).join("\n");
  const b = new Blob(["\ufeff"+csv], { type:"text/csv;charset=utf-8;" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = fname; a.click();
}
function toCSV(orders) {
  const H = ["N° OR","Réf.","Immat.","VIN","Marque","Modèle","1re MEC","KM","Type","Client/Enseignant","Élèves","Motif","Date d'entrée","Heure","Date de sortie","Statut","Tâches OK","Tâches total","Observations","Ventes add.","Signature accord","Créé par",
             "VE/VH","Énergie","VIN","Type d'opération","Consignation","Déconsignation"];
  return [H, ...orders.map(o => [
    o.orderNum, o.fileRef||"", o.plate, vinOf(o), o.brand, o.model, mecTxt(o), o.km||"",
    o.vtype==="peda"?"Pédagogique":"Client",
    o.vtype==="client"?(o.clientName||""):(o.teacher||""),
    o.students||"", o.reason||"", fD(o.entryDate), o.entryTime||"", fD(o.exitDate),
    VS[o.status]?VS[o.status].label:"",
    o.tasks?o.tasks.filter(t=>t.done).length:0, o.tasks?o.tasks.length:0,
    o.observations||"", o.additionalSales||"", o.signature?"Oui":"Non", o.createdBy||"",
    o.ev?"Oui":"Non", o.ev?.energy||"", o.ev?.vin||"", o.ev?evOp(o.ev.opType).l:"",
    o.ev?evWhen(evStep(o.ev,"consign")):"", o.ev?evWhen(evStep(o.ev,"deconsign")):""
  ])];
}

// ── PDF ──
function orderHTML(order, photos) {
  const isPeda = order.vtype === "peda";
  const sLabel = VS[order.status] ? VS[order.status].label : "En attente";
  const sColor = order.status==="termine" ? "#065f46" : order.status==="en_cours" ? "#1e40af" : "#92400e";
  const sBg    = order.status==="termine" ? "#d1fae5" : order.status==="en_cours" ? "#dbeafe" : "#fef3c7";
  const ev = order.ev || null;
  const tasksHTML = ev
    ? `<table class="wk"><thead><tr><th class="c" style="width:9%">Rep.</th><th>Désignation des travaux</th><th class="c" style="width:17%">Temps estimé</th><th class="r" style="width:17%">Montant HT</th></tr></thead><tbody>${
        (order.tasks||[]).map((t,i) =>
          `<tr${i%2?' style="background:#f9f9f9"':''}><td class="c">${i+1}</td><td>${t.done?'<span class="ok">&#10003;</span> ':""}${esc(t.label)}${t.done&&t.doneBy?` <span class="tby">(${esc(t.doneBy)})</span>`:""}</td><td class="c">${esc(t.est||"")}</td><td class="r">${t.amount?eur(t.amount):""}</td></tr>`
        ).join("") || `<tr><td colspan="4" style="color:#999">Aucun travail demandé</td></tr>`
      }</tbody></table>`
    : `<div class="tasks">${(order.tasks||[]).map((t,i) =>
        `<div class="ti${i%2===1?" odd":""}"><div class="cb${t.done?" ck":""}">${t.done?"&#10003;":""}</div><span${t.done?" class=\"td\"":" "}>${esc(t.label)}</span>${t.done&&t.doneBy?`<span class="tby">${esc(t.doneBy)}</span>`:""}</div>`
      ).join("")}</div>`;
  // §5 de la trame : type d'opération + traçabilité de la mise en sécurité électrique
  const evBlock = !ev ? "" : (() => {
    const cell = (on) => `<td class="oc${on?" on":""}">${on?"&#10003;":""}</td>`;
    const rows = EV_STEPS.map(st => {
      const v = evStep(ev, st.id);
      const who = st.who ? `<b>${esc(v.name||"………………………………")}</b> ` : "";
      return `<tr><td class="el">${esc(st.lbl)}</td><td>${who}${esc(st.txt)}</td>`
        + `<td class="c">${v.date?fD(v.date):"…… / …… / ……"}${v.time?"<br>à "+esc(v.time):""}</td>`
        + `<td class="c vz">${esc(v.visa||"")}</td></tr>`;
    }).join("");
    return `<div class="sec"><div class="sh">Type d'opération pour véhicule électrique ou hybride</div>
      <table class="opt"><thead>
        <tr><th rowspan="2" style="width:25%">Opération non électrique</th><th colspan="3">Opération électrique</th></tr>
        <tr><th style="width:25%">Hors tension</th><th style="width:25%">Au voisinage</th><th style="width:25%">Sous tension</th></tr></thead>
        <tbody><tr>${cell(ev.opType==="non_elec")}${cell(ev.opType==="hors_tension")}${cell(ev.opType==="voisinage")}${cell(ev.opType==="sous_tension")}</tr></tbody></table>
      <table class="trc"><thead><tr><th style="width:24%">Étape</th><th>Attestation</th><th class="c" style="width:19%">Date / Heure</th><th class="c" style="width:13%">Visa</th></tr></thead><tbody>${rows}</tbody></table>
    </div>`;
  })();
  // État du véhicule à l'entrée : planche des photos, sur une page à part.
  // `atIntake` distingue les photos prises à l'ouverture de l'ordre (avant la
  // signature du client) de celles ajoutées ensuite : le document ne prête pas
  // à la signature une portée qu'elle n'a pas.
  const vues = triPhotos(photos);
  const reception = vues.filter(ph => ph.atIntake), ajouts = vues.filter(ph => !ph.atIntake);
  const signeEtat = !!order.signature && reception.length > 0;
  const etatBlock = !vues.length ? "" : (() => {
    const dommages = vues.filter(ph => ph.damage);
    const base = reception.length ? reception : vues;
    const temps = base.map(ph => String(ph.takenAt)).sort();
    const auteurs = [...new Set(vues.map(ph => ph.createdBy).filter(Boolean))].join(", ");
    const debut = hm(temps[0]), fin = hm(temps[temps.length-1]);
    const plage = debut === fin ? "à " + debut : "de " + debut + " à " + fin;
    return `<div class="pb">
<div class="sec"><div class="sh">État du véhicule à l'entrée – ${vues.length} photo${vues.length>1?"s":""}</div>
<div class="etat">${reception.length
  ? `${reception.length} photo${reception.length>1?"s":""} prise${reception.length>1?"s":""} le ${fD(temps[0])} ${plage}, à l'ouverture de l'ordre de réparation${signeEtat?", avant la signature du client":""}.`
  : `Photo${vues.length>1?"s":""} prise${vues.length>1?"s":""} le ${fD(temps[0])} ${plage}.`}${
  reception.length&&ajouts.length?` ${ajouts.length} photo${ajouts.length>1?"s":""} ajoutée${ajouts.length>1?"s":""} ensuite (signalée${ajouts.length>1?"s":""} ci-dessous).`:""}${
  auteurs?" Prises de vue : "+esc(auteurs)+".":""} Chaque original, en pleine résolution, porte la date, l'heure et l'immatriculation incrustées ; ils sont conservés par l'atelier.</div>
${dommages.length
  ? `<table class="dmg"><thead><tr><th style="width:34%">Dommage relevé</th><th>Remarque</th><th class="c" style="width:22%">Relevé le</th></tr></thead><tbody>${
      dommages.map(ph => `<tr><td>${esc(ph.label)}</td><td>${esc(ph.note||"—")}</td><td class="c">${fD(ph.takenAt)} ${hm(ph.takenAt)}</td></tr>`).join("")}</tbody></table>`
  : `<div class="etat ras">Aucun dommage relevé lors du tour du véhicule.</div>`}
<div class="phg">${vues.map(ph =>
  `<div class="ph${ph.damage?" d":""}"><div class="phb"><img src="${ph.thumb}"/></div><div class="phl">${esc(ph.label)} · ${hm(ph.takenAt)}${ph.damage?" · <b>dommage</b>":""}${
    reception.length&&!ph.atIntake?` · <i>ajoutée le ${fD(ph.takenAt)}</i>`:""}</div></div>`).join("")}</div>
</div>
<div class="foot">Lycée Gallieni – BTS Maintenance des Véhicules &nbsp;|&nbsp; ${esc(order.orderNum)} &nbsp;|&nbsp; État du véhicule à l'entrée &nbsp;|&nbsp; ${esc(plateFmt(order.plate))}</div>
</div>`;
  })();
  // §6 de la trame : engagement et accord (montant annoncé, restitution)
  const engBlock = !ev ? "" : `<div class="sec"><div class="sh">Engagement et accord</div><div class="grid g3">
      <div><div class="lb">Montant prévisionnel annoncé</div><div class="vl">${ev.quoteAmount?esc(ev.quoteAmount)+" € TTC":"—"}</div></div>
      <div><div class="lb">Restitution convenue le</div><div class="vl">${ev.returnDate?fD(ev.returnDate):"—"}${ev.returnTime?" à "+esc(ev.returnTime):""}</div></div>
      <div><div class="lb">Dépassement</div><div class="vl" style="font-weight:normal;">Rappel du client avant tout dépassement</div></div>
    </div></div>`;
  const sigHTML = order.signature
    ? `<img src="${order.signature}" style="max-height:72px;max-width:100%;display:block;margin:auto;"/>`
    : `<div style="font-size:11px;color:#bbb;text-align:center;line-height:80px;">Non signée</div>`;
  const exitBlock = order.exitDate ? `
    <div class="sec"><div class="sh">Sortie du véhicule</div>
      <div class="grid g3">
        <div><div class="lb">Date de sortie</div><div class="vl">${fD(order.exitDate)}</div></div>
        <div><div class="lb">Heure de sortie</div><div class="vl">${esc(order.exitTime||"—")}</div></div>
        <div><div class="lb">État</div><div class="vl">${esc(order.exitCondition||"—")}</div></div>
      </div>
    </div>` : "";
  const personBlock = isPeda ? `
    <div class="sec"><div class="sh">BTS MV – Affectation pédagogique</div>
      <div class="grid g2">
        <div><div class="lb">Enseignant responsable</div><div class="vl">${esc(order.teacher||"—")}</div></div>
        <div><div class="lb">Élèves affectés</div><div class="vl">${esc(order.students||"—")}</div></div>
      </div>
    </div>` : `
    <div class="sec"><div class="sh">Client</div>
      <div class="grid g2">
        <div><div class="lb">Nom du client</div><div class="vl">${esc(order.clientName||"—")}</div></div>
        <div><div class="lb">Téléphone</div><div class="vl">${esc(order.clientPhone||"—")}</div></div>
      </div>
      <div class="grid g2" style="margin-top:6px;">
        <div><div class="lb">Adresse électronique</div><div class="vl">${esc(mailOf(order)||"—")}</div></div>${ev?`
        <div><div class="lb">Moyen de contact retenu</div><div class="vl">${esc(ev.clientContact||"—")}</div></div>`:""}
      </div>
    </div>`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(order.orderNum)}</title>
<style>*{box-sizing:border-box;margin:0;padding:0;}body{font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#111;background:#fff;}.page{padding:12mm 15mm;max-width:210mm;margin:0 auto;}.hdr{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #1d4ed8;padding-bottom:10px;margin-bottom:14px;}.bn{font-size:20px;font-weight:bold;color:#1d4ed8;}.bs{font-size:10px;color:#555;margin-top:2px;}.on{font-size:22px;font-weight:bold;color:#1d4ed8;text-align:right;}.om{font-size:10px;color:#555;text-align:right;margin-top:2px;}.sec{margin-bottom:10px;}.sh{background:#1d4ed8;color:#fff;padding:4px 10px;font-size:11px;font-weight:bold;margin-bottom:6px;}.grid{display:grid;gap:6px 10px;}.g2{grid-template-columns:1fr 1fr;}.g3{grid-template-columns:1fr 1fr 1fr;}.g5{grid-template-columns:repeat(5,1fr);}.lb{font-size:9px;color:#888;text-transform:uppercase;letter-spacing:.4px;margin-bottom:2px;}.vl{font-size:12px;font-weight:bold;border-bottom:1px solid #ccc;padding-bottom:2px;min-height:17px;}.bdg{display:inline-block;padding:2px 10px;border-radius:20px;font-size:10px;font-weight:bold;}.tasks{display:grid;grid-template-columns:1fr 1fr;gap:0;}.ti{display:flex;align-items:center;gap:6px;padding:4px 5px;border-bottom:1px dotted #e5e5e5;font-size:11px;}.ti.odd{background:#f9f9f9;}.cb{width:13px;height:13px;border:1.5px solid #555;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;font-size:10px;font-weight:bold;}.ck{border-color:#059669;background:#d1fae5;color:#059669;}.td{color:#059669;font-weight:bold;}.tby{margin-left:auto;font-size:9px;color:#888;white-space:nowrap;}.tb{border:1px solid #ddd;padding:6px 8px;min-height:52px;font-size:11px;line-height:1.5;white-space:pre-wrap;}.sr{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-top:16px;padding-top:12px;border-top:2px solid #1d4ed8;}.sl{font-size:10px;color:#333;font-weight:bold;margin-bottom:5px;}.sb{border:1px solid #999;height:82px;display:flex;align-items:center;justify-content:center;background:#fafafa;overflow:hidden;}.sn{font-size:9px;color:#888;text-align:center;margin-top:3px;}.foot{margin-top:10px;padding-top:8px;border-top:1px solid #ddd;font-size:9px;color:#aaa;text-align:center;}.mention{margin-top:14px;padding:7px 12px;border:1px solid #ddd;border-radius:3px;background:#fafafa;font-size:8.5px;color:#555;font-style:italic;line-height:1.5;text-align:center;}.twocol{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:10px;}.warn{border:1.5px solid #b91c1c;background:#fef2f2;color:#b91c1c;padding:6px 10px;font-size:10.5px;font-weight:bold;margin-bottom:10px;}table.opt,table.trc,table.wk{width:100%;border-collapse:collapse;font-size:10.5px;}table.opt th,table.trc th,table.wk th{background:#1d4ed8;color:#fff;padding:4px 6px;font-size:9.5px;text-align:left;border:1px solid #1d4ed8;}table.opt td,table.trc td,table.wk td{border:1px solid #ccc;padding:4px 6px;vertical-align:top;}table.opt{margin-bottom:6px;}table.opt th{text-align:center;}.oc{height:24px;text-align:center;font-size:15px;font-weight:bold;color:#111;}.oc.on{background:#dbeafe;color:#1d4ed8;}.trc .el{font-weight:bold;background:#f4f7ff;}.trc .vz{background:#fafafa;}td.c,th.c{text-align:center;}td.r,th.r{text-align:right;}.wk .ok{color:#059669;font-weight:bold;}.pb{page-break-before:always;break-before:page;padding-top:4mm;}.etat{font-size:10px;color:#333;line-height:1.5;margin-bottom:8px;}.etat.ras{border:1px solid #16a34a;background:#f0fdf4;color:#166534;padding:5px 10px;font-weight:bold;}table.dmg{width:100%;border-collapse:collapse;font-size:10.5px;margin-bottom:8px;}table.dmg th{background:#c2410c;color:#fff;padding:4px 6px;font-size:9.5px;text-align:left;border:1px solid #c2410c;}table.dmg td{border:1px solid #ccc;padding:4px 6px;vertical-align:top;}.phg{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;}.phb{height:42mm;display:flex;align-items:center;justify-content:center;background:#eef2f7;border:1px solid #bbb;overflow:hidden;}.phb img{max-width:100%;max-height:42mm;display:block;}.ph.d .phb{border:2px solid #c2410c;}.phl{font-size:8.5px;color:#444;margin-top:2px;}@media print{body{-webkit-print-color-adjust:exact;print-color-adjust:exact;}.page{padding:8mm 12mm;}}</style>
</head><body><div class="page">
<div class="hdr"><div><div class="bn">Lycée Gallieni</div><div class="bs">Atelier BTS Maintenance des Véhicules</div><div class="bs" style="font-weight:bold;margin-top:5px;font-size:12px;">ORDRE DE RÉPARATION${ev?" – VÉHICULE ÉLECTRIQUE / HYBRIDE":""}</div></div>
<div><div class="on">${esc(order.orderNum)}</div><div class="om">Réf. dossier : ${esc(order.fileRef||"—")}</div><div class="om">Entrée le ${fD(order.entryDate)} à ${esc(order.entryTime||"—")}</div><div class="om">Créé par : ${esc(order.createdBy||"—")}</div>
<div class="om" style="margin-top:5px;"><span style="background:${sBg};color:${sColor};padding:2px 10px;border-radius:20px;font-size:10px;font-weight:bold;">${sLabel}</span></div></div></div>
<div class="sec"><div class="sh">Véhicule</div><div class="grid g5">
<div><div class="lb">Immatriculation</div><div class="vl" style="font-size:14px;">${esc(order.plate)}</div></div>
<div><div class="lb">Marque</div><div class="vl">${esc(order.brand)}</div></div>
<div><div class="lb">Modèle</div><div class="vl">${esc(order.model)}</div></div>
<div><div class="lb">1re MEC</div><div class="vl">${esc(mecTxt(order)||"—")}</div></div>
<div><div class="lb">Kilométrage</div><div class="vl">${order.km?esc(order.km)+" km":"—"}</div></div></div>
<div class="grid ${ev?"g3":"g2"}" style="margin-top:6px;">
<div><div class="lb">VIN – 17 caractères (repère E)</div><div class="vl">${esc(vinOf(order)||"—")}</div></div>${ev?`
<div><div class="lb">Énergie (repère P.3)</div><div class="vl">${esc(ev.energy||"—")}</div></div>
<div><div class="lb">Réf. dossier</div><div class="vl">${esc(order.fileRef||"—")}</div></div>`:`
<div><div class="lb">Réf. dossier</div><div class="vl">${esc(order.fileRef||"—")}</div></div>`}</div>
<div style="margin-top:7px;"><span class="bdg" style="background:${isPeda?"#ffedd5":"#dbeafe"};color:${isPeda?"#9a3412":"#1e40af"};">${isPeda?"🎓 Véhicule pédagogique":"👤 Véhicule client"}</span>${ev?`<span class="bdg" style="background:#fef9c3;color:#a16207;margin-left:6px;">⚡ Véhicule électrique / hybride</span>`:""}</div></div>
${ev&&ev.opType!=="non_elec"?`<div class="warn">⚠ Opération sur le circuit haute tension : la batterie de traction doit être mise en sécurité (consignation) par un chargé de consignation BCL avant toute intervention.</div>`:""}
${personBlock}
<div class="sec"><div class="sh">Motif d'entrée / Réclamation</div><div class="tb">${esc(order.reason||"—")}</div></div>
<div class="sec"><div class="sh">Travaux ${ev?"demandés":"à réaliser"}</div>${tasksHTML}</div>
${evBlock}
<div class="twocol">
<div class="sec"><div class="sh">Observations à signaler au client</div><div class="tb">${esc(order.observations||"—")}</div></div>
<div class="sec"><div class="sh">Ventes additionnelles prévues</div><div class="tb">${esc(order.additionalSales||"—")}</div></div>
</div>
${exitBlock}
${engBlock}
<div class="sr">
<div><div class="sl">Signature du client${ev?", précédée de la mention « bon pour accord »":" (accord pour les travaux"+(signeEtat?" et état du véhicule constaté à l'entrée":"")+")"}</div><div class="sb">${sigHTML}</div><div class="sn">${esc(order.clientName||(isPeda?order.teacher||"":""))}</div></div>
<div><div class="sl">${ev?"Nom et signature du réceptionnaire":"Visa du technicien / enseignant"}</div><div class="sb"><div style="font-size:11px;color:#ccc;text-align:center;line-height:80px;">..................................</div></div><div class="sn">${isPeda?esc(order.teacher||""):""}</div></div>
</div>
${mentionHTML(MENTION_PEDA)}
<div class="foot">Lycée Gallieni – BTS Maintenance des Véhicules &nbsp;|&nbsp; ${esc(order.orderNum)} &nbsp;|&nbsp; Imprimé le ${new Date().toLocaleDateString("fr-FR")}${vues.length?" &nbsp;|&nbsp; suivi de l'état du véhicule à l'entrée ("+vues.length+" photo"+(vues.length>1?"s":"")+")":""}</div>
${etatBlock}
</div></body></html>`;
  return html;
}

// Dossier de destination sur le Drive : nom du client, ou « Pédagogique ».
function orderFolder(order) {
  return order.vtype === "peda" ? "Pédagogique" : (order.clientName || "").trim() || "Client sans nom";
}

function generatePDF(order, photos) {
  const html = orderHTML(order, photos);
  try {
    const blob = new Blob([html], { type:"text/html;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const w = window.open(url, "_blank");
    if (w) { setTimeout(() => { try { w.print(); } catch { /* ignore */ } }, 800); }
    else { const a = document.createElement("a"); a.href = url; a.download = order.orderNum+".html"; a.click(); }
  } catch { alert("Impossible d'ouvrir la fenêtre d'impression. Vérifiez les fenêtres surgissantes."); }
}

// ── PDF Estimation / Facture ──
function docHTML(doc) {
  const isEst = doc.kind === "estimate";
  const t = docTotals(doc);
  // La colonne « Référence » n'apparaît que si au moins une ligne en porte une.
  const hasRef = (doc.items||[]).some(it => String(it.ref||"").trim());
  const nCols = hasRef ? 5 : 4;
  const rows = (doc.items||[]).map((it,i)=>{
    const lt=(Number(it.qty)||0)*(Number(it.unitPrice)||0);
    return `<tr${i%2?' style="background:#f9f9f9"':''}>${hasRef?`<td class="ref">${esc(it.ref||"")}</td>`:""}<td>${esc(it.label||"")}</td><td class="r">${esc(qte(it.qty))}${it.unit?" "+esc(it.unit):""}</td><td class="r">${eur(it.unitPrice)}</td><td class="r">${eur(lt)}</td></tr>`;
  }).join("") || `<tr><td colspan="${nCols}" style="color:#999">Aucune ligne</td></tr>`;
  const sigBlock = isEst ? `<div class="sr">
    <div><div class="sl">Bon pour accord — Signature du client</div><div class="sb">${doc.signature?`<img src="${doc.signature}" style="max-height:72px;max-width:100%;display:block;margin:auto;"/>`:`<div style="color:#bbb;line-height:80px;text-align:center;font-size:11px;">Non signée</div>`}</div><div class="sn">${esc(doc.clientName||"")}</div></div>
    <div><div class="sl">Cachet / Visa atelier</div><div class="sb"></div></div></div>` : "";
  const dateLine = isEst
    ? (doc.validUntil?`<div class="om">Valable jusqu'au ${fD(doc.validUntil)}</div>`:"")
    : (doc.validUntil?`<div class="om">Échéance : ${fD(doc.validUntil)}</div>`:"");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(doc.docNum||"")}</title>
<style>*{box-sizing:border-box;margin:0;padding:0;}body{font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#111;background:#fff;}.page{padding:12mm 15mm;max-width:210mm;margin:0 auto;}.hdr{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #1d4ed8;padding-bottom:10px;margin-bottom:14px;}.bn{font-size:20px;font-weight:bold;color:#1d4ed8;}.bs{font-size:10px;color:#555;margin-top:2px;}.on{font-size:22px;font-weight:bold;color:#1d4ed8;text-align:right;}.om{font-size:10px;color:#555;text-align:right;margin-top:2px;}.sec{margin-bottom:10px;}.sh{background:#1d4ed8;color:#fff;padding:4px 10px;font-size:11px;font-weight:bold;margin-bottom:6px;}.grid{display:grid;gap:6px 10px;}.g2{grid-template-columns:1fr 1fr;}.vl{font-size:13px;font-weight:bold;}table{width:100%;border-collapse:collapse;font-size:11px;margin-top:4px;}th{background:#1d4ed8;color:#fff;text-align:left;padding:5px 8px;font-size:10px;white-space:nowrap;}td{padding:5px 8px;border-bottom:1px solid #eee;}td.r,th.r{text-align:right;white-space:nowrap;}td.ref{white-space:nowrap;font-family:"Courier New",monospace;font-size:10px;color:#333;}.tot{margin-top:10px;margin-left:auto;width:55%;}.tot div{display:flex;justify-content:space-between;padding:3px 8px;font-size:12px;}.tot .ttc{background:#1d4ed8;color:#fff;font-weight:bold;font-size:13px;border-radius:4px;}.tb{border:1px solid #ddd;padding:6px 8px;min-height:40px;font-size:11px;white-space:pre-wrap;}.sr{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-top:16px;padding-top:12px;border-top:2px solid #1d4ed8;}.sl{font-size:10px;color:#333;font-weight:bold;margin-bottom:5px;}.sb{border:1px solid #999;height:82px;background:#fafafa;overflow:hidden;}.sn{font-size:9px;color:#888;text-align:center;margin-top:3px;}.foot{margin-top:10px;padding-top:8px;border-top:1px solid #ddd;font-size:9px;color:#aaa;text-align:center;}.mention{margin-top:14px;padding:7px 12px;border:1px solid #ddd;border-radius:3px;background:#fafafa;font-size:8.5px;color:#555;font-style:italic;line-height:1.5;text-align:center;}@media print{body{-webkit-print-color-adjust:exact;print-color-adjust:exact;}}</style>
</head><body><div class="page">
<div class="hdr"><div><div class="bn">Lycée Gallieni</div><div class="bs">Atelier BTS Maintenance des Véhicules</div><div class="bs" style="font-weight:bold;margin-top:5px;font-size:13px;">${isEst?"DEVIS / ESTIMATION":"FACTURE"}</div></div>
<div><div class="on">${esc(doc.docNum||"")}</div><div class="om">Date : ${fD(doc.createdAt||today())}</div>${dateLine}<div class="om">Établi par : ${esc(doc.createdBy||"—")}</div></div></div>
<div class="grid g2">
<div class="sec"><div class="sh">Client</div><div class="vl">${esc(doc.clientName||"—")}</div><div class="bs">${esc(doc.clientPhone||"")}</div>${doc.clientEmail?`<div class="bs">${esc(doc.clientEmail)}</div>`:""}</div>
<div class="sec"><div class="sh">Véhicule</div><div class="vl">${esc(doc.plate||"—")}</div><div class="bs">${esc(doc.brand||"")} ${esc(doc.model||"")} ${doc.year?"("+esc(doc.year)+")":""} ${doc.km?"· "+esc(doc.km)+" km":""}</div>${doc.vin?`<div class="bs" style="font-family:'Courier New',monospace;">VIN ${esc(doc.vin)}</div>`:""}</div></div>
<div class="sec"><div class="sh">Détail des prestations</div>
<table><thead><tr>${hasRef?`<th style="width:18%">Référence</th>`:""}<th>Désignation</th><th class="r">Qté</th><th class="r">PU${isTTC(doc)?(num(doc.tvaRate)?" TTC":""):" HT"}</th><th class="r">Total${isTTC(doc)?(num(doc.tvaRate)?" TTC":""):" HT"}</th></tr></thead><tbody>${rows}</tbody></table>
${isTTC(doc)&&num(doc.tvaRate)?`<div style="font-size:9.5px;color:#666;margin-top:4px;">Prix indiqués toutes taxes comprises.</div>`:""}
<div class="tot">${num(doc.tvaRate)?`<div><span>Total HT</span><span>${eur(t.ht)}</span></div><div><span>TVA (${esc(String(doc.tvaRate??0))} %)</span><span>${eur(t.tva)}</span></div>`:`<div><span>TVA non applicable - 0%</span><span>${eur(0)}</span></div>`}<div class="ttc"><span>Total${num(doc.tvaRate)?" TTC":""}</span><span>${eur(t.ttc)}</span></div></div></div>
${doc.notes?`<div class="sec"><div class="sh">Notes</div><div class="tb">${esc(doc.notes)}</div></div>`:""}
${sigBlock}
${mentionHTML(isEst?MENTION_PEDA:MENTION_FACTURE)}
<div class="foot">Lycée Gallieni – BTS Maintenance des Véhicules &nbsp;|&nbsp; ${esc(doc.docNum||"")} &nbsp;|&nbsp; Imprimé le ${new Date().toLocaleDateString("fr-FR")}</div>
</div></body></html>`;
}
function generateDocPDF(doc){
  const html=docHTML(doc);
  try{ const blob=new Blob([html],{type:"text/html;charset=utf-8;"}); const url=URL.createObjectURL(blob); const w=window.open(url,"_blank");
    if(w){setTimeout(()=>{try{w.print();}catch{/* ignore */}},800);} else {const a=document.createElement("a");a.href=url;a.download=(doc.docNum||"document")+".html";a.click();}
  }catch{ alert("Impossible d'ouvrir l'impression. Vérifiez les fenêtres surgissantes."); }
}
function archiveDocToDrive(doc,notify){
  archiveOrder({ html:docHTML(doc), folder:(doc.clientName||"").trim()||"Client sans nom", orderNum:doc.docNum })
    .then(()=>notify&&notify("Document archivé sur le Drive"))
    .catch(e=>{console.error("[DMS] archive doc",e);notify&&notify("Archivage Drive non effectué : "+(e.message||e),"error");});
}

// ── UI primitives ──
function Btn({ children, onClick, disabled, sm, ghost, danger, full, style: ex, title }) {
  return (
    <button onClick={onClick} disabled={disabled} title={title} style={{
      padding: sm?"5px 12px":"9px 18px", borderRadius:7, cursor: disabled?"not-allowed":"pointer",
      fontSize: sm?12:14, fontWeight:500, width: full?"100%":undefined, opacity: disabled?0.5:1,
      background: ghost?"transparent":danger?"#dc2626":C.acc, color: ghost?C.sub:"#fff",
      border: ghost?"1px solid "+C.bdr:"none", transition:"opacity .15s", ...(ex||{})
    }}>{children}</button>
  );
}
function Badge({ status }) {
  const m = VS[status]||VS.en_attente;
  return <span style={{ background:m.col+"22", color:m.col, border:"1px solid "+m.col+"44", padding:"2px 10px", borderRadius:999, fontSize:12, fontWeight:600 }}>{m.label}</span>;
}
function Inp({ label, value, onChange, type, placeholder, readOnly, style: ex }) {
  return (
    <div style={{ display:"flex", flexDirection:"column", gap:4 }}>
      {label && <label style={{ fontSize:12, color:C.sub, fontWeight:500 }}>{label}</label>}
      <input type={type||"text"} value={value} onChange={e => onChange&&onChange(e.target.value)}
        placeholder={placeholder} readOnly={readOnly}
        style={{ background:"#f1f5f9", border:"1px solid "+C.bdr, borderRadius:6, padding:"8px 10px", color:readOnly?C.mut:C.txt, fontSize:13, outline:"none", ...(ex||{}) }}/>
    </div>
  );
}
function Sel({ label, value, onChange, opts }) {
  return (
    <div style={{ display:"flex", flexDirection:"column", gap:4 }}>
      {label && <label style={{ fontSize:12, color:C.sub, fontWeight:500 }}>{label}</label>}
      <select value={value} onChange={e => onChange(e.target.value)}
        style={{ background:"#f1f5f9", border:"1px solid "+C.bdr, borderRadius:6, padding:"8px 10px", color:C.txt, fontSize:13, outline:"none" }}>
        {opts.map(o => <option key={o.v!=null?o.v:o} value={o.v!=null?o.v:o}>{o.l!=null?o.l:o}</option>)}
      </select>
    </div>
  );
}
function TA({ label, value, onChange, onBlur, placeholder, rows, readOnly }) {
  return (
    <div style={{ display:"flex", flexDirection:"column", gap:4 }}>
      {label && <label style={{ fontSize:12, color:C.sub, fontWeight:500 }}>{label}</label>}
      <textarea value={value} onChange={e => onChange&&onChange(e.target.value)} onBlur={onBlur||undefined} rows={rows||3}
        placeholder={placeholder} readOnly={readOnly}
        style={{ background:"#f1f5f9", border:"1px solid "+C.bdr, borderRadius:6, padding:"8px 10px", color:C.txt, fontSize:13, outline:"none", resize:"vertical", fontFamily:"inherit" }}/>
    </div>
  );
}
function Crd({ children, style: ex }) {
  return <div style={{ background:C.card, borderRadius:12, padding:16, border:"1px solid "+C.bdr, ...(ex||{}) }}>{children}</div>;
}
function SecTitle({ children }) {
  return <h3 style={{ color:"#2563eb", fontSize:13, fontWeight:700, margin:"16px 0 10px", paddingBottom:6, borderBottom:"1px solid "+C.bdr }}>{children}</h3>;
}

function SigPad({ onSave, init }) {
  const cv = useRef(); const dr = useRef(false);
  const [has, sh] = useState(!!init);
  useEffect(() => {
    if (init && cv.current) {
      const img = new Image();
      img.onload = () => { if (cv.current) cv.current.getContext("2d").drawImage(img,0,0); sh(true); };
      img.src = init;
    }
  }, []);
  const getPos = (e) => {
    const r=cv.current.getBoundingClientRect(), sx=cv.current.width/r.width, sy=cv.current.height/r.height;
    const s=e.touches?e.touches[0]:e;
    return [(s.clientX-r.left)*sx, (s.clientY-r.top)*sy];
  };
  const dn=(e)=>{e.preventDefault();dr.current=true;const[x,y]=getPos(e);const ctx=cv.current.getContext("2d");ctx.beginPath();ctx.moveTo(x,y);};
  const mv=(e)=>{if(!dr.current)return;e.preventDefault();const[x,y]=getPos(e);const ctx=cv.current.getContext("2d");ctx.strokeStyle="#1e3a8a";ctx.lineWidth=2;ctx.lineCap="round";ctx.lineTo(x,y);ctx.stroke();sh(true);};
  const up=(e)=>{e.preventDefault();dr.current=false;};
  return (
    <div>
      <canvas ref={cv} width={500} height={130}
        style={{ width:"100%", background:"#fff", borderRadius:8, cursor:"crosshair", touchAction:"none", border:"2px solid "+C.bdr, display:"block" }}
        onMouseDown={dn} onMouseMove={mv} onMouseUp={up} onMouseLeave={up}
        onTouchStart={dn} onTouchMove={mv} onTouchEnd={up}/>
      <div style={{ display:"flex", gap:8, marginTop:6 }}>
        <Btn sm ghost onClick={() => { cv.current.getContext("2d").clearRect(0,0,500,130); sh(false); if(onSave) onSave(""); }}>Effacer</Btn>
        <Btn sm disabled={!has} onClick={() => { if(onSave) onSave(cv.current.toDataURL()); }}>Valider la signature</Btn>
      </div>
    </div>
  );
}

// URL de retour des emails Supabase (respecte le base path GitHub Pages).
const APP_URL = window.location.origin + import.meta.env.BASE_URL;

function AuthCard({ children }) {
  return (
    <div style={{ minHeight:"100vh", display:"flex", alignItems:"center", justifyContent:"center", background:C.bg, padding:16 }}>
      <div style={{ background:C.card, borderRadius:16, padding:32, width:"100%", maxWidth:380, border:"1px solid "+C.bdr, boxShadow:"0 12px 40px rgba(37,99,235,.15)" }}>
        <div style={{ textAlign:"center", marginBottom:28 }}>
          <img src={LOGO} alt="DMS Atelier BTS MV – Lycée Gallieni" style={{ width:104, height:104, borderRadius:"50%", display:"block", margin:"0 auto 12px" }}/>
          <h1 style={{ color:C.txt, fontSize:22, fontWeight:700, margin:0 }}>DMS – Atelier BTS MV</h1>
          <p style={{ color:C.mut, fontSize:13, marginTop:6 }}>Lycée Gallieni</p>
        </div>
        {children}
      </div>
    </div>
  );
}

function LoginView() {
  const [mode,setMode]=useState("login"); // "login" | "forgot"
  const [u,su]=useState(""); const [p,sp]=useState(""); const [err,se]=useState(""); const [msg,sm]=useState(""); const [busy,sb]=useState(false);
  const go=async()=>{
    se(""); sb(true);
    const { error } = await supabase.auth.signInWithPassword({ email: toLoginEmail(u), password: p });
    sb(false);
    if (error) se("Identifiants incorrects");
    // En cas de succès, onAuthStateChange (useSession) bascule l'application.
  };
  const sendReset=async()=>{
    se(""); sm("");
    if(!u.trim()){se("Saisis ton e-mail");return;}
    sb(true);
    const { error } = await supabase.auth.resetPasswordForEmail(u.trim(), { redirectTo: APP_URL });
    sb(false);
    if(error){se(error.message);return;}
    sm("Si un compte existe pour cet e-mail, un lien de réinitialisation vient d'être envoyé.");
  };
  if(mode==="forgot")return(
    <AuthCard>
      <div style={{ display:"flex", flexDirection:"column", gap:14 }} onKeyDown={e=>{if(e.key==="Enter"&&!busy)sendReset();}}>
        <p style={{ color:C.sub, fontSize:13, margin:0 }}>Saisis ton e-mail : tu recevras un lien pour définir un nouveau mot de passe.</p>
        <Inp label="E-mail" value={u} onChange={su} type="email" placeholder="prenom.nom@exemple.fr"/>
        {err && <p style={{ color:"#f87171", fontSize:13, textAlign:"center", margin:0 }}>{err}</p>}
        {msg && <p style={{ color:"#059669", fontSize:13, textAlign:"center", margin:0 }}>{msg}</p>}
        <Btn full onClick={sendReset} disabled={busy}>{busy?"Envoi…":"Envoyer le lien"}</Btn>
        <button onClick={()=>{setMode("login");se("");sm("");}} style={{ background:"none", border:"none", color:"#2563eb", cursor:"pointer", fontSize:13 }}>← Retour à la connexion</button>
      </div>
    </AuthCard>
  );
  return (
    <AuthCard>
      <div style={{ display:"flex", flexDirection:"column", gap:14 }} onKeyDown={e=>{if(e.key==="Enter"&&!busy)go();}}>
        <Inp label="E-mail (staff) ou nom complet (élève)" value={u} onChange={su} placeholder="prenom.nom@… ou Jean Martin"/>
        <Inp label="Mot de passe" value={p} onChange={sp} type="password" placeholder="••••••••"/>
        {err && <p style={{ color:"#f87171", fontSize:13, textAlign:"center", margin:0 }}>{err}</p>}
        <Btn full onClick={go} disabled={busy}>{busy?"Connexion…":"Se connecter"}</Btn>
        <button onClick={()=>{setMode("forgot");se("");sm("");}} style={{ background:"none", border:"none", color:"#2563eb", cursor:"pointer", fontSize:13 }}>Mot de passe oublié ? (staff)</button>
      </div>
      <div style={{ marginTop:20, padding:12, background:"#f1f5f9", borderRadius:8, fontSize:12, color:C.mut, textAlign:"center" }}>
        Staff : e-mail + mot de passe · Élèves : nom complet + mot de passe.
      </div>
    </AuthCard>
  );
}

// Écran de définition d'un nouveau mot de passe (après clic sur le lien email).
function ResetPasswordView({ notify, onDone }) {
  const [p,sp]=useState(""); const [p2,sp2]=useState(""); const [err,se]=useState(""); const [busy,sb]=useState(false);
  const go=async()=>{
    se("");
    if(p.length<6){se("6 caractères minimum");return;}
    if(p!==p2){se("Les deux mots de passe ne correspondent pas");return;}
    sb(true);
    const { error } = await supabase.auth.updateUser({ password:p });
    sb(false);
    if(error){se(error.message);return;}
    notify("Mot de passe modifié. Reconnecte-toi.");
    onDone();
  };
  return (
    <AuthCard>
      <div style={{ display:"flex", flexDirection:"column", gap:14 }} onKeyDown={e=>{if(e.key==="Enter"&&!busy)go();}}>
        <p style={{ color:C.sub, fontSize:13, margin:0 }}>Définis ton nouveau mot de passe.</p>
        <Inp label="Nouveau mot de passe" value={p} onChange={sp} type="password" placeholder="••••••••"/>
        <Inp label="Confirmer" value={p2} onChange={sp2} type="password" placeholder="••••••••"/>
        {err && <p style={{ color:"#f87171", fontSize:13, textAlign:"center", margin:0 }}>{err}</p>}
        <Btn full onClick={go} disabled={busy}>{busy?"Enregistrement…":"Modifier le mot de passe"}</Btn>
      </div>
    </AuthCard>
  );
}

const NAV = [
  { id:"dashboard", ico:"📊", lbl:"Tableau de bord" },
  { id:"history",   ico:"📋", lbl:"Suivis Atelier" },
  { id:"planning",  ico:"📅", lbl:"Planning RDV" },
  { id:"orders",    ico:"🔧", lbl:"Ordres de réparation" },
  { id:"estimates", ico:"🧾", lbl:"Estimations" },
  { id:"invoices",  ico:"💶", lbl:"Factures" },
  { id:"vehicles",  ico:"🚙", lbl:"Historique véhicules" },
  { id:"clients",   ico:"📇", lbl:"Fichier client", staff:true },
  { id:"admin",     ico:"⚙️", lbl:"Administration", staff:true },
  { id:"account",   ico:"👤", lbl:"Mon compte", staff:true },
];
function Sidebar({ user, page, nav, logout, alertes }) {
  const isStaff = user.role !== "eleve";
  const rs = ROLE_STYLE[user.role]||{ bg:"#e2e8f0", cl:C.sub };
  return (
    <div style={{ width:220, background:C.side, borderRight:"1px solid "+C.bdr, display:"flex", flexDirection:"column", height:"100vh", flexShrink:0 }}>
      <div style={{ padding:"20px 16px 16px", borderBottom:"1px solid "+C.bdr }}>
        <div style={{ color:"#3b82f6", fontWeight:700, fontSize:14, marginBottom:8, display:"flex", alignItems:"center", gap:8 }}><img src={LOGO} alt="" style={{ width:26, height:26, borderRadius:"50%", flexShrink:0 }}/>DMS Gallieni</div>
        <div style={{ color:C.txt, fontSize:13, fontWeight:600 }}>{user.name}</div>
        <span style={{ fontSize:11, padding:"2px 8px", borderRadius:999, fontWeight:600, marginTop:4, display:"inline-block", background:rs.bg, color:rs.cl }}>{roleLabel(user.role)}</span>
      </div>
      <nav style={{ flex:1, padding:"12px 8px", display:"flex", flexDirection:"column", gap:2 }}>
        {NAV.filter(n => !n.staff||isStaff).map(n => (
          <button key={n.id} onClick={() => nav(n.id)} style={{ display:"flex", alignItems:"center", gap:10, padding:"10px 12px", borderRadius:8, border:"none", cursor:"pointer", textAlign:"left", fontSize:14, fontWeight:page===n.id?600:400, background:page===n.id?C.acc:"transparent", color:page===n.id?"#fff":C.sub }}>
            <span>{n.ico}</span>{n.lbl}
            {n.id==="clients"&&alertes&&(alertes.r>0||alertes.o>0)&&(
              <span style={{marginLeft:"auto",display:"flex",gap:4}}>
                {alertes.r>0&&<span title="Clients en retard" style={{background:"#dc2626",color:"#fff",borderRadius:999,fontSize:11,fontWeight:700,padding:"1px 7px"}}>{alertes.r}</span>}
                {alertes.o>0&&<span title="Échéances proches" style={{background:"#f97316",color:"#fff",borderRadius:999,fontSize:11,fontWeight:700,padding:"1px 7px"}}>{alertes.o}</span>}
              </span>
            )}
          </button>
        ))}
      </nav>
      <div style={{ padding:"12px 8px", borderTop:"1px solid "+C.bdr }}>
        <button onClick={logout} style={{ display:"flex", alignItems:"center", gap:10, padding:"10px 12px", borderRadius:8, border:"none", cursor:"pointer", width:"100%", background:"transparent", color:C.sub, fontSize:14 }}>
          🚪 Déconnexion
        </button>
      </div>
    </div>
  );
}

function Dashboard({ orders, nav, selOrd, photoIdx, echeances, ouvrirClient, rdvs, fermetures, accueillir }) {
  const ref = aujourdhui(), fermes = new Map((fermetures || []).map(x => [x.day, x.reason]));
  const presents = vehiculesPresents(orders), prochain = premierJourOuvert(ref, fermes);
  const prochainsJours = joursAtelier(ref, 4).slice(0, 2);
  const active = orders.filter(o => o.status !== "termine");
  const stats = [
    { l:"En atelier",   v:active.length,                                              c:"#2563eb" },
    { l:"En attente",   v:orders.filter(o=>o.status==="en_attente").length,            c:"#f59e0b" },
    { l:"En cours",     v:orders.filter(o=>o.status==="en_cours").length,              c:"#3b82f6" },
    { l:"Terminés",     v:orders.filter(o=>o.status==="termine").length,               c:"#059669" },
    { l:"Clients",      v:active.filter(o=>o.vtype==="client").length,                 c:"#a78bfa" },
    { l:"Pédagogiques", v:active.filter(o=>o.vtype==="peda").length,                  c:"#fb923c" },
  ];
  return (
    <div style={{ display:"flex", flexDirection:"column", gap:20 }}>
      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", flexWrap:"wrap", gap:12 }}>
        <h2 style={{ color:C.txt, fontSize:20, fontWeight:700, margin:0 }}>📊 Tableau de bord</h2>
        <Btn onClick={() => nav("new-order")}>+ Nouvel ordre de réparation</Btn>
      </div>
      <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(130px,1fr))", gap:10 }}>
        {stats.map(s => <Crd key={s.l} style={{ textAlign:"center" }}><div style={{ fontSize:34, fontWeight:700, color:s.c }}>{s.v}</div><div style={{ fontSize:12, color:C.sub, marginTop:4 }}>{s.l}</div></Crd>)}
      </div>
      {(() => {
        // Rendez-vous d'aujourd'hui : chacun (étudiant compris) peut accueillir le véhicule et créer l'OR.
        const duJour = (rdvs || []).filter(r => r.day === ref && (r.status === "prevu" || r.status === "arrive"))
          .sort((a, b) => (a.status === "arrive") - (b.status === "arrive") || String(a.time || "99").localeCompare(String(b.time || "99")));
        if (!duJour.length) return null;
        const aAccueillir = duJour.filter(r => r.status === "prevu").length;
        return (
          <Crd style={{ borderLeft:"5px solid " + (aAccueillir ? C.acc : "#16a34a") }}>
            <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", gap:10, flexWrap:"wrap", marginBottom:10 }}>
              <h3 style={{ color:C.txt, fontSize:16, fontWeight:600, margin:0 }}>🚗 Rendez-vous d'aujourd'hui</h3>
              <span style={{ fontSize:12, color:C.mut }}>{aAccueillir ? aAccueillir + " véhicule" + (aAccueillir > 1 ? "s" : "") + " à accueillir" : "Tous accueillis"}</span>
            </div>
            <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(250px,1fr))", gap:10 }}>
              {duJour.map(r => { const o = r.orderId && orders.find(x => x.id === r.orderId), vehicule = [plateFmt(r.plate), [r.brand, r.model].filter(Boolean).join(" ")].filter(Boolean).join(" · "); return (
                <div key={r.id} style={{ padding:"10px 12px", borderRadius:10, border:"1px solid " + (r.status === "arrive" ? "#86efac" : C.bdr), background:r.status === "arrive" ? "#f0fdf4" : "#fff", display:"flex", flexDirection:"column", gap:3 }}>
                  <span style={{ fontSize:13, fontWeight:700, color:r.status === "arrive" ? "#15803d" : C.acc }}>{r.time ? r.time.replace(":", "h") : "Heure à fixer"}{r.status === "arrive" ? " · ✓ Arrivé" : ""}</span>
                  <span style={{ fontSize:15, fontWeight:700, color:C.txt }}>{r.clientName}</span>
                  {vehicule && <span style={{ fontSize:13, color:C.sub }}>{vehicule}</span>}
                  {r.reason && <span style={{ fontSize:12, color:C.mut }}>📝 {r.reason}</span>}
                  {r.status === "prevu"
                    ? <Btn sm onClick={() => accueillir(r)} style={{ marginTop:6 }}>🔧 Accueillir : créer l'OR</Btn>
                    : o && <Btn sm ghost onClick={() => { selOrd(o.id); nav("order-detail"); }} style={{ marginTop:6 }}>🔧 Ouvrir {o.orderNum}</Btn>}
                </div>); })}
            </div>
          </Crd>
        );
      })()}
      <Crd>
        <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", gap:10, flexWrap:"wrap", marginBottom:10 }}>
          <h3 style={{ color:C.txt, fontSize:16, fontWeight:600, margin:0 }}>📅 Planning de l'atelier</h3>
          <Btn sm ghost onClick={() => nav("planning")}>Ouvrir le planning</Btn>
        </div>
        <RappelPresents presents={presents} ouvrir={o => { selOrd(o.id); nav("order-detail"); }} compact/>
        {(() => { const n = (rdvs || []).filter(r => r.status === "attente").length; return n > 0 && (
          <div style={{ marginTop:8, fontSize:13, fontWeight:600, color:"#a16207" }}>⏳ {n} client{n > 1 ? "s" : ""} en liste d'attente</div>); })()}
        <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fit,minmax(240px,1fr))", gap:10, marginTop:10 }}>
          {prochainsJours.map(d => { const ferme = fermes.has(d), c = chargeJour(d, { rdvs, presents, prochain }), niv = chargeNiv(c.n); return (
            <button key={d} onClick={() => nav("planning")} style={{ textAlign:"left", cursor:"pointer", fontFamily:"inherit", padding:"10px 12px", borderRadius:10,
              background:ferme ? "#f8fafc" : niv.bg, border:"1px solid " + (ferme ? C.bdr : niv.bd) }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", gap:8 }}>
                <span style={{ fontSize:14, fontWeight:700, color:C.txt }}>{maj1(jourTxt(d))}{d === ref ? " · aujourd'hui" : ""}</span>
                {ferme ? <span style={{ fontSize:12, color:"#475569", fontWeight:700 }}>🚫 Fermé</span> : <Jauge n={c.n}/>}
              </div>
              <div style={{ fontSize:12, color:ferme ? "#475569" : niv.col, fontWeight:600, marginTop:4 }}>
                {ferme ? (fermes.get(d) || "Atelier fermé") : chargeTxt(c) + (c.n >= ATELIER_MAX ? " — complet" : "")}
              </div>
              {!ferme && c.rdv.slice(0, 3).map(r => <div key={r.id} style={{ fontSize:12, color:C.sub, marginTop:2 }}>{r.time ? r.time.replace(":", "h") + " · " : ""}{r.clientName}{r.plate ? " · " + plateFmt(r.plate) : ""}</div>)}
            </button>); })}
        </div>
      </Crd>
      {echeances && echeances.length > 0 && (
        <Crd style={{ borderLeft:"5px solid "+NIV[echeances[0].niv].col }}>
          <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", gap:10, flexWrap:"wrap", marginBottom:10 }}>
            <h3 style={{ color:C.txt, fontSize:16, fontWeight:600, margin:0 }}>⏰ Échéances clients</h3>
            <Btn sm ghost onClick={() => nav("clients")}>📇 Fichier client</Btn>
          </div>
          <div style={{ display:"flex", flexDirection:"column", gap:6 }}>
            {echeances.slice(0, 6).map(d => { const m = NIV[d.niv]; return (
              <button key={d.c.id} onClick={() => ouvrirClient(d.c.id)} style={{ display:"flex", gap:10, alignItems:"center", flexWrap:"wrap", textAlign:"left", cursor:"pointer",
                padding:"8px 10px", borderRadius:8, border:"1px solid "+m.bd, background:m.bg, fontFamily:"inherit" }}>
                <span style={{ fontSize:13, fontWeight:700, color:C.txt }}>{m.ico} {d.c.name}</span>
                <span style={{ fontSize:12, color:m.col, fontWeight:600 }}>{echType(d.top.kind).ico} {d.top.label}{d.top.plate ? " · " + plateFmt(d.top.plate) : ""}{d.top.etat.txt ? " — " + d.top.etat.txt : ""}</span>
              </button>); })}
            {echeances.length > 6 && <span style={{ fontSize:12, color:C.mut }}>+ {echeances.length - 6} autre(s) client(s) à relancer</span>}
          </div>
        </Crd>
      )}
      <div>
        <h3 style={{ color:C.txt, fontSize:16, fontWeight:600, marginBottom:12 }}>🚗 Véhicules en atelier</h3>
        {active.length===0
          ? <Crd><p style={{ color:C.mut, textAlign:"center", margin:0 }}>Aucun véhicule en atelier</p></Crd>
          : <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(270px,1fr))", gap:12 }}>
              {active.map(o => <OrdCard key={o.id} o={o} ph={(photoIdx||{})[o.id]} onClick={() => { selOrd(o.id); nav("order-detail"); }}/>)}
            </div>
        }
      </div>
    </div>
  );
}
function OrdCard({ o, ph, onClick }) {
  const dn=o.tasks?o.tasks.filter(t=>t.done).length:0, tot=o.tasks?o.tasks.length:0;
  const isPeda = o.vtype==="peda";
  return (
    <div onClick={onClick} style={{ background:C.card, borderRadius:12, padding:16, border:"1px solid "+C.bdr, cursor:"pointer" }}
      onMouseEnter={e => e.currentTarget.style.borderColor="#3b82f6"}
      onMouseLeave={e => e.currentTarget.style.borderColor=C.bdr}>
      <div style={{ display:"flex", justifyContent:"space-between", marginBottom:8 }}>
        <div>
          <div style={{ color:"#3b82f6", fontWeight:700, fontSize:12 }}>{o.orderNum}</div>
          <div style={{ color:C.txt, fontWeight:600, fontSize:15 }}>{o.plate}</div>
          <div style={{ color:C.sub, fontSize:13 }}>{o.brand} {o.model} {o.year?"("+o.year+")":""}</div>
        </div>
        <Badge status={o.status}/>
      </div>
      <div style={{ display:"flex", gap:8, marginBottom:8, flexWrap:"wrap" }}>
        <span style={{ fontSize:11, padding:"2px 8px", borderRadius:999, fontWeight:600, background:isPeda?"#ffedd5":"#dbeafe", color:isPeda?"#9a3412":"#1d4ed8" }}>
          {isPeda?"🎓 Pédagogique":"👤 Client"}
        </span>
        {o.ev && <span style={{ fontSize:11, padding:"2px 8px", borderRadius:999, fontWeight:600, background:"#fef9c3", color:"#a16207" }}>⚡ VE/VH</span>}
        {o.km && <span style={{ fontSize:11, color:C.mut }}>📍 {Number(o.km).toLocaleString("fr-FR")} km</span>}
        {o.signature && <span style={{ fontSize:11, color:"#059669" }}>✍ Signé</span>}
        {ph && <span style={{ fontSize:11, color: ph.d ? "#c2410c" : "#2563eb", fontWeight:600 }}>📸 {ph.n}{ph.d ? " · ⚠ " + ph.d : ""}</span>}
      </div>
      {tot>0 && (
        <div>
          <div style={{ display:"flex", justifyContent:"space-between", fontSize:11, color:C.mut, marginBottom:3 }}><span>Avancement</span><span>{dn}/{tot}</span></div>
          <div style={{ background:"#e2e8f0", borderRadius:999, height:6, overflow:"hidden" }}>
            <div style={{ width:Math.round(dn/tot*100)+"%", background:"#3b82f6", height:"100%", borderRadius:999 }}/>
          </div>
        </div>
      )}
      <div style={{ marginTop:8, fontSize:11, color:C.mut }}>Entrée : {fD(o.entryDate)}</div>
      {isPeda && o.students && <div style={{ marginTop:4, fontSize:11, color:"#c2410c" }}>👥 {o.students}</div>}
    </div>
  );
}

function OrdersList({ orders, nav, selOrd, photoIdx }) {
  const [scope,ssc]=useState("client");
  const [flt,sf]=useState("active"); const [q,sq]=useState("");
  const sc = SCOPES.find(x => x.v === scope) || SCOPES[0];
  const duScope = orders.filter(o => o.vtype === scope);
  const shown = duScope.filter(o => {
    const ok = flt==="active"?o.status!=="termine":flt==="all"?true:o.status===flt;
    return ok && (!q||[o.plate,o.brand,o.model,o.clientName,o.teacher,o.orderNum,o.students].join(" ").toLowerCase().includes(q.toLowerCase()));
  });
  return (
    <div style={{ display:"flex", flexDirection:"column", gap:16 }}>
      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", flexWrap:"wrap", gap:12 }}>
        <h2 style={{ color:C.txt, fontSize:20, fontWeight:700, margin:0 }}>🔧 Ordres de réparation – {sc.ico} {sc.lbl}</h2>
        <Btn onClick={() => nav("new-order")}>+ Nouvel ordre de réparation</Btn>
      </div>
      <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fit,minmax(220px,1fr))", gap:10 }}>
        {SCOPES.map(x => {
          const on = scope===x.v;
          const n = orders.filter(o => o.vtype===x.v);
          const actifs = n.filter(o => o.status!=="termine").length;
          return (
            <button key={x.v} onClick={() => ssc(x.v)} style={{ textAlign:"left", padding:"12px 14px", borderRadius:10, cursor:"pointer",
              border:"2px solid "+(on?x.col:C.bdr), background:on?x.bg:C.card, color:C.txt, fontFamily:"inherit" }}>
              <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                <span style={{ fontSize:18 }}>{x.ico}</span>
                <span style={{ fontSize:15, fontWeight:700, color:on?x.col:C.txt }}>{x.lbl}</span>
              </div>
              <div style={{ fontSize:11, color:C.mut, marginTop:2 }}>{x.sub}</div>
              <div style={{ fontSize:12, color:on?x.col:C.sub, marginTop:6, fontWeight:600 }}>
                {n.length} ordre{n.length>1?"s":""}{actifs?" · "+actifs+" en cours":""}
              </div>
            </button>
          );
        })}
      </div>
      <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
        {[["active","Actifs"],["en_attente","En attente"],["en_cours","En cours"],["termine","Terminés"],["all","Tous"]].map(([v,l]) => (
          <button key={v} onClick={() => sf(v)} style={{ padding:"6px 14px", borderRadius:6, cursor:"pointer", fontSize:13, border:"1px solid "+(flt===v?"#2563eb":C.bdr), background:flt===v?C.acc:"transparent", color:flt===v?"#fff":C.sub }}>{l}</button>
        ))}
      </div>
      <input value={q} onChange={e => sq(e.target.value)} placeholder={scope==="peda"?"🔍 Immatriculation, marque, enseignant, élève, n° OR…":"🔍 Immatriculation, marque, client, n° OR…"}
        style={{ background:C.card, border:"1px solid "+C.bdr, borderRadius:8, padding:"10px 14px", color:C.txt, fontSize:13, outline:"none" }}/>
      {shown.length===0
        ? <Crd><p style={{ color:C.mut, textAlign:"center", margin:0 }}>Aucun ordre de réparation dans le suivi « {sc.lbl} »</p></Crd>
        : <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
            {shown.map(o => {
              const isPeda=o.vtype==="peda";
              return (
                <div key={o.id} onClick={() => { selOrd(o.id); nav("order-detail"); }}
                  style={{ background:C.card, borderRadius:10, padding:"13px 16px", border:"1px solid "+C.bdr, cursor:"pointer", display:"flex", alignItems:"center", gap:12, flexWrap:"wrap" }}
                  onMouseEnter={e => e.currentTarget.style.background="#dbeafe"}
                  onMouseLeave={e => e.currentTarget.style.background=C.card}>
                  <div style={{ flex:1, minWidth:180 }}>
                    <div style={{ display:"flex", gap:8, alignItems:"center", flexWrap:"wrap", marginBottom:4 }}>
                      <span style={{ color:"#3b82f6", fontWeight:700, fontSize:12 }}>{o.orderNum}</span>
                      <Badge status={o.status}/>
                      <span style={{ fontSize:11, color:isPeda?"#c2410c":"#1d4ed8" }}>{isPeda?"🎓":"👤"}</span>
                      {o.signature && <span style={{ fontSize:11, color:"#059669" }}>✍</span>}
                      {(photoIdx||{})[o.id] && <span style={{ fontSize:11, fontWeight:600, color: photoIdx[o.id].d ? "#c2410c" : "#2563eb" }}>📸 {photoIdx[o.id].n}{photoIdx[o.id].d ? " · ⚠ " + photoIdx[o.id].d : ""}</span>}
                    </div>
                    <div style={{ color:C.txt, fontWeight:600 }}>{plateFmt(o.plate)} – {o.brand} {o.model}</div>
                    <div style={{ color:C.sub, fontSize:12 }}>{isPeda?(o.teacher||"—"):(o.clientName||"—")}</div>
                  </div>
                  <div style={{ textAlign:"right", color:C.mut, fontSize:12 }}>
                    <div>Entrée : {fD(o.entryDate)}</div>
                    <div>{(o.tasks?o.tasks.filter(t=>t.done).length:0)}/{o.tasks?o.tasks.length:0} tâches</div>
                  </div>
                </div>
              );
            })}
          </div>
      }
    </div>
  );
}

// Sélection d'élèves regroupés par classe : un menu déroulant par classe, cases à cocher.
// Saisie d'un client avec proposition de la base : taper quelques lettres
// suffit, et choisir un client connu remplit ses coordonnées.
function ClientPicker({ clients, name, onPick, onName, label }) {
  const connu = findClient(clients, name);
  const id = "base-clients";
  return (
    <div style={{ display:"flex", flexDirection:"column", gap:4 }}>
      <label style={{ fontSize:12, color:C.sub, fontWeight:500, display:"flex", alignItems:"center", gap:8 }}>
        {label || "Nom du client"}
        {connu && <span style={{ fontSize:11, fontWeight:600, color:"#15803d" }}>✓ fiche client</span>}
      </label>
      <input list={id} value={name} placeholder="M. Dupont"
        onChange={e => { const v = e.target.value; const c = findClient(clients, v); c ? onPick(c) : onName(v); }}
        style={{ background:"#f1f5f9", border:"1px solid "+(connu?"#16a34a":C.bdr), borderRadius:6,
                 padding:"8px 10px", color:C.txt, fontSize:13, outline:"none", fontFamily:"inherit" }}/>
      <datalist id={id}>{(clients||[]).map(c => <option key={c.id} value={c.name}/>)}</datalist>
      {(clients||[]).length>0 && !connu && name.trim() &&
        <span style={{ fontSize:11, color:C.mut }}>Nouveau client — il sera ajouté à la base.</span>}
    </div>
  );
}

function StudentPicker({ students, selected, onToggle }) {
  const [open, setOpen] = useState({});
  const groups = {};
  (students || []).forEach(s => { const g = s.group || "Sans classe"; (groups[g] = groups[g] || []).push(s); });
  const order = [...CLASSES.filter(c => groups[c]), ...Object.keys(groups).filter(g => !CLASSES.includes(g))];
  if (order.length === 0) return <p style={{ color:C.mut, fontSize:13, margin:0 }}>Aucun élève. Crée des comptes dans Administration → 🎓 Élèves.</p>;
  return (
    <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
      {order.map(g => {
        const list = groups[g];
        const selCount = list.filter(s => selected.includes(s.name)).length;
        const isOpen = !!open[g];
        return (
          <div key={g} style={{ border:"1px solid "+C.bdr, borderRadius:8, overflow:"hidden" }}>
            <button type="button" onClick={() => setOpen(p => ({ ...p, [g]: !p[g] }))}
              style={{ width:"100%", display:"flex", alignItems:"center", justifyContent:"space-between", padding:"10px 12px", background:"#f1f5f9", border:"none", cursor:"pointer", color:C.txt, fontSize:13, fontWeight:600 }}>
              <span>{isOpen ? "▾" : "▸"} {g}</span>
              <span style={{ color: selCount ? "#059669" : C.mut, fontSize:12 }}>{selCount}/{list.length} sélectionné{selCount>1?"s":""}</span>
            </button>
            {isOpen && (
              <div style={{ padding:"6px 12px", display:"flex", flexDirection:"column", gap:2 }}>
                {list.map(s => (
                  <label key={s.id} style={{ display:"flex", alignItems:"center", gap:8, padding:"5px 0", cursor:"pointer", color:C.txt, fontSize:13 }}>
                    <input type="checkbox" checked={selected.includes(s.name)} onChange={() => onToggle(s.name)} />
                    {s.name}
                  </label>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function NewOrderForm({ addOrder, teachers, students, clients, reloadClients, cVehicles, reloadCVehicles, photosPret, user, nav, selOrd, notify, presents, prefill, onCreated }) {
  // Accueil d'un rendez-vous : client, véhicule et motif repris du planning.
  const pre = prefill || {}, connu = pre.plate ? vehicleOwner(cVehicles, pre.plate) : null;
  const [busy,sbusy] = useState(false);
  // Tour photo : gardé en mémoire jusqu'à la création de l'ordre, puis envoyé.
  const [photos,setPhotosBrut] = useState([]);
  const [envoi,setEnvoi] = useState(null), [echec,setEchec] = useState(null);
  const [f,sf] = useState({
    plate:pre.plate||"", brand:pre.brand||connu?.brand||"", model:pre.model||connu?.model||"",
    firstReg:connu?.firstReg||"", km:"", vin:connu?.vin||"", vtype:"client",
    clientName:pre.clientName||"", clientPhone:pre.clientPhone||"", clientEmail:pre.clientEmail||"", entryDate:today(), entryTime:tNow(),
    reason:pre.reason||"", fileRef:"",
    teacher: user.role==="enseignant"?user.name:"",
    selStu:[], custTask:"", observations:"", additionalSales:"",
    tasks: TASKS0.map(t => ({ id:gid(), label:t, done:false, doneBy:"", doneAt:"", est:"", amount:"" })),
    signature:"",
    ev:null,              // null = OR standard ; objet = OR véhicule électrique/hybride
  });
  const set=(k,v)=>sf(p=>({...p,[k]:v}));
  const isEv=!!f.ev;
  // La signature du client vaut pour l'état constaté : si les photos changent
  // après coup, elle est effacée et doit être refaite.
  const setPhotos=(maj)=>{
    setPhotosBrut(maj);
    if(f.signature){ set("signature",""); notify("Les photos ont changé : la signature du client est à refaire","error"); }
  };
  // Véhicules déjà rattachés au client choisi, et propriétaire d'une plaque saisie.
  const cli=findClient(clients,f.clientName);
  const sesVehicules=cli?clientVehicles(cVehicles,cli.id):[];
  const prendVehicule=(v)=>sf(p=>({...p, plate:v.plate, brand:v.brand||p.brand, model:v.model||p.model,
    vin:v.vin||p.vin, firstReg:v.firstReg||p.firstReg }));
  // Saisir une plaque connue retrouve son propriétaire.
  const setPlate=(val)=>sf(p=>{
    const n={...p,plate:val};
    const prop=vehicleOwner(cVehicles,val);
    if(prop&&!p.clientName.trim()){
      const c=(clients||[]).find(x=>x.id===prop.clientId);
      if(c){ n.clientName=c.name; n.clientPhone=p.clientPhone||c.phone; n.clientEmail=p.clientEmail||c.email; }
      n.brand=p.brand||prop.brand; n.model=p.model||prop.model;
      n.vin=p.vin||prop.vin; n.firstReg=p.firstReg||prop.firstReg;
    }
    return n;
  });
  const setEv=(k,v)=>sf(p=>({...p,ev:{...p.ev,[k]:v}}));
  const setEvStep=(id,k,v)=>sf(p=>({...p,ev:{...p.ev,steps:{...p.ev.steps,[id]:{...p.ev.steps[id],[k]:v}}}}));
  const setTask=(id,k,v)=>sf(p=>({...p,tasks:p.tasks.map(t=>t.id===id?{...t,[k]:v}:t)}));
  const addTask=()=>{if(!f.custTask.trim())return;set("tasks",[...f.tasks,{id:gid(),label:f.custTask.trim(),done:false,doneBy:"",doneAt:"",est:"",amount:""}]);set("custTask","");};
  const togStu=(n)=>set("selStu",f.selStu.includes(n)?f.selStu.filter(s=>s!==n):[...f.selStu,n]);
  const submit=async()=>{
    if(!f.plate.trim()||!f.brand.trim()||!f.model.trim()){notify("Immatriculation, marque et modèle sont obligatoires","error");return;}
    const o={
      fileRef:f.fileRef,
      plate:f.plate.toUpperCase(),brand:f.brand,model:f.model,km:f.km,vin:f.vin.toUpperCase().trim(),
      firstReg:f.firstReg,year:f.firstReg?f.firstReg.slice(0,4):"",
      vtype:f.vtype,clientName:f.clientName,clientPhone:f.clientPhone,clientEmail:f.clientEmail.trim(),
      entryDate:f.entryDate,entryTime:f.entryTime,reason:f.reason,
      teacher:f.teacher,assignedStudents:f.vtype==="peda"?f.selStu:[],
      tasks:f.tasks,observations:f.observations,additionalSales:f.additionalSales,
      signature:f.signature,status:"en_attente",exitDate:"",exitTime:"",exitCondition:"",
      ev:f.ev,
      createdBy:user.name,
    };
    sbusy(true);
    try {
      const created=await addOrder(o);
      // Le rendez-vous d'origine passe à « arrivé » et pointe vers l'ordre.
      if(onCreated){ try{ await onCreated(created); }catch(e){ console.warn("[DMS] rendez-vous non mis à jour", e?.message||e);
        notify("Ordre créé, mais le rendez-vous n'a pas pu être marqué « arrivé » : "+(e.message||e),"error"); } }
      // La base clients s'enrichit au fil des ordres (staff uniquement : RLS).
      if(f.vtype==="client"&&f.clientName.trim()&&user.role!=="eleve"){
        const fiche=await rememberClient({ name:f.clientName, phone:f.clientPhone, email:f.clientEmail,
          createdBy:user.name }, clients);
        reloadClients&&reloadClients();
        // Le véhicule suit son propriétaire.
        const cid=(fiche&&fiche.id)||(findClient(clients,f.clientName)||{}).id;
        if(cid&&f.plate.trim()){
          await rememberVehicle({ clientId:cid, plate:f.plate.toUpperCase().trim(), brand:f.brand,
            model:f.model, vin:f.vin, firstReg:f.firstReg }, cVehicles);
          reloadCVehicles&&reloadCVehicles();
        }
      }
      // Photos d'état d'entrée : envoyées avant de quitter l'écran (elles ne
      // vivent qu'en mémoire), puis jointes à l'ordre archivé.
      let deposees=[];
      if(photos.length) deposees=await envoyerAvecReprise(created,photos,user.name,setEnvoi,setEchec,true);
      selOrd(created.id);nav("order-detail");
      notify((f.ev?"Ordre VE/VH ":"Ordre de réparation ")+created.orderNum+" créé"+(deposees.length?" · "+deposees.length+" photo"+(deposees.length>1?"s":"")+" sur le Drive":""));
      // L'archivage PDF est réservé au personnel : pour un élève, l'ordre sera
      // archivé à la clôture par l'enseignant.
      if(user.role!=="eleve") archiveToDrive(created, notify, deposees);
    } catch(e){ console.error(e); notify("Erreur lors de la création : "+(e.message||e),"error"); }
    finally { sbusy(false); }
  };
  return (
    <div style={{ maxWidth:900, margin:"0 auto" }}>
      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:20, flexWrap:"wrap", gap:12 }}>
        <h2 style={{ color:C.txt, fontSize:20, fontWeight:700, margin:0 }}>📋 Nouvel ordre de réparation</h2>
        <Btn ghost sm onClick={() => nav("orders")}>← Retour</Btn>
      </div>
      <div style={{ display:"flex", borderBottom:"1px solid "+C.bdr, marginBottom:16, overflowX:"auto" }}>
        {[{ id:"std", l:"📋 OR standard" },{ id:"ev", l:"⚡ OR véhicule électrique / hybride" }].map(t => {
          const on = (t.id==="ev") === isEv;
          return (
            <button key={t.id} type="button" onClick={() => sf(p => ({ ...p, ev: t.id==="ev" ? (p.ev||EV0()) : null }))}
              style={{ padding:"10px 16px", border:"none", background:"transparent", cursor:"pointer", fontSize:13, whiteSpace:"nowrap",
                fontWeight:on?700:400, color:on?"#2563eb":C.sub, borderBottom:on?"2px solid #3b82f6":"2px solid transparent", marginBottom:-1 }}>
              {t.l}
            </button>
          );
        })}
      </div>
      {isEv && (
        <div style={{ background:"#fef9c3", border:"1px solid #fde047", borderRadius:10, padding:"12px 14px", marginBottom:16, fontSize:13, color:"#854d0e" }}>
          <b>⚡ Ordre de réparation « véhicule électrique ou hybride »</b><br/>
          Ce formulaire ajoute la traçabilité de la <b>mise en sécurité électrique de la batterie de traction</b> :
          type d'opération, consignation, interruption, reprise, fin de travaux et déconsignation.
          Habilitations requises : <b>B2VL</b> (chargé de travaux) et <b>BCL</b> (chargé de consignation).
        </div>
      )}
      {pre.rdvId && (
        <div style={{ background:"#dbeafe", border:"1px solid #93c5fd", borderRadius:10, padding:"10px 14px", marginBottom:12, fontSize:13, color:"#1e3a8a" }}>
          📅 <b>Rendez-vous du {jourTxt(pre.rdvDay)}{pre.rdvTime ? " à " + pre.rdvTime.replace(":", "h") : ""}</b> — client, véhicule et motif sont repris du planning ;
          le rendez-vous passera à « arrivé » à la création de l'ordre.
        </div>
      )}
      {f.vtype==="client" && presents && (() => { const n = presents.length, niv = chargeNiv(n + 1); return (
        <div style={{ background:niv.bg, border:"1px solid "+niv.bd, borderRadius:10, padding:"10px 14px", marginBottom:12, fontSize:13, color:niv.col, display:"flex", gap:10, alignItems:"center", flexWrap:"wrap" }}>
          <b>🚗 Véhicules clients déjà à l'atelier : {n} / {ATELIER_MAX}</b> <Jauge n={n}/>
          <span>{n >= ATELIER_MAX ? "⚠️ Ce véhicule serait le " + (n + 1) + "e : la limite de " + ATELIER_MAX + " véhicules clients est atteinte." : "Ce véhicule sera le " + (n + 1) + "e."}</span>
        </div>); })()}
      <Crd>
        <SecTitle>🚗 Véhicule</SecTitle>
        <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))", gap:12 }}>
          <Inp label="Immatriculation *" value={f.plate} onChange={setPlate} placeholder="AB-123-CD"/>
          <Inp label="Marque *" value={f.brand} onChange={v=>set("brand",v)} placeholder="Peugeot"/>
          <Inp label="Modèle *" value={f.model} onChange={v=>set("model",v)} placeholder="308 SW"/>
          <Inp label="Date de 1ère MEC" value={f.firstReg} onChange={v=>set("firstReg",v)} type="date"/>
          <Inp label="Kilométrage" value={f.km} onChange={v=>set("km",v)} placeholder="45000"/>
          <Inp label="VIN – 17 caractères (repère E)" value={f.vin} onChange={v=>set("vin",v.toUpperCase())} placeholder="VF3XXXXXXXXXXXXXX"/>
          <Sel label="Type de véhicule" value={f.vtype} onChange={v=>set("vtype",v)} opts={[{v:"client",l:"👤 Véhicule client"},{v:"peda",l:"🎓 Véhicule pédagogique"}]}/>
          {isEv && <Sel label="Énergie (repère P.3)" value={f.ev.energy} onChange={v=>setEv("energy",v)} opts={EV_ENERGIES.map(e=>({v:e,l:e||"— Choisir —"}))}/>}
        </div>
        <SecTitle>📁 Dossier</SecTitle>
        <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))", gap:12 }}>
          <Inp label="N° d'ordre de réparation" value="Généré automatiquement" onChange={()=>{}} readOnly/>
          <Inp label="Référence dossier" value={f.fileRef} onChange={v=>set("fileRef",v)} placeholder="REF-2025-001"/>
          <Inp label="Date d'entrée *" value={f.entryDate} onChange={v=>set("entryDate",v)} type="date"/>
          <Inp label="Heure d'entrée *" value={f.entryTime} onChange={v=>set("entryTime",v)} type="time"/>
        </div>
        {f.vtype==="client" ? (
          <div>
            <SecTitle>👤 Client</SecTitle>
            <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))", gap:12 }}>
              <ClientPicker clients={clients} name={f.clientName}
                onName={v=>set("clientName",v)}
                onPick={c=>sf(p=>({...p, clientName:c.name,
                  clientPhone:p.clientPhone||c.phone, clientEmail:p.clientEmail||c.email }))}/>
              <Inp label="Téléphone" value={f.clientPhone} onChange={v=>set("clientPhone",v)} placeholder="06 12 34 56 78"/>
              <Inp label="Adresse électronique" value={f.clientEmail} onChange={v=>set("clientEmail",v)} placeholder="client@exemple.fr" type="email"/>
              {isEv && <Inp label="Moyen de contact retenu" value={f.ev.clientContact} onChange={v=>setEv("clientContact",v)} placeholder="Téléphone, SMS, courriel…"/>}
            </div>
            {sesVehicules.length>0&&(
              <div style={{ marginTop:12 }}>
                <label style={{ fontSize:12, color:C.sub, fontWeight:500, display:"block", marginBottom:6 }}>
                  🚗 Véhicules de ce client
                </label>
                <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
                  {sesVehicules.map(v=>{
                    const on=plateKey(v.plate)===plateKey(f.plate);
                    return (
                      <button key={v.id} type="button" onClick={()=>prendVehicule(v)}
                        style={{ textAlign:"left", padding:"8px 12px", borderRadius:8, cursor:"pointer", fontFamily:"inherit",
                          background:on?"#dbeafe":"#f8fafc", border:"1px solid "+(on?"#3b82f6":C.bdr), color:C.txt }}>
                        <span style={{ display:"block", fontSize:13, fontWeight:700, letterSpacing:.4 }}>{plateFmt(v.plate)}</span>
                        <span style={{ display:"block", fontSize:11, color:C.mut }}>{[v.brand,v.model].filter(Boolean).join(" ")||"—"}</span>
                      </button>
                    );
                  })}
                </div>
                <p style={{ color:C.mut, fontSize:11, margin:"6px 0 0" }}>Un clic reprend l'immatriculation, la marque, le modèle, le VIN et la date de 1ère MEC.</p>
              </div>
            )}
          </div>
        ) : (
          <div>
            <SecTitle>🎓 BTS MV – Affectation pédagogique</SecTitle>
            <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))", gap:12 }}>
              <Sel label="Enseignant responsable" value={f.teacher} onChange={v=>set("teacher",v)} opts={[{v:"",l:"— Choisir —"},...teachers.map(t=>({v:t.name,l:t.name}))]}/>
            </div>
            <div style={{ marginTop:12 }}>
              <label style={{ fontSize:12, color:C.sub, fontWeight:500, display:"block", marginBottom:8 }}>Élèves affectés (par classe)</label>
              <StudentPicker students={students} selected={f.selStu} onToggle={togStu}/>
            </div>
          </div>
        )}
        {photosPret===true && (
          <div>
            <SecTitle>📸 État du véhicule à l'entrée</SecTitle>
            <p style={{ color:C.mut, fontSize:12, margin:"0 0 10px" }}>
              Faites le tour du véhicule avec le client : touchez un repère, l'appareil photo s'ouvre
              (téléphone tenu <b>à l'horizontale</b> de préférence).
              Chaque photo est horodatée, rangée sur le Drive dans
              {" "}<b>{photoPath({ ...f, clientName:f.clientName }).join(" › ")}</b> et jointe à l'ordre de réparation.
            </p>
            <TourPhoto photos={photos} onChange={setPhotos} plate={f.plate}/>
          </div>
        )}
        {photosPret===false && user.role!=="eleve" && (
          <div style={{ background:"#fef9c3", border:"1px solid #fde047", borderRadius:10, padding:"10px 14px", margin:"16px 0 0", fontSize:12, color:"#854d0e" }}>
            <b>📸 État du véhicule en photos</b> — une dernière étape d'installation reste à faire :
            exécuter le fichier <code>supabase/order-photos.sql</code> dans Supabase (SQL Editor).
          </div>
        )}
        <SecTitle>🔍 Motif d'entrée</SecTitle>
        <TA value={f.reason} onChange={v=>set("reason",v)} placeholder={isEv?"Décrire le motif d'entrée dans les termes du client…":"Décrire le motif d'entrée…"} rows={3}/>
        {isEv && (
          <div>
            <SecTitle>⚡ Type d'opération pour véhicule électrique ou hybride</SecTitle>
            <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(250px,1fr))", gap:8, marginBottom:12 }}>
              {EV_OPS.map(op => {
                const on = f.ev.opType===op.v;
                return (
                  <label key={op.v} style={{ display:"flex", alignItems:"flex-start", gap:10, padding:"10px 12px", borderRadius:8, cursor:"pointer",
                    background:on?op.bg:"#f1f5f9", border:"1px solid "+(on?op.col:C.bdr) }}>
                    <input type="radio" name="evop" checked={on} onChange={()=>setEv("opType",op.v)} style={{ marginTop:2, flexShrink:0 }}/>
                    <span>
                      <span style={{ display:"block", fontSize:13, fontWeight:600, color:on?op.col:C.txt }}>{op.l}</span>
                      <span style={{ fontSize:11, color:C.mut }}>{op.s}</span>
                    </span>
                  </label>
                );
              })}
            </div>
            <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))", gap:12 }}>
              <Inp label="Chargé de travaux B2VL" value={f.ev.steps.b2vl.name} onChange={v=>setEvStep("b2vl","name",v)} placeholder="Nom et prénom"/>
              <Inp label="Date de prise en charge" value={f.ev.steps.b2vl.date} onChange={v=>setEvStep("b2vl","date",v)} type="date"/>
              <Inp label="Heure" value={f.ev.steps.b2vl.time} onChange={v=>setEvStep("b2vl","time",v)} type="time"/>
            </div>
            <p style={{ color:C.mut, fontSize:12, margin:"10px 0 0" }}>
              Consignation, interruption, reprise, fin de travaux et déconsignation sont horodatées <b>en atelier</b>,
              dans l'onglet « ⚡ Sécurité électrique » de l'ordre de réparation.
            </p>
          </div>
        )}
        <SecTitle>☑️ Travaux {isEv?"demandés":"à réaliser"}</SecTitle>
        <p style={{ color:C.mut, fontSize:12, margin:"0 0 10px" }}>Listez les travaux prévus. Les cases seront <b>cochées par le technicien en atelier</b> au fur et à mesure de la réalisation (onglet Travaux de l'ordre).</p>
        {isEv ? (
          <div style={{ display:"flex", flexDirection:"column", gap:6, marginBottom:10 }}>
            {f.tasks.map((t,i) => (
              <div key={t.id} style={{ display:"flex", alignItems:"center", gap:8, flexWrap:"wrap", padding:"6px 8px", borderRadius:6, background:"#f8fafc", border:"1px solid "+C.bdr }}>
                <span style={{ width:20, textAlign:"center", fontSize:12, color:C.mut, flexShrink:0 }}>{i+1}</span>
                <span style={{ flex:"1 1 180px", fontSize:13, color:C.txt }}>{t.label}</span>
                <Inp value={t.est} onChange={v=>setTask(t.id,"est",v)} placeholder="Temps est." style={{ width:104, background:"#fff" }}/>
                <Inp value={t.amount} onChange={v=>setTask(t.id,"amount",v)} placeholder="Montant HT" style={{ width:104, background:"#fff" }}/>
                <button onClick={e=>{e.preventDefault();set("tasks",f.tasks.filter(x=>x.id!==t.id));}} title="Retirer ce travail" style={{ background:"none", border:"none", color:C.mut, cursor:"pointer", fontSize:16, padding:0, lineHeight:1, flexShrink:0 }}>×</button>
              </div>
            ))}
          </div>
        ) : (
          <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(230px,1fr))", gap:8, marginBottom:10 }}>
            {f.tasks.map(t => (
              <div key={t.id} style={{ display:"flex", alignItems:"center", gap:8, padding:"8px 10px", borderRadius:6, background:"#f1f5f9", border:"1px solid "+C.bdr, fontSize:13, color:C.txt }}>
                  <span style={{ flex:1 }}>{t.label}</span>
                <button onClick={e=>{e.preventDefault();set("tasks",f.tasks.filter(x=>x.id!==t.id));}} title="Retirer ce travail" style={{ background:"none", border:"none", color:C.mut, cursor:"pointer", fontSize:16, padding:0, lineHeight:1 }}>×</button>
              </div>
            ))}
          </div>
        )}
        <div style={{ display:"flex", gap:8 }}>
          <input value={f.custTask} onChange={e=>set("custTask",e.target.value)} onKeyDown={e=>{if(e.key==="Enter")addTask();}} placeholder="Ajouter une tâche personnalisée…"
            style={{ flex:1, background:"#f1f5f9", border:"1px solid "+C.bdr, borderRadius:6, padding:"8px 10px", color:C.txt, fontSize:13, outline:"none", fontFamily:"inherit" }}/>
          <Btn sm onClick={addTask}>+ Ajouter</Btn>
        </div>
        <SecTitle>📝 Notes</SecTitle>
        <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(280px,1fr))", gap:12 }}>
          <TA label="Observations à signaler au client" value={f.observations} onChange={v=>set("observations",v)} placeholder="Anomalies constatées…"/>
          <TA label="Ventes additionnelles à prévoir" value={f.additionalSales} onChange={v=>set("additionalSales",v)} placeholder="Pièces, accessoires…"/>
        </div>
        {isEv && (
          <div>
            <SecTitle>🤝 Engagement et accord</SecTitle>
            <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))", gap:12 }}>
              <Inp label="Montant prévisionnel annoncé (€ TTC)" value={f.ev.quoteAmount} onChange={v=>setEv("quoteAmount",v)} placeholder="450"/>
              <Inp label="Restitution convenue le" value={f.ev.returnDate} onChange={v=>setEv("returnDate",v)} type="date"/>
              <Inp label="À (heure)" value={f.ev.returnTime} onChange={v=>setEv("returnTime",v)} type="time"/>
            </div>
            <p style={{ color:C.mut, fontSize:12, margin:"8px 0 0" }}>Le client est rappelé avant tout dépassement du montant annoncé.</p>
          </div>
        )}
        <SecTitle>✍ Signature du client (accord pour les travaux)</SecTitle>
        <div style={{ background:"#f1f5f9", borderRadius:10, padding:16, border:"1px solid "+C.bdr }}>
          <p style={{ color:C.sub, fontSize:12, marginBottom:12 }}>Le client certifie avoir pris connaissance des travaux à réaliser et donne son accord.
            {photos.length>0 && <b> Il reconnaît l'état du véhicule constaté à l'entrée ({photos.length} photo{photos.length>1?"s":""}{photos.some(x=>x.damage)?", dont "+photos.filter(x=>x.damage).length+" dommage"+(photos.filter(x=>x.damage).length>1?"s":"")+" signalé"+(photos.filter(x=>x.damage).length>1?"s":""):""}).</b>}</p>
          {f.signature ? (
            <div>
              <div style={{ display:"flex", alignItems:"center", gap:12, marginBottom:8 }}>
                <span style={{ color:"#059669", fontSize:13, fontWeight:600 }}>✅ Signature enregistrée</span>
                <Btn sm ghost onClick={()=>set("signature","")}>Refaire la signature</Btn>
              </div>
              <img src={f.signature} alt="Signature" style={{ maxHeight:80, background:"#fff", borderRadius:6, padding:4, display:"block" }}/>
            </div>
          ) : (
            <SigPad onSave={v=>set("signature",v)} init={f.signature}/>
          )}
        </div>
        <div style={{ display:"flex", justifyContent:"flex-end", gap:10, marginTop:20, paddingTop:16, borderTop:"1px solid "+C.bdr }}>
          <Btn ghost onClick={()=>nav("orders")}>Annuler</Btn>
          <Btn onClick={submit} disabled={busy}>{busy?"Création…":(isEv?"⚡ Créer l'OR véhicule électrique / hybride":"✅ Créer l'ordre de réparation")}</Btn>
        </div>
      </Crd>
      <EnvoiPhotos envoi={envoi} echec={echec}/>
    </div>
  );
}


// ── Historique d'entretien des véhicules ───────────────────────────────────
// Recherche ouverte à tous ; saisie réservée aux enseignants et administrateurs.

function VhModal({ init, plate, user, onSave, onClose }) {
  const [f,sf]=useState(()=> init
    ? {...init}
    : { plate:plate||"", brand:"", model:"", vin:"", date:today(), km:"", kind:"entretien", label:"", details:"" });
  const [busy,sbusy]=useState(false);
  const set=(k,v)=>sf(p=>({...p,[k]:v}));
  const ok=async()=>{
    if(!plateKey(f.plate)){alert("L'immatriculation est obligatoire.");return;}
    if(!f.label.trim()){alert("Indiquez la nature de l'intervention.");return;}
    sbusy(true);
    try{ await onSave({...f, plate:f.plate.toUpperCase().trim(), label:f.label.trim(), createdBy:init?init.createdBy:user.name}); }
    finally{ sbusy(false); }
  };
  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,.75)",zIndex:50,display:"flex",alignItems:"center",justifyContent:"center",padding:16,overflowY:"auto"}}>
      <div style={{background:C.card,borderRadius:16,padding:24,width:"100%",maxWidth:560,border:"1px solid "+C.bdr,maxHeight:"92vh",overflowY:"auto"}}>
        <h3 style={{color:C.txt,fontSize:18,fontWeight:700,marginBottom:4}}>{init?"✏️ Modifier l'intervention":"➕ Ajouter une intervention"}</h3>
        <p style={{color:C.sub,fontSize:13,marginBottom:16}}>Pour consigner ce qui n'est pas passé par l'atelier : entretien antérieur, intervention extérieure, contrôle technique…</p>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:12,marginBottom:12}}>
          <Inp label="Immatriculation *" value={f.plate} onChange={v=>set("plate",v.toUpperCase())} placeholder="AB-123-CD"/>
          <Inp label="Date" value={f.date} onChange={v=>set("date",v)} type="date"/>
          <Inp label="Kilométrage" value={f.km} onChange={v=>set("km",v)} placeholder="92000"/>
          <Sel label="Nature" value={f.kind} onChange={v=>set("kind",v)} opts={VH_KINDS.map(k=>({v:k.v,l:k.ico+" "+k.l}))}/>
          <Inp label="Marque" value={f.brand} onChange={v=>set("brand",v)} placeholder="Peugeot"/>
          <Inp label="Modèle" value={f.model} onChange={v=>set("model",v)} placeholder="308 SW"/>
          <Inp label="VIN (repère E)" value={f.vin||""} onChange={v=>set("vin",v.toUpperCase())} placeholder="VF3XXXXXXXXXXXXXX"/>
        </div>
        <div style={{marginBottom:12}}>
          <Inp label="Intervention *" value={f.label} onChange={v=>set("label",v)} placeholder="Vidange + filtre à huile"/>
        </div>
        <div style={{marginBottom:20}}>
          <TA label="Détails" value={f.details} onChange={v=>set("details",v)} placeholder="Pièces posées, atelier, remarques…" rows={3}/>
        </div>
        <div style={{display:"flex",justifyContent:"flex-end",gap:10}}>
          <Btn ghost onClick={onClose}>Annuler</Btn>
          <Btn onClick={ok} disabled={busy}>{busy?"Enregistrement…":"✅ Enregistrer"}</Btn>
        </div>
      </div>
    </div>
  );
}

// Chronologie des interventions d'un véhicule ou d'un client : ordres de
// réparation, devis / factures, interventions saisies à la main.
const chronoItems=(ors,docs,hist)=>[
  ...(ors||[]).map(o=>({t:"or",id:o.id,date:o.entryDate||(o.createdAt||"").slice(0,10),o})),
  ...(docs||[]).map(d=>({t:d.kind,id:d.id,date:(d.createdAt||"").slice(0,10),d})),
  ...(hist||[]).map(h=>({t:"vh",id:h.id,date:h.date||(h.createdAt||"").slice(0,10),h})),
].sort((a,b)=>String(b.date).localeCompare(String(a.date)));
const PlaqueChip=({p})=>p?<span style={{fontSize:11,fontWeight:700,padding:"2px 8px",borderRadius:6,background:"#f1f5f9",border:"1px solid "+C.bdr,color:C.txt,letterSpacing:.4,marginLeft:6,whiteSpace:"nowrap",display:"inline-block"}}>{plateFmt(p)}</span>:null;
// `plaques` : affiche l'immatriculation sur chaque ligne (client à plusieurs véhicules).
// `onProgrammer(o)` : propose de programmer un rappel depuis les ventes additionnelles d'un OR.
function Chronologie({ items, vide, isStaff, nav, selOrd, openDoc, onEditVh, onDelVh, plaques, onProgrammer }) {
  if(items.length===0) return <Crd><p style={{color:C.mut,fontSize:13,margin:0}}>{vide}</p></Crd>;
  return (
    <div style={{display:"flex",flexDirection:"column",gap:10}}>
      {items.map(it=>{
        if(it.t==="or"){ const o=it.o, faits=(o.tasks||[]).filter(t=>t.done), tot=(o.tasks||[]).length, vs=String(o.additionalSales||"").trim();
          return (
            <Crd key={"or"+it.id} style={{borderLeft:"4px solid #3b82f6"}}>
              <div style={{display:"flex",justifyContent:"space-between",gap:10,flexWrap:"wrap",alignItems:"center"}}>
                <div>
                  <span style={{fontSize:11,fontWeight:700,padding:"2px 8px",borderRadius:999,background:"#dbeafe",color:"#1d4ed8"}}>🔧 Ordre de réparation</span>
                  <span style={{color:C.mut,fontSize:12,marginLeft:8}}>{fD(it.date)}</span>
                  {plaques&&<PlaqueChip p={o.plate}/>}
                  {o.ev&&<span style={{fontSize:11,fontWeight:600,padding:"2px 8px",borderRadius:999,background:"#fef9c3",color:"#a16207",marginLeft:6}}>⚡ VE/VH</span>}
                </div>
                <Btn sm ghost onClick={()=>{selOrd(o.id);nav("order-detail");}}>Ouvrir</Btn>
              </div>
              <div style={{color:C.txt,fontSize:14,fontWeight:600,marginTop:8}}>{o.orderNum}</div>
              {o.reason&&<div style={{color:C.sub,fontSize:13,marginTop:2}}>{o.reason}</div>}
              {faits.length>0&&(
                <div style={{display:"flex",gap:6,flexWrap:"wrap",marginTop:8}}>
                  {faits.slice(0,8).map(t=><span key={t.id||t.label} style={{fontSize:11,padding:"2px 8px",borderRadius:6,background:"#ecfdf5",color:"#047857"}}>✓ {t.label}</span>)}
                  {faits.length>8&&<span style={{fontSize:11,color:C.mut}}>+ {faits.length-8} autre(s)</span>}
                </div>
              )}
              <div style={{color:C.mut,fontSize:12,marginTop:6}}>
                <Badge status={o.status}/> <span style={{marginLeft:8}}>{faits.length}/{tot} travaux réalisés</span>
                {o.km&&<span style={{marginLeft:8}}>· {kmTxt(o.km)} km</span>}
              </div>
              {vs&&(
                <div style={{marginTop:8,padding:"8px 10px",borderRadius:8,background:"#fffbeb",border:"1px dashed #fcd34d",display:"flex",gap:10,alignItems:"center",justifyContent:"space-between",flexWrap:"wrap"}}>
                  <span style={{fontSize:12,color:"#92400e",whiteSpace:"pre-wrap",flex:"1 1 200px"}}>🛒 <b>À prévoir :</b> {vs}</span>
                  {onProgrammer&&<Btn sm ghost onClick={()=>onProgrammer(o)}>⏰ Programmer un rappel</Btn>}
                </div>
              )}
            </Crd>
          );
        }
        if(it.t==="estimate"||it.t==="invoice"){ const d=it.d, est=it.t==="estimate";
          return (
            <Crd key={"d"+it.id} style={{borderLeft:"4px solid "+(est?"#a78bfa":"#059669")}}>
              <div style={{display:"flex",justifyContent:"space-between",gap:10,flexWrap:"wrap",alignItems:"center"}}>
                <div>
                  <span style={{fontSize:11,fontWeight:700,padding:"2px 8px",borderRadius:999,background:est?"#ede9fe":"#dcfce7",color:est?"#6d28d9":"#15803d"}}>{est?"🧾 Estimation":"💶 Facture"}</span>
                  <span style={{color:C.mut,fontSize:12,marginLeft:8}}>{fD(it.date)}</span>
                  {plaques&&<PlaqueChip p={d.plate}/>}
                </div>
                <Btn sm ghost onClick={()=>openDoc(d.id,d.kind)}>Ouvrir</Btn>
              </div>
              <div style={{color:C.txt,fontSize:14,fontWeight:600,marginTop:8}}>{d.docNum} · {eur(docTotals(d).ttc)}</div>
              <div style={{color:C.mut,fontSize:12,marginTop:2}}>{(d.items||[]).length} ligne(s) · {d.createdBy}</div>
            </Crd>
          );
        }
        const h=it.h, kd=vhKind(h.kind);
        return (
          <Crd key={"h"+it.id} style={{borderLeft:"4px solid "+kd.col}}>
            <div style={{display:"flex",justifyContent:"space-between",gap:10,flexWrap:"wrap",alignItems:"center"}}>
              <div>
                <span style={{fontSize:11,fontWeight:700,padding:"2px 8px",borderRadius:999,background:kd.bg,color:kd.col}}>{kd.ico} {kd.l}</span>
                <span style={{color:C.mut,fontSize:12,marginLeft:8}}>{fD(it.date)}</span>
                {plaques&&<PlaqueChip p={h.plate}/>}
              </div>
              {isStaff&&onEditVh&&(
                <div style={{display:"flex",gap:6}}>
                  <Btn sm ghost onClick={()=>onEditVh(h)}>✏️ Modifier</Btn>
                  <Btn sm ghost danger onClick={()=>onDelVh(h)}>🗑</Btn>
                </div>
              )}
            </div>
            <div style={{color:C.txt,fontSize:14,fontWeight:600,marginTop:8}}>{h.label}</div>
            {h.details&&<div style={{color:C.sub,fontSize:13,marginTop:2,whiteSpace:"pre-wrap"}}>{h.details}</div>}
            <div style={{color:C.mut,fontSize:12,marginTop:6}}>{h.km?kmTxt(h.km)+" km · ":""}saisi par {h.createdBy||"—"}</div>
          </Crd>
        );
      })}
    </div>
  );
}

function VehiclesView({ orders, documents, vehicleHistory, clients, cVehicles, user, nav, selOrd, openDoc, addVh, editVh, removeVh, notify }) {
  const proprio=(plaque)=>{ const v=vehicleOwner(cVehicles,plaque); return v&&(clients||[]).find(c=>c.id===v.clientId); };
  const [q,sq]=useState(""); const [sel,ssel]=useState(null); const [modal,smodal]=useState(null);
  const [scope,ssc]=useState("client");
  const isStaff=user.role!=="eleve";
  const tous=buildVehicles(orders,documents,vehicleHistory);
  // Un véhicule suit le type de son ordre le plus récent ; à défaut, il est
  // « client » s'il est rattaché à une fiche client, « pédagogique » sinon.
  const scopeOf=(v)=>v.vtype||(vehicleOwner(cVehicles,v.plate)?"client":"peda");
  const sc=SCOPES.find(x=>x.v===scope)||SCOPES[0];
  const vehicles=tous.filter(v=>scopeOf(v)===scope);
  const needle=q.trim().toLowerCase(), nKey=plateKey(q);
  const shown=!needle?vehicles:vehicles.filter(v=>
    (nKey&&v.key.includes(nKey))||[v.plate,v.brand,v.model,v.vin,v.client].join(" ").toLowerCase().includes(needle));
  const v=sel?tous.find(x=>x.key===sel):null;

  const save=async(data)=>{
    try{
      if(modal&&modal.edit){ await editVh(modal.edit.id,data); notify("Intervention modifiée"); }
      else { await addVh(data); notify("Intervention ajoutée à l'historique"); }
      smodal(null);
      if(!sel) ssel(plateKey(data.plate));
    }catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); }
  };
  const del=async(h)=>{
    if(!window.confirm("Supprimer « "+h.label+" » de l'historique ?"))return;
    try{ await removeVh(h.id); notify("Intervention supprimée"); }
    catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); }
  };

  // ── Fiche d'un véhicule ──
  if(v){
    const k=v.key;
    const items=chronoItems(orders.filter(o=>plateKey(o.plate)===k), documents.filter(d=>plateKey(d.plate)===k),
      vehicleHistory.filter(h=>plateKey(h.plate)===k));
    return (
      <div style={{maxWidth:900,margin:"0 auto"}}>
        <Btn ghost sm onClick={()=>ssel(null)} style={{marginBottom:12}}>← Tous les véhicules</Btn>
        <Crd style={{marginBottom:14}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:12,flexWrap:"wrap"}}>
            <div>
              <h2 style={{color:C.txt,fontSize:22,fontWeight:700,margin:0,letterSpacing:.5}}>🚙 {v.plate}</h2>
              <div style={{color:C.sub,fontSize:14,marginTop:4}}>{[v.brand,v.model,v.year&&"("+v.year+")"].filter(Boolean).join(" ")||"Véhicule non identifié"}</div>
              {v.vin&&<div style={{color:C.mut,fontSize:12,marginTop:2,fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace"}}>VIN {v.vin}</div>}
              {proprio(v.plate)&&<div style={{color:"#1d4ed8",fontSize:12,marginTop:2,fontWeight:600}}>🧑‍🔧 {proprio(v.plate).name}</div>}
              {v.client&&<div style={{color:C.mut,fontSize:12,marginTop:2}}>{v.client}</div>}
            </div>
            {isStaff&&<Btn sm onClick={()=>smodal({plate:v.plate})}>➕ Ajouter une intervention</Btn>}
          </div>
          <div style={{display:"flex",gap:16,flexWrap:"wrap",marginTop:12,paddingTop:12,borderTop:"1px solid "+C.bdr,fontSize:13}}>
            <span style={{color:C.sub}}>Dernier passage : <b style={{color:C.txt}}>{v.last?fD(v.last):"—"}</b></span>
            {v.km&&<span style={{color:C.sub}}>Dernier kilométrage connu : <b style={{color:C.txt}}>{kmTxt(v.km)} km</b></span>}
            <span style={{color:C.mut}}>{v.nOrders} OR · {v.nDocs} document(s) · {v.nNotes} saisie(s)</span>
          </div>
        </Crd>
        <Chronologie items={items} vide="Aucune intervention enregistrée pour ce véhicule." isStaff={isStaff}
          nav={nav} selOrd={selOrd} openDoc={openDoc} onEditVh={h=>smodal({edit:h})} onDelVh={del}/>
        {modal&&<VhModal init={modal.edit} plate={modal.plate} user={user} onSave={save} onClose={()=>smodal(null)}/>}
      </div>
    );
  }

  // ── Liste / recherche ──
  return (
    <div style={{maxWidth:900,margin:"0 auto"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16,flexWrap:"wrap",gap:12}}>
        <h2 style={{color:C.txt,fontSize:20,fontWeight:700,margin:0}}>🚙 Historique d'entretien – {sc.ico} {sc.lbl}</h2>
        {isStaff&&<Btn sm onClick={()=>smodal({plate:q.trim().toUpperCase()})}>➕ Ajouter une intervention</Btn>}
      </div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(220px,1fr))",gap:10,marginBottom:14}}>
        {SCOPES.map(x=>{
          const on=scope===x.v, n=tous.filter(y=>scopeOf(y)===x.v).length;
          return (
            <button key={x.v} onClick={()=>{ssc(x.v);ssel(null);}} style={{textAlign:"left",padding:"12px 14px",borderRadius:10,cursor:"pointer",
              border:"2px solid "+(on?x.col:C.bdr),background:on?x.bg:C.card,color:C.txt,fontFamily:"inherit"}}>
              <div style={{display:"flex",alignItems:"center",gap:8}}>
                <span style={{fontSize:18}}>{x.ico}</span>
                <span style={{fontSize:15,fontWeight:700,color:on?x.col:C.txt}}>{x.lbl}</span>
              </div>
              <div style={{fontSize:11,color:C.mut,marginTop:2}}>{x.sub}</div>
              <div style={{fontSize:12,color:on?x.col:C.sub,marginTop:6,fontWeight:600}}>{n} véhicule{n>1?"s":""}</div>
            </button>
          );
        })}
      </div>
      <Crd style={{marginBottom:14}}>
        <input value={q} onChange={e=>sq(e.target.value)} placeholder="Rechercher : immatriculation, VIN, marque, modèle, client…"
          style={{width:"100%",background:"#f1f5f9",border:"1px solid "+C.bdr,borderRadius:8,padding:"11px 14px",color:C.txt,fontSize:15,outline:"none",fontFamily:"inherit"}}/>
        <p style={{color:C.mut,fontSize:12,margin:"8px 0 0"}}>
          {vehicles.length} véhicule(s) dans le suivi « {sc.lbl} ». La ponctuation de la plaque n'a pas d'importance : « ab123cd » trouve « AB-123-CD ».
        </p>
      </Crd>
      {shown.length===0?(
        <Crd>
          <p style={{color:C.mut,fontSize:13,margin:0}}>
            {vehicles.length===0?"Aucun véhicule dans le suivi « "+sc.lbl+" ».":"Aucun véhicule ne correspond à cette recherche."}
          </p>
          {isStaff&&plateKey(q)&&(
            <div style={{marginTop:12}}>
              <Btn sm onClick={()=>smodal({plate:q.trim().toUpperCase()})}>➕ Créer l'historique de « {q.trim().toUpperCase()} »</Btn>
            </div>
          )}
        </Crd>
      ):(
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(260px,1fr))",gap:12}}>
          {shown.map(x=>(
            <div key={x.key} onClick={()=>ssel(x.key)} style={{background:C.card,borderRadius:12,padding:16,border:"1px solid "+C.bdr,cursor:"pointer"}}
              onMouseEnter={e=>e.currentTarget.style.borderColor="#3b82f6"}
              onMouseLeave={e=>e.currentTarget.style.borderColor=C.bdr}>
              <div style={{color:C.txt,fontWeight:700,fontSize:17,letterSpacing:.5}}>{x.plate}</div>
              <div style={{color:C.sub,fontSize:13,marginTop:2}}>{[x.brand,x.model].filter(Boolean).join(" ")||"—"}{x.year?" ("+x.year+")":""}</div>
              {x.vin&&<div style={{color:C.mut,fontSize:11,marginTop:2,fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace"}}>{x.vin}</div>}
              {x.client&&<div style={{color:C.mut,fontSize:12,marginTop:2}}>{x.client}</div>}
              <div style={{display:"flex",gap:6,flexWrap:"wrap",marginTop:10}}>
                {x.nOrders>0&&<span style={{fontSize:11,padding:"2px 8px",borderRadius:999,background:"#dbeafe",color:"#1d4ed8"}}>{x.nOrders} OR</span>}
                {x.nDocs>0&&<span style={{fontSize:11,padding:"2px 8px",borderRadius:999,background:"#dcfce7",color:"#15803d"}}>{x.nDocs} doc.</span>}
                {x.nNotes>0&&<span style={{fontSize:11,padding:"2px 8px",borderRadius:999,background:"#fef3c7",color:"#b45309"}}>{x.nNotes} saisie(s)</span>}
              </div>
              <div style={{color:C.mut,fontSize:11,marginTop:10}}>Dernier passage : {x.last?fD(x.last):"—"}</div>
            </div>
          ))}
        </div>
      )}
      {modal&&<VhModal init={modal.edit} plate={modal.plate} user={user} onSave={save} onClose={()=>smodal(null)}/>}
    </div>
  );
}


// ── Fichier client ──────────────────────────────────────────────────────────

const Fond=({children})=>(
  <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,.75)",zIndex:50,display:"flex",alignItems:"center",justifyContent:"center",padding:16,overflowY:"auto"}}>
    <div style={{background:C.card,borderRadius:16,padding:22,width:"100%",maxWidth:560,border:"1px solid "+C.bdr,maxHeight:"92vh",overflowY:"auto"}}>{children}</div>
  </div>
);
const Puce=({children,onClick,on})=>(
  <button type="button" onClick={onClick} style={{fontSize:12,padding:"4px 10px",borderRadius:999,cursor:"pointer",fontFamily:"inherit",
    border:"1px solid "+(on?C.acc:C.bdr),background:on?"#dbeafe":"#f8fafc",color:on?"#1d4ed8":C.sub}}>{children}</button>
);

// Saisie / modification d'une échéance.
function EchModal({ init, client, vehicules, kmDe, onSave, onClose }) {
  const ref=aujourdhui();
  const [f,sf]=useState(()=>({
    kind:init?.kind||"revision", label:init?.label??echType(init?.kind||"revision").l,
    plate:init?.plate!=null?plateFmt(init.plate):(vehicules.length===1?vehicules[0].plate:""),
    dueDate:init?.dueDate||"", dueKm:init?.dueKm!=null&&init?.dueKm!==""?String(init.dueKm):"", note:init?.note||"",
  }));
  const [busy,sbusy]=useState(false);
  const set=(k,v)=>sf(p=>({...p,[k]:v}));
  const choisirType=(v)=>sf(p=>({...p,kind:v,
    label:(!p.label.trim()||p.label===echType(p.kind).l)?echType(v).l:p.label}));
  const t=echType(f.kind), kj=f.plate?kmDe(f.plate):null;
  const ok=async()=>{
    if(!f.label.trim()){alert("Indiquez l'intitulé de l'échéance.");return;}
    if(!f.dueDate&&!kmNum(f.dueKm)){alert("Indiquez une date d'échéance, un kilométrage, ou les deux.");return;}
    if(kmNum(f.dueKm)&&!plateKey(f.plate)){alert("Une échéance au kilométrage se rapporte à un véhicule : choisissez-le.");return;}
    sbusy(true);
    try{ await onSave({...f,label:f.label.trim(),plate:plateKey(f.plate)?plateFmt(f.plate):"",dueKm:kmNum(f.dueKm)}); }
    finally{ sbusy(false); }
  };
  const opts=[{v:"",l:"— Aucun véhicule en particulier —"},
    ...vehicules.map(v=>({v:v.plate,l:v.plate+([v.brand,v.model].filter(Boolean).length?" · "+[v.brand,v.model].filter(Boolean).join(" "):"")}))];
  if(f.plate&&!opts.some(o=>plateKey(o.v)===plateKey(f.plate))) opts.push({v:f.plate,l:f.plate});
  return (
    <Fond>
      <h3 style={{color:C.txt,fontSize:18,fontWeight:700,marginBottom:4}}>{init?.id?"✏️ Modifier l'échéance":"⏰ Nouvelle échéance"}</h3>
      <p style={{color:C.sub,fontSize:13,marginBottom:14}}>{client.name} — la fiche passe à l'orange à moins de {ECH_JOURS} jours ou {kmTxt(ECH_KM)} km de l'échéance, au rouge une fois dépassée.</p>
      <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:12}}>
        {ECH_TYPES.map(x=><Puce key={x.v} on={f.kind===x.v} onClick={()=>choisirType(x.v)}>{x.ico} {x.l}</Puce>)}
      </div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))",gap:12,marginBottom:12}}>
        <Inp label="Intitulé *" value={f.label} onChange={v=>set("label",v)} placeholder="Courroie de distribution à prévoir"/>
        <Sel label="Véhicule" value={opts.find(o=>plateKey(o.v)===plateKey(f.plate))?.v??""} onChange={v=>set("plate",v)} opts={opts}/>
      </div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))",gap:12,marginBottom:6}}>
        <div>
          <Inp label="Échéance (date)" type="date" value={f.dueDate} onChange={v=>set("dueDate",v)}/>
          <div style={{display:"flex",gap:4,flexWrap:"wrap",marginTop:6}}>
            {[[1,"1 mois"],[6,"6 mois"],[12,"1 an"],[24,"2 ans"]].map(([n,l])=><Puce key={n} on={f.dueDate===plusMois(ref,n)} onClick={()=>set("dueDate",plusMois(ref,n))}>dans {l}</Puce>)}
            {t.mois&&![1,6,12,24].includes(t.mois)&&<Puce on={f.dueDate===plusMois(ref,t.mois)} onClick={()=>set("dueDate",plusMois(ref,t.mois))}>dans {t.mois%12?t.mois+" mois":t.mois/12+" ans"}</Puce>}
          </div>
        </div>
        <div>
          <Inp label="Échéance (kilométrage)" value={f.dueKm} onChange={v=>set("dueKm",v.replace(/[^\d\s]/g,""))} placeholder={kj?"ex. "+kmTxt(kj.km+(t.km||15000)):"120000"}/>
          {kj?(
            <div style={{display:"flex",gap:4,flexWrap:"wrap",marginTop:6}}>
              {[...new Set([10000,15000,30000,t.km].filter(Boolean))].map(n=><Puce key={n} on={kmNum(f.dueKm)===kj.km+n} onClick={()=>set("dueKm",String(kj.km+n))}>+{kmTxt(n)}</Puce>)}
            </div>
          ):null}
          <div style={{fontSize:11,color:C.mut,marginTop:6}}>
            {kj?(kj.estime?"Aujourd'hui ≈ "+kmTxt(kj.km)+" km (estimé)":"Dernier relevé : "+kmTxt(kj.km)+" km le "+fD(kj.date))
               :f.plate?"Kilométrage inconnu pour ce véhicule.":"Choisissez un véhicule pour une échéance au kilométrage."}
          </div>
        </div>
      </div>
      {(t.mois||t.km)&&<p style={{fontSize:11,color:C.mut,margin:"0 0 12px"}}>Repère habituel : {[t.mois&&("tous les "+(t.mois%12?t.mois+" mois":t.mois/12>1?t.mois/12+" ans":"ans")),t.km&&("tous les "+kmTxt(t.km)+" km")].filter(Boolean).join(" ou ")} — à adapter aux préconisations du constructeur.</p>}
      <div style={{marginBottom:18}}>
        <TA label="Note" value={f.note} onChange={v=>set("note",v)} placeholder="Pièces à commander, devis remis, à rappeler en septembre…" rows={2}/>
      </div>
      <div style={{display:"flex",justifyContent:"flex-end",gap:10}}>
        <Btn ghost onClick={onClose}>Annuler</Btn>
        <Btn onClick={ok} disabled={busy}>{busy?"Enregistrement…":"✅ Enregistrer"}</Btn>
      </div>
    </Fond>
  );
}

// Échéance réalisée : on la clôt, on la reporte dans l'historique du véhicule,
// et on programme la suivante d'après l'intervalle habituel.
function FaitModal({ x, kmJour, onConfirm, onClose }) {
  const t=echType(x.kind);
  const [doneAt,sda]=useState(aujourdhui());
  const [doneKm,sdk]=useState("");
  const [histo,sh]=useState(!!plateKey(x.plate));
  const [suite,ss]=useState(!!(t.mois||t.km));
  const [nd,snd]=useState(null), [nk,snk]=useState(null);       // null : calculé
  const [busy,sbusy]=useState(false);
  const autoDate=t.mois&&estDate(doneAt)?plusMois(doneAt,t.mois):"";
  const autoKm=t.km&&kmNum(doneKm)?String(kmNum(doneKm)+t.km):"";
  const nDate=nd??autoDate, nKm=nk??autoKm;
  const ok=async()=>{
    if(!estDate(doneAt)){alert("Indiquez la date de réalisation.");return;}
    if(suite&&!nDate&&!kmNum(nKm)){alert("Indiquez la date ou le kilométrage de la prochaine échéance (ou décochez-la).");return;}
    sbusy(true);
    try{ await onConfirm({ doneAt, doneKm:kmNum(doneKm), histo:histo&&!!plateKey(x.plate),
      suivant:suite?{ dueDate:nDate||"", dueKm:kmNum(nKm) }:null }); }
    finally{ sbusy(false); }
  };
  const cb={display:"flex",gap:10,alignItems:"flex-start",padding:"10px 12px",borderRadius:10,border:"1px solid "+C.bdr,background:"#f8fafc",cursor:"pointer",fontSize:13,color:C.txt};
  return (
    <Fond>
      <h3 style={{color:C.txt,fontSize:18,fontWeight:700,marginBottom:4}}>✓ {x.label} — réalisé</h3>
      <p style={{color:C.sub,fontSize:13,marginBottom:14}}>{x.plate?plateFmt(x.plate)+" · ":""}échéance du {x.dueDate?fD(x.dueDate):"—"}{x.dueKm?" / "+kmTxt(x.dueKm)+" km":""}</p>
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(180px,1fr))",gap:12,marginBottom:12}}>
        <Inp label="Réalisé le" type="date" value={doneAt} onChange={sda}/>
        <Inp label="Kilométrage relevé" value={doneKm} onChange={v=>sdk(v.replace(/[^\d\s]/g,""))} placeholder={kmJour?"≈ "+kmTxt(kmJour.km):"92000"}/>
      </div>
      <div style={{display:"flex",flexDirection:"column",gap:8,marginBottom:18}}>
        {plateKey(x.plate)&&(
          <label style={cb}><input type="checkbox" checked={histo} onChange={e=>sh(e.target.checked)} style={{marginTop:2}}/>
            <span>Consigner dans l'<b>historique d'entretien</b> de {plateFmt(x.plate)}</span></label>
        )}
        <label style={cb}><input type="checkbox" checked={suite} onChange={e=>ss(e.target.checked)} style={{marginTop:2}}/>
          <span style={{flex:1}}>Programmer la <b>prochaine échéance</b>
            {(t.mois||t.km)?<span style={{color:C.mut}}> (habituellement {[t.mois&&(t.mois%12?t.mois+" mois":t.mois/12>1?t.mois/12+" ans":"1 an"),t.km&&kmTxt(t.km)+" km"].filter(Boolean).join(" ou ")} plus tard)</span>:null}
            {suite&&(
              <span style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:10,marginTop:10}}>
                <Inp label="Prochaine date" type="date" value={nDate} onChange={snd}/>
                <Inp label="Prochain kilométrage" value={nKm} onChange={v=>snk(v.replace(/[^\d\s]/g,""))} placeholder={t.km?"relevé + "+kmTxt(t.km):"—"}/>
              </span>
            )}
          </span></label>
      </div>
      <div style={{display:"flex",justifyContent:"flex-end",gap:10}}>
        <Btn ghost onClick={onClose}>Annuler</Btn>
        <Btn onClick={ok} disabled={busy}>{busy?"Enregistrement…":"✓ Valider"}</Btn>
      </div>
    </Fond>
  );
}

const NivPill=({niv,sm})=>{ const n=NIV[niv]; return (
  <span style={{fontSize:sm?11:12,fontWeight:700,padding:sm?"2px 8px":"3px 10px",borderRadius:999,background:niv==="aucun"?"#f1f5f9":n.bg,color:n.col,border:"1px solid "+n.bd,whiteSpace:"nowrap"}}>{n.ico} {n.l}</span>
); };
// Suggestions écartées par l'utilisateur : simple confort, propre à ce navigateur.
const IGN_KEY="dms-suggestions-ignorees";
const lireIgnorees=()=>{ try{ return new Set(JSON.parse(localStorage.getItem(IGN_KEY)||"[]")); }catch{ return new Set(); } };

function FichierClient({ dossiers, sel, setSel, clients, cVehicles, reloadClients, reloadCVehicles, orders,
  remOps, addVh, editVh, removeVh, user, nav, selOrd, openDoc, notify, rdvs, prendreRdv }) {
  const { liste, kmDe } = dossiers;
  const [q,sq]=useState(""); const [filtre,sfiltre]=useState("tous");
  const [ech,sech]=useState(null);       // { init } : saisie / modification
  const [fait,sfait]=useState(null);     // échéance en cours de clôture
  const [vh,svh]=useState(null);         // intervention de l'historique à modifier
  const [edit,sedit]=useState(false);    // coordonnées et véhicules
  const [neuf,sneuf]=useState(null);     // nouveau client
  const [vuesFaites,svf]=useState(false);
  const [ign,sign]=useState(lireIgnorees);
  const ref=aujourdhui();
  const act=actionsClient({ clients, cVehicles, reloadClients, reloadCVehicles, notify });
  const err=(e)=>{ console.error(e); notify("Erreur : "+(e.message||e),"error"); };
  if(user.role==="eleve") return null;   // réservé aux enseignants et administrateurs
  const d=sel?liste.find(x=>x.c.id===sel):null;
  const supprimerClient=async(dd)=>{
    const n=dd.ech.length, v=clientVehicles(cVehicles,dd.c.id).length;
    const aussi=[n&&n+" échéance"+(n>1?"s":""),v&&v+" véhicule"+(v>1?"s":"")+" rattaché"+(v>1?"s":"")].filter(Boolean).join(", ");
    if(await act.delClient(dd.c,aussi||"aucune échéance ni véhicule rattaché")){ if(sel===dd.c.id){ setSel(null); sedit(false); } }
  };

  const enregistrer=async(data)=>{
    try{
      if(ech.init?.id){ await remOps.editRem(ech.init.id,data); notify("Échéance modifiée"); }
      else { await remOps.addRem({...data,clientId:d.c.id,createdBy:user.name}); notify("Échéance programmée"); }
      sech(null);
    }catch(e){ err(e); }
  };
  const supprimer=async(x)=>{
    if(!window.confirm("Supprimer l'échéance « "+x.label+" » ?"))return;
    try{ await remOps.removeRem(x.id); notify("Échéance supprimée"); }catch(e){ err(e); }
  };
  const realiser=async(x,r)=>{
    try{
      await remOps.editRem(x.id,{done:true,doneAt:r.doneAt,doneKm:r.doneKm,doneBy:user.name});
      if(r.histo){
        const v=d.vehicules.find(v=>v.key===plateKey(x.plate))||{};
        await addVh({plate:plateFmt(x.plate),brand:v.brand||"",model:v.model||"",vin:v.vin||"",date:r.doneAt,
          km:r.doneKm?String(r.doneKm):"",kind:echType(x.kind).vh,label:x.label,details:x.note||"",createdBy:user.name});
      }
      if(r.suivant) await remOps.addRem({clientId:x.clientId,plate:x.plate,kind:x.kind,label:x.label,
        dueDate:r.suivant.dueDate,dueKm:r.suivant.dueKm,note:"",createdBy:user.name});
      sfait(null);
      notify(r.suivant?"Échéance réalisée — la suivante est programmée":"Échéance réalisée");
    }catch(e){ err(e); }
  };
  const rouvrir=async(x)=>{
    try{ await remOps.editRem(x.id,{done:false,doneAt:"",doneKm:"",doneBy:""}); notify("Échéance rouverte"); }catch(e){ err(e); }
  };
  const ignorer=(id)=>{
    const s=new Set(ign); s.add(id); sign(s);
    try{ localStorage.setItem(IGN_KEY,JSON.stringify([...s])); }catch{ /* stockage indisponible */ }
  };
  const saveVh=async(data)=>{ try{ await editVh(vh.id,data); notify("Intervention modifiée"); svh(null); }catch(e){ err(e); } };
  const delVh=async(h)=>{
    if(!window.confirm("Supprimer « "+h.label+" » de l'historique ?"))return;
    try{ await removeVh(h.id); notify("Intervention supprimée"); }catch(e){ err(e); }
  };
  // Message prérempli dans la messagerie de l'enseignant (rien n'est envoyé automatiquement).
  const mailto=(c,x)=>"mailto:"+encodeURIComponent(c.email)+"?subject="+encodeURIComponent("Rappel d'entretien – "+x.label+(x.plate?" – "+plateFmt(x.plate):""))+
    "&body="+encodeURIComponent("Bonjour,\n\nNous vous rappelons l'échéance suivante pour votre véhicule"+(x.plate?" "+plateFmt(x.plate):"")+" :\n"+
    "– "+x.label+(x.dueDate?", prévue le "+fD(x.dueDate):"")+(x.dueKm?(x.dueDate?" ou":", prévue")+" à "+kmTxt(x.dueKm)+" km":"")+".\n\n"+
    "N'hésitez pas à nous contacter pour convenir d'un rendez-vous à l'atelier.\n\nCordialement,\n"+user.name+"\nAtelier BTS Maintenance des Véhicules – Lycée Joseph Gallieni");

  // ── Fiche d'un client ──
  if(d){
    const c=d.c, n=NIV[d.niv];
    const sugg=suggestionsClient(d,ref).filter(s=>!ign.has(c.id+":"+s.id));
    const factures=d.docs.filter(x=>x.kind==="invoice");
    const total=factures.reduce((s,x)=>s+docTotals(x).ttc,0);
    const items=chronoItems(d.ors,d.docs,d.hist);
    const nomCle=c.name.trim().toLowerCase();
    const sesRdv=(rdvs||[]).filter(r=>((r.status==="prevu"&&r.day>=ref)||r.status==="attente")&&(r.clientId===c.id||r.clientName.trim().toLowerCase()===nomCle));
    const unSeul=d.vehicules.length===1?d.vehicules[0]:null;
    const rdvPour=(extra)=>prendreRdv({clientId:c.id,clientName:c.name,clientPhone:c.phone,clientEmail:c.email,
      ...(unSeul?{plate:unSeul.plate,brand:unSeul.brand,model:unSeul.model}:{}),...extra});
    return (
      <div style={{maxWidth:960,margin:"0 auto"}}>
        <Btn ghost sm onClick={()=>{setSel(null);sedit(false);}} style={{marginBottom:12}}>← Fichier client</Btn>
        <Crd style={{marginBottom:14,borderTop:"5px solid "+n.col}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:12,flexWrap:"wrap"}}>
            <div style={{minWidth:0}}>
              <div style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>
                <h2 style={{color:C.txt,fontSize:22,fontWeight:700,margin:0}}>📇 {c.name}</h2>
                <NivPill niv={d.niv}/>
              </div>
              <div style={{display:"flex",gap:14,flexWrap:"wrap",marginTop:6,fontSize:13}}>
                {c.phone&&<a href={"tel:"+c.phone.replace(/\s/g,"")} style={{color:"#1d4ed8",textDecoration:"none"}}>📞 {c.phone}</a>}
                {c.email&&<a href={"mailto:"+c.email} style={{color:"#1d4ed8",textDecoration:"none"}}>✉️ {c.email}</a>}
                {!c.phone&&!c.email&&<span style={{color:C.mut}}>Aucune coordonnée</span>}
              </div>
              {c.notes&&<div style={{color:C.sub,fontSize:12,marginTop:6,whiteSpace:"pre-wrap"}}>📝 {c.notes}</div>}
              {sesRdv.map(r=><div key={r.id} style={{fontSize:13,color:r.status==="attente"?"#a16207":"#1d4ed8",fontWeight:600,marginTop:6}}>
                {r.status==="attente"?"⏳ En liste d'attente":"📅 Rendez-vous : "+jourTxt(r.day)+(r.time?" à "+r.time.replace(":","h"):"")}{r.plate?" · "+plateFmt(r.plate):""}{r.reason?" — "+r.reason:""}</div>)}
            </div>
            <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
              <Btn sm onClick={()=>sech({init:null})}>⏰ Ajouter une échéance</Btn>
              {prendreRdv&&<Btn sm ghost onClick={()=>rdvPour({})}>📅 Prendre rendez-vous</Btn>}
              <Btn sm ghost onClick={()=>sedit(e=>!e)}>{edit?"Fermer":"✏️ Coordonnées et véhicules"}</Btn>
              <Btn sm ghost danger onClick={()=>supprimerClient(d)}>🗑 Supprimer le client</Btn>
            </div>
          </div>
          <div style={{display:"flex",gap:8,flexWrap:"wrap",marginTop:12}}>
            {d.vehicules.length===0
              ? <span style={{fontSize:12,color:C.mut}}>Aucun véhicule connu.</span>
              : d.vehicules.map(v=>{ const kj=kmDe(v.plate); return (
                  <span key={v.key} style={{display:"inline-flex",flexDirection:"column",padding:"6px 10px",borderRadius:8,background:"#f8fafc",border:"1px solid "+C.bdr}}>
                    <span style={{fontSize:13,fontWeight:700,letterSpacing:.4,color:C.txt}}>🚗 {v.plate}<span style={{fontWeight:400,color:C.sub}}>{[v.brand,v.model].filter(Boolean).length?" · "+[v.brand,v.model].filter(Boolean).join(" "):""}</span></span>
                    <span style={{fontSize:11,color:C.mut}}>{[v.firstReg&&"MEC "+fD(v.firstReg),kj&&((kj.estime?"≈ ":"")+kmTxt(kj.km)+" km"+(kj.estime?" estimés":""))].filter(Boolean).join(" · ")||"—"}</span>
                  </span>); })}
          </div>
          <div style={{display:"flex",gap:16,flexWrap:"wrap",marginTop:12,paddingTop:12,borderTop:"1px solid "+C.bdr,fontSize:13,color:C.sub}}>
            <span>Dernier passage : <b style={{color:C.txt}}>{d.dernier?fD(d.dernier):"—"}</b></span>
            <span>{d.ors.length} OR · {d.docs.filter(x=>x.kind==="estimate").length} estimation(s) · {factures.length} facture(s)</span>
            {factures.length>0&&<span>Facturé : <b style={{color:C.txt}}>{eur(total)}</b></span>}
          </div>
        </Crd>
        {edit&&(
          <div style={{marginBottom:14}}>
            <ClientRow c={c} orders={orders} vehicles={clientVehicles(cVehicles,c.id)}
              onSave={patch=>act.saveClient(c,patch)} onDelete={()=>supprimerClient(d)}
              onAddVehicle={act.addVehicle} onDelVehicle={act.delVehicle}/>
          </div>
        )}

        <Crd style={{marginBottom:14}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,flexWrap:"wrap",marginBottom:12}}>
            <h3 style={{color:C.txt,fontSize:16,fontWeight:700,margin:0}}>⏰ Échéances et travaux à prévoir</h3>
            <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
              {["controle_technique","revision","courroie"].map(k=>{ const t=echType(k); return (
                <Puce key={k} onClick={()=>{ const s=k==="controle_technique"&&sugg.find(z=>z.id.startsWith("ct-"));
                  sech({init:s?s.init:{kind:k,label:t.l,dueDate:t.mois?plusMois(ref,t.mois):""}}); }}>+ {t.ico} {t.l}</Puce>); })}
              <Puce onClick={()=>sech({init:null})}>+ Autre…</Puce>
            </div>
          </div>
          {d.actives.length===0
            ? <p style={{color:C.mut,fontSize:13,margin:"0 0 4px"}}>Aucune échéance programmée pour ce client.</p>
            : <div style={{display:"flex",flexDirection:"column",gap:8}}>
                {d.actives.map(x=>{ const m=NIV[x.etat.niv], t=echType(x.kind), kj=x.plate?kmDe(x.plate):null; return (
                  <div key={x.id} style={{display:"flex",gap:12,alignItems:"flex-start",flexWrap:"wrap",padding:"10px 12px",borderRadius:10,background:m.bg,border:"1px solid "+m.bd,borderLeft:"6px solid "+m.col}}>
                    <div style={{fontSize:22,lineHeight:1.2}}>{t.ico}</div>
                    <div style={{flex:"1 1 220px",minWidth:0}}>
                      <div style={{fontWeight:700,fontSize:14,color:C.txt}}>{x.label}{x.plate&&<PlaqueChip p={x.plate}/>}</div>
                      <div style={{fontSize:12,color:C.sub,marginTop:2}}>
                        {[x.dueDate&&"📅 "+fD(x.dueDate),x.dueKm&&"📍 "+kmTxt(x.dueKm)+" km"].filter(Boolean).join("  ou  ")}
                      </div>
                      <div style={{fontSize:13,fontWeight:700,color:m.col,marginTop:3}}>{m.ico} {x.etat.txt||m.l}</div>
                      {x.dueKm&&kj&&<div style={{fontSize:11,color:C.mut,marginTop:2}}>
                        {kj.estime?"Kilométrage estimé ≈ "+kmTxt(kj.km)+" km (relevé "+kmTxt(kj.releve)+" km le "+fD(kj.date)+", ≈ "+kmTxt(kj.parAn)+" km/an)":"Dernier relevé : "+kmTxt(kj.km)+" km le "+fD(kj.date)}
                      </div>}
                      {x.note&&<div style={{fontSize:12,color:C.sub,marginTop:4,whiteSpace:"pre-wrap"}}>{x.note}</div>}
                    </div>
                    <div style={{display:"flex",gap:6,flexWrap:"wrap",alignItems:"center"}}>
                      {x.etat.niv!=="ok"&&c.email&&<a href={mailto(c,x)} title="Préparer un courriel de rappel dans votre messagerie"
                        style={{fontSize:12,padding:"5px 10px",borderRadius:7,border:"1px solid "+m.bd,background:"#fff",color:m.col,textDecoration:"none",fontWeight:600}}>✉️ Prévenir</a>}
                      {prendreRdv&&<Btn sm ghost onClick={()=>{ const v=d.vehicules.find(v=>v.key===plateKey(x.plate));
                        rdvPour({reason:x.label,...(v?{plate:v.plate,brand:v.brand,model:v.model}:{})}); }}>📅 RDV</Btn>}
                      <Btn sm onClick={()=>sfait(x)}>✓ Réalisé</Btn>
                      <Btn sm ghost onClick={()=>sech({init:x})}>✏️</Btn>
                      <Btn sm ghost danger onClick={()=>supprimer(x)}>🗑</Btn>
                    </div>
                  </div>); })}
              </div>}
          {sugg.length>0&&(
            <div style={{marginTop:14,padding:12,borderRadius:10,background:"#f8fafc",border:"1px dashed "+C.bdr}}>
              <div style={{fontSize:13,fontWeight:700,color:C.txt,marginBottom:8}}>💡 À programmer ?</div>
              <div style={{display:"flex",flexDirection:"column",gap:8}}>
                {sugg.map(s=>(
                  <div key={s.id} style={{display:"flex",gap:10,alignItems:"center",justifyContent:"space-between",flexWrap:"wrap"}}>
                    <div style={{flex:"1 1 240px",minWidth:0}}>
                      <div style={{fontSize:13,fontWeight:600,color:C.txt}}>{s.ico} {s.titre}</div>
                      <div style={{fontSize:11,color:C.mut}}>{s.detail}</div>
                    </div>
                    <div style={{display:"flex",gap:6}}>
                      <Btn sm onClick={()=>sech({init:s.init})}>⏰ Programmer</Btn>
                      <Btn sm ghost onClick={()=>ignorer(c.id+":"+s.id)}>Ignorer</Btn>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {d.faites.length>0&&(
            <div style={{marginTop:14}}>
              <button onClick={()=>svf(v=>!v)} style={{background:"none",border:"none",cursor:"pointer",color:C.sub,fontSize:13,fontWeight:600,padding:0,fontFamily:"inherit"}}>
                {vuesFaites?"▾":"▸"} Échéances réalisées ({d.faites.length})
              </button>
              {vuesFaites&&(
                <div style={{display:"flex",flexDirection:"column",gap:6,marginTop:8}}>
                  {d.faites.map(x=>(
                    <div key={x.id} style={{display:"flex",gap:10,alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",padding:"8px 10px",borderRadius:8,background:"#f8fafc",border:"1px solid "+C.bdr}}>
                      <span style={{fontSize:13,color:C.sub}}>✓ {echType(x.kind).ico} <b style={{color:C.txt}}>{x.label}</b>{x.plate&&<PlaqueChip p={x.plate}/>}
                        <span style={{color:C.mut}}> — réalisé le {fD(x.doneAt)}{x.doneKm?" à "+kmTxt(x.doneKm)+" km":""}{x.doneBy?" ("+x.doneBy+")":""}</span></span>
                      <div style={{display:"flex",gap:6}}>
                        <Btn sm ghost onClick={()=>rouvrir(x)}>↺ Rouvrir</Btn>
                        <Btn sm ghost danger onClick={()=>supprimer(x)}>🗑</Btn>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </Crd>

        <h3 style={{color:C.txt,fontSize:16,fontWeight:700,margin:"4px 0 10px"}}>📜 Opérations réalisées</h3>
        <Chronologie items={items} vide="Aucune opération enregistrée pour ce client." isStaff
          nav={nav} selOrd={selOrd} openDoc={openDoc} onEditVh={svh} onDelVh={delVh} plaques={d.vehicules.length>1}
          onProgrammer={o=>{ const s=suggestionsClient({...d,ech:[]},ref).find(z=>z.id==="vs-"+o.id); sech({init:s?s.init:{kind:"autre",plate:plateFmt(o.plate)}}); }}/>

        {ech&&<EchModal init={ech.init} client={c} vehicules={d.vehicules} kmDe={kmDe} onSave={enregistrer} onClose={()=>sech(null)}/>}
        {fait&&<FaitModal x={fait} kmJour={fait.plate?kmDe(fait.plate):null} onConfirm={r=>realiser(fait,r)} onClose={()=>sfait(null)}/>}
        {vh&&<VhModal init={vh} user={user} onSave={saveVh} onClose={()=>svh(null)}/>}
      </div>
    );
  }

  // ── Liste ──
  const compte=(niv)=>liste.filter(x=>x.niv===niv).length;
  const needle=q.trim().toLowerCase(), nKey=plateKey(q);
  const shown=liste
    .filter(x=>filtre==="tous"||x.niv===filtre)
    .filter(x=>!needle||[x.c.name,x.c.phone,x.c.email].join(" ").toLowerCase().includes(needle)
      ||(nKey.length>=3&&x.vehicules.some(v=>v.key.includes(nKey))))
    .sort((a,b)=>NIV[a.niv].r-NIV[b.niv].r||(a.top&&b.top?a.top.etat.rang-b.top.etat.rang:0)||a.c.name.localeCompare(b.c.name,"fr"));
  const tuiles=[
    {v:"tous",l:"Tous les clients",ico:"📇",n:liste.length,col:C.acc,bg:"#dbeafe"},
    ...["retard","bientot","ok","aucun"].map(k=>({v:k,l:NIV[k].l,ico:NIV[k].ico,n:compte(k),col:NIV[k].col,bg:k==="aucun"?"#f1f5f9":NIV[k].bg})),
  ];
  const NEUF0={name:"",phone:"",email:"",plate:"",brand:"",model:"",firstReg:""};
  const creer=async()=>{
    const c=await act.ajouterClient({name:neuf.name,phone:neuf.phone,email:neuf.email});
    if(!c) return;
    if(plateKey(neuf.plate)) await act.addVehicle(c,neuf);
    sneuf(null); sq(""); sfiltre("tous"); setSel(c.id); window.scrollTo(0,0);
  };
  return (
    <div style={{maxWidth:960,margin:"0 auto"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16,flexWrap:"wrap",gap:12}}>
        <h2 style={{color:C.txt,fontSize:20,fontWeight:700,margin:0}}>📇 Fichier client</h2>
        {!neuf&&<Btn onClick={()=>sneuf(NEUF0)}>➕ Ajouter un client</Btn>}
      </div>
      {neuf&&(
        <Crd style={{marginBottom:14,borderTop:"4px solid "+C.acc}}>
          <h3 style={{color:C.txt,fontSize:15,fontWeight:700,margin:"0 0 10px"}}>➕ Nouveau client</h3>
          <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"flex-end",marginBottom:12}}>
            <div style={{flex:"2 1 180px"}}><label style={{fontSize:11,color:C.mut}}>Nom *</label>
              <input value={neuf.name} onChange={e=>sneuf(p=>({...p,name:e.target.value}))} placeholder="DUPOND Claire" style={TI} autoFocus/></div>
            <div style={{flex:"1 1 140px"}}><label style={{fontSize:11,color:C.mut}}>Téléphone</label>
              <input value={neuf.phone} onChange={e=>sneuf(p=>({...p,phone:e.target.value}))} placeholder="06 12 34 56 78" style={TI}/></div>
            <div style={{flex:"2 1 180px"}}><label style={{fontSize:11,color:C.mut}}>Adresse électronique</label>
              <input value={neuf.email} onChange={e=>sneuf(p=>({...p,email:e.target.value}))} placeholder="client@exemple.fr" style={TI}/></div>
          </div>
          <div style={{fontSize:12,fontWeight:600,color:C.sub,marginBottom:4}}>🚗 Véhicule <span style={{fontWeight:400,color:C.mut}}>(facultatif — d'autres pourront être ajoutés sur la fiche)</span></div>
          <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"flex-end",marginBottom:14}}>
            <ChampsVehicule v={neuf} set={(k,x)=>sneuf(p=>({...p,[k]:x}))}/>
          </div>
          <div style={{display:"flex",justifyContent:"flex-end",gap:8}}>
            <Btn sm ghost onClick={()=>sneuf(null)}>Annuler</Btn>
            <Btn sm onClick={creer}>✅ Créer la fiche</Btn>
          </div>
        </Crd>
      )}
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(150px,1fr))",gap:10,marginBottom:14}}>
        {tuiles.map(t=>{ const on=filtre===t.v; return (
          <button key={t.v} onClick={()=>sfiltre(t.v)} style={{textAlign:"left",padding:"10px 12px",borderRadius:10,cursor:"pointer",fontFamily:"inherit",
            border:"2px solid "+(on?t.col:C.bdr),background:on?t.bg:C.card}}>
            <div style={{fontSize:24,fontWeight:700,color:t.col,lineHeight:1.1}}>{t.n}</div>
            <div style={{fontSize:12,color:on?t.col:C.sub,fontWeight:600,marginTop:2}}>{t.ico} {t.l}</div>
          </button>); })}
      </div>
      <Crd style={{marginBottom:14}}>
        <input value={q} onChange={e=>sq(e.target.value)} placeholder="Rechercher : nom, téléphone, courriel, immatriculation…"
          style={{width:"100%",background:"#f1f5f9",border:"1px solid "+C.bdr,borderRadius:8,padding:"11px 14px",color:C.txt,fontSize:15,outline:"none",fontFamily:"inherit"}}/>
        <p style={{color:C.mut,fontSize:12,margin:"8px 0 0"}}>
          🟠 échéance dans moins de {ECH_JOURS} jours ou {kmTxt(ECH_KM)} km · 🔴 échéance dépassée.
          Le kilométrage du jour est estimé d'après les relevés de l'atelier.
        </p>
      </Crd>
      {shown.length===0
        ? <Crd><p style={{color:C.mut,fontSize:13,margin:0}}>{liste.length===0?"Aucun client enregistré pour le moment.":"Aucun client ne correspond."}</p>
            {!neuf&&<div style={{marginTop:12}}><Btn sm onClick={()=>sneuf({...NEUF0,...(/\d/.test(q)?{plate:q.trim().toUpperCase()}:{name:q.trim()})})}>➕ Ajouter un client</Btn></div>}</Crd>
        : <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(280px,1fr))",gap:12}}>
            {shown.map(x=>{ const m=NIV[x.niv], alerte=x.niv==="retard"||x.niv==="bientot"; return (
              <div key={x.c.id} onClick={()=>{setSel(x.c.id);window.scrollTo(0,0);}} style={{background:alerte?m.bg:C.card,borderRadius:12,padding:14,cursor:"pointer",
                border:"1px solid "+(alerte?m.bd:C.bdr),borderLeft:"6px solid "+m.col}}
                onMouseEnter={e=>e.currentTarget.style.boxShadow="0 4px 14px rgba(15,23,42,.10)"}
                onMouseLeave={e=>e.currentTarget.style.boxShadow="none"}>
                <div style={{display:"flex",justifyContent:"space-between",gap:8,alignItems:"flex-start"}}>
                  <div style={{minWidth:0}}>
                    <div style={{color:C.txt,fontWeight:700,fontSize:16,overflow:"hidden",textOverflow:"ellipsis"}}>{x.c.name}</div>
                    {x.c.phone&&<div style={{color:C.sub,fontSize:12}}>📞 {x.c.phone}</div>}
                  </div>
                  <NivPill niv={x.niv} sm/>
                </div>
                {x.vehicules.length>0&&(
                  <div style={{display:"flex",gap:4,flexWrap:"wrap",marginTop:8}}>
                    {x.vehicules.slice(0,4).map(v=><span key={v.key} style={{fontSize:11,fontWeight:700,padding:"2px 7px",borderRadius:6,background:"#fff",border:"1px solid "+C.bdr,color:C.txt,letterSpacing:.4}}>{v.plate}</span>)}
                    {x.vehicules.length>4&&<span style={{fontSize:11,color:C.mut}}>+{x.vehicules.length-4}</span>}
                  </div>
                )}
                {x.top&&(
                  <div style={{marginTop:8,fontSize:12,fontWeight:600,color:m.col}}>
                    {echType(x.top.kind).ico} {x.top.label}{x.top.etat.txt?" — "+x.top.etat.txt:""}
                    {x.actives.length>1&&<span style={{fontWeight:400,color:C.mut}}> · +{x.actives.length-1} autre{x.actives.length>2?"s":""}</span>}
                  </div>
                )}
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8,marginTop:8}}>
                  <span style={{color:C.mut,fontSize:11}}>{x.ors.length} OR · dernier passage {x.dernier?fD(x.dernier):"—"}</span>
                  <button title={"Supprimer la fiche de "+x.c.name} onClick={e=>{e.stopPropagation();supprimerClient(x);}}
                    style={{background:"none",border:"1px solid transparent",borderRadius:6,cursor:"pointer",fontSize:13,padding:"2px 6px",color:C.mut,lineHeight:1}}
                    onMouseEnter={e=>{e.currentTarget.style.borderColor="#fca5a5";e.currentTarget.style.color="#dc2626";}}
                    onMouseLeave={e=>{e.currentTarget.style.borderColor="transparent";e.currentTarget.style.color=C.mut;}}>🗑</button>
                </div>
              </div>); })}
          </div>}
    </div>
  );
}

// ── Planning des rendez-vous ────────────────────────────────────────────────

// Jauge des places du jour : une case par véhicule client (3 au maximum).
const Jauge=({n})=>{ const niv=chargeNiv(n); return (
  <span style={{display:"inline-flex",gap:3,alignItems:"center"}} title={n+" / "+ATELIER_MAX}>
    {Array.from({length:Math.max(ATELIER_MAX,n)}).map((_,i)=>(
      <span key={i} style={{width:14,height:14,borderRadius:4,background:i<n?(i>=ATELIER_MAX?"#dc2626":niv.col):"#e2e8f0",
        border:"1px solid "+(i<n?"transparent":C.bdr)}}/>))}
  </span>); };
// Rappel : véhicules clients actuellement à l'atelier (OR non terminés).
function RappelPresents({ presents, ouvrir, compact }) {
  const n=presents.length, niv=chargeNiv(n);
  return (
    <div style={{display:"flex",gap:10,alignItems:"center",flexWrap:"wrap",padding:compact?"8px 10px":"10px 14px",borderRadius:10,
      background:niv.bg,border:"1px solid "+niv.bd,color:niv.col,fontSize:13}}>
      <span style={{fontWeight:700}}>🚗 Véhicules clients actuellement à l'atelier : {n} / {ATELIER_MAX}</span>
      <Jauge n={n}/>
      {n>0&&<span style={{display:"flex",gap:6,flexWrap:"wrap"}}>
        {presents.map(o=>(
          <button key={o.id} onClick={ouvrir?()=>ouvrir(o):undefined} title={o.orderNum+(o.clientName?" · "+o.clientName:"")}
            style={{fontSize:11,fontWeight:700,padding:"2px 8px",borderRadius:6,background:"#fff",border:"1px solid "+niv.bd,color:C.txt,
              cursor:ouvrir?"pointer":"default",fontFamily:"inherit",letterSpacing:.3}}>{plateFmt(o.plate)}</button>))}
      </span>}
      {n>ATELIER_MAX&&<span style={{fontWeight:600}}>— au-delà de la limite de {ATELIER_MAX} par jour</span>}
    </div>
  );
}

// Prise / modification d'un rendez-vous, avec avertissement si le jour est complet.
// Avertissement « jour complet » : à la réservation comme au déplacement.
function AlerteComplet({ day, c, quoi, children }) {
  return (
    <div style={{padding:14,borderRadius:10,background:"#fef2f2",border:"2px solid #f87171",marginBottom:14}}>
      <div style={{fontSize:14,fontWeight:700,color:"#b91c1c",marginBottom:6}}>⚠️ {maj1(jourTxt(day))} est complet</div>
      <div style={{fontSize:13,color:"#7f1d1d"}}>
        {c.n} véhicule{c.n>1?"s":""} client{c.n>1?"s":""} sur {ATELIER_MAX} : {c.rdv.length} rendez-vous
        {c.enPlace.length?" et "+c.enPlace.length+" véhicule"+(c.enPlace.length>1?"s":"")+" encore à l'atelier ("+c.enPlace.map(o=>plateFmt(o.plate)).join(", ")+")":""}.
        {" "}{maj1(quoi)} porterait l'atelier à <b>{c.n+1} véhicules clients</b> ce jour-là, au-delà de la limite de {ATELIER_MAX}.
      </div>
      {children}
    </div>
  );
}
const JoursLibres=({jours,charge,onJour})=>jours.length>0&&(
  <div style={{marginTop:10}}>
    <div style={{fontSize:12,color:"#7f1d1d",marginBottom:6}}>Jours encore disponibles :</div>
    <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
      {jours.map(d=><Puce key={d} onClick={()=>onJour(d)}>📅 {maj1(jourTxt(d))} · {charge(d).n}/{ATELIER_MAX}</Puce>)}
    </div>
  </div>
);

// Prise / modification d'un rendez-vous, avec avertissement si le jour est complet.
// `attente` : le client est inscrit en liste d'attente, sans jour.
function RdvModal({ init, attente, clients, cVehicles, rdvs, presents, fermes, prochain, onSave, onDelete, onClose }) {
  const ref=aujourdhui();
  const jours=joursAtelier(ref,12*ATELIER_JOURS.length);       // environ 12 semaines
  if(init?.day&&!jours.includes(init.day)) jours.unshift(init.day);
  const charge=(d)=>chargeJour(d,{rdvs,presents,prochain,sauf:init?.id});
  const libre=(d)=>!fermes.has(d)&&d>=ref&&charge(d).n<ATELIER_MAX;
  const [f,sf]=useState(()=>({
    day:init?.day||jours.find(libre)||jours.find(d=>!fermes.has(d))||"",
    time:init?.time||"", clientName:init?.clientName||"", clientPhone:init?.clientPhone||"", clientEmail:init?.clientEmail||"",
    plate:init?.plate?plateFmt(init.plate):"", brand:init?.brand||"", model:init?.model||"", reason:init?.reason||"", note:init?.note||"",
  }));
  const [modeAttente,sma]=useState(()=>init?.status==="attente"||!!attente);
  const [alerte,salerte]=useState(false);
  const [busy,sbusy]=useState(false);
  const set=(k,v)=>{ sf(p=>({...p,[k]:v})); if(k==="day") salerte(false); };
  const cli=findClient(clients,f.clientName);
  const sesVehicules=cli?clientVehicles(cVehicles,cli.id):[];
  const prendVehicule=(v)=>sf(p=>({...p,plate:plateFmt(v.plate),brand:v.brand||p.brand,model:v.model||p.model}));
  const choisirClient=(c)=>{ const vs=clientVehicles(cVehicles,c.id);
    sf(p=>({...p,clientName:c.name,clientPhone:p.clientPhone||c.phone,clientEmail:p.clientEmail||c.email,
      ...(vs.length===1&&!p.plate?{plate:plateFmt(vs[0].plate),brand:vs[0].brand||p.brand,model:vs[0].model||p.model}:{})})); };
  // Une plaque connue retrouve son véhicule et, si besoin, son propriétaire.
  const setPlate=(val)=>sf(p=>{
    const n={...p,plate:val.toUpperCase()}, prop=vehicleOwner(cVehicles,val);
    if(prop){ n.brand=p.brand||prop.brand; n.model=p.model||prop.model;
      if(!p.clientName.trim()){ const c=(clients||[]).find(x=>x.id===prop.clientId);
        if(c){ n.clientName=c.name; n.clientPhone=p.clientPhone||c.phone; n.clientEmail=p.clientEmail||c.email; } } }
    return n;
  });
  const ch=!modeAttente&&f.day?charge(f.day):null, niv=ch?chargeNiv(ch.n):NIV.ok;
  const nouveauJour=!init?.id||init.status==="attente"||init.day!==f.day;
  const autres=jours.filter(d=>d!==f.day&&libre(d)).slice(0,4);
  const enregistrer=async(force,versAttente)=>{
    const att=versAttente||modeAttente;
    if(!f.clientName.trim()){alert("Indiquez le nom du client.");return;}
    if(!att){
      if(!estJourAtelier(f.day)){alert("Les rendez-vous se prennent uniquement "+ATELIER_JOURS_TXT("ou")+".");return;}
      if(fermes.has(f.day)){alert("L'atelier est fermé ce jour-là"+(fermes.get(f.day)?" ("+fermes.get(f.day)+")":"")+". Choisissez un autre jour.");return;}
      if(!force&&nouveauJour&&ch.n>=ATELIER_MAX){salerte(true);return;}
    }
    sbusy(true);
    try{ await onSave({...f,day:att?null:f.day,status:att?"attente":(init?.status&&init.status!=="attente"?init.status:"prevu"),
      clientId:cli?cli.id:null,clientName:f.clientName.trim(),plate:plateKey(f.plate)?plateFmt(f.plate):""}); }
    finally{ sbusy(false); }
  };
  const lbl=(d)=>maj1(jourTxt(d))+(d===ref?" (aujourd'hui)":"")+" — "+(fermes.has(d)?"fermé":(()=>{ const c=charge(d); return c.n>=ATELIER_MAX?"complet ("+c.n+"/"+ATELIER_MAX+")":c.n+"/"+ATELIER_MAX; })());
  const titre=modeAttente?(init?.id?"⏳ Client en liste d'attente":"⏳ Mettre un client en liste d'attente"):(init?.id&&init.status!=="attente"?"✏️ Modifier le rendez-vous":"📅 Nouveau rendez-vous");
  return (
    <Fond>
      <h3 style={{color:C.txt,fontSize:18,fontWeight:700,marginBottom:10}}>{titre}</h3>
      <div style={{marginBottom:14}}><RappelPresents presents={presents} compact/></div>
      {modeAttente?(
        <div style={{padding:"10px 12px",borderRadius:10,background:"#fffbeb",border:"1px solid #fcd34d",fontSize:13,color:"#92400e",marginBottom:14}}>
          Le client n'a pas encore de jour : il est inscrit dans la <b>liste d'attente</b>, d'où vous le glisserez sur un jour d'atelier dès qu'une place se libère.
          <div style={{marginTop:8}}><Btn sm ghost onClick={()=>{sma(false);salerte(false);}}>📅 Fixer plutôt un jour</Btn></div>
        </div>
      ):(<>
        <div style={{marginBottom:8}}>
          <Sel label={"Jour d'atelier * ("+ATELIER_JOURS_TXT("ou")+")"} value={f.day} onChange={v=>set("day",v)} opts={jours.map(d=>({v:d,l:lbl(d)}))}/>
        </div>
        {ch&&(
          <div style={{display:"flex",gap:10,alignItems:"center",flexWrap:"wrap",fontSize:12,color:niv.col,fontWeight:600,marginBottom:12}}>
            <Jauge n={ch.n}/> <span>{maj1(jourTxt(f.day))} : {chargeTxt(ch)}{ch.n>=ATELIER_MAX?" — complet":""}</span>
          </div>
        )}
        <div style={{display:"flex",gap:10,alignItems:"flex-end",flexWrap:"wrap",marginBottom:14}}>
          <div style={{width:150}}><Inp label="Heure de dépôt" type="time" value={f.time} onChange={v=>set("time",v)}/></div>
          <div style={{display:"flex",gap:4,flexWrap:"wrap",paddingBottom:4}}>
            {["08:00","08:30","09:00","13:30"].map(t=><Puce key={t} on={f.time===t} onClick={()=>set("time",t)}>{t.replace(":","h")}</Puce>)}
          </div>
        </div>
        {alerte&&ch&&(
          <AlerteComplet day={f.day} c={ch} quoi="réserver ce créneau">
            <JoursLibres jours={autres} charge={charge} onJour={d=>set("day",d)}/>
            <div style={{display:"flex",gap:8,justifyContent:"flex-end",flexWrap:"wrap",marginTop:12}}>
              <Btn sm ghost onClick={()=>salerte(false)}>Revenir</Btn>
              <Btn sm ghost onClick={()=>enregistrer(false,true)} disabled={busy}>⏳ Mettre en liste d'attente</Btn>
              <Btn sm danger onClick={()=>enregistrer(true)} disabled={busy}>Réserver quand même ({ch.n+1}e véhicule)</Btn>
            </div>
          </AlerteComplet>
        )}
      </>)}
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))",gap:12,marginBottom:10}}>
        <ClientPicker clients={clients} name={f.clientName} label="Client *" onName={v=>set("clientName",v)} onPick={choisirClient}/>
        <Inp label="Téléphone" value={f.clientPhone} onChange={v=>set("clientPhone",v)} placeholder="06 12 34 56 78"/>
        <Inp label="Adresse électronique" value={f.clientEmail} onChange={v=>set("clientEmail",v)} placeholder="client@exemple.fr"/>
      </div>
      {sesVehicules.length>0&&(
        <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:10}}>
          {sesVehicules.map(v=><Puce key={v.id} on={plateKey(v.plate)===plateKey(f.plate)} onClick={()=>prendVehicule(v)}>🚗 {plateFmt(v.plate)}{v.model?" · "+v.model:""}</Puce>)}
        </div>
      )}
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:12,marginBottom:12}}>
        <Inp label="Immatriculation" value={f.plate} onChange={setPlate} placeholder="AB-123-CD"/>
        <Inp label="Marque" value={f.brand} onChange={v=>set("brand",v)} placeholder="Renault"/>
        <Inp label="Modèle" value={f.model} onChange={v=>set("model",v)} placeholder="Clio"/>
      </div>
      <div style={{marginBottom:10}}><TA label="Motif / travaux demandés" value={f.reason} onChange={v=>set("reason",v)} placeholder="Révision, bruit au freinage, contrôle avant CT…" rows={2}/></div>
      <div style={{marginBottom:18}}><Inp label={modeAttente?"Note interne (disponibilités du client…)":"Note interne"} value={f.note} onChange={v=>set("note",v)}
        placeholder={modeAttente?"Plutôt le vendredi, pas avant le 10/12…":"Pièces à commander, client à rappeler la veille…"}/></div>
      <div style={{display:"flex",justifyContent:"space-between",gap:10,flexWrap:"wrap"}}>
        <div>{init?.id&&onDelete&&<Btn ghost danger onClick={onDelete}>🗑 Supprimer</Btn>}</div>
        <div style={{display:"flex",gap:10,flexWrap:"wrap"}}>
          <Btn ghost onClick={onClose}>Annuler</Btn>
          {!modeAttente&&init?.status!=="arrive"&&<Btn ghost onClick={()=>enregistrer(false,true)} disabled={busy}>⏳ Liste d'attente</Btn>}
          <Btn onClick={()=>enregistrer(false)} disabled={busy||alerte}>
            {busy?"Enregistrement…":modeAttente?(init?.id?"✅ Enregistrer":"⏳ Ajouter à la liste d'attente"):init?.id&&init.status!=="attente"?"✅ Enregistrer":"✅ Réserver"}</Btn>
        </div>
      </div>
    </Fond>
  );
}

// Fiche d'un rendez-vous : toutes les informations et toutes les actions,
// au lieu d'une rangée de petits boutons sur chaque carte.
// ── Envoi DDFPT : demande d'autorisation d'entrée à l'Atelier I ─────────────
// Courriel au DDFPT, copie aux adresses réglées, signé par l'enseignant qui a
// pris le rendez-vous. Adresses et nom du destinataire sont des réglages en
// base (app_settings) : le code de l'application est publié, pas eux.
// « 08:30 » → « 8h30 »
const heureTxt=(t)=>String(t||"").replace(/^0(\d)/,"$1").replace(":","h");
const quandRdv=(r)=>jourTxt(r.day,true)+(r.time?" à "+heureTxt(r.time):"");
const vehiculeRdv=(r)=>[[r.brand,r.model].filter(Boolean).join(" "),plateFmt(r.plate)].filter(Boolean).join(" – ");
function messageDdfpt(r,nom,signataire,nouvelleDate){
  const lignes=[
    "Rendez-vous : "+quandRdv(r),
    "Client : "+r.clientName,
    vehiculeRdv(r)&&"Véhicule : "+vehiculeRdv(r),
    r.reason&&"Travaux prévus : "+r.reason.replace(/\s*\n\s*/g," "),
  ].filter(Boolean);
  return {
    subject:(nouvelleDate?"Nouvelle date – ":"")+
      [r.clientName,[r.brand,r.model].filter(Boolean).join(" "),"Atelier I"].filter(Boolean).join(", ")+" – "+jourTxt(r.day,true),
    body:"Bonjour"+(nom?" "+nom:"")+",\n\n"+
      "Est-il possible d'autoriser l'entrée du véhicule suivant à l'Atelier I ?\n\n"+
      lignes.map(l=>"- "+l).join("\n")+"\n\n"+
      "Bien cordialement,\n\n"+signataire+"\nAtelier BTS Maintenance des Véhicules – Lycée Joseph Gallieni",
  };
}
// Pièce jointe : le script d'envoi joint toujours un PDF ; celui-ci récapitule la demande.
function ddfptHTML(r,signataire){
  const ligne=(l,v)=>v?`<tr><th>${l}</th><td>${esc(v)}</td></tr>`:"";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Demande d'entrée – Atelier I</title>
<style>*{box-sizing:border-box;margin:0;padding:0;}body{font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#111;background:#fff;}
.page{padding:14mm 16mm;max-width:210mm;margin:0 auto;}.hdr{border-bottom:3px solid #1d4ed8;padding-bottom:10px;margin-bottom:18px;}
.bn{font-size:20px;font-weight:bold;color:#1d4ed8;}.bs{font-size:12px;color:#444;}h1{font-size:16px;margin:0 0 14px;}
table{width:100%;border-collapse:collapse;}th{text-align:left;width:32%;color:#555;font-weight:normal;padding:8px 10px;border-bottom:1px solid #ddd;vertical-align:top;}
td{padding:8px 10px;border-bottom:1px solid #ddd;font-weight:bold;white-space:pre-wrap;}.sig{margin-top:22px;}
.foot{margin-top:28px;font-size:9.5px;color:#888;border-top:1px solid #ddd;padding-top:6px;}</style></head><body><div class="page">
<div class="hdr"><div class="bn">Lycée Joseph Gallieni</div><div class="bs">Atelier BTS Maintenance des Véhicules</div></div>
<h1>Demande d'autorisation d'entrée d'un véhicule – Atelier I</h1>
<table>${ligne("Rendez-vous",quandRdv(r))}${ligne("Client",r.clientName)}${ligne("Véhicule",[r.brand,r.model].filter(Boolean).join(" "))}${ligne("Immatriculation",plateFmt(r.plate))}${ligne("Travaux prévus",r.reason)}</table>
<div class="sig">Demande établie par <b>${esc(signataire)}</b> le ${new Date().toLocaleDateString("fr-FR")}.</div>
<div class="foot">Lycée Gallieni – BTS Maintenance des Véhicules &nbsp;|&nbsp; Demande d'entrée à l'Atelier I</div>
</div></body></html>`;
}
// État de la demande : à faire, envoyée, ou à renvoyer (jour / heure changés depuis).
const etatDdfpt=(r)=>!r.ddfptSentAt?"a_faire":(r.ddfptDay!==r.day||(r.ddfptTime||"")!==(r.time||""))?"modifie":"envoye";
const envoiDdfptTxt=(r)=>"le "+fD(r.ddfptSentAt)+" à "+hm(r.ddfptSentAt).replace(":","h")+(r.ddfptSentBy?" par "+r.ddfptSentBy:"");
const listeAdresses=(s)=>String(s||"").split(/[,;]/).map(a=>a.trim()).filter(Boolean);
// Destinataires tels que le script Google les confirme (champ `to` de sa réponse).
const confirmes=(res)=>listeAdresses(res&&res.to);
const destTxt=(res,defaut)=>{ const l=confirmes(res); return (l.length?l:defaut).join(", "); };

// Adresse du DDFPT, formule d'appel, copies : champs communs à la fenêtre
// d'envoi et à l'onglet d'administration.
function ChampsDdfpt({ to, sto, nom, snom, cc, scc }) {
  return (
    <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(220px,1fr))",gap:10}}>
      <Inp label="Adresse du DDFPT *" value={to} onChange={sto} placeholder="prenom.nom@ac-toulouse.fr" type="email"/>
      <Inp label="Nom dans « Bonjour … »" value={nom} onChange={snom} placeholder="Monsieur Dupont"/>
      <div style={{gridColumn:"1 / -1"}}>
        <Inp label="Copie de chaque envoi (adresses séparées par des virgules)" value={cc} onChange={scc} placeholder="vous@ac-toulouse.fr"/>
      </div>
      {to&&!isMail(to)&&<div style={{gridColumn:"1 / -1",color:"#b91c1c",fontSize:12}}>Adresse du DDFPT incomplète.</div>}
    </div>
  );
}
// Administration → Envoi DDFPT : régler les adresses sans passer par un rendez-vous.
function ReglagesDdfpt({ user, notify }) {
  const [reg,sreg]=useState(null);
  const [to,sto]=useState(""), [nom,snom]=useState(""), [cc,scc]=useState("");
  const [busy,sbusy]=useState(false);
  useEffect(()=>{
    let vivant=true;
    listSettings().then(s=>{ if(!vivant)return; sreg(s); sto(s.ddfpt_email||""); snom(s.ddfpt_nom||""); scc(s.ddfpt_copie||""); })
      .catch(e=>{ if(vivant){ sreg({}); notify("Réglages illisibles : "+(e.message||e),"error"); } });
    return ()=>{ vivant=false; };
  },[]); // eslint-disable-line react-hooks/exhaustive-deps
  const modifie=reg&&(to.trim()!==(reg.ddfpt_email||"")||cc.trim()!==(reg.ddfpt_copie||"")||nom.trim()!==(reg.ddfpt_nom||""));
  // Essai : un court message aux seules adresses en copie, pour vérifier qu'il arrive.
  const [essai,sessai]=useState(false);
  const envoyerEssai=async()=>{
    const l=listeAdresses(cc);
    if(!l.length){notify("Aucune adresse en copie","error");return;}
    const mauvaise=l.find(a=>!isMail(a));
    if(mauvaise){notify("Adresse en copie invalide : "+mauvaise,"error");return;}
    sessai(true);
    try{
      const maintenant=new Date().toLocaleString("fr-FR");
      const res=await sendDocsByMail({ to:l[0], cc:l.slice(1).join(","), subject:"Essai – copie des demandes d'entrée à l'Atelier I",
        body:"Bonjour,\n\nCeci est un message d'essai envoyé depuis le DMS de l'atelier le "+maintenant+" par "+user.name+
          ".\nS'il vous parvient, les copies des demandes d'entrée au DDFPT vous parviennent aussi.\n\nAtelier BTS Maintenance des Véhicules – Lycée Joseph Gallieni",
        docs:[{ html:"<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head><body style=\"font-family:Arial,sans-serif;padding:20mm\"><h1 style=\"font-size:16px\">Essai d'envoi – DMS Atelier</h1><p>Envoyé le "+esc(maintenant)+" par "+esc(user.name)+".</p></body></html>", name:"Essai_envoi_DMS" }] });
      notify("Essai envoyé — destinataires confirmés par Google : "+destTxt(res,l)+". Vérifiez aussi le courrier indésirable.");
    }catch(e){ notify("Essai impossible : "+(e.message||e),"error"); }
    finally{ sessai(false); }
  };
  const enregistrer=async()=>{
    if(!isMail(to)){notify("Adresse du DDFPT invalide","error");return;}
    const mauvaise=listeAdresses(cc).find(a=>!isMail(a));
    if(mauvaise){notify("Adresse en copie invalide : "+mauvaise,"error");return;}
    sbusy(true);
    try{ await saveSettings({ddfpt_email:to,ddfpt_nom:nom,ddfpt_copie:cc},user.name);
      sreg({ddfpt_email:to.trim(),ddfpt_nom:nom.trim(),ddfpt_copie:cc.trim()}); notify("Réglages DDFPT enregistrés"); }
    catch(e){ notify("Erreur : "+(e.message||e),"error"); }
    finally{ sbusy(false); }
  };
  return (
    <Crd style={{maxWidth:720}}>
      <h3 style={{color:"#2563eb",fontSize:15,fontWeight:700,margin:"0 0 6px"}}>📮 Envoi DDFPT</h3>
      <p style={{color:C.sub,fontSize:13,margin:"0 0 14px"}}>
        Destinataire des demandes d'autorisation d'entrée à l'Atelier I (Planning → fiche d'un rendez-vous → « ✉️ Envoi DDFPT »).
        Chaque demande part aussi aux adresses en copie.</p>
      {!reg?<p style={{color:C.mut,fontSize:13}}>Chargement…</p>:(<>
        <ChampsDdfpt to={to} sto={sto} nom={nom} snom={snom} cc={cc} scc={scc}/>
        <div style={{display:"flex",justifyContent:"flex-end",gap:10,marginTop:14,flexWrap:"wrap"}}>
          <Btn ghost onClick={envoyerEssai} disabled={essai||!cc.trim()}>{essai?"Envoi…":"✉️ Envoyer un essai aux adresses en copie"}</Btn>
          <Btn onClick={enregistrer} disabled={busy||!modifie}>{busy?"Enregistrement…":modifie?"💾 Enregistrer":"✓ Enregistré"}</Btn>
        </div>
        <p style={{fontSize:12,color:C.mut,margin:"10px 0 0"}}>
          Les courriels partent du compte Google qui héberge le script d'envoi. Si une copie n'arrive pas, regardez le courrier
          indésirable ; une adresse en copie identique à ce compte peut aussi être traitée par la messagerie comme un message
          envoyé à soi-même.</p>
      </>)}
    </Crd>
  );
}

function DdfptModal({ r, user, auto, onSent, onClose, notify }) {
  const isAdmin=user.role==="admin";
  const signataire=r.createdBy||user.name;           // l'enseignant qui a pris le rendez-vous
  const etat=etatDdfpt(r);
  const [reg,sreg]=useState(null);                   // réglages enregistrés
  const [to,sto]=useState(""), [cc,scc]=useState(""), [nom,snom]=useState("");
  const [subject,ssub]=useState(""), [body,sbody]=useState("");
  const [busy,sbusy]=useState(false);
  useEffect(()=>{
    let vivant=true;
    const remplir=(s)=>{ if(!vivant)return; sreg(s); sto(s.ddfpt_email||""); scc(s.ddfpt_copie||""); snom(s.ddfpt_nom||"");
      const m=messageDdfpt(r,s.ddfpt_nom||"",signataire,etat==="modifie"); ssub(m.subject); sbody(m.body); };
    listSettings().then(remplir).catch(e=>{ console.warn("[DMS] réglages DDFPT",e?.message||e); remplir({}); });
    return ()=>{ vivant=false; };
  },[]); // eslint-disable-line react-hooks/exhaustive-deps -- le message est composé une fois, puis modifiable
  const copies=listeAdresses(cc);
  const modifie=reg&&(to.trim()!==(reg.ddfpt_email||"")||cc.trim()!==(reg.ddfpt_copie||"")||nom.trim()!==(reg.ddfpt_nom||""));
  const memoriser=async()=>{
    try{ await saveSettings({ddfpt_email:to,ddfpt_copie:cc,ddfpt_nom:nom},user.name);
      sreg({ddfpt_email:to.trim(),ddfpt_copie:cc.trim(),ddfpt_nom:nom.trim()}); notify("Réglages DDFPT enregistrés"); }
    catch(e){ notify("Erreur : "+(e.message||e),"error"); }
  };
  // Nouveau nom du destinataire : la formule d'appel suit.
  const changerNom=(v)=>{ snom(v); sbody(b=>b.replace(/^Bonjour[^\n]*,/,"Bonjour"+(v.trim()?" "+v.trim():"")+",")); };
  const envoyer=async()=>{
    if(!isMail(to)){notify("Adresse du DDFPT invalide"+(isAdmin?"":" — à régler par un administrateur"),"error");return;}
    const mauvaise=copies.find(a=>!isMail(a));
    if(mauvaise){notify("Adresse en copie invalide : "+mauvaise,"error");return;}
    sbusy(true);
    try{
      const res=await sendDocsByMail({ to:to.trim(), cc:copies.join(","), from:copies[0]||"", subject, body,
        docs:[{ html:ddfptHTML(r,signataire), name:"Demande_entree_Atelier_I_"+(plateKey(r.plate)||"vehicule")+"_"+r.day }] });
      await onSent(r);
      notify("Demande envoyée — destinataires confirmés par Google : "+destTxt(res,[to.trim(),...copies]));
      onClose();
    }catch(e){ console.error("[DMS] envoi DDFPT",e); notify("Envoi impossible : "+(e.message||e),"error"); }
    finally{ sbusy(false); }
  };
  const champ=(label,val)=>(
    <div style={{display:"flex",gap:10,fontSize:13,padding:"6px 0",borderBottom:"1px solid #eef2f7"}}>
      <span style={{color:C.mut,width:92,flexShrink:0}}>{label}</span><span style={{color:C.txt,overflowWrap:"anywhere"}}>{val||<i style={{color:"#b91c1c"}}>non réglé</i>}</span>
    </div>);
  return (
    <Fond>
      <h3 style={{color:C.txt,fontSize:18,fontWeight:700,marginBottom:4}}>✉️ Envoi DDFPT</h3>
      <p style={{color:C.sub,fontSize:13,marginBottom:12}}>Demande d'autorisation d'entrée à l'Atelier I — {r.clientName}, {quandRdv(r)}.</p>
      {etat==="modifie"&&<div style={{padding:"9px 12px",borderRadius:9,background:"#fff7ed",border:"1px solid #fdba74",color:"#9a3412",fontSize:13,marginBottom:12}}>
        ⚠️ Le rendez-vous a changé depuis la demande envoyée {envoiDdfptTxt(r)} (pour le {jourTxt(r.ddfptDay)}{r.ddfptTime?" à "+heureTxt(r.ddfptTime):""}) : ce message annonce la nouvelle date.</div>}
      {etat==="envoye"&&<div style={{padding:"9px 12px",borderRadius:9,background:"#f0fdf4",border:"1px solid #86efac",color:"#166534",fontSize:13,marginBottom:12}}>
        ✓ Une demande a déjà été envoyée {envoiDdfptTxt(r)}.</div>}
      {!reg?<p style={{color:C.mut,fontSize:13}}>Préparation du message…</p>:(<>
        {isAdmin?(
          <div style={{marginBottom:12,padding:12,borderRadius:10,background:"#f8fafc",border:"1px solid "+C.bdr}}>
            <ChampsDdfpt to={to} sto={sto} nom={nom} snom={changerNom} cc={cc} scc={scc}/>
            {modifie&&(
              <div style={{display:"flex",gap:10,alignItems:"center",flexWrap:"wrap",marginTop:10}}>
                <Btn sm onClick={memoriser}>💾 Enregistrer pour les prochains envois</Btn>
                <span style={{fontSize:12,color:C.mut}}>Sinon, le changement ne vaut que pour cet envoi.</span>
              </div>
            )}
            <div style={{fontSize:12,color:C.mut,marginTop:8}}>📎 Pièce jointe : demande d'entrée (PDF récapitulatif)</div>
          </div>
        ):(
          <div style={{marginBottom:12}}>
            {champ("À",to)}
            {champ("Copie",copies.join(", ")||"—")}
            {champ("Pièce jointe","📎 Demande d'entrée (PDF récapitulatif)")}
          </div>
        )}
        <div style={{marginBottom:10}}><Inp label="Objet" value={subject} onChange={ssub}/></div>
        <div style={{marginBottom:16}}><TA label="Message" value={body} onChange={sbody} rows={13}/></div>
        <div style={{display:"flex",justifyContent:"flex-end",gap:10,flexWrap:"wrap"}}>
          <Btn ghost onClick={onClose}>{auto?"Plus tard":"Annuler"}</Btn>
          <Btn onClick={envoyer} disabled={busy||!to}>{busy?"Envoi…":etat==="a_faire"?"✉️ Envoyer au DDFPT":"✉️ Renvoyer au DDFPT"}</Btn>
        </div>
      </>)}
    </Fond>
  );
}

function RdvFiche({ r, order, isStaff, actions, onClose }) {
  const st=RDV_STATUT[r.status]||RDV_STATUT.prevu;
  const ligne=(ico,label,val)=>val?(
    <div style={{display:"flex",gap:10,padding:"8px 0",borderBottom:"1px solid #eef2f7",fontSize:14,alignItems:"baseline"}}>
      <span style={{width:22,flexShrink:0}}>{ico}</span>
      <span style={{color:C.mut,width:104,flexShrink:0,fontSize:13}}>{label}</span>
      <span style={{color:C.txt,minWidth:0,overflowWrap:"anywhere",whiteSpace:"pre-wrap"}}>{val}</span>
    </div>):null;
  return (
    <Fond>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,marginBottom:8}}>
        <h3 style={{color:C.txt,fontSize:19,fontWeight:700,margin:0}}>{r.clientName}</h3>
        <span style={{fontSize:12,fontWeight:700,padding:"3px 10px",borderRadius:999,background:st.bg,color:st.col,whiteSpace:"nowrap"}}>{st.l}</span>
      </div>
      {ligne("📅","Rendez-vous",r.status==="attente"?"En liste d'attente"+(r.createdAt?" depuis le "+fD(r.createdAt):""):maj1(jourTxt(r.day,true))+(r.time?" à "+r.time.replace(":","h"):""))}
      {ligne("🚗","Véhicule",[plateFmt(r.plate),[r.brand,r.model].filter(Boolean).join(" ")].filter(Boolean).join(" · "))}
      {ligne("📝","Motif",r.reason)}
      {isStaff&&ligne("🔒","Note interne",r.note)}
      {ligne("📞","Téléphone",r.clientPhone&&<a href={"tel:"+r.clientPhone.replace(/\s/g,"")} style={{color:"#1d4ed8"}}>{r.clientPhone}</a>)}
      {ligne("✉️","Courriel",r.clientEmail)}
      {order&&ligne("🔧","Ordre",order.orderNum)}
      {ligne("👤","Pris par",r.createdBy)}
      {isStaff&&(r.status==="prevu"||r.ddfptSentAt)&&r.status!=="attente"&&ligne("✉️","DDFPT",(()=>{ const e=etatDdfpt(r);
        return e==="envoye"?<span style={{color:"#15803d"}}>Demande envoyée {envoiDdfptTxt(r)}</span>
          :e==="modifie"?<span style={{color:"#c2410c",fontWeight:600}}>À renvoyer : rendez-vous modifié depuis la demande du {fD(r.ddfptSentAt)}</span>
          :<span style={{color:C.mut}}>Pas encore prévenu</span>; })())}
      {actions.length>0&&<div style={{display:"flex",gap:8,flexWrap:"wrap",marginTop:16}}>{actions}</div>}
      <div style={{display:"flex",justifyContent:"flex-end",marginTop:14}}><Btn ghost onClick={onClose}>Fermer</Btn></div>
    </Fond>
  );
}

const RDV_STATUT = {
  prevu:   { l:"Prévu",      col:"#1d4ed8", bg:"#dbeafe" },
  arrive:  { l:"Arrivé",     col:"#15803d", bg:"#dcfce7" },
  annule:  { l:"Annulé",     col:"#64748b", bg:"#f1f5f9" },
  attente: { l:"En attente", col:"#a16207", bg:"#fef9c3" },
};
const uneLigne={overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"};
const lundiDe=(iso)=>plusJours(iso,-((jourSem(iso)+6)%7));
const dateCourte=(iso)=>{ const [,m,d]=iso.split("-").map(Number); return d+(d===1?"er":"")+" "+MOIS_FR[m-1]; };

function PlanningView({ rdvs, fermetures, orders, clients, cVehicles, reloadClients, reloadCVehicles, ops, user, nav, selOrd, accueillir, notify, prefill }) {
  const isStaff=user.role!=="eleve";
  const largeur=useLargeur();
  const cote=largeur>=1200;                          // liste d'attente à droite du planning
  const empile=largeur<760;                          // téléphone : places sous le jour
  const ref=aujourdhui();
  const fermes=new Map((fermetures||[]).map(x=>[x.day,x.reason]));
  const presents=vehiculesPresents(orders);
  const prochain=premierJourOuvert(ref,fermes);
  const lundiAuj=lundiDe(ref), NB_VUE=6;
  const [semaine,ssem]=useState(lundiAuj);            // semaine affichée en détail
  const [vue,svue]=useState(lundiAuj);                // 1re semaine de la vue d'ensemble
  const [modal,smodal]=useState(()=>prefill&&isStaff?{init:prefill}:null);
  const [fiche,sfiche]=useState(null);                // id du rendez-vous ouvert
  // Rendez-vous en cours de déplacement : glissé à la souris (drag) ou choisi
  // depuis sa fiche puis placé d'un appui (tap).
  const [sel,ssel]=useState(null);                    // { id, mode: "drag" | "tap" }
  const [survol,ssurvol]=useState(null);              // jour survolé, ou "attente"
  const [deplacement,sdeplacement]=useState(null);    // { r, day, c } : jour complet, à confirmer
  const [ddfpt,sddfpt]=useState(null);                // { r, auto } : demande d'entrée au DDFPT
  const err=(e)=>{ console.error(e); notify("Erreur : "+(e.message||e),"error"); };
  const ouvrirOr=(o)=>{ selOrd(o.id); nav("order-detail"); };
  const selR=sel?rdvs.find(x=>x.id===sel.id):null;
  const enAttente=rdvs.filter(r=>r.status==="attente").sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)));
  const joursDe=(l)=>ATELIER_JOURS.map(j=>plusJours(l,(j+6)%7));
  const charge=(d,sauf)=>chargeJour(d,{rdvs,presents,prochain,sauf});
  const allerSemaine=(l)=>{ ssem(l); svue(v=>l<v?l:l>plusJours(v,7*(NB_VUE-1))?plusJours(l,-7*(NB_VUE-1)):v); };

  const sauver=async(data)=>{
    try{
      // La base clients s'enrichit : nouveau client, véhicule rattaché (sans
      // retirer un véhicule à un autre client sur une simple prise de rendez-vous).
      let clientId=data.clientId;
      const fiche=await rememberClient({name:data.clientName,phone:data.clientPhone,email:data.clientEmail,createdBy:user.name},clients);
      if(fiche){ clientId=fiche.id; reloadClients(); }
      const prop=vehicleOwner(cVehicles,data.plate);
      if(clientId&&plateKey(data.plate)&&(!prop||prop.clientId===clientId)){
        await rememberVehicle({clientId,plate:data.plate,brand:data.brand,model:data.model},cVehicles); reloadCVehicles(); }
      const m=modal.init, att=data.status==="attente";
      // Après une réservation (ou un changement de date déjà annoncé), la demande
      // d'entrée au DDFPT est proposée aussitôt.
      let apres=null;
      if(m?.id){ const maj=await ops.editRdv(m.id,{...data,clientId});
        notify(att?(m.status==="attente"?"Liste d'attente mise à jour":data.clientName+" mis en liste d'attente"):m.status==="attente"?data.clientName+" planifié le "+jourTxt(data.day):"Rendez-vous modifié");
        if(!att&&maj&&((m.status==="attente"&&!maj.ddfptSentAt)||etatDdfpt(maj)==="modifie")) apres={r:maj,auto:true}; }
      else { const cree=await ops.addRdv({...data,clientId,createdBy:user.name});
        notify(att?data.clientName+" ajouté à la liste d'attente":"Rendez-vous réservé : "+jourTxt(data.day)+(data.time?" à "+data.time.replace(":","h"):""));
        if(!att&&cree) apres={r:cree,auto:true}; }
      if(!att&&data.day) allerSemaine(lundiDe(data.day));
      smodal(null);
      if(apres) sddfpt(apres);
    }catch(e){ err(e); }
  };
  const statut=async(r,status,msg)=>{ try{ await ops.editRdv(r.id,{status}); notify(msg); }catch(e){ err(e); } };
  // Demande envoyée : on note quand, par qui, et pour quel jour / quelle heure.
  const ddfptEnvoye=(r)=>ops.editRdv(r.id,{ddfptSentAt:new Date().toISOString(),ddfptSentBy:user.name,ddfptDay:r.day,ddfptTime:r.time||""});
  const annuler=(r)=>{ if(window.confirm("Annuler le rendez-vous de "+r.clientName+" ("+jourTxt(r.day)+") ?\nPensez à prévenir le client.")) statut(r,"annule","Rendez-vous annulé"); };
  const retablir=(r)=>{
    const c=charge(r.day,r.id);
    if(c.n>=ATELIER_MAX&&!window.confirm("⚠️ "+maj1(jourTxt(r.day))+" est complet ("+c.n+"/"+ATELIER_MAX+").\nRétablir ce rendez-vous dépassera la limite de "+ATELIER_MAX+" véhicules clients. Continuer ?"))return;
    statut(r,"prevu","Rendez-vous rétabli");
  };
  const supprimer=async(r)=>{
    const quoi=r.status==="attente"?"Retirer "+r.clientName+" de la liste d'attente ?":"Supprimer définitivement le rendez-vous de "+r.clientName+" ("+jourTxt(r.day)+") ?";
    if(!window.confirm(quoi))return;
    try{ await ops.removeRdv(r.id); smodal(null); sfiche(null); notify(r.status==="attente"?"Retiré de la liste d'attente":"Rendez-vous supprimé"); }catch(e){ err(e); }
  };
  const fermer=async(d)=>{
    const n=rdvs.filter(r=>r.day===d&&r.status==="prevu").length;
    const motif=window.prompt("Fermer l'atelier le "+jourTxt(d,true)+" ?\nMotif (vacances, examen, sortie…) :"+
      (n?"\n\n⚠️ "+n+" rendez-vous "+(n>1?"sont prévus":"est prévu")+" ce jour-là : pensez à prévenir "+(n>1?"les clients":"le client")+" ou à les remettre en liste d'attente.":""),"Vacances scolaires");
    if(motif===null)return;
    try{ await ops.fermer(d,motif,user.name); notify("Atelier fermé le "+jourTxt(d)); }catch(e){ err(e); }
  };
  const rouvrir=async(d)=>{ try{ await ops.rouvrir(d); notify("Atelier rouvert le "+jourTxt(d)); }catch(e){ err(e); } };

  // ── Déplacement (glisser-déposer ou appui) ──
  const finDeplacement=()=>{ ssel(null); ssurvol(null); };
  const deplacer=async(r,day,force)=>{
    finDeplacement();
    if(!r||(r.day===day&&r.status!=="attente")) return;
    if(fermes.has(day)){ notify("L'atelier est fermé le "+jourTxt(day)+(fermes.get(day)?" ("+fermes.get(day)+")":""),"error"); return; }
    if(day<ref){ notify("Impossible de placer un rendez-vous sur un jour passé","error"); return; }
    const c=charge(day,r.id);
    if(!force&&c.n>=ATELIER_MAX){ sdeplacement({r,day,c}); return; }
    try{ await ops.editRdv(r.id,{day,status:"prevu"}); sdeplacement(null); allerSemaine(lundiDe(day));
      notify((r.status==="attente"?r.clientName+" planifié le "+jourTxt(day):"Rendez-vous de "+r.clientName+" déplacé au "+jourTxt(day))+
        (r.ddfptSentAt?" — demande DDFPT à renvoyer":"")); }
    catch(e){ err(e); }
  };
  const versAttente=async(r)=>{
    finDeplacement(); sdeplacement(null);
    if(!r||r.status==="attente") return;
    try{ await ops.editRdv(r.id,{status:"attente",day:null}); notify(r.clientName+" mis en liste d'attente"); }catch(e){ err(e); }
  };
  const mobile=(r)=>isStaff&&(r.status==="prevu"||r.status==="attente");
  const glisser=(r)=>mobile(r)?{
    draggable:true,
    onDragStart:(e)=>{ try{ e.dataTransfer.setData("text/plain",r.id); e.dataTransfer.effectAllowed="move"; }catch{ /* navigateur ancien */ }
      // différé : modifier le DOM pendant dragstart peut interrompre le glisser
      setTimeout(()=>ssel({id:r.id,mode:"drag"}),0); },
    onDragEnd:()=>{ setTimeout(()=>{ ssel(s=>s&&s.mode==="drag"?null:s); ssurvol(null); },0); },
  }:{};
  const zone=(cible,accepte)=>sel&&accepte?{
    onDragOver:(e)=>{ e.preventDefault(); try{ e.dataTransfer.dropEffect="move"; }catch{ /* */ } if(survol!==cible) ssurvol(cible); },
    onDragLeave:(e)=>{ if(!e.currentTarget.contains(e.relatedTarget)) ssurvol(v=>v===cible?null:v); },
    onDrop:(e)=>{ e.preventDefault(); const r=selR||rdvs.find(x=>x.id===e.dataTransfer?.getData("text/plain"));
      if(cible==="attente") versAttente(r); else deplacer(r,cible); },
  }:{};
  // Jour sur lequel le rendez-vous en cours de déplacement peut être posé.
  const accepteJour=(d)=>!!selR&&!fermes.has(d)&&d>=ref&&!(selR.day===d&&selR.status!=="attente");

  // ── Fiche d'un rendez-vous : actions ──
  const rFiche=fiche?rdvs.find(x=>x.id===fiche):null;
  const actionsFiche=(r)=>{
    const o=r.orderId&&orders.find(x=>x.id===r.orderId), puis=(f)=>()=>{ sfiche(null); f(); };
    const ouvrir=o?[<Btn key="or" onClick={puis(()=>ouvrirOr(o))}>🔧 Ouvrir {o.orderNum}</Btn>]:[];
    // Un étudiant accueille le véhicule le jour du rendez-vous ; le reste est réservé au personnel.
    if(!isStaff) return r.status==="prevu"&&r.day&&r.day<=ref
      ?[<Btn key="acc" onClick={puis(()=>accueillir(r))}>🔧 Accueillir : créer l'OR</Btn>,...ouvrir]:ouvrir;
    if(r.status==="prevu") return [
      <Btn key="acc" onClick={puis(()=>accueillir(r))}>🔧 Accueillir : créer l'OR</Btn>,
      <Btn key="ddfpt" ghost onClick={puis(()=>sddfpt({r}))} style={etatDdfpt(r)==="modifie"?{color:"#c2410c",borderColor:"#fdba74"}:undefined}>
        {etatDdfpt(r)==="a_faire"?"✉️ Envoi DDFPT":"✉️ Renvoyer au DDFPT"}</Btn>,
      <Btn key="dep" ghost onClick={puis(()=>ssel({id:r.id,mode:"tap"}))}>↔ Déplacer</Btn>,
      <Btn key="mod" ghost onClick={puis(()=>smodal({init:r}))}>✏️ Modifier</Btn>,
      <Btn key="att" ghost onClick={puis(()=>versAttente(r))}>⏳ Mettre en attente</Btn>,
      <Btn key="ann" ghost onClick={puis(()=>annuler(r))} style={{color:"#b91c1c"}}>✕ Annuler le rendez-vous</Btn>];
    if(r.status==="attente") return [
      <Btn key="pla" onClick={puis(()=>ssel({id:r.id,mode:"tap"}))}>📅 Planifier</Btn>,
      <Btn key="mod" ghost onClick={puis(()=>smodal({init:r}))}>✏️ Modifier</Btn>,
      <Btn key="ret" ghost onClick={puis(()=>supprimer(r))} style={{color:"#b91c1c"}}>🗑 Retirer de la liste</Btn>];
    if(r.status==="annule") return [
      <Btn key="ret" onClick={puis(()=>retablir(r))}>↺ Rétablir</Btn>,
      <Btn key="sup" ghost onClick={puis(()=>supprimer(r))} style={{color:"#b91c1c"}}>🗑 Supprimer</Btn>];
    return ouvrir;
  };

  // ── Cartes ──
  const carteRdv=(r,depasse)=>{
    const st=RDV_STATUT[r.status]||RDV_STATUT.prevu, o=r.orderId&&orders.find(x=>x.id===r.orderId);
    const vehicule=[plateFmt(r.plate),[r.brand,r.model].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
    return (
      <div key={r.id} {...glisser(r)} role="button" tabIndex={0} title="Ouvrir le rendez-vous"
        onClick={()=>!sel&&sfiche(r.id)} onKeyDown={e=>{ if(e.key==="Enter") sfiche(r.id); }}
        style={{padding:"9px 11px",borderRadius:10,background:r.status==="arrive"?"#f0fdf4":"#fff",minWidth:0,
          borderStyle:"solid",borderWidth:"1px 1px 1px 5px",borderColor:[1,2,3].map(()=>depasse?"#fca5a5":sel?.id===r.id?C.acc:C.bdr).concat(depasse?"#dc2626":st.col).join(" "),
          boxShadow:"0 1px 3px rgba(15,23,42,.07)",cursor:mobile(r)?"grab":"pointer",opacity:sel?.id===r.id?.45:1}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:6}}>
          <span style={{fontSize:13,fontWeight:700,color:st.col}}>{r.time?r.time.replace(":","h"):"Heure à fixer"}</span>
          {r.status==="arrive"?<span style={{fontSize:11,fontWeight:700,color:"#15803d"}}>✓ Arrivé</span>
            :depasse?<span style={{fontSize:11,fontWeight:700,color:"#dc2626"}}>Hors limite</span>
            :mobile(r)&&<span title="Glisser pour déplacer" style={{color:"#94a3b8",fontSize:14,lineHeight:1}}>⠿</span>}
        </div>
        <div title={r.clientName} style={{fontSize:14,fontWeight:700,color:C.txt,marginTop:2,...uneLigne}}>{r.clientName}</div>
        {vehicule&&<div title={vehicule} style={{fontSize:12,color:C.sub,...uneLigne}}>{vehicule}</div>}
        {r.reason&&<div title={r.reason} style={{fontSize:12,color:C.mut,...uneLigne}}>{r.reason}</div>}
        {isStaff&&r.status==="prevu"&&r.day>=ref&&(()=>{ const e=etatDdfpt(r); return (
          <div title={e==="envoye"?"Demande d'entrée envoyée au DDFPT "+envoiDdfptTxt(r):e==="modifie"?"Rendez-vous modifié depuis la demande au DDFPT : à renvoyer":"Demande d'entrée pas encore envoyée au DDFPT"}
            style={{fontSize:11,fontWeight:600,marginTop:3,color:e==="envoye"?"#15803d":e==="modifie"?"#c2410c":"#94a3b8",...uneLigne}}>
            ✉️ DDFPT {e==="envoye"?"prévenu":e==="modifie"?"à renvoyer":"à prévenir"}</div>); })()}
        {o&&<div style={{fontSize:12,color:"#15803d",fontWeight:600,marginTop:3}}>🔧 {o.orderNum}</div>}
        {r.status==="prevu"&&r.day<=ref&&!sel&&(
          <Btn sm full onClick={e=>{ e.stopPropagation(); accueillir(r); }} style={{marginTop:8}}>🔧 Accueillir</Btn>)}
      </div>
    );
  };
  const carteEnAtelier=(o)=>(
    <div key={"p"+o.id} onClick={()=>!sel&&ouvrirOr(o)} title="Véhicule encore à l'atelier : son OR n'est pas terminé"
      style={{padding:"9px 11px",borderRadius:10,background:"#f8fafc",border:"1px dashed #94a3b8",cursor:"pointer",minWidth:0}}>
      <div style={{fontSize:12,fontWeight:700,color:"#475569"}}>🔧 Encore à l'atelier</div>
      <div style={{fontSize:14,fontWeight:700,color:C.txt,marginTop:2,...uneLigne}}>{o.clientName||"Client"}</div>
      <div style={{fontSize:12,color:C.sub,...uneLigne}}>{plateFmt(o.plate)} · {o.orderNum}</div>
    </div>
  );

  // ── Un jour : en-tête à gauche, ses 3 places à droite ──
  const ligneJour=(d)=>{
    const passe=d<ref, ferme=fermes.has(d), c=charge(d), niv=chargeNiv(c.n);
    const occupes=[...c.enPlace.map(o=>({o})),...c.rdv.slice().sort((a,b)=>String(a.time||"99").localeCompare(String(b.time||"99"))).map(r=>({r}))];
    const annules=rdvs.filter(r=>r.day===d&&r.status==="annule");
    const libres=Math.max(0,ATELIER_MAX-occupes.length);
    const accepte=accepteJour(d), plein=accepte&&charge(d,selR.id).n>=ATELIER_MAX, dessus=survol===d&&accepte;
    const etat=ferme?{t:"Fermé",col:"#475569"}:passe?{t:"Passé",col:C.mut}
      :c.n>ATELIER_MAX?{t:"Dépassé : "+c.n+" véhicules",col:niv.col}:c.n===ATELIER_MAX?{t:"Complet",col:niv.col}
      :{t:(ATELIER_MAX-c.n)+" place"+(ATELIER_MAX-c.n>1?"s":"")+" libre"+(ATELIER_MAX-c.n>1?"s":""),col:niv.col};
    return (
      <div key={d} data-jour={d} {...zone(d,accepte)} style={{display:"grid",gridTemplateColumns:empile?"1fr":"150px minmax(0,1fr)",gap:12,padding:12,borderRadius:12,
        background:dessus?(plein?"#fff7ed":"#eff6ff"):ferme?"#f1f5f9":C.card,border:"1px solid "+(d===ref?C.acc:C.bdr),
        boxShadow:d===ref?"0 0 0 2px #bfdbfe":"none",opacity:sel&&!accepte?.45:passe?.7:1,
        outline:accepte?(dessus?"3px solid ":"2px dashed ")+(plein?"#f97316":"#3b82f6"):"none",outlineOffset:2,transition:"background .12s, opacity .12s"}}>
        <div style={{minWidth:0}}>
          <div style={{display:"flex",alignItems:"baseline",gap:8,flexWrap:"wrap"}}>
            <span style={{fontSize:16,fontWeight:700,color:d===ref?C.acc:C.txt}}>{maj1(JOURS_FR[jourSem(d)])}</span>
            <span style={{fontSize:13,color:C.sub}}>{dateCourte(d)}</span>
          </div>
          {d===ref&&<div style={{fontSize:11,fontWeight:700,color:C.acc,textTransform:"uppercase",letterSpacing:.4}}>Aujourd'hui</div>}
          <div style={{display:"flex",alignItems:"center",gap:6,marginTop:6,flexWrap:"wrap"}}>
            {!ferme&&!passe&&<Jauge n={c.n}/>}
            <span style={{fontSize:12,fontWeight:700,color:etat.col}}>{ferme?"🚫 ":""}{etat.t}</span>
          </div>
          {ferme&&fermes.get(d)&&<div style={{fontSize:12,color:"#475569",marginTop:2}}>{fermes.get(d)}</div>}
          {isStaff&&!passe&&!sel&&(
            <button onClick={()=>ferme?rouvrir(d):fermer(d)} style={{marginTop:8,background:"none",border:"none",padding:0,cursor:"pointer",fontSize:12,color:C.mut,textDecoration:"underline",fontFamily:"inherit"}}>
              {ferme?"↺ Rouvrir l'atelier":"🚫 Fermer ce jour"}</button>
          )}
        </div>
        <div style={{minWidth:0}}>
          {accepte&&(sel.mode==="tap"
            ? <Btn full danger={plein} onClick={()=>deplacer(selR,d)} style={{marginBottom:8}}>{plein?"⚠️ Placer ici (jour complet)":"📥 Placer ici"}</Btn>
            : <div style={{fontSize:13,fontWeight:700,textAlign:"center",color:plein?"#c2410c":"#1d4ed8",marginBottom:8}}>{plein?"⚠️ Jour complet — un avertissement s'affichera":"📥 Déposer ici"}</div>)}
          {ferme
            ? <div style={{fontSize:13,color:"#475569",padding:"10px 0"}}>Atelier fermé ce jour-là{fermes.get(d)?" ("+fermes.get(d)+")":""}.</div>
            : <div style={{display:"grid",gridTemplateColumns:empile?"repeat(auto-fill,minmax(150px,1fr))":"repeat("+ATELIER_MAX+",minmax(0,1fr))",gap:8}}>
                {occupes.map((x,i)=>x.o?carteEnAtelier(x.o):carteRdv(x.r,i>=ATELIER_MAX))}
                {!passe&&Array.from({length:libres}).map((_,i)=>(
                  <button key={"libre"+i} disabled={!isStaff||!!sel} onClick={()=>smodal({init:{day:d}})}
                    style={{minHeight:72,borderRadius:10,border:"2px dashed #cbd5e1",background:"transparent",color:isStaff?"#64748b":"#94a3b8",
                      fontSize:13,fontWeight:600,cursor:isStaff&&!sel?"pointer":"default",fontFamily:"inherit"}}>
                    {isStaff?"＋ Réserver":"Place libre"}</button>))}
                {!passe&&occupes.length===0&&libres===0&&<div/>}
              </div>}
          {(annules.length>0||(isStaff&&!passe&&!ferme&&!sel&&c.n>=ATELIER_MAX))&&(
            <div style={{display:"flex",gap:10,alignItems:"center",flexWrap:"wrap",marginTop:8,fontSize:12,color:C.mut}}>
              {annules.length>0&&<span>Annulé{annules.length>1?"s":""} :{" "}
                {annules.map((r,i)=><button key={r.id} onClick={()=>sfiche(r.id)} style={{background:"none",border:"none",padding:0,cursor:"pointer",fontSize:12,color:C.mut,textDecoration:"line-through",fontFamily:"inherit"}}>{r.clientName}{i<annules.length-1?",":""}</button>)}</span>}
              {isStaff&&!passe&&!ferme&&!sel&&c.n>=ATELIER_MAX&&(
                <button onClick={()=>smodal({init:{day:d}})} style={{background:"none",border:"none",padding:0,cursor:"pointer",fontSize:12,color:"#c2410c",fontWeight:600,fontFamily:"inherit"}}>＋ Réserver malgré tout</button>)}
            </div>
          )}
        </div>
      </div>
    );
  };

  // ── Vue d'ensemble : 6 semaines en un coup d'œil ──
  // compacte (mini-calendrier, colonne de droite) ou large (au-dessus de la semaine).
  const legende=[["#dcfce7","places libres"],["#ffedd5","complet"],["#fee2e2","dépassé"],["#e2e8f0","fermé"]];
  const vueEnsemble=(compact)=>(
    <Crd style={{padding:12,marginBottom:compact?12:14}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8,flexWrap:"wrap",marginBottom:8}}>
        <span style={{fontSize:14,fontWeight:700,color:C.txt}}>Vue d'ensemble</span>
        <span style={{display:"flex",gap:8,flexWrap:"wrap",fontSize:11,color:C.mut,alignItems:"center"}}>
          {!compact&&legende.map(([b,l])=>(
            <span key={l} style={{display:"inline-flex",alignItems:"center",gap:4}}><span style={{width:10,height:10,borderRadius:3,background:b,border:"1px solid #cbd5e1"}}/>{l}</span>))}
          <Btn sm ghost onClick={()=>svue(v=>plusJours(v,-28))} style={{padding:"2px 8px"}} title="Semaines précédentes">‹</Btn>
          <Btn sm ghost onClick={()=>svue(v=>plusJours(v,28))} style={{padding:"2px 8px"}} title="Semaines suivantes">›</Btn>
        </span>
      </div>
      <div style={{display:"grid",gridTemplateColumns:(compact?"40px":"56px")+" repeat("+ATELIER_JOURS.length+",minmax(0,1fr))",gap:compact?3:4,fontSize:11}}>
        <span/>
        {ATELIER_JOURS.map(j=><span key={j} style={{textAlign:"center",fontWeight:700,color:C.mut,textTransform:"uppercase"}}>{compact?JOURS_FR[j][0]:JOURS_FR[j].slice(0,3)}</span>)}
        {Array.from({length:NB_VUE}).map((_,w)=>{ const l=plusJours(vue,7*w), choisie=l===semaine; return [
          <button key={"s"+l} onClick={()=>allerSemaine(l)} title={"Semaine du "+jourTxt(l)} style={{background:"none",border:"none",padding:0,cursor:"pointer",fontSize:11,textAlign:"left",
            color:choisie?C.acc:C.mut,fontWeight:choisie?700:500,fontFamily:"inherit"}}>{compact?l.slice(8)+"/"+l.slice(5,7):dateCourte(l).replace(/ (\S{3})\S*$/," $1.")}</button>,
          ...joursDe(l).map(d=>{
            const ferme=fermes.has(d), passe=d<ref, c=charge(d), accepte=accepteJour(d), dessus=survol===d&&accepte;
            const fond=ferme?"#e2e8f0":passe?"#f8fafc":c.n>ATELIER_MAX?"#fee2e2":c.n===ATELIER_MAX?"#ffedd5":c.n>0?"#dcfce7":"#fff";
            return (
              <button key={d} data-vue={d} {...zone(d,accepte)} title={maj1(jourTxt(d))+" — "+(ferme?"fermé"+(fermes.get(d)?" ("+fermes.get(d)+")":""):c.n+"/"+ATELIER_MAX+" véhicule"+(c.n>1?"s":"")+" client"+(c.n>1?"s":""))}
                onClick={()=>sel?.mode==="tap"&&accepte?deplacer(selR,d):allerSemaine(l)}
                style={{height:compact?28:34,borderRadius:7,cursor:"pointer",fontFamily:"inherit",padding:compact?0:"0 6px",display:"flex",alignItems:"center",
                  justifyContent:compact?"center":"space-between",background:dessus?"#dbeafe":fond,color:passe?"#94a3b8":C.txt,fontSize:12,fontWeight:d===ref?700:500,
                  border:(d===ref?"2px solid "+C.acc:choisie?"1px solid #93c5fd":"1px solid #e2e8f0"),textDecoration:ferme?"line-through":"none",
                  outline:accepte?"2px dashed #3b82f6":"none",outlineOffset:1,opacity:sel&&!accepte?.4:1}}>
                <span>{Number(d.slice(8))}</span>
                {!compact&&<span style={{fontSize:10,fontWeight:700,color:ferme?"#475569":passe?"#94a3b8":chargeNiv(c.n).col}}>{ferme?"🚫":passe?"":c.n+"/"+ATELIER_MAX}</span>}
              </button>);
          })]; })}
      </div>
      {compact&&(
        <div style={{display:"flex",gap:"4px 10px",flexWrap:"wrap",fontSize:11,color:C.mut,marginTop:8}}>
          {legende.map(([b,l])=>(<span key={l} style={{display:"inline-flex",alignItems:"center",gap:4}}><span style={{width:10,height:10,borderRadius:3,background:b,border:"1px solid #cbd5e1"}}/>{l}</span>))}
        </div>
      )}
    </Crd>
  );

  // ── Liste d'attente ──
  const accepteAttente=!!selR&&selR.status==="prevu", dessusAttente=survol==="attente"&&accepteAttente;
  const listeAttente=(
    <div {...zone("attente",accepteAttente)} style={{background:dessusAttente?"#fef3c7":"#fffbeb",border:"1px solid #fcd34d",borderRadius:12,padding:12,
      outline:accepteAttente?(dessusAttente?"3px solid ":"2px dashed ")+"#f59e0b":"none",outlineOffset:2,opacity:sel&&!accepteAttente&&selR?.status!=="attente"?.45:1}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8}}>
        <h3 style={{color:"#92400e",fontSize:15,fontWeight:700,margin:0}}>⏳ Liste d'attente <span style={{fontSize:12,fontWeight:700,padding:"1px 8px",borderRadius:999,background:"#fde68a",color:"#92400e",marginLeft:4}}>{enAttente.length}</span></h3>
        {isStaff&&!sel&&<Btn sm ghost onClick={()=>smodal({init:null,attente:true})}>＋ Ajouter</Btn>}
      </div>
      {accepteAttente&&(sel.mode==="tap"
        ? <div style={{marginTop:10}}><Btn sm full onClick={()=>versAttente(selR)}>⏳ Mettre en attente ici</Btn></div>
        : <div style={{fontSize:12,fontWeight:700,textAlign:"center",color:"#b45309",marginTop:10}}>📥 Déposer ici pour mettre en attente</div>)}
      <div style={{display:cote?"flex":"grid",flexDirection:"column",gridTemplateColumns:"repeat(auto-fill,minmax(210px,1fr))",gap:8,marginTop:10}}>
        {enAttente.map(r=>(
          <div key={r.id} {...glisser(r)} role="button" tabIndex={0} onClick={()=>!sel&&sfiche(r.id)} onKeyDown={e=>{ if(e.key==="Enter") sfiche(r.id); }}
            style={{padding:"8px 10px",borderRadius:9,background:"#fff",border:"1px solid "+(sel?.id===r.id?C.acc:"#fde68a"),
              opacity:sel?.id===r.id?.45:1,cursor:mobile(r)?"grab":"pointer",minWidth:0}}>
            <div style={{display:"flex",justifyContent:"space-between",gap:6}}>
              <span style={{fontSize:14,fontWeight:700,color:C.txt,...uneLigne}}>{r.clientName}</span>
              {mobile(r)&&<span title="Glisser sur un jour" style={{color:"#94a3b8",fontSize:14,lineHeight:1}}>⠿</span>}
            </div>
            {(r.plate||r.model)&&<div style={{fontSize:12,color:C.sub,...uneLigne}}>{[plateFmt(r.plate),[r.brand,r.model].filter(Boolean).join(" ")].filter(Boolean).join(" · ")}</div>}
            {r.reason&&<div style={{fontSize:12,color:C.mut,...uneLigne}}>{r.reason}</div>}
            {isStaff&&r.note&&<div title={r.note} style={{fontSize:11,color:"#a16207",...uneLigne}}>🔒 {r.note}</div>}
          </div>
        ))}
        {enAttente.length===0&&<div style={{fontSize:12,color:"#a16207"}}>Aucun client en attente.{isStaff?" Glissez un rendez-vous ici pour le reporter sans date.":""}</div>}
      </div>
    </div>
  );

  const libresPour=(r,day)=>joursAtelier(ref,12*ATELIER_JOURS.length).filter(d=>d!==day&&!fermes.has(d)&&charge(d,r.id).n<ATELIER_MAX).slice(0,4);
  const finSemaine=plusJours(semaine,(ATELIER_JOURS[ATELIER_JOURS.length-1]+6)%7);
  return (
    <div style={{maxWidth:1400,margin:"0 auto"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12,flexWrap:"wrap",gap:12}}>
        <div>
          <h2 style={{color:C.txt,fontSize:20,fontWeight:700,margin:0}}>📅 Planning des rendez-vous</h2>
          <div style={{fontSize:12,color:C.mut,marginTop:2}}>{maj1(ATELIER_JOURS_TXT("et"))} · {ATELIER_MAX} véhicules clients au maximum par jour</div>
        </div>
        {isStaff&&<div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
          <Btn ghost onClick={()=>smodal({init:null,attente:true})}>⏳ Mettre en attente</Btn>
          <Btn onClick={()=>smodal({init:null})}>＋ Nouveau rendez-vous</Btn>
        </div>}
      </div>
      <div style={{marginBottom:14}}><RappelPresents presents={presents} ouvrir={ouvrirOr} compact/></div>
      {sel?.mode==="tap"&&selR&&(
        <div style={{position:"sticky",top:64,zIndex:20,display:"flex",gap:10,alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",
          padding:"10px 14px",borderRadius:10,background:"#1d4ed8",color:"#fff",marginBottom:12,boxShadow:"0 6px 18px rgba(29,78,216,.25)"}}>
          <span style={{fontSize:13}}>↔ <b>{selR.clientName}</b>{selR.plate?" ("+plateFmt(selR.plate)+")":""} : touchez « 📥 Placer ici » sur le jour voulu (ou un jour de la vue d'ensemble){selR.status==="prevu"?", ou la liste d'attente":""}.</span>
          <Btn sm ghost onClick={finDeplacement} style={{background:"#fff",color:"#1d4ed8"}}>Annuler</Btn>
        </div>
      )}
      <div style={cote?{display:"grid",gridTemplateColumns:"minmax(0,1fr) 280px",gap:16,alignItems:"start"}:{display:"flex",flexDirection:"column",gap:14}}>
        {!cote&&listeAttente}
        <div style={{minWidth:0}}>
          {!cote&&vueEnsemble(false)}
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8,flexWrap:"wrap",marginBottom:10}}>
            <h3 style={{color:C.txt,fontSize:16,fontWeight:700,margin:0}}>Semaine du {dateCourte(semaine)} au {dateCourte(finSemaine)}</h3>
            <div style={{display:"flex",gap:6}}>
              <Btn sm ghost onClick={()=>allerSemaine(plusJours(semaine,-7))}>‹ Précédente</Btn>
              {semaine!==lundiAuj&&<Btn sm ghost onClick={()=>allerSemaine(lundiAuj)}>Cette semaine</Btn>}
              <Btn sm ghost onClick={()=>allerSemaine(plusJours(semaine,7))}>Suivante ›</Btn>
            </div>
          </div>
          <div style={{display:"flex",flexDirection:"column",gap:10}}>
            {joursDe(semaine).map(ligneJour)}
          </div>
          {isStaff&&<p style={{fontSize:12,color:C.mut,margin:"12px 2px 0"}}>
            Astuce : glissez un rendez-vous sur un autre jour (ou sur la vue d'ensemble) pour le déplacer. Sur tablette, ouvrez-le puis « ↔ Déplacer ».</p>}
        </div>
        {cote&&<div style={{position:"sticky",top:72}}>{vueEnsemble(true)}{listeAttente}</div>}
      </div>
      {modal&&<RdvModal init={modal.init} attente={modal.attente} clients={clients} cVehicles={cVehicles} rdvs={rdvs} presents={presents} fermes={fermes} prochain={prochain}
        onSave={sauver} onDelete={modal.init?.id?()=>supprimer(modal.init):null} onClose={()=>smodal(null)}/>}
      {ddfpt&&isStaff&&<DdfptModal r={rdvs.find(x=>x.id===ddfpt.r.id)||ddfpt.r} user={user} auto={ddfpt.auto} onSent={ddfptEnvoye} onClose={()=>sddfpt(null)} notify={notify}/>}
      {rFiche&&<RdvFiche r={rFiche} order={rFiche.orderId&&orders.find(x=>x.id===rFiche.orderId)} isStaff={isStaff} actions={actionsFiche(rFiche)} onClose={()=>sfiche(null)}/>}
      {deplacement&&(
        <Fond>
          <h3 style={{color:C.txt,fontSize:18,fontWeight:700,marginBottom:6}}>↔ {deplacement.r.status==="attente"?"Planifier":"Déplacer le rendez-vous de"} {deplacement.r.clientName}</h3>
          <p style={{color:C.sub,fontSize:13,marginBottom:14}}>
            {deplacement.r.status==="attente"?"Liste d'attente":maj1(jourTxt(deplacement.r.day))} → <b>{maj1(jourTxt(deplacement.day))}</b>
          </p>
          <AlerteComplet day={deplacement.day} c={deplacement.c} quoi={deplacement.r.status==="attente"?"planifier ce client":"déplacer ce rendez-vous"}>
            <JoursLibres jours={libresPour(deplacement.r,deplacement.day)} charge={d=>charge(d,deplacement.r.id)} onJour={d=>deplacer(deplacement.r,d)}/>
          </AlerteComplet>
          <div style={{display:"flex",gap:8,justifyContent:"flex-end",flexWrap:"wrap"}}>
            <Btn ghost onClick={()=>sdeplacement(null)}>Annuler</Btn>
            {deplacement.r.status!=="attente"&&<Btn ghost onClick={()=>versAttente(deplacement.r)}>⏳ Mettre en liste d'attente</Btn>}
            <Btn danger onClick={()=>deplacer(deplacement.r,deplacement.day,true)}>{deplacement.r.status==="attente"?"Planifier":"Déplacer"} quand même ({deplacement.c.n+1}e véhicule)</Btn>
          </div>
        </Fond>
      )}
    </div>
  );
}

// ── Tour photo : schéma, capture, envoi ─────────────────────────────────────

// Véhicule vu de dessus : un repère par vue, à toucher pour photographier.
// etat : { [zone]: "ok" | "dommage" | "attente" }
function SchemaVehicule({ etat, onPick, disabled }) {
  const style = (e) => e === "dommage" ? { f:"#f97316", s:"#c2410c", t:"#fff", c:"!" }
                     : e === "ok"      ? { f:"#16a34a", s:"#15803d", t:"#fff", c:"✓" }
                     : e === "attente" ? { f:"#dbeafe", s:"#2563eb", t:"#2563eb", c:"…" }
                     :                   { f:"#ffffff", s:"#2563eb", t:"#2563eb", c:null };
  return (
    <svg viewBox="0 0 300 380" role="img" aria-label="Schéma du véhicule vu de dessus"
      style={{ width:"100%", maxWidth:300, display:"block", margin:"0 auto", touchAction:"manipulation" }}>
      <rect x="102" y="64" width="96" height="252" rx="36" fill="#e2e8f0" stroke="#94a3b8" strokeWidth="2"/>
      <path d="M116 128 Q150 108 184 128 L178 156 Q150 146 122 156 Z" fill="#bfdbfe" stroke="#94a3b8" strokeWidth="1.5"/>
      <rect x="122" y="160" width="56" height="84" rx="8" fill="#f8fafc" stroke="#cbd5e1" strokeWidth="1.5"/>
      <path d="M124 250 Q150 258 176 250 L182 274 Q150 286 118 274 Z" fill="#bfdbfe" stroke="#94a3b8" strokeWidth="1.5"/>
      {[[94,92],[198,92],[94,252],[198,252]].map(([x,y],i) => <rect key={i} x={x} y={y} width="8" height="38" rx="3" fill="#475569"/>)}
      <rect x="92" y="136" width="10" height="7" rx="2" fill="#94a3b8"/><rect x="198" y="136" width="10" height="7" rx="2" fill="#94a3b8"/>
      <rect x="112" y="68" width="18" height="6" rx="3" fill="#fde68a"/><rect x="170" y="68" width="18" height="6" rx="3" fill="#fde68a"/>
      <rect x="112" y="306" width="18" height="6" rx="3" fill="#fca5a5"/><rect x="170" y="306" width="18" height="6" rx="3" fill="#fca5a5"/>
      <text x="150" y="98" textAnchor="middle" fontSize="11" fontWeight="700" fill="#64748b">AVANT</text>
      <text x="150" y="300" textAnchor="middle" fontSize="11" fontWeight="700" fill="#64748b">ARRIÈRE</text>
      {VUES.map(v => {
        const e = etat[v.id], k = style(e);
        return (
          <g key={v.id} onClick={() => { if (!disabled) onPick(v.id); }}
            style={{ cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? .45 : 1 }}>
            <title>{v.lbl}</title>
            <circle cx={v.x} cy={v.y} r="23" fill={k.f} stroke={k.s} strokeWidth="2.5" strokeDasharray={e ? undefined : "5 4"}/>
            <text x={v.x} y={v.y + 6} textAnchor="middle" fontSize="17" fontWeight="700" fill={k.t}>{k.c || v.n}</text>
          </g>
        );
      })}
    </svg>
  );
}

// Capture guidée. `photos` : [{ key, zone, label, damage, note, full, thumb, takenAt }]
// `onChange` reçoit une fonction (ancienne liste → nouvelle), comme un setState.
// `deja` : zones déjà photographiées et déposées (affichées comme faites).
function TourPhoto({ photos, onChange, plate, deja }) {
  const input = useRef(null), cible = useRef(null);
  const [attente, setAttente] = useState("");
  const pret = !!plateKey(plate);
  const pick = (zone) => { if (!pret || attente) return; cible.current = zone; if (input.current) input.current.click(); };
  const onFile = async (e) => {
    const file = e.target.files && e.target.files[0]; e.target.value = "";
    const zone = cible.current; if (!file || !zone) return;
    const v = vueDe(zone), label = v ? v.lbl : "Dommage / détail", d = new Date();
    setAttente(zone);
    try {
      const img = await preparerPhoto(file, photoLegende(plate, label, d));
      const ph = { key: gid(), zone, label, damage: zone === "dommage", note: "", takenAt: d.toISOString(), ...img };
      // une vue du tour remplace la précédente ; les dommages s'additionnent
      onChange(prev => zone === "dommage" ? [...prev, ph] : [...prev.filter(p => p.zone !== zone), ph]);
    } catch (err) { alert("Photo inutilisable : " + (err.message || err)); }
    finally { setAttente(""); }
  };
  const maj = (key, patch) => onChange(prev => prev.map(p => p.key === key ? { ...p, ...patch } : p));
  const etat = {};
  (deja || []).forEach(z => { etat[z] = "ok"; });
  photos.forEach(p => { if (p.zone !== "dommage") etat[p.zone] = p.damage ? "dommage" : "ok"; });
  if (attente && attente !== "dommage") etat[attente] = "attente";
  const nExt = VUES.filter(v => etat[v.id] && etat[v.id] !== "attente").length;
  const tuile = { display:"flex", alignItems:"center", gap:10, textAlign:"left", padding:"10px 12px", borderRadius:10,
    cursor: pret ? "pointer" : "not-allowed", fontFamily:"inherit", color:C.txt, opacity: pret ? 1 : .5, width:"100%" };
  return (
    <div>
      <input ref={input} type="file" accept="image/*" capture="environment" onChange={onFile} style={{ display:"none" }}/>
      {!pret && (
        <p style={{ background:"#fef9c3", border:"1px solid #fde047", borderRadius:8, padding:"8px 12px", fontSize:12, color:"#854d0e", margin:"0 0 10px" }}>
          Saisissez d'abord l'<b>immatriculation</b> : elle est incrustée, avec la date et l'heure, dans chaque photo.
        </p>
      )}
      <div style={{ display:"flex", gap:16, flexWrap:"wrap", alignItems:"flex-start" }}>
        <div style={{ flex:"1 1 240px", maxWidth:320, margin:"0 auto" }}>
          <SchemaVehicule etat={etat} onPick={pick} disabled={!pret}/>
          <div style={{ textAlign:"center", fontSize:12, color: nExt === 8 ? "#15803d" : C.sub, fontWeight:600, marginTop:4 }}>
            {nExt === 8 ? "✅ Tour complet — 8 vues sur 8" : nExt + " vue" + (nExt > 1 ? "s" : "") + " sur 8 · touchez un repère pour photographier"}
          </div>
        </div>
        <div style={{ flex:"1 1 220px", display:"flex", flexDirection:"column", gap:8 }}>
          {VUES_PLUS.map(v => {
            const e = etat[v.id], fait = e === "ok" || e === "dommage";
            return (
              <button key={v.id} type="button" onClick={() => pick(v.id)}
                style={{ ...tuile, background: fait ? "#dcfce7" : "#f8fafc", border:"1px solid " + (fait ? "#16a34a" : C.bdr) }}>
                <span style={{ fontSize:22 }}>{e === "attente" ? "⏳" : fait ? "✅" : v.ico}</span>
                <span><b style={{ fontSize:13 }}>{v.lbl}</b><span style={{ display:"block", fontSize:11, color:C.mut }}>{v.hint}</span></span>
              </button>
            );
          })}
          <button type="button" onClick={() => pick("dommage")}
            style={{ ...tuile, background:"#fff7ed", border:"1px dashed #f97316" }}>
            <span style={{ fontSize:22 }}>{attente === "dommage" ? "⏳" : "📷"}</span>
            <span><b style={{ fontSize:13, color:"#c2410c" }}>+ Dommage / détail</b>
              <span style={{ display:"block", fontSize:11, color:C.mut }}>rayure, choc, jante… autant que nécessaire</span></span>
          </button>
        </div>
      </div>
      {photos.length > 0 && (
        <div style={{ display:"flex", flexDirection:"column", gap:8, marginTop:12 }}>
          {triPhotos(photos).map(p => (
            <div key={p.key} style={{ display:"flex", gap:10, alignItems:"flex-start", padding:8, borderRadius:10,
              border:"1px solid " + (p.damage ? "#fdba74" : C.bdr), background: p.damage ? "#fff7ed" : "#f8fafc" }}>
              <img src={p.thumb} alt={p.label} onClick={() => { if (p.zone !== "dommage") pick(p.zone); }}
                title={p.zone !== "dommage" ? "Toucher pour reprendre cette vue" : ""}
                style={{ width:96, height:72, objectFit:"cover", borderRadius:6, flexShrink:0, cursor: p.zone !== "dommage" ? "pointer" : "default" }}/>
              <div style={{ flex:1, minWidth:0 }}>
                <div style={{ display:"flex", justifyContent:"space-between", gap:8, alignItems:"baseline" }}>
                  <b style={{ fontSize:13, color:C.txt }}>{p.label}</b>
                  <span style={{ fontSize:11, color:C.mut, whiteSpace:"nowrap" }}>{hm(p.takenAt)}</span>
                </div>
                <label style={{ display:"flex", alignItems:"center", gap:6, fontSize:12, margin:"4px 0", cursor:"pointer", color: p.damage ? "#c2410c" : C.sub }}>
                  <input type="checkbox" checked={!!p.damage} onChange={e => maj(p.key, { damage: e.target.checked })}/>
                  ⚠ Dommage visible sur cette photo
                </label>
                {p.damage && (
                  <input value={p.note} onChange={e => maj(p.key, { note: e.target.value })} placeholder="Ex. rayure 10 cm, aile avant droite"
                    style={{ width:"100%", background:"#fff", border:"1px solid #fdba74", borderRadius:6, padding:"6px 8px", color:C.txt, fontSize:12, outline:"none", fontFamily:"inherit" }}/>
                )}
              </div>
              <button type="button" onClick={() => onChange(prev => prev.filter(x => x.key !== p.key))} title="Retirer cette photo"
                style={{ background:"none", border:"none", color:C.mut, cursor:"pointer", fontSize:18, padding:0, lineHeight:1 }}>×</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Fenêtre d'envoi : progression, puis choix en cas d'échec partiel.
function EnvoiPhotos({ envoi, echec }) {
  if (!envoi && !echec) return null;
  const pct = envoi && envoi.total ? Math.round(envoi.n / envoi.total * 100) : 0;
  return (
    <div style={{ position:"fixed", inset:0, background:"rgba(0,0,0,.78)", zIndex:70, display:"flex", alignItems:"center", justifyContent:"center", padding:16 }}>
      <div style={{ background:C.card, borderRadius:16, padding:24, width:"100%", maxWidth:420, border:"1px solid " + C.bdr }}>
        {echec ? (
          <div>
            <h3 style={{ color:"#b91c1c", fontSize:17, fontWeight:700, marginBottom:8 }}>⚠️ {echec.n} photo{echec.n > 1 ? "s" : ""} non envoyée{echec.n > 1 ? "s" : ""}</h3>
            <p style={{ color:C.sub, fontSize:13, marginBottom:16 }}>{echec.msg}</p>
            <div style={{ display:"flex", justifyContent:"flex-end", gap:10, flexWrap:"wrap" }}>
              <Btn ghost onClick={() => echec.res(false)}>Continuer sans elles</Btn>
              <Btn onClick={() => echec.res(true)}>↻ Réessayer</Btn>
            </div>
          </div>
        ) : (
          <div>
            <h3 style={{ color:C.txt, fontSize:17, fontWeight:700, marginBottom:6 }}>📤 Envoi des photos sur le Drive</h3>
            <p style={{ color:C.sub, fontSize:13, marginBottom:14 }}>{envoi.n} sur {envoi.total} — ne fermez pas l'application.</p>
            <div style={{ background:"#e2e8f0", borderRadius:999, height:10, overflow:"hidden" }}>
              <div style={{ width:pct + "%", background:"#16a34a", height:"100%", borderRadius:999, transition:"width .3s" }}/>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// Envoi avec reprise : tant qu'il reste des échecs, l'utilisateur choisit de
// réessayer ou de poursuivre. Renvoie les photos effectivement enregistrées.
async function envoyerAvecReprise(order, liste, auteur, setEnvoi, setEchec, aLaReception) {
  let reste = liste, faites = [];
  while (reste.length) {
    const r = await envoyerPhotos(order, reste, auteur, (n, total) => setEnvoi({ n, total }), aLaReception);
    faites = faites.concat(r.faites);
    setEnvoi(null);
    if (!r.echecs.length) break;
    const encore = await new Promise(res => setEchec({ n: r.echecs.length, msg: r.echecs[0].error, res }));
    setEchec(null);
    if (!encore) break;
    reste = r.echecs.map(x => x.ph);
  }
  return faites;
}

// Onglet « État d'entrée » d'un ordre : galerie des photos déposées + ajout.
function PhotosOrdre({ o, photos, recharger, user, notify }) {
  const [nouvelles, setNouvelles] = useState([]);
  const [envoi, setEnvoi] = useState(null), [echec, setEchec] = useState(null);
  const [vue, setVue] = useState(null);
  const isStaff = user.role !== "eleve";
  if (photos === null) return <Crd><p style={{ color:C.mut, fontSize:13, margin:0 }}>Chargement des photos…</p></Crd>;
  const tri = triPhotos(photos), dommages = tri.filter(p => p.damage);
  const dossier = (tri.find(p => p.folderUrl) || {}).folderUrl;
  const envoyer = async () => {
    // une vue déjà déposée n'est jamais écrasée : la reprise s'ajoute à côté
    const liste = nouvelles.map(ph => ({ ...ph, bis: ph.zone !== "dommage" && photos.some(x => x.zone === ph.zone) }));
    const faites = await envoyerAvecReprise(o, liste, user.name, setEnvoi, setEchec);
    if (faites.length) { notify(faites.length + " photo" + (faites.length > 1 ? "s" : "") + " ajoutée" + (faites.length > 1 ? "s" : "") + " à l'état d'entrée"); setNouvelles([]); }
    recharger();
  };
  const majNote = async (p, patch) => {
    try { await updateOrderPhoto(p.id, patch); recharger(); }
    catch (e) { console.error(e); notify("Erreur : " + (e.message || e), "error"); }
  };
  const retirer = async (p) => {
    if (!window.confirm("Retirer « " + p.label + " » de l'ordre ?\nL'original reste conservé sur le Drive.")) return;
    try { await deleteOrderPhoto(p.id); recharger(); notify("Photo retirée de l'ordre"); }
    catch (e) { console.error(e); notify("Erreur : " + (e.message || e), "error"); }
  };
  return (
    <div style={{ display:"flex", flexDirection:"column", gap:12 }}>
      <Crd>
        <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", gap:10, flexWrap:"wrap" }}>
          <div>
            <h3 style={{ color:"#2563eb", fontSize:15, fontWeight:700, margin:0 }}>📸 État du véhicule à l'entrée</h3>
            <div style={{ color:C.sub, fontSize:12, marginTop:4 }}>
              {tri.length === 0 ? "Aucune photo pour cet ordre."
                : tri.length + " photo" + (tri.length > 1 ? "s" : "") + " · " +
                  (dommages.length ? dommages.length + " dommage" + (dommages.length > 1 ? "s" : "") + " signalé" + (dommages.length > 1 ? "s" : "") : "aucun dommage signalé")}
            </div>
          </div>
          {dossier && <a href={dossier} target="_blank" rel="noreferrer"
            style={{ fontSize:13, fontWeight:600, color:"#059669", border:"1px solid #16a34a", borderRadius:8, padding:"7px 12px", textDecoration:"none" }}>📁 Dossier Drive</a>}
        </div>
        {tri.length > 0 && (
          <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))", gap:10, marginTop:12 }}>
            {tri.map(p => (
              <div key={p.id} style={{ borderRadius:10, overflow:"hidden", border:(p.damage ? "2px solid #f97316" : "1px solid " + C.bdr), background:"#f8fafc" }}>
                <img src={p.thumb} alt={p.label} onClick={() => setVue(p)} style={{ width:"100%", aspectRatio:"4 / 3", objectFit:"cover", display:"block", cursor:"zoom-in" }}/>
                <div style={{ padding:"6px 8px" }}>
                  <div style={{ fontSize:12, fontWeight:600, color:C.txt }}>{p.label}</div>
                  <div style={{ fontSize:11, color:C.mut }}>{fD(p.takenAt)} {hm(p.takenAt)}{p.createdBy ? " · " + p.createdBy : ""}</div>
                  {p.damage && <div style={{ fontSize:11, color:"#c2410c", fontWeight:600, marginTop:2 }}>⚠ {p.note || "Dommage signalé"}</div>}
                </div>
              </div>
            ))}
          </div>
        )}
      </Crd>
      <Crd>
        <h4 style={{ margin:"0 0 4px", fontSize:14, fontWeight:700, color:C.txt }}>➕ Ajouter des photos</h4>
        <p style={{ color:C.mut, fontSize:12, margin:"0 0 10px" }}>Une vue déjà déposée n'est jamais remplacée : la nouvelle prise s'ajoute à côté, avec son heure.</p>
        <TourPhoto photos={nouvelles} onChange={setNouvelles} plate={o.plate} deja={photos.filter(p => p.zone !== "dommage").map(p => p.zone)}/>
        {nouvelles.length > 0 && (
          <div style={{ display:"flex", justifyContent:"flex-end", marginTop:12 }}>
            <Btn onClick={envoyer}>📤 Envoyer {nouvelles.length} photo{nouvelles.length > 1 ? "s" : ""}</Btn>
          </div>
        )}
      </Crd>
      {vue && (
        <div onClick={() => setVue(null)} style={{ position:"fixed", inset:0, background:"rgba(0,0,0,.88)", zIndex:65, display:"flex", alignItems:"center", justifyContent:"center", padding:12 }}>
          <div onClick={e => e.stopPropagation()} style={{ background:C.card, borderRadius:14, overflow:"hidden", width:"100%", maxWidth:560, maxHeight:"94vh", overflowY:"auto" }}>
            <img src={vue.thumb} alt={vue.label} style={{ width:"100%", display:"block" }}/>
            <div style={{ padding:14 }}>
              <div style={{ display:"flex", justifyContent:"space-between", gap:10, flexWrap:"wrap", alignItems:"baseline" }}>
                <b style={{ fontSize:15, color:C.txt }}>{vue.label}</b>
                <span style={{ fontSize:12, color:C.mut }}>{fD(vue.takenAt)} à {hm(vue.takenAt)}{vue.createdBy ? " · " + vue.createdBy : ""}</span>
              </div>
              {isStaff ? (
                <div style={{ marginTop:10 }}>
                  <label style={{ display:"flex", alignItems:"center", gap:6, fontSize:13, color: vue.damage ? "#c2410c" : C.sub, cursor:"pointer" }}>
                    <input type="checkbox" checked={!!vue.damage} onChange={e => { const d = e.target.checked; setVue({ ...vue, damage: d }); majNote(vue, { damage: d }); }}/>
                    ⚠ Dommage visible sur cette photo
                  </label>
                  <input defaultValue={vue.note} placeholder="Remarque (ex. rayure 10 cm, aile avant droite)"
                    onBlur={e => { if (e.target.value !== vue.note) { setVue({ ...vue, note: e.target.value }); majNote(vue, { note: e.target.value }); } }}
                    style={{ width:"100%", marginTop:8, background:"#f1f5f9", border:"1px solid " + C.bdr, borderRadius:6, padding:"8px 10px", color:C.txt, fontSize:13, outline:"none", fontFamily:"inherit" }}/>
                </div>
              ) : (vue.damage && <div style={{ fontSize:13, color:"#c2410c", fontWeight:600, marginTop:8 }}>⚠ {vue.note || "Dommage signalé"}</div>)}
              <div style={{ display:"flex", justifyContent:"space-between", gap:10, flexWrap:"wrap", marginTop:14 }}>
                {isStaff ? <Btn sm ghost danger onClick={() => { const p = vue; setVue(null); retirer(p); }}>🗑 Retirer de l'ordre</Btn> : <span/>}
                <div style={{ display:"flex", gap:8 }}>
                  {vue.driveUrl && <a href={vue.driveUrl} target="_blank" rel="noreferrer"
                    style={{ fontSize:13, fontWeight:600, color:"#2563eb", border:"1px solid #3b82f6", borderRadius:8, padding:"6px 12px", textDecoration:"none" }}>Original (Drive) ↗</a>}
                  <Btn sm onClick={() => setVue(null)}>Fermer</Btn>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
      <EnvoiPhotos envoi={envoi} echec={echec}/>
    </div>
  );
}

// ── Envoi des documents au client par courriel (enseignants / administrateurs) ──
// `mailables` : [{ key, label, name, html:()=>string, preselect }]
function MailModal({ mailables, defaultTo, clientName, user, onClose, notify }) {
  const [to,sto]=useState(defaultTo||"");
  const [sel,ssel]=useState(()=>mailables.reduce((a,m)=>({...a,[m.key]:m.preselect!==false}),{}));
  const [busy,sbusy]=useState(false);
  const chosen=mailables.filter(m=>sel[m.key]);
  const compose=(list)=>
    "Bonjour"+(clientName?" "+clientName:"")+",\n\n"+
    "Veuillez trouver ci-joint "+(list.length>1?"les documents suivants":"le document suivant")+" concernant votre véhicule :\n"+
    list.map(m=>"– "+m.label).join("\n")+
    "\n\nNous restons à votre disposition.\n\nCordialement,\n"+user.name+
    "\nLycée Gallieni – Atelier BTS Maintenance des Véhicules";
  const [subject,ssub]=useState("Lycée Gallieni – Atelier BTS MV");
  const [body,sbody]=useState(()=>compose(mailables.filter(m=>m.preselect!==false)));
  const send=async()=>{
    if(!isMail(to)){notify("Adresse électronique invalide","error");return;}
    if(chosen.length===0){notify("Choisissez au moins un document à joindre","error");return;}
    sbusy(true);
    try{
      await sendDocsByMail({ to:to.trim(), subject, body,
        docs:await Promise.all(chosen.map(async m=>({ html:await m.html(), name:m.name }))) });
      notify("Courriel envoyé à "+to.trim()+" ("+chosen.length+" pièce"+(chosen.length>1?"s":"")+" jointe"+(chosen.length>1?"s":"")+")");
      onClose();
    }catch(e){ console.error("[DMS] envoi courriel",e); notify("Envoi impossible : "+(e.message||e),"error"); }
    finally{ sbusy(false); }
  };
  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,.75)",zIndex:60,display:"flex",alignItems:"center",justifyContent:"center",padding:16,overflowY:"auto"}}>
      <div style={{background:C.card,borderRadius:16,padding:24,width:"100%",maxWidth:560,border:"1px solid "+C.bdr,maxHeight:"92vh",overflowY:"auto"}}>
        <h3 style={{color:C.txt,fontSize:18,fontWeight:700,marginBottom:4}}>✉️ Envoyer au client</h3>
        <p style={{color:C.sub,fontSize:13,marginBottom:16}}>Les documents cochés sont convertis en PDF et joints au courriel.</p>
        <div style={{marginBottom:14}}>
          <Inp label="Destinataire *" value={to} onChange={sto} placeholder="client@exemple.fr" type="email"/>
          {to&&!isMail(to)&&<div style={{color:"#b91c1c",fontSize:12,marginTop:4}}>Adresse électronique incomplète.</div>}
        </div>
        <label style={{fontSize:12,color:C.sub,fontWeight:500,display:"block",marginBottom:8}}>Documents à joindre</label>
        <div style={{display:"flex",flexDirection:"column",gap:6,marginBottom:14}}>
          {mailables.map(m=>(
            <label key={m.key} style={{display:"flex",alignItems:"center",gap:10,padding:"9px 11px",borderRadius:8,cursor:"pointer",
              background:sel[m.key]?"#dbeafe":"#f1f5f9",border:"1px solid "+(sel[m.key]?"#3b82f6":C.bdr)}}>
              <input type="checkbox" checked={!!sel[m.key]} onChange={e=>ssel(p=>({...p,[m.key]:e.target.checked}))}/>
              <span style={{fontSize:13,color:C.txt}}>{m.label}</span>
            </label>
          ))}
        </div>
        <div style={{marginBottom:12}}><Inp label="Objet" value={subject} onChange={ssub}/></div>
        <div style={{marginBottom:8}}><TA label="Message" value={body} onChange={sbody} rows={9}/></div>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,flexWrap:"wrap",marginBottom:18}}>
          <Btn sm ghost onClick={()=>sbody(compose(chosen))}>↻ Régénérer le message</Btn>
          <span style={{fontSize:12,color:C.mut}}>{chosen.length} pièce{chosen.length>1?"s":""} jointe{chosen.length>1?"s":""}</span>
        </div>
        <div style={{display:"flex",justifyContent:"flex-end",gap:10}}>
          <Btn ghost onClick={onClose}>Annuler</Btn>
          <Btn onClick={send} disabled={busy||!isMail(to)||chosen.length===0}>{busy?"Envoi…":"✉️ Envoyer"}</Btn>
        </div>
      </div>
    </div>
  );
}

function OrderDetail({ orderId, orders, documents, editOrder, removeOrder, isAdmin, user, nav, notify, students, photosPret }) {
  const [mail,smail]=useState(false);
  // Photos d'état d'entrée de cet ordre (null = en cours de chargement).
  const [photosDe,setPhotosDe]=useState({ id:null, liste:[] });
  const rechargerPhotos=useCallback(()=>{
    if(photosPret!==true) return;
    listOrderPhotos(orderId)
      .then(liste=>setPhotosDe({ id:orderId, liste }))
      .catch(e=>{ console.error("[DMS] photos",e); setPhotosDe({ id:orderId, liste:[] }); });
  },[orderId,photosPret]);
  useEffect(()=>{ rechargerPhotos(); },[rechargerPhotos]);
  const photos=photosPret!==true?[]:(photosDe.id===orderId?photosDe.liste:null);
  const [tab,st]=useState("tasks"); const [showExit,sse]=useState(false); const [newTask,snt]=useState("");
  const o=orders.find(x=>x.id===orderId);
  const [obs,setObs]=useState(o?o.observations||"":""); const [adds,setAdds]=useState(o?o.additionalSales||"":"");
  useEffect(()=>{ if(o){ setObs(o.observations||""); setAdds(o.additionalSales||""); } },[orderId]); // eslint-disable-line
  if(!o)return<p style={{color:C.txt}}>Ordre introuvable.</p>;
  const canEdit=true;                     // tâches + notes : éditables par tous (staff + élèves)
  const isStaff=user.role!=="eleve";      // démarrage / sortie véhicule : staff uniquement
  const isPeda=o.vtype==="peda";
  const upd=async(u)=>{ try{ await editOrder(orderId,u); }catch(e){ console.error(e); notify("Erreur lors de l'enregistrement","error"); } };
  const togTask=tid=>{
    if(!canEdit)return;
    const tasks=o.tasks.map(t=>{if(t.id!==tid)return t;const d=!t.done;return{...t,done:d,doneBy:d?user.name:"",doneAt:d?new Date().toISOString():""};});
    upd({tasks,status:o.status==="en_attente"?"en_cours":o.status});
  };
  const addT=()=>{if(!newTask.trim())return;upd({tasks:[...o.tasks,{id:gid(),label:newTask.trim(),done:false,doneBy:"",doneAt:"",est:"",amount:""}]});snt("");};
  const dn=o.tasks?o.tasks.filter(t=>t.done).length:0,tot=o.tasks?o.tasks.length:0,pct=tot?Math.round(dn/tot*100):0;
  const nbPhotos=(photos||[]).length;
  const TABS=[{id:"tasks",l:"☑️ Travaux"},...(photosPret===true?[{id:"photos",l:"📸 État d'entrée"+(nbPhotos?" ("+nbPhotos+")":"")}]:[]),...(o.ev?[{id:"ev",l:"⚡ Sécurité électrique"}]:[]),{id:"notes",l:"📝 Notes"},{id:"sig",l:"✍ Accord client"},...(o.exitDate?[{id:"exit",l:"🚪 Sortie"}]:[])];
  const evSet=(id,patch)=>upd({ev:{...o.ev,steps:{...(o.ev.steps||{}),[id]:{...evStep(o.ev,id),...patch}}}});
  return (
    <div style={{maxWidth:900,margin:"0 auto"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:16,flexWrap:"wrap",gap:12}}>
        <div>
          <Btn ghost sm onClick={()=>nav("orders")} style={{marginBottom:8}}>← Retour</Btn>
          <h2 style={{color:C.txt,fontSize:20,fontWeight:700,margin:0}}>{o.orderNum} – {plateFmt(o.plate)}</h2>
          <div style={{display:"flex",gap:8,marginTop:6,flexWrap:"wrap",alignItems:"center"}}>
            <Badge status={o.status}/>
            <span style={{fontSize:12,fontWeight:600,color:isPeda?"#c2410c":"#1d4ed8"}}>{isPeda?"🎓 Pédagogique":"👤 Client"}</span>
            <span style={{fontSize:13,color:C.sub}}>{o.brand} {o.model} {o.year?"("+o.year+")":""}</span>
            {o.ev&&<span style={{fontSize:12,fontWeight:600,padding:"2px 8px",borderRadius:999,background:"#fef9c3",color:"#a16207"}}>⚡ VE/VH</span>}
            {o.signature&&<span style={{fontSize:12,color:"#059669"}}>✍ Signé</span>}
            {nbPhotos>0&&<span onClick={()=>st("photos")} style={{fontSize:12,color:"#2563eb",cursor:"pointer",fontWeight:600}}>📸 {nbPhotos} photo{nbPhotos>1?"s":""}</span>}
          </div>
        </div>
        <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
          <Btn sm ghost onClick={()=>generatePDF(o,photos||[])} style={{borderColor:"#3b82f6",color:"#2563eb"}}>📄 PDF</Btn>
          {isStaff&&<Btn sm ghost onClick={()=>archiveToDrive(o,notify,photos||[])} style={{borderColor:"#16a34a",color:"#059669"}}>📁 Archiver Drive</Btn>}
          {isStaff&&<Btn sm ghost onClick={()=>smail(true)} style={{borderColor:"#7c3aed",color:"#6d28d9"}}>✉️ Envoyer au client</Btn>}
          {isStaff&&o.status!=="termine"&&(
            <>
              {o.status==="en_attente"&&<Btn sm onClick={()=>{upd({status:"en_cours"});notify("Intervention démarrée");}}>▶ Démarrer</Btn>}
            </>
          )}
        </div>
      </div>
      <Crd style={{marginBottom:12}}>
        {[
          { titre:"🚗 Véhicule", items:[
              { k:"Immatriculation", v:plateFmt(o.plate)||"—", fort:true },
              { k:"Marque", v:o.brand||"—" },
              { k:"Modèle", v:o.model||"—" },
              { k:"1re MEC", v:mecTxt(o)||"—" },
              { k:"Kilométrage", v:o.km?kmTxt(o.km)+" km":"—" },
              { k:"VIN", v:vinOf(o)||"—", mono:true },
              ...(o.ev&&o.ev.energy?[{ k:"Énergie", v:o.ev.energy }]:[]),
              ...(o.ev?[{ k:"Type d'opération", v:evOp(o.ev.opType).l }]:[]),
            ]},
          { titre:"📁 Dossier", items:[
              { k:"N° OR", v:o.orderNum, fort:true },
              { k:"Réf. dossier", v:o.fileRef||"—" },
              { k:"Entrée", v:fD(o.entryDate)+" "+(o.entryTime||"") },
              { k:isPeda?"Enseignant":"Client", v:isPeda?(o.teacher||"—"):(o.clientName||"—") },
              ...(o.clientPhone?[{ k:"Téléphone", v:o.clientPhone }]:[]),
              ...(mailOf(o)?[{ k:"Adresse électronique", v:mailOf(o) }]:[]),
              ...(o.students?[{ k:"Élèves", v:o.students }]:[]),
              { k:"Avancement", v:dn+"/"+tot+" ("+pct+"%)" },
            ]},
        ].map((bloc,i)=>(
          <div key={bloc.titre} style={i?{marginTop:12,paddingTop:12,borderTop:"1px solid "+C.bdr}:undefined}>
            <div style={{color:C.mut,fontSize:11,fontWeight:700,textTransform:"uppercase",letterSpacing:.4,marginBottom:8}}>{bloc.titre}</div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:12,fontSize:13}}>
              {bloc.items.map(item=>(
                <div key={item.k}>
                  <div style={{color:C.mut,fontSize:11,marginBottom:2}}>{item.k}</div>
                  <div style={{color:C.txt,fontWeight:item.fort?700:500,fontSize:item.fort?15:13,wordBreak:"break-word",
                    letterSpacing:item.fort?.4:undefined,
                    fontFamily:item.mono?"ui-monospace,SFMono-Regular,Menlo,monospace":undefined}}>{item.v}</div>
                </div>
              ))}
            </div>
          </div>
        ))}
        {o.reason&&<div style={{marginTop:12,paddingTop:12,borderTop:"1px solid "+C.bdr,fontSize:13,color:C.sub}}><b>Motif : </b><span style={{color:C.txt}}>{o.reason}</span></div>}
      </Crd>
      {isStaff&&(
        <Crd style={{marginBottom:12}}>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",gap:8,marginBottom:10}}>
            <h3 style={{color:"#2563eb",fontSize:14,fontWeight:700,margin:0}}>🎓 Élèves affectés</h3>
            {o.assignedStudents.length>0&&<span style={{color:C.sub,fontSize:12}}>{o.assignedStudents.length} affecté(s)</span>}
          </div>
          <StudentPicker students={students} selected={o.assignedStudents}
            onToggle={(name)=>{const sel=o.assignedStudents.includes(name);const na=sel?o.assignedStudents.filter(n=>n!==name):[...o.assignedStudents,name];upd({assignedStudents:na});}}/>
        </Crd>
      )}
      <div style={{display:"flex",borderBottom:"1px solid "+C.bdr,marginBottom:14,overflowX:"auto"}}>
        {TABS.map(t=>(
          <button key={t.id} onClick={()=>st(t.id)} style={{padding:"10px 16px",border:"none",background:"transparent",cursor:"pointer",fontSize:13,whiteSpace:"nowrap",fontWeight:tab===t.id?700:400,color:tab===t.id?"#2563eb":C.sub,borderBottom:tab===t.id?"2px solid #3b82f6":"2px solid transparent",marginBottom:-1}}>{t.l}</button>
        ))}
      </div>
      {tab==="tasks"&&(
        <div style={{display:"flex",flexDirection:"column",gap:10}}>
          <div style={{display:"flex",alignItems:"center",gap:12}}>
            <div style={{flex:1,background:"#f1f5f9",borderRadius:999,height:8,overflow:"hidden"}}>
              <div style={{width:pct+"%",background:"#3b82f6",height:"100%",borderRadius:999,transition:"width .3s"}}/>
            </div>
            <span style={{color:C.sub,fontSize:13,whiteSpace:"nowrap"}}>{dn}/{tot} ({pct}%)</span>
          </div>
          {o.tasks&&o.tasks.map(t=>(
            <div key={t.id} onClick={()=>canEdit&&togTask(t.id)}
              style={{display:"flex",alignItems:"center",gap:10,padding:"11px 14px",borderRadius:8,background:t.done?"#dcfce7":"#f1f5f9",border:"1px solid "+(t.done?"#16a34a44":C.bdr),cursor:canEdit?"pointer":"default"}}>
              <div style={{width:20,height:20,borderRadius:4,flexShrink:0,background:t.done?"#16a34a":"transparent",border:"2px solid "+(t.done?"#16a34a":"#4b5563"),display:"flex",alignItems:"center",justifyContent:"center"}}>
                {t.done&&<span style={{color:"#fff",fontSize:12,fontWeight:700}}>✓</span>}
              </div>
              <span style={{flex:1,fontSize:14,color:t.done?"#15803d":C.txt,fontWeight:t.done?600:400}}>{t.label}</span>
              {o.ev&&t.est&&<span style={{fontSize:11,color:C.mut,whiteSpace:"nowrap"}}>⏱ {t.est}</span>}
              {o.ev&&t.amount&&<span style={{fontSize:11,color:C.mut,whiteSpace:"nowrap"}}>{eur(t.amount)} HT</span>}
              {t.done&&t.doneBy&&<span style={{fontSize:11,color:C.mut,whiteSpace:"nowrap"}}>{t.doneBy} · {fD(t.doneAt)}</span>}
            </div>
          ))}
          {canEdit&&o.status!=="termine"&&(
            <div style={{display:"flex",gap:8,marginTop:4}}>
              <input value={newTask} onChange={e=>snt(e.target.value)} onKeyDown={e=>{if(e.key==="Enter")addT();}} placeholder="Ajouter une tâche…"
                style={{flex:1,background:"#f1f5f9",border:"1px solid "+C.bdr,borderRadius:6,padding:"8px 10px",color:C.txt,fontSize:13,outline:"none",fontFamily:"inherit"}}/>
              <Btn sm onClick={addT}>+</Btn>
            </div>
          )}
        </div>
      )}
      {tab==="photos"&&photosPret===true&&(
        <PhotosOrdre o={o} photos={photos} recharger={rechargerPhotos} user={user} notify={notify}/>
      )}
      {tab==="ev"&&o.ev&&(
        <div style={{display:"flex",flexDirection:"column",gap:12}}>
          <Crd>
            <div style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>
              <span style={{fontSize:12,fontWeight:700,padding:"4px 12px",borderRadius:999,background:evOp(o.ev.opType).bg,color:evOp(o.ev.opType).col}}>{evOp(o.ev.opType).l}</span>
              {o.ev.energy&&<span style={{fontSize:12,color:C.sub}}>🔋 {o.ev.energy}</span>}
              {vinOf(o)&&<span style={{fontSize:12,color:C.mut}}>VIN {vinOf(o)}</span>}
              {mecOf(o)&&<span style={{fontSize:12,color:C.mut}}>1re MEC {fD(mecOf(o))}</span>}
            </div>
            <div style={{marginTop:10,padding:"10px 12px",borderRadius:8,fontSize:13,fontWeight:600,
              background:evTodo(o.ev)?"#fee2e2":evOpen(o.ev)?"#dcfce7":"#f1f5f9",
              color:evTodo(o.ev)?"#b91c1c":evOpen(o.ev)?"#15803d":C.sub}}>
              {o.ev.opType==="non_elec"
                ? "Opération non électrique : aucune consignation de la batterie de traction requise."
                : evTodo(o.ev)
                  ? "⛔ Batterie de traction NON consignée — aucune intervention sur le circuit haute tension."
                  : evOpen(o.ev)
                    ? "✅ Véhicule consigné (hors tension) depuis le "+evWhen(evStep(o.ev,"consign"))+" — déconsignation à effectuer en fin de travaux."
                    : "🔌 Véhicule déconsigné / remis sous tension le "+evWhen(evStep(o.ev,"deconsign"))+"."}
            </div>
          </Crd>
          {EV_STEPS.map(st=>{
            const v=evStep(o.ev,st.id), ok=evDone(v);
            return (
              <Crd key={st.id} style={{borderLeft:"4px solid "+(ok?"#16a34a":C.bdr)}}>
                <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,flexWrap:"wrap",marginBottom:6}}>
                  <h4 style={{margin:0,fontSize:14,fontWeight:700,color:ok?"#15803d":C.txt}}>{ok?"✅":"⬜"} {st.lbl}</h4>
                  <div style={{display:"flex",gap:8}}>
                    {!ok&&<Btn sm onClick={()=>evSet(st.id,{date:today(),time:tNow(),visa:user.name})}>⏱ Horodater maintenant</Btn>}
                    {ok&&<Btn sm ghost onClick={()=>{if(window.confirm("Effacer l'horodatage de « "+st.lbl+" » ?"))evSet(st.id,{date:"",time:"",visa:""});}}>↺ Effacer</Btn>}
                  </div>
                </div>
                <p style={{color:C.sub,fontSize:12,margin:"0 0 10px"}}>{st.who?<b>{v.name||"…"} </b>:null}{st.txt}</p>
                <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:10}}>
                  {st.who&&<Inp label={st.who} value={v.name} onChange={val=>evSet(st.id,{name:val})} placeholder="Nom et prénom"/>}
                  <Inp label="Date" value={v.date} onChange={val=>evSet(st.id,{date:val})} type="date"/>
                  <Inp label="Heure" value={v.time} onChange={val=>evSet(st.id,{time:val})} type="time"/>
                  <Inp label="Visa" value={v.visa} onChange={val=>evSet(st.id,{visa:val})} placeholder="Initiales"/>
                </div>
              </Crd>
            );
          })}
          <p style={{color:C.mut,fontSize:12,margin:0}}>
            Les habilitations <b>B2VL</b> (chargé de travaux) et <b>BCL</b> (chargé de consignation) doivent être à jour.
            Ce relevé est repris intégralement sur le PDF de l'ordre de réparation.
          </p>
        </div>
      )}
      {tab==="notes"&&(
        <div style={{display:"flex",flexDirection:"column",gap:14}}>
          <TA label="👁 Observations à signaler au client" value={obs} onChange={canEdit?setObs:null} onBlur={canEdit?()=>{if(obs!==(o.observations||""))upd({observations:obs});}:null} readOnly={!canEdit} placeholder={canEdit?"Anomalies constatées…":"Aucune observation"} rows={4}/>
          <TA label="🛒 Ventes additionnelles à prévoir" value={adds} onChange={canEdit?setAdds:null} onBlur={canEdit?()=>{if(adds!==(o.additionalSales||""))upd({additionalSales:adds});}:null} readOnly={!canEdit} placeholder={canEdit?"Pièces, accessoires…":"Aucune"} rows={4}/>
        </div>
      )}
      {tab==="sig"&&(
        <Crd>
          <h3 style={{color:"#2563eb",fontSize:15,fontWeight:700,marginBottom:4}}>✍ Accord du client pour les travaux</h3>
          <p style={{color:C.sub,fontSize:12,marginBottom:14}}>Signature recueillie lors de la création de l'ordre de réparation.</p>
          {o.signature?(
            <div>
              <div style={{color:"#059669",fontSize:13,fontWeight:600,marginBottom:10}}>✅ Document signé</div>
              <img src={o.signature} alt="Signature client" style={{maxWidth:400,background:"#fff",borderRadius:8,padding:6,display:"block",border:"1px solid "+C.bdr}}/>
              <div style={{color:C.mut,fontSize:12,marginTop:8}}>Signataire : {isPeda?(o.teacher||"—"):(o.clientName||"—")}</div>
            </div>
          ):(
            <div style={{color:"#f59e0b",fontSize:13}}>⚠️ Aucune signature enregistrée pour cet ordre de réparation.</div>
          )}
        </Crd>
      )}
      {tab==="exit"&&o.exitDate&&(
        <Crd>
          <h3 style={{color:"#059669",fontSize:15,fontWeight:700,marginBottom:12}}>🚪 Sortie enregistrée</h3>
          <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(160px,1fr))",gap:12,fontSize:13}}>
            <div><div style={{color:C.mut,fontSize:11}}>Date de sortie</div><div style={{color:C.txt}}>{fD(o.exitDate)} à {o.exitTime}</div></div>
            <div><div style={{color:C.mut,fontSize:11}}>État à la sortie</div><div style={{color:C.txt}}>{o.exitCondition||"—"}</div></div>
          </div>
        </Crd>
      )}
      {!isStaff&&o.status!=="termine"&&(
        <div style={{marginTop:20,paddingTop:16,borderTop:"1px solid "+C.bdr,color:C.mut,fontSize:13}}>
          🔒 La clôture de l'ordre de réparation est réservée à l'enseignant ou à l'administrateur.
        </div>
      )}
      {isStaff&&(
        <div style={{marginTop:20,paddingTop:16,borderTop:"1px solid "+C.bdr}}>
          {o.status!=="termine"?(
            <Btn full onClick={()=>{ if(evOpen(o.ev)&&!window.confirm("⚠️ La batterie de traction est encore consignée (hors tension).\n\nLa déconsignation / remise sous tension n'a pas été horodatée dans l'onglet « ⚡ Sécurité électrique ».\n\nTerminer quand même l'ordre de réparation ?"))return; sse(true); }} style={{background:"#065f46",fontSize:15,padding:"12px"}}>✅ Valider et terminer l'OR</Btn>
          ):(
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",gap:10}}>
              <span style={{color:"#059669",fontSize:14,fontWeight:600}}>✅ Ordre terminé{o.exitDate?" le "+fD(o.exitDate):""}</span>
              <Btn sm ghost onClick={()=>archiveToDrive(o,notify,photos||[])} style={{borderColor:"#16a34a",color:"#059669"}}>📁 Archiver sur le Drive</Btn>
            </div>
          )}
          {isAdmin&&(
            <div style={{marginTop:14,paddingTop:12,borderTop:"1px dashed "+C.bdr,display:"flex",justifyContent:"flex-end"}}>
              <Btn sm ghost danger onClick={async()=>{ if(!window.confirm("Supprimer définitivement l'ordre "+o.orderNum+" ?\nAction irréversible (le PDF déjà archivé sur le Drive n'est pas supprimé)."))return; try{ await removeOrder(orderId); notify("Ordre supprimé"); nav("orders"); }catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); } }}>🗑 Supprimer l'ordre</Btn>
            </div>
          )}
        </div>
      )}
      {mail&&(()=>{
        const liés=(documents||[]).filter(d=>d.orderId===o.id||(plateKey(d.plate)&&plateKey(d.plate)===plateKey(o.plate)));
        const mailables=[
          { key:"or", label:"Ordre de réparation "+o.orderNum+(nbPhotos?" (avec "+nbPhotos+" photo"+(nbPhotos>1?"s":"")+" d'état d'entrée)":""), name:o.orderNum, html:()=>orderHTML(o,photos||[]) },
          ...liés.map(d=>({ key:d.id, label:(d.kind==="estimate"?"Estimation ":"Facture ")+d.docNum+" · "+eur(docTotals(d).ttc),
                            name:d.docNum, html:()=>docHTML(d), preselect:false })),
        ];
        return <MailModal mailables={mailables} defaultTo={mailOf(o)} clientName={isPeda?o.teacher:o.clientName}
                 user={user} onClose={()=>smail(false)} notify={notify}/>;
      })()}
      {showExit&&<ExitModal o={o} onOk={(d,archive)=>{upd({...d,status:"termine"});sse(false);st("exit");notify(archive?"Ordre terminé":"Ordre terminé (non archivé)");if(archive)archiveToDrive({...o,...d,status:"termine"},notify,photos||[]);}} onClose={()=>sse(false)}/>}
    </div>
  );
}

function ExitModal({ o, onOk, onClose }) {
  const [f,sf]=useState({exitDate:today(),exitTime:tNow(),exitCondition:""});
  const [archive,sa]=useState(true);
  const set=(k,v)=>sf(p=>({...p,[k]:v}));
  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,.75)",zIndex:50,display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
      <div style={{background:C.card,borderRadius:16,padding:24,width:"100%",maxWidth:480,border:"1px solid "+C.bdr}}>
        <h3 style={{color:C.txt,fontSize:18,fontWeight:700,marginBottom:4}}>✅ Terminer l'ordre de réparation</h3>
        <p style={{color:C.sub,fontSize:14,marginBottom:16}}>{o.plate} – {o.brand} {o.model} · l'OR sera marqué « terminé ».</p>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12,marginBottom:12}}>
          <Inp label="Date de sortie" value={f.exitDate} onChange={v=>set("exitDate",v)} type="date"/>
          <Inp label="Heure de sortie" value={f.exitTime} onChange={v=>set("exitTime",v)} type="time"/>
        </div>
        <div style={{marginBottom:16}}>
          <TA label="État du véhicule à la sortie" value={f.exitCondition} onChange={v=>set("exitCondition",v)} placeholder="Propre, réparation effectuée, client informé…" rows={3}/>
        </div>
        <label style={{display:"flex",alignItems:"flex-start",gap:10,padding:"10px 12px",borderRadius:8,marginBottom:20,cursor:"pointer",
          background:archive?"#dcfce7":"#f1f5f9",border:"1px solid "+(archive?"#16a34a":C.bdr)}}>
          <input type="checkbox" checked={archive} onChange={e=>sa(e.target.checked)} style={{marginTop:2,flexShrink:0}}/>
          <span>
            <span style={{display:"block",fontSize:13,fontWeight:600,color:archive?"#15803d":C.txt}}>📁 Archiver le PDF sur le Google Drive</span>
            <span style={{fontSize:11,color:C.mut}}>{archive?"Le PDF sera déposé dans le dossier « "+orderFolder(o)+" ».":"Aucun dépôt sur le Drive. Possible plus tard depuis l'ordre."}</span>
          </span>
        </label>
        <div style={{display:"flex",justifyContent:"flex-end",gap:10}}>
          <Btn ghost onClick={onClose}>Annuler</Btn>
          <Btn onClick={()=>onOk(f,archive)} style={{background:"#065f46"}}>✅ Valider et terminer</Btn>
        </div>
      </div>
    </div>
  );
}

function HistoryView({ orders, documents, nav, selOrd, openDoc }) {
  const [scope,ssc]=useState("client");          // suivi « clients » ou « pédagogiques »
  const [tab,st]=useState("orders");
  const [q,sq]=useState("");
  const ql=q.toLowerCase();
  const TABS=[["orders","🔧 Ordres"],["estimate","🧾 Estimations"],["invoice","💶 Factures"]];
  const sc=SCOPES.find(x=>x.v===scope)||SCOPES[0];
  // tout est cloisonné par suivi : les ordres par leur type de véhicule,
  // les documents par l'ordre (ou la plaque) auxquels ils se rattachent.
  const ordsScope=orders.filter(o=>o.vtype===scope);
  const docsScope=(documents||[]).filter(d=>docVtype(d,orders)===scope);
  const ords=[...ordsScope].sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt))
    .filter(o=>!q||[o.plate,o.brand,o.model,o.clientName,o.teacher,o.orderNum,o.students].join(" ").toLowerCase().includes(ql));
  const docs=docsScope.filter(d=>d.kind===tab).sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt))
    .filter(d=>!q||[d.docNum,d.clientName,d.plate,d.brand,d.model].join(" ").toLowerCase().includes(ql));
  const nb=(v)=>({
    orders:orders.filter(o=>o.vtype===v).length,
    docs:(documents||[]).filter(d=>docVtype(d,orders)===v).length,
  });
  return (
    <div style={{display:"flex",flexDirection:"column",gap:16}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:12}}>
        <h2 style={{color:C.txt,fontSize:20,fontWeight:700,margin:0}}>📋 Suivi atelier – {sc.ico} {sc.lbl}</h2>
        {tab==="orders"&&<Btn sm onClick={()=>csvExport(toCSV(ords),"DMS_Gallieni_"+scope+"_"+today()+".csv")} style={{background:"#065f46"}}>⬇ Exporter ({sc.lbl.toLowerCase()})</Btn>}
      </div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(220px,1fr))",gap:10}}>
        {SCOPES.map(x=>{
          const on=scope===x.v, n=nb(x.v);
          return (
            <button key={x.v} onClick={()=>ssc(x.v)} style={{textAlign:"left",padding:"12px 14px",borderRadius:10,cursor:"pointer",
              border:"2px solid "+(on?x.col:C.bdr),background:on?x.bg:C.card,color:C.txt,fontFamily:"inherit"}}>
              <div style={{display:"flex",alignItems:"center",gap:8}}>
                <span style={{fontSize:18}}>{x.ico}</span>
                <span style={{fontSize:15,fontWeight:700,color:on?x.col:C.txt}}>{x.lbl}</span>
              </div>
              <div style={{fontSize:11,color:C.mut,marginTop:2}}>{x.sub}</div>
              <div style={{fontSize:12,color:on?x.col:C.sub,marginTop:6,fontWeight:600}}>
                {n.orders} ordre{n.orders>1?"s":""} · {n.docs} document{n.docs>1?"s":""}
              </div>
            </button>
          );
        })}
      </div>
      <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
        {TABS.map(([id,l])=><button key={id} onClick={()=>st(id)} style={{padding:"8px 16px",borderRadius:6,cursor:"pointer",fontSize:13,border:"1px solid "+(tab===id?"#2563eb":C.bdr),background:tab===id?C.acc:"transparent",color:tab===id?"#fff":C.sub}}>{l}</button>)}
      </div>
      <input value={q} onChange={e=>sq(e.target.value)} placeholder={scope==="peda"?"🔍 Rechercher (plaque, modèle, enseignant, élève…)":"🔍 Rechercher (plaque, modèle, client…)"}
        style={{background:C.card,border:"1px solid "+C.bdr,borderRadius:8,padding:"10px 14px",color:C.txt,fontSize:13,outline:"none"}}/>
      {tab==="orders" ? (
        ords.length===0
          ?<Crd><p style={{color:C.mut,textAlign:"center",margin:0}}>Aucun ordre de réparation dans le suivi « {sc.lbl} »</p></Crd>
          :<div style={{display:"flex",flexDirection:"column",gap:8}}>
            {ords.map(o=>{const isPeda=o.vtype==="peda";return(
              <div key={o.id} onClick={()=>{selOrd(o.id);nav("order-detail");}}
                style={{background:C.card,borderRadius:10,padding:"13px 16px",border:"1px solid "+C.bdr,cursor:"pointer",display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}
                onMouseEnter={e=>e.currentTarget.style.background="#dbeafe"} onMouseLeave={e=>e.currentTarget.style.background=C.card}>
                <div style={{flex:1,minWidth:180}}>
                  <div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap",marginBottom:4}}>
                    <span style={{color:"#3b82f6",fontWeight:700,fontSize:12}}>{o.orderNum}</span>
                    <Badge status={o.status}/>
                    <span style={{fontSize:11,color:isPeda?"#c2410c":"#1d4ed8"}}>{isPeda?"🎓":"👤"}</span>
                    {o.signature&&<span style={{fontSize:11,color:"#059669"}}>✍</span>}
                  </div>
                  <div style={{color:C.txt,fontWeight:600}}>{o.plate} – {o.brand} {o.model}</div>
                  <div style={{color:C.sub,fontSize:12}}>{isPeda?(o.teacher||"—"):(o.clientName||"—")}</div>
                </div>
                <div style={{textAlign:"right",color:C.mut,fontSize:12}}>
                  <div>Entrée : {fD(o.entryDate)}</div>
                  {o.exitDate&&<div>Sortie : {fD(o.exitDate)}</div>}
                </div>
              </div>
            );})}
          </div>
      ) : (
        docs.length===0
          ?<Crd><p style={{color:C.mut,textAlign:"center",margin:0}}>Aucun document dans le suivi « {sc.lbl} »</p></Crd>
          :<div style={{display:"flex",flexDirection:"column",gap:8}}>
            {docs.map(d=>{const t=docTotals(d);return(
              <div key={d.id} onClick={()=>openDoc(d.id,d.kind)}
                style={{background:C.card,borderRadius:10,padding:"13px 16px",border:"1px solid "+C.bdr,cursor:"pointer",display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}
                onMouseEnter={e=>e.currentTarget.style.background="#dbeafe"} onMouseLeave={e=>e.currentTarget.style.background=C.card}>
                <div style={{flex:1,minWidth:180}}>
                  <div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap",marginBottom:4}}>
                    <span style={{color:"#1d4ed8",fontWeight:700,fontSize:12}}>{d.docNum}</span>
                    {d.kind==="estimate"&&(d.signature?<span style={{fontSize:11,color:"#059669"}}>✍ Signé</span>:<span style={{fontSize:11,color:"#c2410c"}}>Non signé</span>)}
                  </div>
                  <div style={{color:C.txt,fontWeight:600}}>{d.clientName||(scope==="peda"?"Véhicule pédagogique":"—")}</div>
                  <div style={{color:C.sub,fontSize:12}}>{d.plate} {d.brand} {d.model}</div>
                </div>
                <div style={{textAlign:"right"}}>
                  <div style={{color:C.txt,fontWeight:700}}>{eur(t.ttc)}</div>
                  <div style={{color:C.mut,fontSize:12}}>{fD(d.createdAt)}</div>
                </div>
              </div>
            );})}
          </div>
      )}
    </div>
  );
}

const TI = { background:"#f8fafc", border:"1px solid "+C.bdr, borderRadius:6, padding:"7px 9px", color:C.txt, fontSize:13, outline:"none", fontFamily:"inherit", width:"100%" };

function TariffRow({ t, onSave, onDelete }) {
  const snap=()=>({ group:t.group, short:t.short, label:t.label, hint:t.hint, price:String(t.price).replace(".", ","), unit:t.unit });
  const [f,sf]=useState(snap);
  useEffect(()=>{ sf(snap()); },[t.id,t.group,t.short,t.label,t.hint,t.price,t.unit]); // eslint-disable-line
  const set=(k,v)=>sf(p=>({...p,[k]:v}));
  // on n'écrit en base que si la valeur a réellement changé
  const blur=(k)=>{ const v=k==="price"?num(f.price):(f[k]||""); if(v!==(k==="price"?t.price:(t[k]||""))) onSave({[k]:v}); };
  const fld=(k,ph,extra)=>(
    <input value={f[k]} onChange={e=>set(k,e.target.value)} onBlur={()=>blur(k)} placeholder={ph}
      list={k==="group"?"tarif-groupes":undefined} style={{...TI,...(extra||{})}}/>
  );
  return (
    <div style={{border:"1px solid "+C.bdr,borderRadius:10,padding:12,background:t.active?C.card:"#f8fafc",opacity:t.active?1:.65}}>
      <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"center",marginBottom:8}}>
        <div style={{flex:"1 1 150px"}}><label style={{fontSize:11,color:C.mut}}>Groupe</label>{fld("group","Main-d'œuvre")}</div>
        <div style={{flex:"2 1 220px"}}><label style={{fontSize:11,color:C.mut}}>Libellé du bouton</label>{fld("short","T1 · Maintenance périodique")}</div>
        <div style={{flex:"0 0 110px"}}><label style={{fontSize:11,color:C.mut}}>Prix TTC (€)</label>{fld("price","20",{textAlign:"right"})}</div>
        <div style={{flex:"0 0 90px"}}><label style={{fontSize:11,color:C.mut}}>Unité</label>{fld("unit","h, g, forfait")}</div>
      </div>
      <div style={{marginBottom:8}}><label style={{fontSize:11,color:C.mut}}>Libellé porté sur le devis / la facture</label>{fld("label","Main-d'œuvre : maintenance périodique")}</div>
      <div style={{marginBottom:8}}><label style={{fontSize:11,color:C.mut}}>Précision affichée sous le bouton (facultatif)</label>{fld("hint","Temps selon barème constructeur")}</div>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,flexWrap:"wrap"}}>
        <label style={{display:"flex",alignItems:"center",gap:8,fontSize:12,color:C.sub,cursor:"pointer"}}>
          <input type="checkbox" checked={!t.active} onChange={e=>onSave({active:!e.target.checked})}/>
          Masquer ce tarif (sans le supprimer)
        </label>
        <span style={{fontSize:12,color:C.mut}}>
          {t.price===0?"Gratuit":eur(t.price)+(t.unit?" / "+t.unit:"")}
          <Btn sm ghost danger onClick={()=>onDelete(t)} style={{marginLeft:10}}>🗑 Supprimer</Btn>
        </span>
      </div>
    </div>
  );
}

// Saisie d'un véhicule de client : la 1re mise en circulation sert à prévoir le contrôle technique.
function ChampsVehicule({ v, set }) {
  const champ=(k,lbl,flex,extra)=>(
    <div style={{flex}}><label style={{fontSize:11,color:C.mut}}>{lbl}</label>
      <input value={v[k]} onChange={e=>set(k,k==="plate"?e.target.value.toUpperCase():e.target.value)} style={TI} {...extra}/></div>);
  return (<>
    {champ("plate","Immatriculation","1 1 120px",{placeholder:"AB-123-CD"})}
    {champ("brand","Marque","1 1 110px",{placeholder:"Renault"})}
    {champ("model","Modèle","1 1 110px",{placeholder:"Clio"})}
    {champ("firstReg","1re mise en circulation","1 1 150px",{type:"date"})}
  </>);
}

// Gestion de la base clients, commune à l'administration et au fichier client.
function actionsClient({ clients, cVehicles, reloadClients, reloadCVehicles, notify }) {
  const err=(e)=>{ console.error(e); notify("Erreur : "+(e.message||e),"error"); };
  return {
    saveClient: async(c,patch)=>{ try{ await updateClient(c.id,patch); reloadClients(); } catch(e){ err(e); } },
    // true si la fiche a été supprimée
    // `aussi` : ce qui disparaît avec la fiche (« 2 échéances, 1 véhicule rattaché »)
    delClient: async(c,aussi)=>{
      if(!window.confirm("Supprimer définitivement la fiche de « "+c.name+" » ?\n\n"+
        (aussi?"Seront aussi supprimés : "+aussi+".\n":"Ses échéances et ses véhicules rattachés sont supprimés avec elle.\n")+
        "Les ordres, estimations, factures et l'historique d'entretien des véhicules sont conservés."))return false;
      try{ await deleteClient(c.id); reloadClients(); notify("Fiche client supprimée"); return true; } catch(e){ err(e); return false; }
    },
    addVehicle: async(c,v)=>{
      const prop=vehicleOwner(cVehicles,v.plate);
      if(prop&&prop.clientId!==c.id){
        const autre=(clients||[]).find(x=>x.id===prop.clientId);
        if(!window.confirm("Cette immatriculation est rattachée à « "+(autre?autre.name:"un autre client")+" ».\nLa transférer à « "+c.name+" » ?"))return;
      }
      try{ await rememberVehicle({clientId:c.id,plate:v.plate.trim(),brand:v.brand,model:v.model,firstReg:v.firstReg||""},cVehicles);
        reloadCVehicles(); notify("Véhicule rattaché à "+c.name); }
      catch(e){ err(e); }
    },
    delVehicle: async(v)=>{
      if(!window.confirm("Détacher le véhicule "+plateFmt(v.plate)+" de ce client ?\nSon historique d'entretien n'est pas modifié."))return;
      try{ await deleteClientVehicle(v.id); reloadCVehicles(); notify("Véhicule détaché"); } catch(e){ err(e); }
    },
    // renvoie la fiche créée, ou null
    ajouterClient: async(nc)=>{
      if(!String(nc.name||"").trim()){notify("Le nom du client est obligatoire","error");return null;}
      if(findClient(clients,nc.name)){notify("Un client porte déjà ce nom","error");return null;}
      try{ const c=await insertClient({...nc,name:nc.name.trim()}); reloadClients(); notify("Client ajouté"); return c; }
      catch(e){ err(e); return null; }
    },
  };
}

function ClientRow({ c, orders, vehicles, onSave, onDelete, onAddVehicle, onDelVehicle }) {
  const NV0={plate:"",brand:"",model:"",firstReg:""};
  const [nv,setNv]=useState(NV0);
  const snap=()=>({ name:c.name, phone:c.phone, email:c.email, notes:c.notes });
  const [f,sf]=useState(snap);
  useEffect(()=>{ sf(snap()); },[c.id,c.name,c.phone,c.email,c.notes]); // eslint-disable-line
  const set=(k,v)=>sf(p=>({...p,[k]:v}));
  const blur=(k)=>{ const v=(f[k]||"").trim(); if(v!==(c[k]||"")) onSave({[k]:v}); };
  const fld=(k,ph)=>(<input value={f[k]} onChange={e=>set(k,e.target.value)} onBlur={()=>blur(k)} placeholder={ph} style={TI}/>);
  const nb=(orders||[]).filter(o=>o.vtype==="client"&&(o.clientName||"").trim().toLowerCase()===c.name.trim().toLowerCase()).length;
  return (
    <div style={{border:"1px solid "+C.bdr,borderRadius:10,padding:12,background:C.card}}>
      <div style={{display:"flex",gap:8,flexWrap:"wrap",marginBottom:8}}>
        <div style={{flex:"2 1 200px"}}><label style={{fontSize:11,color:C.mut}}>Nom</label>{fld("name","M. Dupont")}</div>
        <div style={{flex:"1 1 150px"}}><label style={{fontSize:11,color:C.mut}}>Téléphone</label>{fld("phone","06 12 34 56 78")}</div>
        <div style={{flex:"2 1 200px"}}><label style={{fontSize:11,color:C.mut}}>Adresse électronique</label>{fld("email","client@exemple.fr")}</div>
      </div>
      <div style={{marginBottom:8}}><label style={{fontSize:11,color:C.mut}}>Notes</label>{fld("notes","Remarques internes")}</div>
      <div style={{borderTop:"1px dashed "+C.bdr,paddingTop:10,marginBottom:8}}>
        <label style={{fontSize:11,color:C.mut,display:"block",marginBottom:6}}>🚗 Véhicules</label>
        {(vehicles||[]).length===0
          ? <p style={{fontSize:12,color:C.mut,margin:"0 0 8px"}}>Aucun véhicule rattaché.</p>
          : <div style={{display:"flex",gap:8,flexWrap:"wrap",marginBottom:8}}>
              {vehicles.map(v=>(
                <span key={v.id} style={{display:"inline-flex",alignItems:"center",gap:8,padding:"6px 10px",borderRadius:8,background:"#f1f5f9",border:"1px solid "+C.bdr}}>
                  <span style={{fontSize:12}}><b style={{letterSpacing:.4}}>{plateFmt(v.plate)}</b>
                    {[v.brand,v.model].filter(Boolean).length?<span style={{color:C.mut}}> · {[v.brand,v.model].filter(Boolean).join(" ")}</span>:null}</span>
                  <button onClick={()=>onDelVehicle(v)} title="Détacher ce véhicule"
                    style={{background:"none",border:"none",color:C.mut,cursor:"pointer",fontSize:15,padding:0,lineHeight:1}}>×</button>
                </span>
              ))}
            </div>}
        <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"flex-end"}}>
          <ChampsVehicule v={nv} set={(k,x)=>setNv(p=>({...p,[k]:x}))}/>
          <Btn sm ghost onClick={()=>{ if(!plateKey(nv.plate)){alert("Immatriculation requise.");return;} onAddVehicle(c,nv); setNv(NV0); }}>+ Rattacher</Btn>
        </div>
      </div>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,flexWrap:"wrap"}}>
        <span style={{fontSize:12,color:C.mut}}>{nb>0?nb+" ordre"+(nb>1?"s":"")+" à son nom":"Aucun ordre enregistré"}</span>
        <Btn sm ghost danger onClick={()=>onDelete(c)}>🗑 Supprimer</Btn>
      </div>
    </div>
  );
}

function AdminPanel({ students, staff, orders, tariffs, reloadTariffs, clients, reloadClients, cVehicles, reloadCVehicles, isAdmin, notify, reloadStudents, reloadStaff, currentId, user }) {
  const [tab,st]=useState("students");
  const [nu,snu]=useState({name:"",group:CLASSES[0],password:""});
  const [busy,sbusy]=useState(false);
  const [lastCreated,setLastCreated]=useState(null); // {identifier,password} à communiquer à l'élève
  const [nt,snt]=useState({identifier:"",name:"",password:""});
  const [tbusy,stbusy]=useState(false);
  const [lastT,setLastT]=useState(null);
  const addTeacher=async()=>{
    if(!nt.identifier.trim()||!nt.name.trim()){notify("Identifiant et pseudo obligatoires","error");return;}
    if(nt.password.length<6){notify("Mot de passe : 6 caractères minimum","error");return;}
    stbusy(true);
    try{
      const r=await createTeacher({identifier:nt.identifier.trim(),name:nt.name.trim(),password:nt.password});
      setLastT({identifier:r.identifier,password:nt.password});
      snt({identifier:"",name:"",password:""});
      notify("Compte enseignant créé : "+r.identifier);
      reloadStaff();
    }catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); }
    finally{ stbusy(false); }
  };
  const delStaff=async(s)=>{
    if(!window.confirm("Supprimer le compte de "+s.name+" ("+s.identifier+") ?"))return;
    try{ await deleteAccount(s.id); notify("Compte supprimé"); reloadStaff(); }
    catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); }
  };
  const resetStaff=async(s)=>{
    const np=window.prompt("Nouveau mot de passe pour "+s.name+(s.identifier?" (identifiant : "+s.identifier+")":"")+" :\n6 caractères minimum. Communiquez-le-lui ; il pourra le changer dans « Mon compte ».");
    if(np==null)return; if(np.length<6){notify("Mot de passe : 6 caractères minimum","error");return;}
    try{ await resetPassword(s.id,np); notify("Mot de passe réinitialisé"); }
    catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); }
  };
  // ── Tarifs (administrateurs uniquement) ──
  const saveTarif=async(t,patch)=>{
    try{ await updateTariff(t.id,patch); reloadTariffs(); }
    catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); }
  };
  const delTarif=async(t)=>{
    if(!window.confirm("Supprimer le tarif « "+(t.short||t.label)+" » ?\nLes devis et factures déjà établis ne sont pas modifiés."))return;
    try{ await deleteTariff(t.id); reloadTariffs(); notify("Tarif supprimé"); }
    catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); }
  };
  const addTarif=async(grp)=>{
    const sameGrp=(tariffs||[]).filter(x=>x.group===grp);
    try{
      await insertTariff({ group:grp||"Divers", short:"Nouveau tarif", label:"Nouveau tarif", hint:"",
        price:0, unit:"", pos:sameGrp.reduce((m,x)=>Math.max(m,x.pos||0),0)+1, active:true });
      reloadTariffs(); notify("Tarif ajouté — complétez ses champs");
    }catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); }
  };
  const [newGrp,setNewGrp]=useState("");
  // ── Base clients (enseignants et administrateurs) ──
  const [cq,setCq]=useState(""); const [nc,setNc]=useState({name:"",phone:"",email:""});
  const { saveClient, delClient, addVehicle, delVehicle, ajouterClient } =
    actionsClient({ clients, cVehicles, reloadClients, reloadCVehicles, notify });
  const addClient=async()=>{ if(await ajouterClient(nc)) setNc({name:"",phone:"",email:""}); };
  const stats=[
    {l:"Total interventions",v:orders.length,c:"#2563eb"},{l:"En attente",v:orders.filter(o=>o.status==="en_attente").length,c:"#f59e0b"},
    {l:"En cours",v:orders.filter(o=>o.status==="en_cours").length,c:"#3b82f6"},{l:"Terminées",v:orders.filter(o=>o.status==="termine").length,c:"#059669"},
    {l:"Clients",v:orders.filter(o=>o.vtype==="client").length,c:"#a78bfa"},{l:"Pédagogiques",v:orders.filter(o=>o.vtype==="peda").length,c:"#fb923c"},
    {l:"Signés",v:orders.filter(o=>o.signature).length,c:"#059669"},{l:"Staff",v:staff.length,c:C.txt},{l:"Élèves",v:students.length,c:"#15803d"},
  ];
  const addStu=async()=>{
    if(!nu.name.trim()){notify("Le nom de l'élève est obligatoire","error");return;}
    if(nu.password.length<6){notify("Mot de passe : 6 caractères minimum","error");return;}
    sbusy(true);
    try{
      const r=await createStudent({name:nu.name.trim(),group:nu.group.trim(),password:nu.password});
      setLastCreated({identifier:r.identifier,password:nu.password});
      snu({name:"",group:CLASSES[0],password:""});
      notify("Compte élève créé : "+r.identifier);
      reloadStudents();
    }catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); }
    finally{ sbusy(false); }
  };
  const delStu=async(u)=>{
    if(!window.confirm("Supprimer le compte de "+u.name+" ("+u.identifier+") ?"))return;
    try{ await deleteAccount(u.id); notify("Compte supprimé"); reloadStudents(); }
    catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); }
  };
  const resetStu=async(u)=>{
    const np=window.prompt("Nouveau mot de passe pour "+u.name+" ("+u.identifier+") :");
    if(np==null)return;
    if(np.length<6){notify("Mot de passe : 6 caractères minimum","error");return;}
    try{ await resetPassword(u.id,np); notify("Mot de passe réinitialisé"); }
    catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); }
  };
  return (
    <div>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:20,flexWrap:"wrap",gap:12}}>
        <h2 style={{color:C.txt,fontSize:20,fontWeight:700,margin:0}}>⚙️ Administration</h2>
        <Btn sm onClick={()=>csvExport(toCSV(orders),"DMS_Export_"+today()+".csv")} style={{background:"#065f46"}}>⬇ Export complet</Btn>
      </div>
      <div style={{display:"flex",gap:8,marginBottom:16,flexWrap:"wrap"}}>
        {[["students","🎓 Élèves"],["staff","👤 Personnel"],["clients","🧑‍🔧 Clients"],...(isAdmin?[["tariffs","💶 Tarifs"],["ddfpt","📮 Envoi DDFPT"]]:[]),["stats","📊 Statistiques"]].map(([id,l])=>(
          <button key={id} onClick={()=>st(id)} style={{padding:"8px 16px",borderRadius:6,cursor:"pointer",fontSize:13,border:"1px solid "+(tab===id?"#2563eb":C.bdr),background:tab===id?C.acc:"transparent",color:tab===id?"#fff":C.sub}}>{l}</button>
        ))}
      </div>
      {tab==="students"&&(
        <div style={{display:"flex",flexDirection:"column",gap:14}}>
          <Crd>
              <h3 style={{color:"#2563eb",fontSize:14,fontWeight:700,marginBottom:12}}>Créer un compte élève</h3>
              <p style={{color:C.mut,fontSize:12,marginBottom:12}}>L'identifiant de connexion de l'élève est son <b>nom complet</b> (il se connectera en tapant son nom + le mot de passe). Deux élèves ne peuvent pas avoir le même nom. Vous pourrez gérer (réinitialiser / supprimer) <b>uniquement les élèves que vous créez</b> ; l'administrateur peut tous les gérer.</p>
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(160px,1fr))",gap:12,marginBottom:12}}>
                <Inp label="Nom complet *" value={nu.name} onChange={v=>snu(p=>({...p,name:v}))} placeholder="Jean Martin"/>
                <Sel label="Classe" value={nu.group} onChange={v=>snu(p=>({...p,group:v}))} opts={CLASSES.map(c=>({v:c,l:c}))}/>
                <Inp label="Mot de passe *" value={nu.password} onChange={v=>snu(p=>({...p,password:v}))} type="password" placeholder="6 caractères min."/>
              </div>
              <Btn sm onClick={addStu} disabled={busy}>{busy?"Création…":"+ Créer le compte élève"}</Btn>
              {lastCreated&&(
                <div style={{marginTop:12,padding:12,background:"#dcfce7",border:"1px solid #15803d",borderRadius:8,fontSize:13,color:"#166534"}}>
                  ✅ Compte créé — à communiquer à l'élève :<br/>
                  Identifiant : <b>{lastCreated.identifier}</b> · Mot de passe : <b>{lastCreated.password}</b>
                </div>
              )}
            </Crd>
          {students.length===0&&<Crd><p style={{color:C.mut,textAlign:"center",margin:0}}>Aucun élève enregistré</p></Crd>}
          {students.map(u=>(
            <Crd key={u.id}>
              <div style={{display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}>
                <div style={{flex:1}}>
                  <span style={{color:C.txt,fontWeight:600}}>{u.name}</span>
                  {u.group&&<span style={{marginLeft:8,fontSize:11,padding:"2px 8px",borderRadius:999,fontWeight:600,background:"#dcfce7",color:"#15803d"}}>{u.group}</span>}
                  {u.identifier&&<div style={{color:C.mut,fontSize:12,marginTop:2}}>🔑 {u.identifier}</div>}
                  {u.createdBy===currentId&&<div style={{color:"#059669",fontSize:11,marginTop:2}}>✓ créé par vous</div>}
                </div>
                {(isAdmin||u.createdBy===currentId)&&(
                  <div style={{display:"flex",gap:6}}>
                    <Btn sm ghost onClick={()=>resetStu(u)}>Réinit. mdp</Btn>
                    <Btn sm danger onClick={()=>delStu(u)}>Supprimer</Btn>
                  </div>
                )}
              </div>
            </Crd>
          ))}
        </div>
      )}
      {tab==="staff"&&(
        <div style={{display:"flex",flexDirection:"column",gap:14}}>
          {isAdmin ? (
            <Crd>
              <h3 style={{color:"#2563eb",fontSize:14,fontWeight:700,marginBottom:12}}>Créer un compte enseignant</h3>
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(160px,1fr))",gap:12,marginBottom:12}}>
                <Inp label="Identifiant de connexion *" value={nt.identifier} onChange={v=>snt(p=>({...p,identifier:v}))} placeholder="jdupont"/>
                <Inp label="Pseudo affiché *" value={nt.name} onChange={v=>snt(p=>({...p,name:v}))} placeholder="M. Dupont"/>
                <Inp label="Mot de passe *" value={nt.password} onChange={v=>snt(p=>({...p,password:v}))} type="password" placeholder="6 caractères min."/>
              </div>
              <Btn sm onClick={addTeacher} disabled={tbusy}>{tbusy?"Création…":"+ Créer le compte enseignant"}</Btn>
              {lastT&&(
                <div style={{marginTop:12,padding:12,background:"#dcfce7",border:"1px solid #15803d",borderRadius:8,fontSize:13,color:"#166534"}}>
                  ✅ Compte créé — identifiant : <b>{lastT.identifier}</b> · mot de passe : <b>{lastT.password}</b>
                </div>
              )}
            </Crd>
          ) : (
            <Crd style={{background:"#f1f5f9"}}>
              <p style={{color:C.sub,fontSize:13,margin:0}}>La gestion des comptes du personnel est réservée à l'administrateur.</p>
            </Crd>
          )}
          {staff.map(s=>{const rs=ROLE_STYLE[s.role]||{bg:"#e2e8f0",cl:C.sub};
            // Un administrateur ne se supprime pas ; son mot de passe peut être réinitialisé
            // par un autre administrateur (les comptes du personnel n'ont pas de vraie
            // adresse électronique : « mot de passe oublié » ne peut pas les secourir).
            // Pour son propre compte : « Mon compte ».
            const soi=s.id===currentId, protege=s.role==="admin"||soi;return(
            <Crd key={s.id}>
              <div style={{display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}>
                <div style={{flex:1}}>
                  <span style={{color:C.txt,fontWeight:600}}>{s.name}</span>
                  {s.identifier&&<div style={{color:C.mut,fontSize:12,marginTop:2}}>🔑 {s.identifier}</div>}
                </div>
                <span style={{fontSize:11,padding:"2px 8px",borderRadius:999,fontWeight:600,background:rs.bg,color:rs.cl}}>{roleLabel(s.role)}</span>
                {isAdmin&&!soi&&(
                  <div style={{display:"flex",gap:6}}>
                    <Btn sm ghost onClick={()=>resetStaff(s)}>Réinit. mdp</Btn>
                    {!protege&&<Btn sm danger onClick={()=>delStaff(s)}>Supprimer</Btn>}
                  </div>
                )}
              </div>
            </Crd>
          );})}
        </div>
      )}
      {tab==="clients"&&(()=>{
        const q=cq.trim().toLowerCase();
        const shown=(clients||[]).filter(c=>!q||[c.name,c.phone,c.email].join(" ").toLowerCase().includes(q));
        return (
          <div style={{display:"flex",flexDirection:"column",gap:14}}>
            <Crd>
              <h3 style={{color:"#2563eb",fontSize:15,fontWeight:700,margin:"0 0 6px"}}>🧑‍🔧 Base clients</h3>
              <p style={{color:C.sub,fontSize:13,margin:0}}>
                Ces fiches sont proposées à la saisie d'un <b>ordre de réparation</b> et d'un <b>devis / facture</b> :
                choisir un client remplit ses coordonnées. La base s'enrichit toute seule — un nouveau nom saisi par
                un enseignant y est ajouté. Les modifications sont enregistrées dès que vous quittez un champ.
                Échéances, rappels et historique de chaque client : menu <b>📇 Fichier client</b>.
              </p>
            </Crd>
            <Crd>
              <h4 style={{margin:"0 0 10px",fontSize:14,fontWeight:700,color:C.txt}}>Ajouter un client</h4>
              <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"flex-end"}}>
                <div style={{flex:"2 1 180px"}}><label style={{fontSize:11,color:C.mut}}>Nom *</label>
                  <input value={nc.name} onChange={e=>setNc(p=>({...p,name:e.target.value}))} placeholder="M. Dupont" style={TI}/></div>
                <div style={{flex:"1 1 140px"}}><label style={{fontSize:11,color:C.mut}}>Téléphone</label>
                  <input value={nc.phone} onChange={e=>setNc(p=>({...p,phone:e.target.value}))} placeholder="06 12 34 56 78" style={TI}/></div>
                <div style={{flex:"2 1 180px"}}><label style={{fontSize:11,color:C.mut}}>Adresse électronique</label>
                  <input value={nc.email} onChange={e=>setNc(p=>({...p,email:e.target.value}))} placeholder="client@exemple.fr" style={TI}/></div>
                <Btn sm onClick={addClient}>+ Ajouter</Btn>
              </div>
            </Crd>
            <input value={cq} onChange={e=>setCq(e.target.value)} placeholder="🔍 Rechercher un client…"
              style={{background:C.card,border:"1px solid "+C.bdr,borderRadius:8,padding:"10px 14px",color:C.txt,fontSize:13,outline:"none"}}/>
            {shown.length===0
              ? <Crd><p style={{color:C.mut,fontSize:13,margin:0}}>{(clients||[]).length===0?"Aucun client enregistré pour le moment.":"Aucun client ne correspond à cette recherche."}</p></Crd>
              : <div style={{display:"flex",flexDirection:"column",gap:10}}>
                  {shown.map(c=><ClientRow key={c.id} c={c} orders={orders} vehicles={clientVehicles(cVehicles,c.id)}
                      onSave={patch=>saveClient(c,patch)} onDelete={delClient}
                      onAddVehicle={addVehicle} onDelVehicle={delVehicle}/>)}
                </div>}
          </div>
        );
      })()}
      {tab==="tariffs"&&isAdmin&&(
        <div style={{display:"flex",flexDirection:"column",gap:14}}>
          <datalist id="tarif-groupes">{tarifGroups(tariffs).map(g=><option key={g} value={g}/>)}</datalist>
          <Crd>
            <h3 style={{color:"#2563eb",fontSize:15,fontWeight:700,margin:"0 0 6px"}}>💶 Tarifs de l'atelier</h3>
            <p style={{color:C.sub,fontSize:13,margin:0}}>
              Ces tarifs alimentent les boutons des <b>estimations</b> et des <b>factures</b>. Les modifications sont
              enregistrées dès que vous quittez un champ, et visibles immédiatement par tout le personnel.
              Les montants saisis ici sont ceux <b>payés par le client, toutes taxes comprises</b> : les documents sont
              établis en TTC (chaque document peut être basculé en HT si besoin). Les devis et factures déjà établis
              conservent leurs montants.
            </p>
          </Crd>
          {tarifGroups(tariffs).map(g=>(
            <Crd key={g}>
              <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,flexWrap:"wrap",marginBottom:10}}>
                <h4 style={{margin:0,fontSize:14,fontWeight:700,color:C.txt}}>{g}</h4>
                <Btn sm ghost onClick={()=>addTarif(g)}>+ Ajouter un tarif dans « {g} »</Btn>
              </div>
              <div style={{display:"flex",flexDirection:"column",gap:10}}>
                {tariffs.filter(t=>t.group===g).map(t=>(
                  <TariffRow key={t.id} t={t} onSave={patch=>saveTarif(t,patch)} onDelete={delTarif}/>
                ))}
              </div>
            </Crd>
          ))}
          <Crd>
            <h4 style={{margin:"0 0 8px",fontSize:14,fontWeight:700,color:C.txt}}>Nouveau groupe de tarifs</h4>
            <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"flex-end"}}>
              <div style={{flex:"1 1 220px"}}>
                <label style={{fontSize:11,color:C.mut}}>Nom du groupe</label>
                <input value={newGrp} onChange={e=>setNewGrp(e.target.value)} placeholder="Pneumatiques, Carrosserie…" style={TI}/>
              </div>
              <Btn sm onClick={()=>{ if(!newGrp.trim()){notify("Donnez un nom au groupe","error");return;} addTarif(newGrp.trim()); setNewGrp(""); }}>+ Créer le groupe</Btn>
            </div>
          </Crd>
          {(!tariffs||tariffs.length===0)&&(
            <Crd><p style={{color:C.mut,fontSize:13,margin:0}}>Aucun tarif pour le moment. Créez un groupe ci-dessus pour commencer.</p></Crd>
          )}
        </div>
      )}
      {tab==="ddfpt"&&isAdmin&&<ReglagesDdfpt user={user} notify={notify}/>}
      {tab==="stats"&&(
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(170px,1fr))",gap:12}}>
          {stats.map(s=><Crd key={s.l} style={{textAlign:"center"}}><div style={{fontSize:34,fontWeight:700,color:s.c}}>{s.v}</div><div style={{fontSize:12,color:C.sub,marginTop:4}}>{s.l}</div></Crd>)}
        </div>
      )}
    </div>
  );
}

// ── Estimations / Factures ──
function DocsList({ kind, documents, openDoc, newDoc }) {
  const [q,sq]=useState("");
  const label=DOC_LABEL[kind];
  const list=documents.filter(d=>d.kind===kind)
    .filter(d=>!q||[d.docNum,d.clientName,d.plate,d.brand,d.model].join(" ").toLowerCase().includes(q.toLowerCase()));
  return (
    <div style={{display:"flex",flexDirection:"column",gap:16}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:12}}>
        <h2 style={{color:C.txt,fontSize:20,fontWeight:700,margin:0}}>{kind==="estimate"?"🧾 Estimations":"💶 Factures"}</h2>
        <Btn onClick={newDoc}>+ Nouvelle {label.toLowerCase()}</Btn>
      </div>
      <input value={q} onChange={e=>sq(e.target.value)} placeholder="🔍 N°, client, immatriculation..."
        style={{background:C.card,border:"1px solid "+C.bdr,borderRadius:8,padding:"10px 14px",color:C.txt,fontSize:13,outline:"none"}}/>
      {list.length===0
        ?<Crd><p style={{color:C.mut,textAlign:"center",margin:0}}>Aucune {label.toLowerCase()}</p></Crd>
        :<div style={{display:"flex",flexDirection:"column",gap:8}}>
          {list.map(d=>{const t=docTotals(d);return(
            <div key={d.id} onClick={()=>openDoc(d.id,kind)}
              style={{background:C.card,borderRadius:10,padding:"13px 16px",border:"1px solid "+C.bdr,cursor:"pointer",display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}
              onMouseEnter={e=>e.currentTarget.style.background="#dbeafe"} onMouseLeave={e=>e.currentTarget.style.background=C.card}>
              <div style={{flex:1,minWidth:180}}>
                <div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap",marginBottom:4}}>
                  <span style={{color:"#1d4ed8",fontWeight:700,fontSize:12}}>{d.docNum}</span>
                  {kind==="estimate"&&(d.signature?<span style={{fontSize:11,color:"#059669"}}>✍ Signé</span>:<span style={{fontSize:11,color:"#c2410c"}}>Non signé</span>)}
                </div>
                <div style={{color:C.txt,fontWeight:600}}>{d.clientName||"—"}</div>
                <div style={{color:C.sub,fontSize:12}}>{d.plate} {d.brand} {d.model}</div>
              </div>
              <div style={{textAlign:"right"}}>
                <div style={{color:C.txt,fontWeight:700}}>{eur(t.ttc)}</div>
                <div style={{color:C.mut,fontSize:12}}>{fD(d.createdAt)}</div>
              </div>
            </div>
          );})}
        </div>}
    </div>
  );
}

function DocForm({ kind, initial, orders, documents, tariffs, clients, reloadClients, addDocument, editDocument, removeDocument, isAdmin, user, nav, notify }) {
  const label=DOC_LABEL[kind];
  const back=()=>nav(kind==="estimate"?"estimates":"invoices");
  const [d,sd]=useState(()=> initial ? {...initial} : { kind, orderId:"", clientName:"", clientPhone:"", plate:"", brand:"", model:"", year:"", km:"", vin:"", clientEmail:"", items:[], tvaRate:0, priceMode:"ttc", signature:"", notes:"", validUntil:"" });
  const [busy,sbusy]=useState(false);
  const [mail,smail]=useState(false);
  const [srcEst,setSrcEst]=useState("");
  const isNew=!d.id;
  const estimates=(documents||[]).filter(x=>x.kind==="estimate");
  const fromEstimate=(eid)=>{ setSrcEst(eid); sd(p=>{
    const e=estimates.find(x=>x.id===eid);
    if(!e) return p;
    return {...p, orderId:e.orderId||p.orderId||"",
      clientName:e.clientName||"", clientPhone:e.clientPhone||"", clientEmail:e.clientEmail||"",
      plate:e.plate||"", brand:e.brand||"", model:e.model||"",
      year:e.year||"", km:e.km||"", vin:e.vin||"",
      items:(e.items&&e.items.length)?e.items.map(it=>({...it})):p.items,
      tvaRate:e.tvaRate??p.tvaRate, priceMode:e.priceMode||p.priceMode, notes:e.notes||p.notes };
  }); };
  const set=(k,v)=>sd(p=>({...p,[k]:v}));
  const linkOrder=(oid)=>sd(p=>{
    const o=orders.find(x=>x.id===oid);
    if(!o) return {...p,orderId:oid};
    return {...p,orderId:oid,
      clientName:p.clientName||o.clientName||"", clientPhone:p.clientPhone||o.clientPhone||"", clientEmail:p.clientEmail||mailOf(o)||"",
      plate:p.plate||o.plate||"", brand:p.brand||o.brand||"", model:p.model||o.model||"",
      year:p.year||o.year||"", km:p.km||o.km||"", vin:p.vin||vinOf(o)||"",
      items:(p.items&&p.items.length)?p.items:(o.tasks||[]).map(tk=>({ref:"",label:tk.label,qty:1,unitPrice:0,unit:""})),
    };
  });
  const addLine=()=>sd(p=>({...p,items:[...p.items,{ref:"",label:"",qty:1,unitPrice:0,unit:""}]}));
  const addTarif=(t)=>sd(p=>({...p,items:[...p.items,{ref:"",label:t.label||t.short,qty:1,unitPrice:t.price,unit:t.unit}]}));
  const tarifs=(tariffs||[]).filter(t=>t.active);
  const setLine=(i,k,v)=>sd(p=>({...p,items:p.items.map((it,j)=>j===i?{...it,[k]:v}:it)}));
  const delLine=(i)=>sd(p=>({...p,items:p.items.filter((_,j)=>j!==i)}));
  const t=docTotals(d);
  const save=async()=>{
    if(!d.clientName.trim()){notify("Le nom du client est obligatoire","error");return;}
    const clean={...d, tvaRate:num(d.tvaRate), priceMode:d.priceMode==="ht"?"ht":"ttc",
      items:d.items.map(it=>({ref:(it.ref||"").trim(),label:it.label||"",qty:Number(it.qty)||0,unitPrice:Number(it.unitPrice)||0,unit:it.unit||""}))};
    sbusy(true);
    try{
      if(isNew){ const created=await addDocument({...clean,createdBy:user.name}); sd(created); notify(label+" créée : "+created.docNum); archiveDocToDrive(created,notify);
        if(d.clientName.trim()&&user.role!=="eleve"){ await rememberClient({ name:d.clientName, phone:d.clientPhone, email:d.clientEmail, createdBy:user.name }, clients); reloadClients&&reloadClients(); } }
      else { const upd=await editDocument(d.id,clean); sd(upd); notify(label+" enregistrée"); }
    }catch(e){ console.error(e); notify("Erreur : "+(e.message||e),"error"); }
    finally{ sbusy(false); }
  };
  const del=async()=>{ if(!window.confirm("Supprimer "+(d.docNum||"ce document")+" ?"))return; try{ await removeDocument(d.id); notify("Supprimé"); back(); }catch(e){console.error(e);notify("Erreur : "+(e.message||e),"error");} };
  return (
    <div style={{maxWidth:900,margin:"0 auto"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:20,flexWrap:"wrap",gap:12}}>
        <h2 style={{color:C.txt,fontSize:20,fontWeight:700,margin:0}}>{kind==="estimate"?"🧾":"💶"} {isNew?"Nouvelle "+label.toLowerCase():d.docNum}</h2>
        <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
          {!isNew&&<Btn sm ghost onClick={()=>generateDocPDF(d)} style={{borderColor:"#1d4ed8",color:"#1d4ed8"}}>📄 PDF</Btn>}
          {!isNew&&<Btn sm ghost onClick={()=>archiveDocToDrive(d,notify)} style={{borderColor:"#16a34a",color:"#059669"}}>📁 Drive</Btn>}
          {!isNew&&<Btn sm ghost onClick={()=>smail(true)} style={{borderColor:"#7c3aed",color:"#6d28d9"}}>✉️ Envoyer</Btn>}
          <Btn sm ghost onClick={back}>← Retour</Btn>
        </div>
      </div>
      {mail&&(()=>{
        const or=(orders||[]).find(o=>o.id===d.orderId);
        const mailables=[
          { key:"doc", label:label+" "+(d.docNum||"")+" · "+eur(docTotals(d).ttc), name:d.docNum||label, html:()=>docHTML(d) },
          ...(or?[{ key:"or", label:"Ordre de réparation "+or.orderNum, name:or.orderNum, preselect:false,
                    html:async()=>orderHTML(or, await listOrderPhotos(or.id).catch(()=>[])) }]:[]),
        ];
        return <MailModal mailables={mailables} defaultTo={d.clientEmail||""} clientName={d.clientName}
                 user={user} onClose={()=>smail(false)} notify={notify}/>;
      })()}
      <Crd>
        {kind==="invoice"&&estimates.length>0&&(
          <div style={{marginBottom:8}}>
            <SecTitle>📋 Reprendre une estimation (optionnel)</SecTitle>
            <Sel label="Estimation source" value={srcEst} onChange={fromEstimate} opts={[{v:"",l:"— Aucune —"},...estimates.map(e=>({v:e.id,l:e.docNum+" · "+(e.clientName||e.plate||"")+" · "+eur(docTotals(e).ttc)}))]}/>
            {srcEst&&<p style={{color:"#059669",fontSize:12,marginTop:6}}>✅ Données reprises de l'estimation (client, véhicule, lignes, TVA). Modifiables ci-dessous.</p>}
          </div>
        )}
        <SecTitle>🔗 Lier à un ordre de réparation (optionnel)</SecTitle>
        <Sel label="Ordre" value={d.orderId} onChange={linkOrder} opts={[{v:"",l:"— Aucun (saisie libre) —"},...orders.map(o=>({v:o.id,l:o.orderNum+" · "+(o.clientName||o.plate||"")}))]}/>
        <SecTitle>👤 Client</SecTitle>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))",gap:12}}>
          <ClientPicker clients={clients} name={d.clientName} label="Nom du client *"
            onName={v=>set("clientName",v)}
            onPick={c=>sd(p=>({...p, clientName:c.name, clientPhone:p.clientPhone||c.phone, clientEmail:p.clientEmail||c.email }))}/>
          <Inp label="Téléphone" value={d.clientPhone} onChange={v=>set("clientPhone",v)} placeholder="06 12 34 56 78"/>
          <Inp label="Adresse électronique" value={d.clientEmail||""} onChange={v=>set("clientEmail",v)} placeholder="client@exemple.fr" type="email"/>
        </div>
        <SecTitle>🚗 Véhicule</SecTitle>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:12}}>
          <Inp label="Immatriculation" value={d.plate} onChange={v=>set("plate",v)} placeholder="AB-123-CD"/>
          <Inp label="Marque" value={d.brand} onChange={v=>set("brand",v)}/>
          <Inp label="Modèle" value={d.model} onChange={v=>set("model",v)}/>
          <Inp label="Année" value={d.year} onChange={v=>set("year",v)}/>
          <Inp label="Km" value={d.km} onChange={v=>set("km",v)}/>
          <Inp label="VIN (repère E)" value={d.vin||""} onChange={v=>set("vin",v.toUpperCase())} placeholder="VF3XXXXXXXXXXXXXX" style={{fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace",fontSize:12}}/>
        </div>
        <SecTitle>💶 Tarifs de l'atelier</SecTitle>
        <p style={{color:C.mut,fontSize:12,margin:"0 0 10px"}}>Un clic ajoute la ligne au document ; il ne reste qu'à saisir la quantité (heures, grammes…). Les montants sont repris {isTTC(d)?<b>tels quels : ce sont ceux payés par le client (TTC)</b>:<b>comme des prix hors taxes</b>}.</p>
        {tarifs.length===0&&(
          <p style={{color:C.mut,fontSize:13,margin:"0 0 10px"}}>Aucun tarif enregistré. Un administrateur peut les définir dans <b>Administration → 💶 Tarifs</b>.</p>
        )}
        {tarifGroups(tarifs).map(g=>(
          <div key={g} style={{marginBottom:10}}>
            <div style={{fontSize:11,color:C.mut,fontWeight:700,textTransform:"uppercase",letterSpacing:.4,marginBottom:6}}>{g}</div>
            <div style={{display:"flex",flexWrap:"wrap",gap:8}}>
              {tarifs.filter(t=>t.group===g).map(t=>(
                <button key={t.id} type="button" onClick={()=>addTarif(t)} title={t.label}
                  style={{flex:"1 1 200px",maxWidth:340,textAlign:"left",background:"#f8fafc",border:"1px solid "+C.bdr,borderRadius:8,padding:"8px 10px",cursor:"pointer",color:C.txt,fontFamily:"inherit"}}
                  onMouseEnter={e=>{e.currentTarget.style.borderColor="#3b82f6";e.currentTarget.style.background="#eff6ff";}}
                  onMouseLeave={e=>{e.currentTarget.style.borderColor=C.bdr;e.currentTarget.style.background="#f8fafc";}}>
                  <span style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",gap:8}}>
                    <span style={{fontSize:13,fontWeight:600}}>{t.short||t.label}</span>
                    <span style={{fontSize:13,fontWeight:700,color:t.price===0?"#15803d":"#1d4ed8",whiteSpace:"nowrap"}}>{t.price===0?"Gratuit":eur(t.price)+(t.unit?" / "+t.unit:"")}</span>
                  </span>
                  {t.hint&&<span style={{display:"block",fontSize:11,color:C.mut,marginTop:2}}>{t.hint}</span>}
                </button>
              ))}
            </div>
          </div>
        ))}
        <SecTitle>📋 Lignes (prestations / pièces)</SecTitle>
        <div style={{display:"flex",gap:12,alignItems:"flex-end",flexWrap:"wrap",marginBottom:12}}>
          <div style={{flex:"0 1 320px"}}>
            <Sel label="Prix saisis" value={isTTC(d)?"ttc":"ht"} onChange={v=>set("priceMode",v)}
              opts={[{v:"ttc",l:"TTC — montants payés par le client"},{v:"ht",l:"HT — la TVA s'ajoute au montant"}]}/>
          </div>
          <p style={{flex:"1 1 220px",color:C.mut,fontSize:12,margin:0}}>
            {isTTC(d)
              ? (num(d.tvaRate)>0
                  ? "Le total est la somme des lignes ; la TVA est calculée à l'intérieur de ce montant."
                  : "Le total est la somme des lignes. TVA à 0 % : aucune taxe n'est ajoutée ni décomptée.")
              : "La TVA est ajoutée au total des lignes pour obtenir le montant payé par le client."}
          </p>
        </div>
        <div style={{overflowX:"auto"}}>
         <div style={{minWidth:680,display:"flex",flexDirection:"column",gap:6}}>
          <div style={{display:"flex",gap:8,fontSize:11,color:C.mut,fontWeight:600,padding:"0 4px"}}>
            <span style={{width:118}}>Référence</span><span style={{flex:1}}>Désignation</span><span style={{width:62,textAlign:"right"}}>Qté</span><span style={{width:52}}>Unité</span><span style={{width:88,textAlign:"right"}}>{isTTC(d)?(num(d.tvaRate)>0?"PU TTC":"PU"):"PU HT"}</span><span style={{width:92,textAlign:"right"}}>Total</span><span style={{width:24}}/>
          </div>
          {d.items.map((it,i)=>{const lt=(Number(it.qty)||0)*(Number(it.unitPrice)||0);return(
            <div key={i} style={{display:"flex",gap:8,alignItems:"center"}}>
              <input value={it.ref||""} onChange={e=>setLine(i,"ref",e.target.value)} placeholder="Réf. pièce" style={{width:118,background:"#f1f5f9",border:"1px solid "+C.bdr,borderRadius:6,padding:"7px 9px",color:C.sub,fontSize:12,outline:"none",fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace"}}/>
              <input value={it.label} onChange={e=>setLine(i,"label",e.target.value)} placeholder="Vidange, plaquettes..." style={{flex:1,background:"#f1f5f9",border:"1px solid "+C.bdr,borderRadius:6,padding:"7px 9px",color:C.txt,fontSize:13,outline:"none"}}/>
              <input type="number" step="any" value={it.qty} onChange={e=>setLine(i,"qty",e.target.value)} style={{width:62,background:"#f1f5f9",border:"1px solid "+C.bdr,borderRadius:6,padding:"7px 6px",color:C.txt,fontSize:13,outline:"none",textAlign:"right"}}/>
              <input value={it.unit||""} onChange={e=>setLine(i,"unit",e.target.value)} placeholder="h, g…" style={{width:52,background:"#f1f5f9",border:"1px solid "+C.bdr,borderRadius:6,padding:"7px 6px",color:C.sub,fontSize:12,outline:"none"}}/>
              <input type="number" step="any" value={it.unitPrice} onChange={e=>setLine(i,"unitPrice",e.target.value)} style={{width:88,background:"#f1f5f9",border:"1px solid "+C.bdr,borderRadius:6,padding:"7px 6px",color:C.txt,fontSize:13,outline:"none",textAlign:"right"}}/>
              <span style={{width:92,textAlign:"right",fontSize:13,fontWeight:600,color:C.txt}}>{eur(lt)}</span>
              <button onClick={()=>delLine(i)} style={{width:24,background:"none",border:"none",color:C.mut,cursor:"pointer",fontSize:18}}>×</button>
            </div>
          );})}
          <div><Btn sm ghost onClick={addLine}>+ Ajouter une ligne libre</Btn></div>
         </div>
        </div>
        <div style={{display:"flex",justifyContent:"flex-end",marginTop:14}}>
          <div style={{width:280,display:"flex",flexDirection:"column",gap:6}}>
            {num(d.tvaRate)>0&&<div style={{display:"flex",justifyContent:"space-between",fontSize:13,color:C.sub}}><span>Total HT</span><b style={{color:C.txt}}>{eur(t.ht)}</b></div>}
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",fontSize:13,color:C.sub}}>
              <span style={{display:"flex",alignItems:"center",gap:6}}>TVA <input type="number" value={d.tvaRate} onChange={e=>set("tvaRate",e.target.value)} style={{width:54,background:"#f1f5f9",border:"1px solid "+C.bdr,borderRadius:6,padding:"3px 6px",color:C.txt,fontSize:12,textAlign:"right"}}/>%</span>
              <b style={{color:C.txt}}>{eur(t.tva)}</b>
            </div>
            {num(d.tvaRate)===0&&(
              <div style={{fontSize:11,color:C.mut,textAlign:"right",marginTop:-2}}>
                Le document portera la mention « TVA non applicable - 0% ».
              </div>
            )}
            <div style={{display:"flex",justifyContent:"space-between",fontSize:15,fontWeight:700,color:"#1d4ed8",borderTop:"2px solid "+C.bdr,paddingTop:6}}><span>Total{num(d.tvaRate)>0?" TTC":""}</span><span>{eur(t.ttc)}</span></div>
          </div>
        </div>
        <SecTitle>📝 Notes & validité</SecTitle>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(220px,1fr))",gap:12}}>
          <TA label="Notes" value={d.notes} onChange={v=>set("notes",v)} placeholder="Conditions, remarques..." rows={3}/>
          <Inp label={kind==="estimate"?"Valable jusqu'au":"Échéance de paiement"} value={d.validUntil} onChange={v=>set("validUntil",v)} type="date"/>
        </div>
        {kind==="estimate"&&(
          <div>
            <SecTitle>✍ Signature du client (bon pour accord)</SecTitle>
            <div style={{background:"#f1f5f9",borderRadius:10,padding:16,border:"1px solid "+C.bdr}}>
              {d.signature?(
                <div>
                  <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:8}}>
                    <span style={{color:"#059669",fontSize:13,fontWeight:600}}>✅ Signée</span>
                    <Btn sm ghost onClick={()=>set("signature","")}>Refaire la signature</Btn>
                  </div>
                  <img src={d.signature} alt="Signature" style={{maxHeight:80,background:"#fff",borderRadius:6,padding:4,display:"block"}}/>
                </div>
              ):<SigPad onSave={v=>set("signature",v)}/>}
            </div>
          </div>
        )}
        <div style={{display:"flex",justifyContent:"space-between",gap:10,marginTop:20,paddingTop:16,borderTop:"1px solid "+C.bdr,flexWrap:"wrap"}}>
          <div>{!isNew&&isAdmin&&<Btn ghost danger onClick={del}>Supprimer</Btn>}</div>
          <div style={{display:"flex",gap:10}}>
            <Btn ghost onClick={back}>Annuler</Btn>
            <Btn onClick={save} disabled={busy}>{busy?"Enregistrement…":(isNew?"✅ Créer":"💾 Enregistrer")}</Btn>
          </div>
        </div>
      </Crd>
    </div>
  );
}

// ── Mon compte (admin + enseignant) : mot de passe & statistiques personnelles ──
function AccountPanel({ user, orders, documents, students, notify }) {
  const [p,sp]=useState(""); const [p2,sp2]=useState("");
  const [busy,sb]=useState(false); const [err,se]=useState("");
  const [tours,setTours]=useState(undefined);   // undefined = chargement · null = indisponible
  useEffect(()=>{ let on=true; countInspectionsBy(user.name).then(v=>{ if(on) setTours(v); }); return ()=>{on=false;}; },[user.name]);
  const changePwd=async()=>{
    se("");
    if(p.length<6){se("6 caractères minimum");return;}
    if(p!==p2){se("Les deux mots de passe ne correspondent pas");return;}
    sb(true);
    const { error } = await supabase.auth.updateUser({ password:p });
    sb(false);
    if(error){se(error.message);return;}
    sp(""); sp2(""); notify("Mot de passe modifié");
  };
  const byMe=(v)=>v===user.name;
  const myEst=documents.filter(d=>d.kind==="estimate"&&byMe(d.createdBy));
  const myInv=documents.filter(d=>d.kind==="invoice"&&byMe(d.createdBy));
  const rs=ROLE_STYLE[user.role]||{bg:"#e2e8f0",cl:C.sub};
  const stats=[
    {l:"Élèves créés",v:students.filter(s=>s.createdBy===user.id).length,c:"#15803d"},
    {l:"OR suivis (référent)",v:orders.filter(o=>byMe(o.teacher)).length,c:"#2563eb"},
    {l:"OR créés par moi",v:orders.filter(o=>byMe(o.createdBy)).length,c:"#1d4ed8"},
    {l:"OR terminés (référent)",v:orders.filter(o=>byMe(o.teacher)&&o.status==="termine").length,c:"#059669"},
    {l:"Tours de véhicule validés",v:tours===undefined?"…":(tours===null?"—":tours),c:"#c2410c"},
    {l:"Estimations établies",v:myEst.length,c:"#7c3aed"},
    {l:"dont signées client",v:myEst.filter(d=>d.signature).length,c:"#059669"},
    {l:"Factures établies",v:myInv.length,c:"#b45309"},
    {l:"Total facturé TTC",v:eur(myInv.reduce((a,d)=>a+docTotals(d).ttc,0)),c:"#1d4ed8"},
  ];
  return (
    <div style={{maxWidth:900,margin:"0 auto",display:"flex",flexDirection:"column",gap:16}}>
      <h2 style={{color:C.txt,fontSize:20,fontWeight:700,margin:0}}>👤 Mon compte</h2>
      <Crd>
        <div style={{display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}>
          <span style={{color:C.txt,fontWeight:700,fontSize:16}}>{user.name}</span>
          <span style={{fontSize:11,padding:"2px 8px",borderRadius:999,fontWeight:600,background:rs.bg,color:rs.cl}}>{roleLabel(user.role)}</span>
        </div>
      </Crd>

      <div>
        <h3 style={{color:"#2563eb",fontSize:14,fontWeight:700,marginBottom:10}}>📊 Mes statistiques</h3>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(170px,1fr))",gap:12}}>
          {stats.map(st=>(
            <Crd key={st.l} style={{textAlign:"center"}}>
              <div style={{fontSize:st.l.startsWith("Total")?22:34,fontWeight:700,color:st.c}}>{st.v}</div>
              <div style={{fontSize:12,color:C.sub,marginTop:4}}>{st.l}</div>
            </Crd>
          ))}
        </div>
        {tours===null&&<p style={{color:C.mut,fontSize:12,marginTop:8}}>Les tours de véhicule proviennent de l'application de réception ; la donnée n'est pas accessible pour l'instant.</p>}
      </div>

      <Crd>
        <h3 style={{color:"#2563eb",fontSize:14,fontWeight:700,marginBottom:12}}>🔑 Modifier mon mot de passe</h3>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))",gap:12,marginBottom:12}}>
          <Inp label="Nouveau mot de passe" value={p} onChange={sp} type="password" placeholder="6 caractères min."/>
          <Inp label="Confirmer" value={p2} onChange={sp2} type="password" placeholder="••••••••"/>
        </div>
        {err&&<p style={{color:"#dc2626",fontSize:13,margin:"0 0 10px"}}>{err}</p>}
        <Btn sm onClick={changePwd} disabled={busy}>{busy?"Enregistrement…":"Modifier le mot de passe"}</Btn>
      </Crd>
    </div>
  );
}

export default function DMSApp() {
  const { user:cu, ready, recovery, clearRecovery } = useSession();
  const { orders, addOrder, editOrder, removeOrder } = useOrders(cu?.id);
  const { students, reloadStudents } = useStudents(cu?.id);
  const { documents, addDocument, editDocument, removeDocument } = useDocuments(cu?.id);
  const { tariffs, reloadTariffs } = useTariffs(cu?.id);
  const { vehicleHistory, addVh, editVh, removeVh } = useVehicleHistory(cu?.id);
  const { clients, reloadClients } = useClients(cu?.id);
  const photoIdx = usePhotoIndex(cu?.id);
  const { clientVehicles: cVehicles, reloadClientVehicles } = useClientVehicles(cu?.id);
  const { reminders, addRem, editRem, removeRem } = useReminders(cu?.id);
  const { rdvs, addRdv, editRdv, removeRdv } = useAppointments(cu?.id);
  const { fermetures, fermer, rouvrir } = useClosures(cu?.id);
  const rdvOps = useMemo(() => ({ addRdv, editRdv, removeRdv, fermer, rouvrir }), [addRdv, editRdv, removeRdv, fermer, rouvrir]);
  const [rdvPrefill,srp]=useState(null);      // rendez-vous à prendre (depuis le fichier client)
  const [orderPrefill,sop]=useState(null);    // ordre à créer (accueil d'un rendez-vous)
  const remOps = useMemo(() => ({ addRem, editRem, removeRem }), [addRem, editRem, removeRem]);
  // Dossiers du fichier client (état des échéances), partagés par le menu, le tableau de bord et la fiche.
  const dossiers = useMemo(() => dossiersClients({ clients, cVehicles, orders, documents, history: vehicleHistory, reminders }, aujourdhui()),
    [clients, cVehicles, orders, documents, vehicleHistory, reminders]);
  const aRelancer = dossiers.liste.filter(d => d.niv === "retard" || d.niv === "bientot")
    .sort((a, b) => NIV[a.niv].r - NIV[b.niv].r || a.top.etat.rang - b.top.etat.rang);
  const alertes = { r: aRelancer.filter(d => d.niv === "retard").length, o: aRelancer.filter(d => d.niv === "bientot").length };
  const [ficheClient,sfc]=useState(null);
  const [staff,setStaff]=useState([]);
  const [page,sp]=useState("dashboard");
  const [selId,ssi]=useState(null); const [sideOpen,sso]=useState(false);
  const [selDoc,ssd]=useState(null); const [docKind,sdk]=useState("estimate");
  const openDoc=(id,kind)=>{ ssd(id); sdk(kind); sp("doc-form"); sso(false); };
  const newDoc=(kind)=>{ ssd(null); sdk(kind); sp("doc-form"); sso(false); };
  const [notif,sn]=useState(null);
  const isDesktop=useDesktop();
  const notify=useCallback((msg,type)=>{sn({msg,type:type||"success"});setTimeout(()=>sn(null),3500);},[]);
  const reloadStaff=useCallback(()=>{ listStaff().then(setStaff).catch(e=>console.error(e)); },[]);
  useEffect(()=>{ if(cu) reloadStaff(); },[cu,reloadStaff]);
  const nav=p=>{sp(p);sso(false);if(p==="clients")sfc(null);if(p==="planning")srp(null);if(p==="new-order")sop(null);};
  const prendreRdv=x=>{srp(x);sp("planning");sso(false);};
  const accueillir=r=>{
    if(r.status!=="prevu"){notify("Ce rendez-vous a déjà été accueilli","error");return;}
    sop({rdvId:r.id,rdvDay:r.day,rdvTime:r.time,clientName:r.clientName,clientPhone:r.clientPhone,clientEmail:r.clientEmail,
    plate:r.plate,brand:r.brand,model:r.model,reason:r.reason});sp("new-order");sso(false);};
  const ouvrirClient=id=>{sfc(id);sp("clients");sso(false);};
  const logout=async()=>{ await supabase.auth.signOut(); sp("dashboard"); ssi(null); };
  if(!ready)return(<div style={{minHeight:"100vh",display:"flex",alignItems:"center",justifyContent:"center",background:C.bg,color:C.sub,fontFamily:"system-ui,sans-serif"}}>Chargement…</div>);
  if(recovery)return<ResetPasswordView notify={notify} onDone={async()=>{clearRecovery();await supabase.auth.signOut();}}/>;
  if(!cu)return<LoginView/>;
  const isStaff=cu.role!=="eleve"; const isAdmin=cu.role==="admin";
  const rs=ROLE_STYLE[cu.role]||{bg:"#e2e8f0",cl:C.sub};
  const renderPage=()=>{
    if(page==="dashboard")    return<Dashboard orders={orders} nav={nav} selOrd={ssi} photoIdx={photoIdx.parOrdre} echeances={isStaff?aRelancer:null} ouvrirClient={ouvrirClient} rdvs={rdvs} fermetures={fermetures} accueillir={accueillir}/>;
    if(page==="planning")     return <PlanningView key={rdvPrefill?"rdv-prerempli":"planning"} rdvs={rdvs} fermetures={fermetures} orders={orders} clients={clients} cVehicles={cVehicles} reloadClients={reloadClients} reloadCVehicles={reloadClientVehicles} ops={rdvOps} user={cu} nav={nav} selOrd={ssi} accueillir={accueillir} notify={notify} prefill={rdvPrefill}/>;
    if(page==="clients")      return isStaff?<FichierClient dossiers={dossiers} sel={ficheClient} setSel={sfc} clients={clients} cVehicles={cVehicles} reloadClients={reloadClients} reloadCVehicles={reloadClientVehicles} orders={orders} remOps={remOps} addVh={addVh} editVh={editVh} removeVh={removeVh} user={cu} nav={nav} selOrd={ssi} openDoc={openDoc} notify={notify} rdvs={rdvs} prendreRdv={prendreRdv}/>:null;
    if(page==="orders")       return<OrdersList orders={orders} nav={nav} selOrd={ssi} photoIdx={photoIdx.parOrdre}/>;
    if(page==="vehicles")     return <VehiclesView orders={orders} documents={documents} vehicleHistory={vehicleHistory} clients={clients} cVehicles={cVehicles} user={cu} nav={nav} selOrd={ssi} openDoc={openDoc} addVh={addVh} editVh={editVh} removeVh={removeVh} notify={notify}/>;
    if(page==="new-order")    return <NewOrderForm addOrder={addOrder} teachers={staff} students={students} clients={clients} reloadClients={reloadClients} cVehicles={cVehicles} reloadCVehicles={reloadClientVehicles} photosPret={photoIdx.pret} user={cu} nav={nav} selOrd={ssi} notify={notify}
      presents={vehiculesPresents(orders)} prefill={orderPrefill}
      onCreated={orderPrefill?.rdvId?(o=>accueillirRdv(orderPrefill.rdvId,o.id)):null}/>;
    if(page==="order-detail") return selId?<OrderDetail orderId={selId} orders={orders} documents={documents} editOrder={editOrder} removeOrder={removeOrder} isAdmin={isAdmin} user={cu} nav={nav} notify={notify} students={students} photosPret={photoIdx.pret}/>:null;
    if(page==="estimates")    return <DocsList kind="estimate" documents={documents} openDoc={openDoc} newDoc={()=>newDoc("estimate")}/>;
    if(page==="invoices")     return <DocsList kind="invoice" documents={documents} openDoc={openDoc} newDoc={()=>newDoc("invoice")}/>;
    if(page==="doc-form")     return <DocForm kind={docKind} initial={selDoc?documents.find(d=>d.id===selDoc):null} orders={orders} documents={documents} tariffs={tariffs} clients={clients} reloadClients={reloadClients} addDocument={addDocument} editDocument={editDocument} removeDocument={removeDocument} isAdmin={isAdmin} user={cu} nav={nav} notify={notify}/>;
    if(page==="history")      return<HistoryView orders={orders} documents={documents} nav={nav} selOrd={ssi} openDoc={openDoc}/>;
    if(page==="account")      return isStaff?<AccountPanel user={cu} orders={orders} documents={documents} students={students} notify={notify}/>:null;
    if(page==="admin")        return isStaff?<AdminPanel students={students} staff={staff} orders={orders} tariffs={tariffs} reloadTariffs={reloadTariffs} clients={clients} reloadClients={reloadClients} cVehicles={cVehicles} reloadCVehicles={reloadClientVehicles} isAdmin={isAdmin} notify={notify} reloadStudents={reloadStudents} reloadStaff={reloadStaff} currentId={cu.id} user={cu}/>:null;
    return null;
  };
  return (
    <div style={{minHeight:"100vh",display:"flex",background:C.bg,color:C.txt,fontFamily:"system-ui,-apple-system,sans-serif"}}>
      {notif&&(
        <div style={{position:"fixed",top:16,right:16,zIndex:100,padding:"12px 18px",borderRadius:10,background:notif.type==="success"?"#052e16":"#450a0a",border:"1px solid "+(notif.type==="success"?"#16a34a":"#dc2626"),color:"#fff",fontSize:14,fontWeight:500,boxShadow:"0 8px 25px rgba(0,0,0,.5)",maxWidth:320}}>
          {notif.type==="success"?"✅":"❌"} {notif.msg}
        </div>
      )}
      {sideOpen&&!isDesktop&&<div onClick={()=>sso(false)} style={{position:"fixed",inset:0,background:"rgba(0,0,0,.6)",zIndex:48}}/>}
      <div style={{position:isDesktop?"sticky":"fixed",top:0,left:0,height:"100vh",zIndex:49,flexShrink:0,transform:isDesktop||sideOpen?"none":"translateX(-100%)",transition:"transform .25s ease"}}>
        <Sidebar user={cu} page={page} nav={nav} logout={logout} alertes={isStaff?alertes:null}/>
      </div>
      <div style={{flex:1,display:"flex",flexDirection:"column",minWidth:0}}>
        <header style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"12px 16px",background:C.hdr,borderBottom:"1px solid "+C.bdr,position:"sticky",top:0,zIndex:30}}>
          <div style={{display:"flex",alignItems:"center",gap:12}}>
            {!isDesktop&&<button onClick={()=>sso(true)} style={{position:"relative",background:"none",border:"none",color:C.sub,cursor:"pointer",fontSize:22,padding:"2px 6px",lineHeight:1}}>☰
              {isStaff&&(alertes.r>0||alertes.o>0)&&<span style={{position:"absolute",top:0,right:0,width:10,height:10,borderRadius:"50%",background:alertes.r>0?"#dc2626":"#f97316",border:"2px solid "+C.hdr}}/>}
            </button>}
            <div style={{display:"flex",alignItems:"center",gap:8}}><img src={LOGO} alt="" style={{width:28,height:28,borderRadius:"50%",flexShrink:0}}/><div><div style={{color:"#3b82f6",fontWeight:700,fontSize:14}}>DMS – Atelier BTS MV</div><div style={{color:C.mut,fontSize:11}}>Lycée Gallieni</div></div></div>
          </div>
          <div style={{display:"flex",alignItems:"center",gap:8}}>
            {isDesktop&&<span style={{color:C.sub,fontSize:13}}>{cu.name}</span>}
            <span style={{fontSize:11,padding:"3px 10px",borderRadius:999,fontWeight:600,background:rs.bg,color:rs.cl}}>{roleLabel(cu.role)}</span>
          </div>
        </header>
        <main style={{flex:1,padding:16,overflowY:"auto"}}>{renderPage()}</main>
      </div>
      <style>{`*{box-sizing:border-box;margin:0;}input[type=checkbox]{cursor:pointer;width:16px;height:16px;}::-webkit-scrollbar{width:6px;}::-webkit-scrollbar-track{background:#e2e8f0;}::-webkit-scrollbar-thumb{background:#334155;border-radius:3px;}`}</style>
    </div>
  );
}