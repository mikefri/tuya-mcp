// Serveur MCP Tuya pour Grok (Vercel, mode sans état)
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import crypto from "node:crypto";

const ID = process.env.TUYA_ACCESS_ID;
const SECRET = process.env.TUYA_ACCESS_KEY;
const BASE = process.env.TUYA_ENDPOINT || "https://openapi.tuyaeu.com";
const CLE = process.env.MCP_SECRET;

const sha256 = s => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const hmac256 = (cle, s) => crypto.createHmac("sha256", cle).update(s, "utf8").digest("hex").toUpperCase();
const norm = s => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const estGarage = d => ["garage door", "porte du garage"].includes(norm(d.name));

let cache = { token: null, expire: 0, uid: null, devs: null, devsAt: 0 };

// ---- Appel signé à l'API Tuya Cloud (HMAC-SHA256) ----
async function tuya(methode, chemin, query = null, corps = null, avecToken = true, essai = 0) {
  if (avecToken && (!cache.token || Date.now() > cache.expire)) await obtenirToken();
  const qs = query ? "?" + Object.keys(query).sort().map(k => k + "=" + encodeURIComponent(query[k])).join("&") : "";
  const url = chemin + qs;
  const body = corps ? JSON.stringify(corps) : "";
  const t = String(Date.now());
  const aSigner = methode + "\n" + sha256(body) + "\n" + "" + "\n" + url;
  const base = avecToken && cache.token ? ID + cache.token + t : ID + t;
  const h = { client_id: ID, sign: hmac256(SECRET, base + aSigner), t, sign_method: "HMAC-SHA256" };
  if (avecToken && cache.token) h.access_token = cache.token;
  if (body) h["Content-Type"] = "application/json";
  const r = await fetch(BASE + url, { method: methode, headers: h, body: body || undefined });
  const j = await r.json();
  if (j.success === false) {
    if (avecToken && essai === 0 && [1010, 1011, 1012].includes(j.code)) {
      cache.token = null; // token expiré → on le renouvelle une fois
      return tuya(methode, chemin, query, corps, true, 1);
    }
    throw new Error("Tuya " + j.code + " : " + j.msg);
  }
  return j.result;
}

async function obtenirToken() {
  const r = await tuya("GET", "/v1.0/token", { grant_type: 1 }, null, false);
  cache.token = r.access_token;
  cache.uid = r.uid;
  cache.expire = Date.now() + (r.expire_time - 120) * 1000;
}

// ---- Liste des appareils (avec repli si l'endpoint principal refuse) ----
async function appareils() {
  if (cache.devs && Date.now() - cache.devsAt < 60000) return cache.devs;
  let tous = [], cle = "";
  try {
    for (let i = 0; i < 10; i++) {
      const q = { size: 50 };
      if (cle) q.last_row_key = cle;
      const r = await tuya("GET", "/v1.0/iot-01/associated-users/devices", q);
      tous.push(...((r && (r.devices || r.list)) || []));
      if (!r || !r.has_more || !r.last_row_key) break;
      cle = r.last_row_key;
    }
  } catch (e) {
    if (!cache.uid) throw e;
    const r = await tuya("GET", "/v1.0/users/" + cache.uid + "/devices");
    tous = Array.isArray(r) ? r : (r.devices || r.list || []);
  }
  cache.devs = tous;
  cache.devsAt = Date.now();
  return tous;
}

async function trouver(nomOuId) {
  const devs = await appareils();
  const direct = devs.find(d => d.id === nomOuId);
  if (direct) return direct;
  const n = norm(nomOuId);
  const exact = devs.filter(d => norm(d.name) === n);
  if (exact.length === 1) return exact[0];
  const proches = devs.filter(d => norm(d.name).includes(n));
  if (proches.length === 1) return proches[0];
  if (proches.length > 1) throw new Error("Plusieurs appareils correspondent : " + proches.map(d => d.name).join(", ") + ". Précise le nom exact.");
  throw new Error("Appareil « " + nomOuId + " » introuvable. Appareils disponibles : " + devs.map(d => d.name).join(", "));
}

