import { supabase } from "./supabase";

// ── Adaptateurs DB (snake_case) ↔ App (camelCase) ──────────────────────────
// Les composants attendent la forme camelCase historique (o.orderNum,
// o.clientName, o.students en CHAÎNE, o.tasks en tableau). On convertit ici
// pour ne pas toucher au JSX existant.

const camelToSnake = (s) => s.replace(/[A-Z]/g, (m) => "_" + m.toLowerCase());
const DATE_COLS = new Set(["entry_date", "exit_date", "first_reg"]);
// Champs qui n'existent pas en base ou gérés par la DB → jamais écrits.
const SKIP_WRITE = new Set(["id", "orderNum", "students", "createdAt"]);

export function rowToOrder(r) {
  return {
    id: r.id,
    orderNum: r.order_num,
    fileRef: r.file_ref || "",
    plate: r.plate, brand: r.brand, model: r.model,
    year: r.year || "", km: r.km || "",
    vin: r.vin || "",
    firstReg: r.first_reg || "",        // 1re mise en circulation (repère B)
    vtype: r.vtype,
    clientName: r.client_name || "", clientPhone: r.client_phone || "", clientEmail: r.client_email || "",
    teacher: r.teacher || "",
    // affichage attendu : chaîne "Nom1, Nom2"
    students: Array.isArray(r.assigned_students) ? r.assigned_students.join(", ") : "",
    // tableau brut pour l'édition de l'affectation
    assignedStudents: Array.isArray(r.assigned_students) ? r.assigned_students : [],
    reason: r.reason || "",
    entryDate: r.entry_date || "", entryTime: r.entry_time || "",
    exitDate: r.exit_date || "", exitTime: r.exit_time || "", exitCondition: r.exit_condition || "",
    status: r.status,
    tasks: Array.isArray(r.tasks) ? r.tasks : [],
    observations: r.observations || "", additionalSales: r.additional_sales || "",
    signature: r.signature || "",
    // OR « véhicule électrique / hybride » : null sur un OR standard
    ev: r.ev || null,
    createdBy: r.created_by || "",
    createdAt: r.created_at,
  };
}

// patch/objet App → ligne DB. Ne pose que les clés fournies (update partiel).
// `assignedStudents` (tableau) → colonne `assigned_students`.
function orderToRow(o) {
  const row = {};
  for (const [k, v] of Object.entries(o)) {
    if (SKIP_WRITE.has(k)) continue;
    const col = camelToSnake(k);
    row[col] = DATE_COLS.has(col) ? (v || null) : v;
  }
  return row;
}


// ── Ordres ─────────────────────────────────────────────────────────────────
export async function listOrders() {
  const { data, error } = await supabase
    .from("orders").select("*").order("created_at", { ascending: false });
  if (error) throw error;
  return data.map(rowToOrder);
}
export async function insertOrder(o) {
  const { data, error } = await supabase
    .from("orders").insert(orderToRow(o)).select().single();
  if (error) throw error;
  return rowToOrder(data);
}
export async function updateOrder(id, patch) {
  const { data, error } = await supabase
    .from("orders").update(orderToRow(patch)).eq("id", id).select().single();
  if (error) throw error;
  return rowToOrder(data);
}
export async function deleteOrder(id) {
  const { error } = await supabase.from("orders").delete().eq("id", id);
  if (error) throw error;
}

