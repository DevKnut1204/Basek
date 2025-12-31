import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason
} from "@whiskeysockets/baileys";
import chalk from "chalk";
import fs from "fs-extra";
import path from "path";
import pino from "pino";
import { Boom } from "@hapi/boom";
import dotenv from "dotenv";
import { translate } from '@vitalets/google-translate-api';
import { initProtections } from "./protections.js";
import { registerGroupOnOwnerMessage } from "./groupManager.js";
import bugCommands from "./bug.js";

dotenv.config();

// =================== CONFIGURATION ===================
const config = {
  PREFIXE_COMMANDE: process.env.PREFIXE || "!",
  DOSSIER_AUTH: process.env.DOSSIER_AUTH || "session",
  LOG_LEVEL: process.env.LOG_LEVEL || "info",
  RECONNECT_DELAY: parseInt(process.env.RECONNECT_DELAY) || 5000,
  AUTO_TRANSLATE: process.env.AUTO_TRANSLATE !== "false", // Activer/désactiver
  TARGET_LANG: process.env.TARGET_LANG || "en",           // en, es, fr, etc.
  TRANSLATE_TIMEOUT: parseInt(process.env.TRANSLATE_TIMEOUT) || 5000
};

// =================== LOGGER ===================
const logger = pino({
  level: config.LOG_LEVEL,
  transport: {
    target: "pino-pretty",
    options: { colorize: true, ignore: "pid,hostname", translateTime: "HH:MM:ss" }
  },
  base: null
});

// =================== FICHIERS ===================
const SUDO_FILE = "./sudo.json";
const CONFIG_PATH = "./config.json";
const MODE_PREFIX_FILE = "./modeprefix.json";
const GROUP_CONFIG_PATH = "./group.json";

// Init files
if (!fs.existsSync(CONFIG_PATH)) fs.writeFileSync(CONFIG_PATH, JSON.stringify({ users: {}, owners: [] }, null, 2));
if (!fs.existsSync(MODE_PREFIX_FILE)) fs.writeFileSync(MODE_PREFIX_FILE, JSON.stringify({ modeprefix: true }, null, 2));
if (!fs.existsSync(GROUP_CONFIG_PATH)) fs.writeFileSync(GROUP_CONFIG_PATH, JSON.stringify({ groups: {} }, null, 2));

// =================== UTILITAIRES ===================
const normalizeJid = (jid) => {
  if (!jid) return null;
  const base = String(jid).trim().split(":")[0];
  return base.includes("@") ? base : `${base}@s.whatsapp.net`;
};

const getBareNumber = (input) => {
  if (!input) return "";
  return String(input).split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
};

const unwrapMessage = (m) => {
  return m?.ephemeralMessage?.message ||
         m?.viewOnceMessageV2?.message ||
         m?.viewOnceMessageV2Extension?.message ||
         m?.documentWithCaptionMessage?.message ||
         m?.viewOnceMessage?.message ||
         m;
};

const pickText = (m) => {
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.buttonsResponseMessage?.selectedButtonId ||
    m.listResponseMessage?.singleSelectReply?.selectedRowId ||
    m.templateButtonReplyMessage?.selectedId ||
    m.reactionMessage?.text ||
    (m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson
      ? JSON.parse(m.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson || "{}")?.text || ""
      : "")
  );
};

// =================== POLICE + TRADUCTION API ===================
// Police stylée (Math Italic)
const policeStylee = (texte) => {
  if (!texte || typeof texte !== 'string') return texte;
  
  const map = {
    'a':'𝑎','b':'𝑏','c':'𝑐','d':'𝑑','e':'𝑒','f':'𝑓','g':'𝑔','h':'ℎ','i':'𝑖','j':'𝑗',
    'k':'𝑘','l':'𝑙','m':'𝑚','n':'𝑛','o':'𝑜','p':'𝑝','q':'𝑞','r':'𝑟','s':'𝑠','t':'𝑡',
    'u':'𝑢','v':'𝑣','w':'𝑤','x':'𝑥','y':'𝑦','z':'𝑧',
    'A':'𝐴','B':'𝐵','C':'𝐶','D':'𝐷','E':'𝐸','F':'𝐹','G':'𝐺','H':'𝐻','I':'𝐼','J':'𝐽',
    'K':'𝐾','L':'𝐿','M':'𝑀','N':'𝑁','O':'𝑂','P':'𝑃','Q':'𝑄','R':'𝑅','S':'𝑆','T':'𝑇',
    'U':'𝑈','V':'𝑉','W':'𝑊','X':'𝑋','Y':'𝑌','Z':'𝑍',
    '0':'𝟢','1':'𝟣','2':'𝟤','3':'𝟥','4':'𝟦','5':'𝟧','6':'𝟨','7':'𝟩','8':'𝟪','9':'𝟫'
  };
  
  return texte.split('').map(c => map[c] || c).join('');
};