const statut = id => tuya("GET", "/v1.0/devices/" + id + "/status").then(r => r || []);
const commande = (id, cmds) => tuya("POST", "/v1.0/devices/" + id + "/commands", null, { commands: cmds });
const codeSwitch = st => {
  const codes = st.map(x => x.code);
  return ["switch_led", "switch_1", "switch", "switch_2", "switch_3"].find(c => codes.includes(c)) || codes.find(c => /^switch/.test(c));
};

async function basculer(nomOuId, valeur) {
  const d = await trouver(nomOuId);
  const st = await statut(d.id);
  const code = codeSwitch(st);
  if (!code) throw new Error(d.name + " n'a pas d'interrupteur (codes : " + st.map(x => x.code).join(", ") + "). Utilise tuya_command.");
  await commande(d.id, [{ code, value: valeur }]);
  return d.name + (valeur ? " allumé ✅" : " éteint ✅");
}

// ---- Les outils exposés à Grok ----
function creerServeur() {
  const s = new McpServer({ name: "tuya-maison", version: "1.0.0" });
  const ok = txt => ({ content: [{ type: "text", text: txt }] });
  const err = e => ({ content: [{ type: "text", text: "❌ " + e.message }], isError: true });

  s.tool("tuya_list_devices", "Liste tous les appareils Tuya / Smart Life de la maison (nom, id, catégorie, en ligne).", {}, async () => {
    try {
      const devs = await appareils();
      return ok(JSON.stringify(devs.map(d => ({ nom: d.name, id: d.id, categorie: d.category, enLigne: d.online })), null, 1));
    } catch (e) { return err(e); }
  });

  s.tool("tuya_get_status", "État actuel d'un appareil (marche/arrêt, luminosité, température…). Accepte le nom ou l'id.",
    { appareil: z.string().describe("Nom exact ou id, ex : Lumière salon") }, async ({ appareil }) => {
    try {
      const d = await trouver(appareil);
      const st = await statut(d.id);
      return ok(d.name + " (en ligne : " + d.online + ") :\n" + JSON.stringify(st, null, 1));
    } catch (e) { return err(e); }
  });

  s.tool("tuya_turn_on", "Allume un appareil Tuya (lumière, prise…). Accepte le nom ou l'id. Pour la porte du garage, utilise tuya_garage.",
    { appareil: z.string().describe("Nom ou id, ex : Lumière salon") }, async ({ appareil }) => {
    try { return ok(await basculer(appareil, true)); } catch (e) { return err(e); }
  });

  s.tool("tuya_turn_off", "Éteint un appareil Tuya. Accepte le nom ou l'id. Pour la porte du garage, utilise tuya_garage.",
    { appareil: z.string().describe("Nom ou id") }, async ({ appareil }) => {
    try { return ok(await basculer(appareil, false)); } catch (e) { return err(e); }
  });

  s.tool("tuya_set_brightness", "Règle la luminosité d'une lumière en pourcentage (0 à 100).",
    { appareil: z.string(), pourcent: z.number().min(0).max(100) }, async ({ appareil, pourcent }) => {
    try {
      const d = await trouver(appareil);
      const st = await statut(d.id);
      const code = ["bright_value_v2", "bright_value"].find(c => st.some(x => x.code === c));
      if (!code) throw new Error(d.name + " ne gère pas la luminosité.");
      await commande(d.id, [{ code, value: Math.round(pourcent * 10) }]);
      return ok(d.name + " réglé à " + pourcent + " % ✅");
    } catch (e) { return err(e); }
  });

  s.tool("tuya_set_color", "Change la couleur d'une lumière : teinte (0-360), saturation (0-100), intensité (0-100).",
    { appareil: z.string(), teinte: z.number().min(0).max(360), saturation: z.number().min(0).max(100), intensite: z.number().min(0).max(100) },
    async ({ appareil, teinte, saturation, intensite }) => {
    try {
      const d = await trouver(appareil);
      const st = await statut(d.id);
      const codes = st.map(x => x.code);
      if (codes.includes("colour_data_v2")) {
        const v = JSON.stringify({ h: Math.round(teinte), s: Math.round(saturation * 10), v: Math.round(intensite * 10) });
        await commande(d.id, [{ code: "colour_data_v2", value: v }]);
      } else if (codes.includes("colour_data")) {
        const hex = n => n.toString(16).padStart(4, "0");
        const v = hex(Math.round(teinte)) + hex(Math.round(saturation * 2.55)) + hex(Math.round(intensite * 2.55));
        await commande(d.id, [{ code: "colour_data", value: v }]);
      } else throw new Error(d.name + " ne gère pas la couleur.");
      return ok("Couleur de " + d.name + " changée ✅");
    } catch (e) { return err(e); }
  });

  s.tool("tuya_command", "Envoie une commande Tuya brute (code + valeur). Exemples volets : code 'control' valeur 'open'/'close'/'stop', ou 'percent_control' 0-100. Utilise tuya_get_status pour voir les codes disponibles.",
    { appareil: z.string(), code: z.string(), valeur: z.union([z.string(), z.number(), z.boolean()]) },
    async ({ appareil, code, valeur }) => {
    try {
      const d = await trouver(appareil);
      await commande(d.id, [{ code, value: valeur }]);
      return ok(d.name + " : " + code + " = " + valeur + " ✅");
    } catch (e) { return err(e); }
  });

// ---- Porte de garage : impulsion propre + anti-double-envoi ----
let derniereImpulsion = 0;
s.tool("tuya_garage",
  "Ouvre ou ferme la porte du garage. UNE SEULE impulsion par demande. Chaque impulsion INVERSE l'état (en mouvement = stop). Ne renvoie JAMAIS une commande si la porte bouge encore : attends 30 s.",
  { action: z.enum(["ouvrir", "fermer"]) },
  async ({ action }) => {
    try {
      const d = await trouver("Garage Door").catch(() => trouver("Porte du garage"));
      if (Date.now() - derniereImpulsion < 30000)
        return ok("Impulsion déjà envoyée il y a moins de 30 s, je n'en renvoie pas (risque de stopper/inverser la porte).");
      derniereImpulsion = Date.now();
      await commande(d.id, [{ code: "switch_1", value: false }]); // garantit un front montant
      await new Promise(r => setTimeout(r, 500));
      await commande(d.id, [{ code: "switch_1", value: true }]);
      return ok("Impulsion envoyée ✅ — une seule, la porte bouge, patienter ~20 s avant toute autre commande.");
    } catch (e) { return err(e); }
  });

  s.tool("tuya_all_off", "Éteint tous les appareils allumés de la maison (interrupteurs/lumières/prises). La porte du garage est exclue.", {}, async () => {
    try {
      const devs = await appareils();
      const faits = [];
      await Promise.all(devs.filter(d => d.online && !estGarage(d)).slice(0, 30).map(async d => {
        try {
          const st = await statut(d.id);
          const codes = st.filter(x => /^switch/.test(x.code) && x.value === true).map(x => x.code);
          if (codes.length) {
            await commande(d.id, codes.map(c => ({ code: c, value: false })));
            faits.push(d.name + " éteint");
          }
        } catch (e) { faits.push(d.name + " : échec (" + e.message + ")"); }
      }));
      return ok(faits.length ? faits.join("\n") : "Rien à éteindre, tout est déjà éteint 👍");
    } catch (e) { return err(e); }
  });

  return s;
}

// ---- Point d'entrée Vercel ----
export default async function handler(req, res) {
  const cle = (req.query && req.query.cle) || String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!CLE || cle !== CLE) return res.status(401).json({ erreur: "Clé manquante ou invalide. Ajoute ?cle=TA_CLE à l'URL." });
  if (!ID || !SECRET) return res.status(500).json({ erreur: "Variables TUYA_ACCESS_ID / TUYA_ACCESS_KEY manquantes dans Vercel." });

  // Test simple dans le navigateur : GET → vérifie les clés et liste les appareils
  if (req.method === "GET") {
    try {
      const devs = await appareils();
      return res.status(200).json({ ok: true, message: "Serveur MCP Tuya prêt pour Grok ✅", appareils: devs.map(d => d.name) });
    } catch (e) {
      return res.status(200).json({ ok: false, erreur: e.message, aide: "Vérifie les clés Tuya, les API autorisées (IoT Core + Smart Home) et la liaison du compte Smart Life." });
    }
  }
  if (req.method !== "POST") return res.status(405).json({ erreur: "Méthode non supportée" });

  try {
    const serveur = creerServeur();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); serveur.close(); });
    await serveur.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ erreur: e.message });
  }
}