// ── Documents : Estimations (devis) & Factures (staff uniquement) ───────────
export function rowToDoc(r) {
  return {
    id: r.id, kind: r.kind, docNum: r.doc_num, orderId: r.order_id || "",
    clientName: r.client_name || "", clientPhone: r.client_phone || "", clientEmail: r.client_email || "",
    plate: r.plate || "", brand: r.brand || "", model: r.model || "",
    year: r.year || "", km: r.km || "", vin: r.vin || "",
    items: Array.isArray(r.items) ? r.items : [],
    tvaRate: r.tva_rate != null ? Number(r.tva_rate) : 20,
    // 'ttc' : prix saisis TVA incluse · 'ht' : TVA ajoutée (documents antérieurs)
    priceMode: r.price_mode === "ttc" ? "ttc" : "ht",
    signature: r.signature || "", notes: r.notes || "",
    validUntil: r.valid_until || "",
    createdBy: r.created_by || "", createdAt: r.created_at,
  };
}
function docToRow(o) {
  const row = {};
  for (const [k, v] of Object.entries(o)) {
    if (["id", "docNum", "createdAt"].includes(k)) continue;
    const col = camelToSnake(k);
    if (col === "order_id") { row.order_id = v || null; continue; }
    if (col === "valid_until") { row.valid_until = v || null; continue; }
    row[col] = v;
  }
  return row;
}
export async function listDocuments() {
  const { data, error } = await supabase.from("documents").select("*").order("created_at", { ascending: false });
  if (error) throw error;
  return data.map(rowToDoc);
}
export async function insertDocument(o) {
  const { data, error } = await supabase.from("documents").insert(docToRow(o)).select().single();
  if (error) throw error;
  return rowToDoc(data);
}
export async function updateDocument(id, patch) {
  const { data, error } = await supabase.from("documents").update(docToRow(patch)).eq("id", id).select().single();
  if (error) throw error;
  return rowToDoc(data);
}
export async function deleteDocument(id) {
  const { error } = await supabase.from("documents").delete().eq("id", id);
  if (error) throw error;
}

// ── Base clients ────────────────────────────────────────────────────────────
// Lecture : tous ; écriture : enseignants et administrateurs (RLS).
export function rowToClient(r) {
  return {
    id: r.id, name: r.name || "", phone: r.phone || "", email: r.email || "",
    notes: r.notes || "", createdBy: r.created_by || "",
  };
}
function clientToRow(c) {
  const row = {};
  for (const k of ["name", "phone", "email", "notes", "createdBy"])
    if (k in c) row[camelToSnake(k)] = (c[k] ?? "").trim ? (c[k] ?? "").trim() : c[k];
  return row;
}
export async function listClients() {
  const { data, error } = await supabase.from("clients").select("*").order("name");
  if (error) throw error;
  return data.map(rowToClient);
}
export async function insertClient(c) {
  const { data, error } = await supabase.from("clients").insert(clientToRow(c)).select().single();
  if (error) throw error;
  return rowToClient(data);
}
export async function updateClient(id, patch) {
  const { data, error } = await supabase.from("clients").update(clientToRow(patch)).eq("id", id).select().single();
  if (error) throw error;
  return rowToClient(data);
}
export async function deleteClient(id) {
  const { error } = await supabase.from("clients").delete().eq("id", id);
  if (error) throw error;
}
// Enregistre le client s'il est nouveau, complète ses coordonnées s'il existe
// déjà mais qu'elles manquent. Silencieux en cas d'échec : ne doit jamais
// empêcher la création de l'ordre.
export async function rememberClient({ name, phone, email, createdBy }, known) {
  const n = (name || "").trim();
  if (!n) return null;
  try {
    const existing = (known || []).find((c) => c.name.toLowerCase() === n.toLowerCase());
    if (!existing) return await insertClient({ name: n, phone, email, createdBy });
    const patch = {};
    if (phone && !existing.phone) patch.phone = phone;
    if (email && !existing.email) patch.email = email;
    return Object.keys(patch).length ? await updateClient(existing.id, patch) : existing;
  } catch (e) {
    console.warn("[DMS] base clients non mise à jour", e?.message || e);
    return null;
  }
}