// Cache pour éviter les traductions répétitives
const translationCache = new Map();
const CACHE_TTL = 3600000; // 1 heure

// Traduction avec Google Translate API
const traduireAvecAPI = async (texte, langCible = config.TARGET_LANG) => {
  if (!texte || typeof texte !== 'string' || !config.AUTO_TRANSLATE) {
    return texte;
  }

  // Vérifier le cache
  const cacheKey = `${texte}|${langCible}`;
  const cached = translationCache.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp) < CACHE_TTL) {
    logger.debug(`Cache hit: "${texte.substring(0, 30)}..."`);
    return cached.result;
  }

  try {
    // Traduire avec l'API Google Translate
    const result = await translate(texte, { 
      to: langCible,
      fetchOptions: {
        timeout: config.TRANSLATE_TIMEOUT
      }
    });

    const texteTraduit = result.text;
    
    // Mettre en cache
    translationCache.set(cacheKey, {
      result: texteTraduit,
      timestamp: Date.now()
    });

    // Limiter la taille du cache
    if (translationCache.size > 1000) {
      const firstKey = translationCache.keys().next().value;
      translationCache.delete(firstKey);
    }

    logger.debug(`Traduit: "${texte.substring(0, 30)}..." → "${texteTraduit.substring(0, 30)}..."`);
    return texteTraduit;

  } catch (error) {
    logger.warn(`Erreur traduction API: ${error.message} pour: "${texte.substring(0, 50)}"`);
    return texte; // Retourner le texte original en cas d'erreur
  }
};

// Fonction principale : Traduire + Appliquer police
const preparerMessageAPI = async (message, langCible = config.TARGET_LANG) => {
  if (!message) return message;

  // Fonction helper pour traiter un texte
  const traiterTexte = async (texte) => {
    if (!texte || typeof texte !== 'string') return texte;
    
    // Traduire d'abord
    const traduit = await traduireAvecAPI(texte, langCible);
    
    // Puis appliquer la police
    return policeStylee(traduit);
  };

  // Si c'est juste une chaîne
  if (typeof message === 'string') {
    return await traiterTexte(message);
  }

  // Si c'est un objet message WhatsApp
  const msg = { ...message };

  // Traiter le texte principal
  if (msg.text) {
    msg.text = await traiterTexte(msg.text);
  }

  // Traiter les légendes
  if (msg.image?.caption) {
    msg.image.caption = await traiterTexte(msg.image.caption);
  }
  if (msg.video?.caption) {
    msg.video.caption = await traiterTexte(msg.video.caption);
  }
  if (msg.document?.caption) {
    msg.document.caption = await traiterTexte(msg.document.caption);
  }

  // Ne pas traduire les URL, emojis spéciaux
  if (msg.image?.url) {
    // Garder l'URL originale
    msg.image.url = message.image.url;
  }

  return msg;
};

// =================== CONFIG / SUDO / MODE ===================
const getConfig = () => JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
const saveConfig = (cfg) => fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));

const setOwner = (user) => {
  const cfg = getConfig();
  if (!cfg.owners) cfg.owners = [];
  const add = (num) => { if (num && !cfg.owners.includes(num)) cfg.owners.push(num); };
  if (user?.id) add(getBareNumber(user.id));
  if (user?.lid) add(getBareNumber(user.lid));
  saveConfig(cfg);
  global.owners = cfg.owners;
  logger.info(`𝑂𝑤𝑛𝑒𝑟𝑠: ${cfg.owners.join(", ")}`);
};