// ── Véhicules rattachés aux clients ─────────────────────────────────────────
const plateCle = (p) => String(p ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
export function rowToCv(r) {
  return {
    id: r.id, clientId: r.client_id, plate: r.plate || "", brand: r.brand || "",
    model: r.model || "", vin: r.vin || "", firstReg: r.first_reg || "", notes: r.notes || "",
  };
}
function cvToRow(v) {
  const row = {};
  if ("clientId" in v) row.client_id = v.clientId;
  for (const k of ["plate", "brand", "model", "vin", "notes"]) if (k in v) row[k] = (v[k] ?? "").trim();
  if ("firstReg" in v) row.first_reg = v.firstReg || null;
  return row;
}
export async function listClientVehicles() {
  const { data, error } = await supabase.from("client_vehicles").select("*").order("plate");
  if (error) throw error;
  return data.map(rowToCv);
}
export async function insertClientVehicle(v) {
  const { data, error } = await supabase.from("client_vehicles").insert(cvToRow(v)).select().single();
  if (error) throw error;
  return rowToCv(data);
}
export async function updateClientVehicle(id, patch) {
  const { data, error } = await supabase.from("client_vehicles").update(cvToRow(patch)).eq("id", id).select().single();
  if (error) throw error;
  return rowToCv(data);
}
export async function deleteClientVehicle(id) {
  const { error } = await supabase.from("client_vehicles").delete().eq("id", id);
  if (error) throw error;
}
// Rattache le véhicule au client s'il ne l'est pas déjà, complète ses
// caractéristiques manquantes sinon. Silencieux : ne doit jamais bloquer un OR.
export async function rememberVehicle(v, known) {
  const cle = plateCle(v.plate);
  if (!cle || !v.clientId) return null;
  try {
    const existing = (known || []).find((x) => plateCle(x.plate) === cle);
    if (!existing) return await insertClientVehicle(v);
    const patch = {};
    if (existing.clientId !== v.clientId) patch.clientId = v.clientId;   // changement de propriétaire
    for (const k of ["brand", "model", "vin"]) if (v[k] && !existing[k]) patch[k] = v[k];
    if (v.firstReg && !existing.firstReg) patch.firstReg = v.firstReg;
    return Object.keys(patch).length ? await updateClientVehicle(existing.id, patch) : existing;
  } catch (e) {
    console.warn("[DMS] véhicule non rattaché au client", e?.message || e);
    return null;
  }
}

// ── Historique d'entretien des véhicules ────────────────────────────────────
// Lecture : tous ; écriture : enseignants et administrateurs (RLS).
export function rowToVh(r) {
  return {
    id: r.id, plate: r.plate || "", brand: r.brand || "", model: r.model || "", vin: r.vin || "",
    date: r.date || "", km: r.km || "", kind: r.kind || "entretien",
    label: r.label || "", details: r.details || "",
    createdBy: r.created_by || "", createdAt: r.created_at,
  };
}
function vhToRow(v) {
  const row = {};
  for (const k of ["plate", "brand", "model", "vin", "km", "kind", "label", "details", "createdBy"])
    if (k in v) row[camelToSnake(k)] = v[k];
  if ("date" in v) row.date = v.date || null;
  return row;
}
export async function listVehicleHistory() {
  const { data, error } = await supabase
    .from("vehicle_history").select("*").order("date", { ascending: false, nullsFirst: false });
  if (error) throw error;
  return data.map(rowToVh);
}
export async function insertVehicleHistory(v) {
  const { data, error } = await supabase.from("vehicle_history").insert(vhToRow(v)).select().single();
  if (error) throw error;
  return rowToVh(data);
}
export async function updateVehicleHistory(id, patch) {
  const { data, error } = await supabase.from("vehicle_history").update(vhToRow(patch)).eq("id", id).select().single();
  if (error) throw error;
  return rowToVh(data);
}
export async function deleteVehicleHistory(id) {
  const { error } = await supabase.from("vehicle_history").delete().eq("id", id);
  if (error) throw error;
}

// ── Échéances du fichier client (contrôle technique, révision, courroie…) ───
// Lecture et écriture : enseignants et administrateurs (RLS).
const kmInt = (v) => {
  const n = parseInt(String(v ?? "").replace(/\D/g, ""), 10);
  return Number.isFinite(n) ? n : null;
};
export function rowToReminder(r) {
  return {
    id: r.id, clientId: r.client_id, plate: r.plate || "", kind: r.kind || "autre",
    label: r.label || "", dueDate: r.due_date || "", dueKm: r.due_km ?? null, note: r.note || "",
    done: !!r.done, doneAt: r.done_at || "", doneKm: r.done_km ?? null, doneBy: r.done_by || "",
    createdBy: r.created_by || "", createdAt: r.created_at,
  };
}
function reminderToRow(x) {
  const row = {};
  if ("clientId" in x) row.client_id = x.clientId;
  for (const k of ["plate", "kind", "label", "note", "doneBy", "createdBy"])
    if (k in x) row[camelToSnake(k)] = String(x[k] ?? "").trim();
  if ("done" in x) row.done = !!x.done;
  if ("dueDate" in x) row.due_date = x.dueDate || null;
  if ("doneAt" in x) row.done_at = x.doneAt || null;
  if ("dueKm" in x) row.due_km = kmInt(x.dueKm);
  if ("doneKm" in x) row.done_km = kmInt(x.doneKm);
  return row;
}
export async function listReminders() {
  const { data, error } = await supabase
    .from("reminders").select("*").order("due_date", { ascending: true, nullsFirst: false });
  if (error) throw error;
  return data.map(rowToReminder);
}
export async function insertReminder(x) {
  const { data, error } = await supabase.from("reminders").insert(reminderToRow(x)).select().single();
  if (error) throw error;
  return rowToReminder(data);
}
export async function updateReminder(id, patch) {
  const { data, error } = await supabase.from("reminders").update(reminderToRow(patch)).eq("id", id).select().single();
  if (error) throw error;
  return rowToReminder(data);
}
export async function deleteReminder(id) {
  const { error } = await supabase.from("reminders").delete().eq("id", id);
  if (error) throw error;
}

// ── Planning des rendez-vous (lecture : tous ; écriture : enseignants / admin) ─
// Statuts : prevu, arrive, annule, attente (liste d'attente, sans jour).
export function rowToRdv(r) {
  return {
    id: r.id, day: r.day || "", time: r.time || "", clientId: r.client_id || null,
    clientName: r.client_name || "", clientPhone: r.client_phone || "", clientEmail: r.client_email || "",
    plate: r.plate || "", brand: r.brand || "", model: r.model || "", reason: r.reason || "", note: r.note || "",
    status: r.status || "prevu", orderId: r.order_id || null, createdBy: r.created_by || "", createdAt: r.created_at,
    // Demande d'entrée envoyée au DDFPT : quand, par qui, pour quel jour / quelle heure.
    ddfptSentAt: r.ddfpt_sent_at || "", ddfptSentBy: r.ddfpt_sent_by || "",
    ddfptDay: r.ddfpt_day || "", ddfptTime: r.ddfpt_time || "",
  };
}
function rdvToRow(x) {
  const row = {};
  for (const k of ["time", "clientName", "clientPhone", "clientEmail", "plate", "brand", "model", "reason", "note", "status", "createdBy", "ddfptSentBy", "ddfptTime"])
    if (k in x) row[camelToSnake(k)] = String(x[k] ?? "").trim();
  if ("day" in x) row.day = x.day || null;              // null : client en liste d'attente
  if ("ddfptSentAt" in x) row.ddfpt_sent_at = x.ddfptSentAt || null;
  if ("ddfptDay" in x) row.ddfpt_day = x.ddfptDay || null;
  if ("clientId" in x) row.client_id = x.clientId || null;
  if ("orderId" in x) row.order_id = x.orderId || null;
  return row;
}
export async function listAppointments() {
  const { data, error } = await supabase.from("appointments").select("*")
    .order("day", { ascending: true }).order("time", { ascending: true });
  if (error) throw error;
  return data.map(rowToRdv);
}
export async function insertAppointment(x) {
  const { data, error } = await supabase.from("appointments").insert(rdvToRow(x)).select().single();
  if (error) throw error;
  return rowToRdv(data);
}
export async function updateAppointment(id, patch) {
  const { data, error } = await supabase.from("appointments").update(rdvToRow(patch)).eq("id", id).select().single();
  if (error) throw error;
  return rowToRdv(data);
}
export async function deleteAppointment(id) {
  const { error } = await supabase.from("appointments").delete().eq("id", id);
  if (error) throw error;
}
// Accueil d'un rendez-vous : le marque « arrivé » et le lie à l'ordre créé.
// Fonction SQL accessible à tout compte connecté (étudiants compris), qui ne
// permet que cela ; les autres modifications restent réservées au personnel.
export async function accueillirRdv(rdvId, orderId) {
  const { error } = await supabase.rpc("accueillir_rdv", { p_rdv: rdvId, p_order: orderId });
  if (error) throw error;
}
// Jours d'atelier fermés
export async function listClosures() {
  const { data, error } = await supabase.from("workshop_closures").select("*").order("day");
  if (error) throw error;
  return data.map((r) => ({ day: r.day, reason: r.reason || "", createdBy: r.created_by || "" }));
}
export async function closeDay(day, reason, createdBy) {
  const { error } = await supabase.from("workshop_closures")
    .upsert({ day, reason: String(reason || "").trim(), created_by: createdBy || "" });
  if (error) throw error;
}
export async function reopenDay(day) {
  const { error } = await supabase.from("workshop_closures").delete().eq("day", day);
  if (error) throw error;
}

// ── Tarifs de l'atelier (lecture : tout le monde ; écriture : admin via RLS) ─
export function rowToTariff(r) {
  return {
    id: r.id, group: r.grp || "", short: r.short || "", label: r.label || "",
    hint: r.hint || "", price: r.price != null ? Number(r.price) : 0,
    unit: r.unit || "", pos: r.pos ?? 0, active: r.active !== false,
  };
}
function tariffToRow(t) {
  const row = {};
  if ("group" in t) row.grp = t.group;
  for (const k of ["short", "label", "hint", "unit", "pos", "active"]) if (k in t) row[k] = t[k];
  if ("price" in t) row.price = Number(t.price) || 0;
  return row;
}
export async function listTariffs() {
  const { data, error } = await supabase
    .from("tariffs").select("*").order("grp").order("pos").order("short");
  if (error) throw error;
  return data.map(rowToTariff);
}
export async function insertTariff(t) {
  const { data, error } = await supabase.from("tariffs").insert(tariffToRow(t)).select().single();
  if (error) throw error;
  return rowToTariff(data);
}
export async function updateTariff(id, patch) {
  const { data, error } = await supabase.from("tariffs").update(tariffToRow(patch)).eq("id", id).select().single();
  if (error) throw error;
  return rowToTariff(data);
}
export async function deleteTariff(id) {
  const { error } = await supabase.from("tariffs").delete().eq("id", id);
  if (error) throw error;
}

// ── Élèves = profils role='eleve' (comptes « Étudiant Technicien ») ─────────
export async function listStudents() {
  const { data, error } = await supabase
    .from("profiles").select("id,name,grp,identifier,created_by").eq("role", "eleve").order("identifier");
  if (error) throw error;
  return data.map((p) => ({ id: p.id, name: p.name, group: p.grp || "", identifier: p.identifier || "", createdBy: p.created_by || null }));
}

// Tours de véhicule (table `inspections` de l'app réception — même projet Supabase).
// Renvoie le nombre de tours FINALISÉS par cet utilisateur, ou null si indisponible.
export async function countInspectionsBy(userName) {
  try {
    const { count, error } = await supabase
      .from("inspections").select("*", { count: "exact", head: true })
      .eq("status", "finalise").eq("created_by", userName);
    if (error) throw error;
    return count || 0;
  } catch (e) {
    console.warn("[DMS] tours de véhicule indisponibles", e?.message || e);
    return null;
  }
}

// Gestion des comptes élèves via l'Edge Function « manage-students » (admin only).
// Le jeton de l'utilisateur est joint automatiquement par supabase-js.
async function callManageStudents(body) {
  const { data, error } = await supabase.functions.invoke("manage-students", { body });
  if (error) throw error;                       // réseau / 5xx
  if (!data?.ok) throw new Error(data?.error || "Erreur inconnue");
  return data;
}
// Crée un compte élève ; renvoie { identifier, id, name, grp }. L'identifiant est auto-généré.
export const createStudent = ({ name, group, password }) =>
  callManageStudents({ action: "create", name, grp: group, password });
// Crée un compte enseignant avec identifiant + pseudo choisis. Renvoie { identifier, id, name }.
export const createTeacher = ({ identifier, name, password }) =>
  callManageStudents({ action: "create_teacher", identifier, name, password });
// Suppression / réinitialisation : fonctionnent pour tout compte (élève ou enseignant).
export const deleteAccount = (id) => callManageStudents({ action: "delete", id });
export const resetPassword = (id, password) =>
  callManageStudents({ action: "reset_password", id, password });

// ── Photos d'état d'entrée ──────────────────────────────────────────────────
// Originaux sur le Drive ; la table ne garde qu'une miniature et le lien.
export function rowToPhoto(r) {
  return {
    id: r.id, orderId: r.order_id, zone: r.zone || "", label: r.label || "",
    damage: !!r.damage, note: r.note || "", thumb: r.thumb || "",
    driveId: r.drive_id || "", driveUrl: r.drive_url || "", folderUrl: r.folder_url || "",
    takenAt: r.taken_at || r.created_at, createdBy: r.created_by || "",
    atIntake: !!r.at_intake,
  };
}
function photoToRow(p) {
  const row = {};
  for (const k of ["orderId", "zone", "label", "damage", "note", "thumb", "driveId", "driveUrl", "folderUrl", "createdBy", "atIntake"])
    if (k in p) row[camelToSnake(k)] = p[k];
  if ("takenAt" in p) row.taken_at = p.takenAt || null;
  return row;
}
export async function listOrderPhotos(orderId) {
  const { data, error } = await supabase
    .from("order_photos").select("*").eq("order_id", orderId).order("taken_at");
  if (error) throw error;
  return data.map(rowToPhoto);
}
// Index léger (sans les miniatures) : sert aux pastilles « 📸 n » des listes.
// Échoue si la table n'existe pas encore → l'app masque alors la fonction.
export async function listPhotoIndex() {
  const { data, error } = await supabase.from("order_photos").select("order_id,damage");
  if (error) throw error;
  return data.map((r) => ({ orderId: r.order_id, damage: !!r.damage }));
}
export async function insertOrderPhoto(p) {
  const { data, error } = await supabase.from("order_photos").insert(photoToRow(p)).select().single();
  if (error) throw error;
  return rowToPhoto(data);
}
export async function updateOrderPhoto(id, patch) {
  const { data, error } = await supabase.from("order_photos").update(photoToRow(patch)).eq("id", id).select().single();
  if (error) throw error;
  return rowToPhoto(data);
}
export async function deleteOrderPhoto(id) {
  const { error } = await supabase.from("order_photos").delete().eq("id", id);
  if (error) throw error;
}
// Dépôt d'une photo sur le Drive. Le premier envoi donne `path`
// ([client, véhicule, date]) et reçoit `folderId`, à repasser aux suivants.
export async function uploadPhoto({ path, folderId, name, dataUrl }) {
  const { data, error } = await supabase.functions.invoke("archive-order", {
    body: { action: "photo", name, dataUrl, ...(folderId ? { folderId } : { path }) },
  });
  if (error) throw error;
  if (!data?.ok) throw new Error(data?.error || "Envoi de la photo impossible");
  return data;   // { id, url, name, folderId, folderUrl }
}

// ── Envoi par courriel des documents en PDF (même passerelle Apps Script) ────
// docs : [{ html, name }] — chaque entrée devient une pièce jointe PDF.
// `cc` : adresses en copie (liste séparée par des virgules) ; `from` : adresse de réponse.
export async function sendDocsByMail({ to, cc, from, subject, body, docs }) {
  const { data, error } = await supabase.functions.invoke("archive-order", {
    body: { action: "mail", to, cc: cc || "", from: from || "", subject, body, docs },
  });
  if (error) throw error;
  if (!data?.ok) throw new Error(data?.error || "Envoi impossible");
  // Le script Google doit confirmer l'envoi : sans ce marqueur, il n'est pas à jour.
  if (!data.mailed) throw new Error("Le script Google n'est pas à jour : le courriel n'a pas été envoyé. Voir docs/apps-script.gs.");
  return data;
}

// ── Réglages de l'application (adresses du DDFPT…) ──────────────────────────
// Lecture : enseignants et administrateurs ; écriture : administrateurs (RLS).
export async function listSettings() {
  const { data, error } = await supabase.from("app_settings").select("key, value");
  if (error) throw error;
  return Object.fromEntries(data.map((r) => [r.key, r.value || ""]));
}
export async function saveSettings(values, by) {
  const rows = Object.entries(values).map(([key, value]) => ({ key, value: String(value ?? "").trim(), updated_by: by || "" }));
  const { error } = await supabase.from("app_settings").upsert(rows);
  if (error) throw error;
}

// ── Archivage d'un OR en PDF sur Google Drive (via Edge Function passerelle) ──
export async function archiveOrder({ html, folder, orderNum }) {
  const { data, error } = await supabase.functions.invoke("archive-order", { body: { html, folder, orderNum } });
  if (error) throw error;
  if (!data?.ok) throw new Error(data?.error || "Erreur d'archivage Drive");
  return data;
}

// ── Staff = profils admin/enseignant ────────────────────────────────────────
export async function listStaff() {
  const { data, error } = await supabase
    .from("profiles").select("id,name,role,identifier").in("role", ["admin", "enseignant"]).order("name");
  if (error) throw error;
  return data.map((p) => ({ id: p.id, name: p.name, role: p.role, identifier: p.identifier || "" }));
}