const loadModePrefix = () => {
  try {
    return JSON.parse(fs.readFileSync(MODE_PREFIX_FILE, "utf-8")).modeprefix ?? true;
  } catch { return true; }
};

const saveModePrefix = (state) => {
  fs.writeFileSync(MODE_PREFIX_FILE, JSON.stringify({ modeprefix: state }, null, 2));
  logger.info(`𝑀𝑜𝑑𝑒 𝑝𝑟𝑒𝑓𝑖𝑥: ${state}`);
};
global.saveModePrefix = saveModePrefix;

export const loadSudo = () => {
  if (!fs.existsSync(SUDO_FILE)) return [];
  try { return JSON.parse(fs.readFileSync(SUDO_FILE, "utf-8")); } catch { return []; }
};

export const isGroupAdmin = async (sock, groupJid, userJid) => {
  try {
    const meta = await sock.groupMetadata(groupJid);
    return meta.participants.find(p => p.id === userJid)?.admin !== null;
  } catch { return false; }
};

// =================== BANNER ===================
const afficherBanner = () => {
  try { console.clear(); } catch {}
  console.log(chalk.cyan(`
╔══════════════════════════════╗
║   𝐾𝑁𝑈𝑇 𝑀𝐷𝑋 𝑆𝑌𝑆𝑇𝐸𝑀 𝑂𝑁𝐿𝐼𝑁𝐸  
╠══════════════════════════════╣
║  𝐵𝑎𝑠𝑒𝑑 𝑜𝑛 𝐵𝑎𝑖𝑙𝑒𝑦𝑠 + 𝑁𝑜𝑑𝑒.𝑗𝑠   
║  𝐴𝐼, 𝑆𝑒𝑐𝑢𝑟𝑖𝑡𝑦, 𝐴𝑢𝑡𝑜𝑚𝑎𝑡𝑖𝑜𝑛  
╚══════════════════════════════╝
  `));
};

// =================== CHARGER COMMANDES ===================
async function loadCommands() {
  global.commands = {};
  let loadedFromDir = 0;
  let loadedFromBug = 0;

  const cmdDir = "./commands";
  if (fs.existsSync(cmdDir)) {
    const files = fs.readdirSync(cmdDir).filter(f => f.endsWith(".js"));
    for (const file of files) {
      try {
        const cmd = await import(path.resolve(cmdDir, file));
        const command = cmd.default || cmd;
        if (command?.name && typeof command.execute === "function") {
          global.commands[command.name.toLowerCase()] = command;
          loadedFromDir++;
        }
      } catch (err) {
        logger.warn(`𝐸𝑟𝑟𝑜𝑟 ${file}: ${err.message}`);
      }
    }
  }

  if (Array.isArray(bugCommands)) {
    for (const cmd of bugCommands) {
      if (cmd?.name && typeof cmd.execute === "function") {
        const name = cmd.name.toLowerCase();
        if (global.commands[name]) logger.warn(`𝐶𝑜𝑛𝑓𝑙𝑖𝑐𝑡: ${name} (bug.js)`);
        global.commands[name] = cmd;
        loadedFromBug++;
      }
    }
  }

  logger.info(`𝐶𝑜𝑚𝑚𝑎𝑛𝑑𝑠: ${loadedFromDir} (dir) + ${loadedFromBug} (bug.js) = ${Object.keys(global.commands).length}`);
}

// =================== QUESTION SANS readline-sync ===================
function askQuestion(query) {
  return new Promise((resolve) => {
    process.stdout.write(chalk.cyan.bold(query));
    process.stdin.resume();
    process.stdin.once("data", (data) => {
      process.stdin.pause();
      resolve(data.toString().trim());
    });
  });
}

// =================== START BOT ===================
async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(config.DOSSIER_AUTH);
  const { version } = await fetchLatestBaileysVersion();

  global.isPrefixMode = loadModePrefix();

  const sock = makeWASocket({
    version,
    printQRInTerminal: false,
    logger: pino({ level: "silent" }),
    auth: state,
    browser: ["Ubuntu", "Chrome", "20.0.04"],
    msgRetryCounterCache: new Map()
  });

  sock.ev.on("creds.update", saveCreds);

  let phoneNumber = null;

  // === PAIRING UNIQUEMENT SI PAS DÉJÀ ENREGISTRÉ ===
  if (!state.creds.registered) {
    console.log(chalk.yellow.bold("\n𝐸𝑛𝑡𝑒𝑟 𝑦𝑜𝑢𝑟 𝑊ℎ𝑎𝑡𝑠𝐴𝑝𝑝 𝑛𝑢𝑚𝑏𝑒𝑟📲 (𝑒𝑥: 2376𝑋𝑋𝑋𝑋𝑋𝑋𝑋𝑋)"));
    phoneNumber = await askQuestion("𝐸𝑛𝑡𝑒𝑟 𝑦𝑜𝑢𝑟 𝑊ℎ𝑎𝑡𝑠𝐴𝑝𝑝 𝑛𝑢𝑚𝑏𝑒𝑟 (𝑒𝑥: 2376𝑋𝑋𝑋𝑋𝑋𝑋𝑋𝑋): ");
    const number = phoneNumber.replace(/[^0-9]/g, "");
    if (!number || number.length < 10) {
      logger.error("𝐼𝑛𝑣𝑎𝑙𝑖𝑑 𝑛𝑢𝑚𝑏𝑒𝑟!");
      process.exit(1);
    }

    try {
      const pairingCode = await sock.requestPairingCode(number, "KNUT1204");
      logger.info("𝑃𝑎𝑖𝑟𝑖𝑛𝑔 𝑐𝑜𝑑𝑒 𝑔𝑒𝑛𝑒𝑟𝑎𝑡𝑒𝑑: " + pairingCode);
      console.log(chalk.greenBright("\n𝑃𝑎𝑖𝑟𝑖𝑛𝑔 𝑐𝑜𝑑𝑒: ") + chalk.yellowBright.bold(pairingCode.split("").join(" ")));
      console.log(chalk.cyan("→ 𝑊ℎ𝑎𝑡𝑠𝐴𝑝𝑝 → 𝐿𝑖𝑛𝑘𝑒𝑑 𝑑𝑒𝑣𝑖𝑐𝑒𝑠 → 𝐿𝑖𝑛𝑘 𝑤𝑖𝑡ℎ 𝑐𝑜𝑑𝑒\n"));
    } catch (err) {
      logger.error("𝑃𝑎𝑖𝑟𝑖𝑛𝑔 𝑐𝑜𝑑𝑒 𝑓𝑎𝑖𝑙𝑢𝑟𝑒:", err.message);
      process.exit(1);
    }
  } else {
    console.log(chalk.green.bold("𝐸𝑥𝑖𝑠𝑡𝑖𝑛𝑔 𝑠𝑒𝑠𝑠𝑖𝑜𝑛 𝑓𝑜𝑢𝑛𝑑. 𝐶𝑜𝑛𝑛𝑒𝑐𝑡𝑖𝑛𝑔..."));
  }

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === "open") {
      console.log(chalk.greenBright("𝐶𝑜𝑛𝑛𝑒𝑐𝑡𝑒𝑑 𝑡𝑜 𝑊ℎ𝑎𝑡𝑠𝐴𝑝𝑝 𝑠𝑢𝑐𝑐𝑒𝑠𝑠𝑓𝑢𝑙𝑙𝑦!"));
      afficherBanner();

      // ========== WRAPPER AUTOMATIQUE TRADUCTION API + POLICE ==========
      const sendOriginal = sock.sendMessage.bind(sock);
      
      sock.sendMessage = async function(jid, content, options = {}) {
        try {
          // Préparer le message avec traduction API + police
          const messagePrepare = await preparerMessageAPI(content, config.TARGET_LANG);
          
          // Envoyer le message transformé
          return sendOriginal(jid, messagePrepare, options);
          
        } catch (error) {
          logger.error("𝐸𝑟𝑟𝑜𝑟 𝑝𝑟𝑒𝑝𝑎𝑟𝑖𝑛𝑔 𝑚𝑒𝑠𝑠𝑎𝑔𝑒:", error);
          
          // En cas d'erreur, essayer sans traduction mais avec police
          try {
            const policeOnly = policeStylee(content?.text || content);
            if (typeof content === 'object') {
              content.text = policeOnly;
            }
            return sendOriginal(jid, content, options);
          } catch {
            return sendOriginal(jid, content, options);
          }
        }
      };

      const ownerBare = getBareNumber(sock.user?.id);
      const ownerLid = sock.user?.lid ? getBareNumber(sock.user.lid) : null;
      global.owners = [ownerBare];
      if (ownerLid && ownerLid !== ownerBare) global.owners.push(ownerLid);
      setOwner(sock.user);

      const ownerNumber = phoneNumber ? phoneNumber.replace(/[^0-9]/g, "") : ownerBare;

      await loadCommands();
      try { initProtections(sock, ownerNumber); } catch (e) { logger.error("𝑖𝑛𝑖𝑡𝑃𝑟𝑜𝑡𝑒𝑐𝑡𝑖𝑜𝑛𝑠:", e); }

      try {
        const ownerJid = normalizeJid(global.owners[0] + "@s.whatsapp.net");
        await sock.sendMessage(ownerJid, {
          image: { url: "https://files.catbox.moe/8dheuf.jpg" },
          caption: await preparerMessageAPI([
            "*𝐾𝑁𝑈𝑇 𝑀𝐷𝑋 𝐴𝐶𝑇𝐼𝑉𝐸*",
            `🥷🏾 𝑀𝑜𝑑𝑒: ${global.isPrefixMode ? '𝑃𝑟𝑒𝑓𝑖𝑥' : '𝑊𝑖𝑡ℎ𝑜𝑢𝑡 𝑝𝑟𝑒𝑓𝑖𝑥'}`,
            `☢️𝐶𝑜𝑚𝑚𝑎𝑛𝑑𝑠: ${Object.keys(global.commands).length}`,
            "",
            `⚫ 𝑇𝑦𝑝𝑒 ${global.isPrefixMode ? config.PREFIXE_COMMANDE : ''}𝑚𝑒𝑛𝑢`,
            `𝑇ℎ𝑎𝑛𝑘 𝑦𝑜𝑢 𝑓𝑜𝑟 𝑐ℎ𝑜𝑜𝑠𝑖𝑛𝑔 𝐾𝑁𝑈𝑇 𝑋𝑀𝐷. 🌌`,
            ``,
            `👨‍💻 𝐷𝑒𝑣𝑒𝑙𝑜𝑝𝑒𝑟 𝐶𝑜𝑛𝑡𝑎𝑐𝑡:`,
            `📞 +237 673 941 535 — 𝐷𝑒𝑣 𝐾𝑛𝑢𝑡`,
            ``,
            `📢 𝐽𝑜𝑖𝑛 𝑡ℎ𝑒 𝑜𝑓𝑓𝑖𝑐𝑖𝑎𝑙 𝑐𝑜𝑚𝑚𝑢𝑛𝑖𝑡𝑦:`,
            `👉 https://whatsapp.com/channel/0029VbBezz33LdQaHgOdm22n`,
            ``,
            `— 𝑜𝑓 𝑓𝑙𝑢𝑖𝑑𝑖𝑡𝑦 🧠`,
            `— 𝑜𝑓 𝑠𝑝𝑒𝑒𝑑 ⚙️`,
            ``,
            `🎯 𝑌𝑜𝑢 𝑤𝑖𝑙𝑙 𝑓𝑖𝑛𝑑 𝑡ℎ𝑒𝑟𝑒:`,
            `• 𝐸𝑥𝑐𝑙𝑢𝑠𝑖𝑣𝑒 𝑚𝑜𝑑𝑢𝑙𝑒𝑠 𝑎𝑛𝑑 𝑓𝑢𝑡𝑢𝑟𝑖𝑠𝑡𝑖𝑐 𝑝𝑟𝑒𝑣𝑖𝑒𝑤𝑠`,
            `• 𝐷𝑖𝑟𝑒𝑐𝑡 𝑐𝑜𝑛𝑡𝑎𝑐𝑡 𝑤𝑖𝑡ℎ 𝑡ℎ𝑒 𝑐𝑟𝑒𝑎𝑡𝑖𝑣𝑒 𝑠𝑝ℎ𝑒𝑟𝑒 𝑜𝑓 𝐾𝑁𝑈𝑇`,
            ``,
            `𝑇ℎ𝑎𝑛𝑘 𝑦𝑜𝑢 𝑓𝑜𝑟 𝑤𝑟𝑖𝑡𝑖𝑛𝑔 𝑡ℎ𝑖𝑠 𝑠𝑡𝑜𝑟𝑦 𝑤𝑖𝑡ℎ 𝑢𝑠.`
          ].join("\n"))
        });
      } catch (e) {
        logger.warn("𝑂𝑤𝑛𝑒𝑟 𝑚𝑒𝑠𝑠𝑎𝑔𝑒 𝑓𝑎𝑖𝑙𝑒𝑑:", e.message);
      }
    }

    if (connection === "close") {
      const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
      console.log(chalk.red("𝐶𝑜𝑛𝑛𝑒𝑐𝑡𝑖𝑜𝑛 𝑐𝑙𝑜𝑠𝑒𝑑. 𝑅𝑒𝑎𝑠𝑜𝑛:"), reason);
      if (reason !== DisconnectReason.loggedOut) {
        setTimeout(startBot, config.RECONNECT_DELAY);
      } else {
        logger.warn("𝐷𝑖𝑠𝑐𝑜𝑛𝑛𝑒𝑐𝑡𝑒𝑑 (𝑙𝑜𝑔𝑔𝑒𝑑 𝑜𝑢𝑡). 𝑁𝑒𝑤 𝑠𝑒𝑠𝑠𝑖𝑜𝑛 𝑟𝑒𝑞𝑢𝑖𝑟𝑒𝑑.");
        await fs.remove(config.DOSSIER_AUTH);
        setTimeout(startBot, 3000);
      }
    }
  });

  // =================== MESSAGES ===================
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== 'notify') return;
    const msg = messages?.[0];
    if (!msg?.message) return;

    const from = msg.key.remoteJid;
    const isGroup = from?.endsWith("@g.us");
    const sender = msg.key.fromMe ? sock.user?.id : (msg.key.participant || from);
    const senderNum = getBareNumber(sender);
    const isOwner = global.owners?.includes(senderNum);
    const isSudo = loadSudo().includes(senderNum);
    if (!isOwner && !isSudo) return;

    if (isGroup && isOwner) registerGroupOnOwnerMessage(from, sock);

    const text = pickText(unwrapMessage(msg.message));
    if (!text) return;

    let cmdName = null;
    let args = [];

    if (global.isPrefixMode) {
      if (!text.startsWith(config.PREFIXE_COMMANDE)) return;
      args = text.slice(config.PREFIXE_COMMANDE.length).trim().split(/ +/);
      cmdName = args.shift()?.toLowerCase();
    } else {
      args = text.trim().split(/ +/);
      cmdName = args.shift()?.toLowerCase();
      if (cmdName?.startsWith(config.PREFIXE_COMMANDE)) return;
    }

    const cmd = global.commands[cmdName];
    if (!cmd) return;

    if (cmd.ownerOnly && !isOwner) {
      await sock.sendMessage(from, { text: "𝑂𝑤𝑛𝑒𝑟 𝑜𝑛𝑙𝑦." });
      return;
    }

    try { await sock.sendMessage(from, { react: { text: "🐺", key: msg.key } }); } catch {}
    try { await cmd.execute(sock, msg, args, from); } catch (err) {
      logger.error(`𝐸𝑟𝑟𝑜𝑟 ${cmdName}:`, err);
    }
  });
}

// =================== DÉMARRAGE ===================
startBot();

// =================== ERREURS GLOBALES ===================
process.on("unhandledRejection", (r) => logger.error("𝑅𝑒𝑗𝑒𝑐𝑡𝑖𝑜𝑛:", r));
process.on("uncaughtException", (e) => logger.error("𝐸𝑥𝑐𝑒𝑝𝑡𝑖𝑜𝑛:", e));