import chalk from "chalk";
import fs from "fs";
import axios from "axios";
import path from "path";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { getGroupProtections } from "./groupManager.js";

// =================== CONFIGURATION GÉNÉRALE ===================
export const CONFIG = {
  blockedLinks: ["chat.whatsapp.com", "bit.ly", "t.me", "tinyurl.com", "ouo.io", "shorte.st"],
  autoLikeInterval: 60_000,
  spam: { limit: 5, timeWindow: 3000, maxWarnings: 3 },
  cooldowns: { protectionToggle: 30000, commandUsage: 5000 }
};

// =================== PACK D'EMOJIS ===================
const EMOJI_PACK = [
  "💚","👍🏾","❤️","⚜️","🖤","💔","😹","😂","🌚","😅","😭","🔥","❌","🛑",
  "😼","🎙️","💾","🎵","🌍","😚","😗","☺️","🤩","🥹","🙃","🥰","😍","😝",
  "😛","🥺","😑","🤤","😐","🤪","😬","🤭","😔","🧐","😮‍💨","😥","😠","☹️",
  "😟","😯","😡","🤖","👾","⭐","💯","⚡","🎉","💨","💛","💙","💜","💝","🤍",
  "💗","♥️","👣","💌","👀","🦠","🫦","🦾","👂🏾","👐🏾","🦿","👎🏾","🫷🏾","🦻🏾",
  "👉🏾","🤏🏾","☝🏾","✍🏾","💅🏾","🙏🏾","🛀🏾","🙋🏾","🤦🏾","🛌🏾","💆🏾","🙆🏾",
  "🤷🏾","🙍🏾","🏃🏾","🚶🏾","🪂","🤺","🧜🏾","🧑🏾‍🚀","🧙🏾","🧟","💂🏾","🏊🏾","🧛🏾",
  "🏄🏾","🦹🏾","🧑🏾‍⚖️","🧑🏾‍🍳","🧑🏾‍🎤","🧑🏾‍⚕️","🧑🏾‍🦰","👱🏾","💑","🕴🏾","👩‍❤️‍👨"
];

// =================== RÉACTIONS ===================
const REACTIONS = {
  antiMessage: "✏️",
  antiLink: "🔗",
  antiBot: "🤖",
  antiSticker: "🖼️",
  antiVoice: "🎤",
  antiVideo: "🎥",
  welcome: "🎉",
  goodbye: "❌",
  antiPromote: "🔥",
  antiSpam: "😼"
};

// =================== LOGGER ===================
class ProtectionLogger {
  static log(protection, action, user, group, details = {}) {
    const timestamp = new Date().toISOString().replace("T", " ").substring(0, 19);
    const userInfo = user ? `User: ${getBareNumber(user)}` : 'System';
    const groupInfo = group ? `Group: ${getBareNumber(group)}` : 'Unknown';
    
    console.log(chalk.blue(`[\( {timestamp}] [ \){protection}] ${action}`));
    console.log(chalk.gray(`   → \( {userInfo} | \){groupInfo}`));
    if (Object.keys(details).length > 0) {
      console.log(chalk.gray(`   Details: ${JSON.stringify(details, null, 2)}`));
    }
  }
  
  static error(protection, error, context = {}) {
    const timestamp = new Date().toISOString().replace("T", " ").substring(0, 19);
    console.error(chalk.red(`[\( {timestamp}] [ \){protection}] ERREUR:`), error.message || error);
    if (Object.keys(context).length > 0) {
      console.error(chalk.red(`   Contexte: ${JSON.stringify(context)}`));
    }
  }

  static warn(protection, message, context = {}) {
    const timestamp = new Date().toISOString().replace("T", " ").substring(0, 19);
    console.warn(chalk.yellow(`[\( {timestamp}] [ \){protection}] AVERTISSEMENT: ${message}`));
    if (Object.keys(context).length > 0) {
      console.warn(chalk.yellow(`   → ${JSON.stringify(context)}`));
    }
  }
}

// =================== GESTIONNAIRE D'ÉTAT ===================
class ProtectionManager {
  constructor(ownerNumber) {
    this.ownerNumber = ownerNumber?.replace(/[^0-9]/g, "");
    this.userCooldowns = new Map();
    this.messageHistory = {};
    this.whitelist = {
      users: new Set([this.ownerNumber]),
      groups: new Set(),
      links: new Set(['trusted-domain.com'])
    };
  }

  isWhitelisted(identifier, type = 'user') {
    const clean = identifier.replace(/[^0-9]/g, "");
    if (type === 'user') return this.whitelist.users.has(clean);
    if (type === 'group') return this.whitelist.groups.has(clean);
    return false;
  }

  getMessageContent(msg) {
    return msg.message?.conversation || 
           msg.message?.extendedTextMessage?.text || 
           msg.message?.imageMessage?.caption ||
           msg.message?.videoMessage?.caption ||
           msg.message?.documentMessage?.caption ||
           '';
  }
}

let protectionManager;

// =================== UTILITAIRES ===================
function getBareNumber(input) {
  if (!input) return "inconnu";
  return String(input).split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
}

async function isBotAdmin(sock, groupId) {
  try {
    const metadata = await sock.groupMetadata(groupId);
    const botJid = sock.user?.id;
    if (!botJid) return false;
    return metadata.participants.some(p => p.id === botJid && p.admin);
  } catch (error) {
    ProtectionLogger.error('BOT_ADMIN_CHECK', error, { groupId });
    return false;
  }
}

async function shouldSkipProtection(sock, msg) {
  const from = msg.key.remoteJid;
  if (!from.endsWith("@g.us")) return true;

  const sender = msg.key.participant || from;
  if (protectionManager.isWhitelisted(sender, 'user')) return true;

  try {
    const groupMetadata = await sock.groupMetadata(from);
    const isAdmin = groupMetadata.participants.find(p => p.id === sender)?.admin;
    const isOwner = getBareNumber(sender) === protectionManager.ownerNumber;
    return isAdmin || isOwner || msg.key.fromMe;
  } catch {
    return false;
  }
}

// =================== AUTO-VV 2.0 (VERSION FINALE) ===================
export function autoVV(sock) {
  const processedMessages = new Set();
  
  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages) {
      const from = msg.key.remoteJid;
      const isGroup = from.endsWith("@g.us");
      const isDM = !isGroup && from.endsWith("@s.whatsapp.net");
      
      if (msg.key.fromMe) continue;

      const messageId = msg.key.id;
      if (processedMessages.has(messageId)) continue;
      processedMessages.add(messageId);
      setTimeout(() => processedMessages.delete(messageId), 60000);

      const viewOnceMessage = 
        msg.message?.viewOnceMessage?.message ||
        msg.message?.viewOnceMessageV2?.message ||
        msg.message?.viewOnceMessageV2Extension?.message;

      if (!viewOnceMessage) continue;

      let shouldProcess = false;
      if (isGroup) {
        const groupProtections = getGroupProtections(from);
        if (groupProtections?.autoVV) shouldProcess = true;
      } else if (isDM) {
        shouldProcess = global.autoVVIB?.enabled !== false;
      }
      
      if (!shouldProcess) continue;

      const sender = msg.key.participant || from;
      if (protectionManager.isWhitelisted(sender, 'user')) continue;
      if (getBareNumber(sender) === protectionManager.ownerNumber) continue;

      if (global.config?.autoVV?.ignoreAdmins) {
        try {
          const metadata = await sock.groupMetadata(from);
          const isAdmin = metadata.participants.find(p => p.id === sender)?.admin;
          if (isAdmin) continue;
        } catch {}
      }

      ProtectionLogger.log('AUTO-VV', 'Vue unique détectée → récupération', sender, from);

      try {
        const innerMsg = viewOnceMessage.viewOnceMessageV2?.message ||
                         viewOnceMessage.viewOnceMessageV2Extension?.message ||
                         viewOnceMessage;

        let buffer = Buffer.from([]);
        let mediaType = null;
        let options = {};

        if (innerMsg.imageMessage) {
          mediaType = "image";
          const stream = await downloadContentFromMessage(innerMsg.imageMessage, "image");
          for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
          options = { 
            caption: "> Knut XMD : 🔥 Vue unique récupérée",
            mimetype: innerMsg.imageMessage.mimetype || "image/jpeg"
          };
        } else if (innerMsg.videoMessage) {
          mediaType = "video";
          const stream = await downloadContentFromMessage(innerMsg.videoMessage, "video");
          for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
          options = { 
            caption: "> Knut XMD : 🎥 Vue unique récupérée",
            mimetype: innerMsg.videoMessage.mimetype || "video/mp4",
            gifPlayback: innerMsg.videoMessage.gifPlayback || false
          };
        } else if (innerMsg.audioMessage) {
          mediaType = "audio";
          const stream = await downloadContentFromMessage(innerMsg.audioMessage, "audio");
          for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
          options = { 
            mimetype: innerMsg.audioMessage.mimetype || "audio/ogg; codecs=opus",
            ptt: innerMsg.audioMessage.ptt || false
          };
        } else if (innerMsg.stickerMessage) {
          mediaType = "sticker";
          const stream = await downloadContentFromMessage(innerMsg.stickerMessage, "sticker");
          for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
          options = {};
        } else if (innerMsg.documentMessage) {
          mediaType = "document";
          const stream = await downloadContentFromMessage(innerMsg.documentMessage, "document");
          for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
          options = { 
            fileName: innerMsg.documentMessage.fileName || "document",
            mimetype: innerMsg.documentMessage.mimetype || "application/octet-stream"
          };
        } else {
          await sock.sendMessage(from, {
            text: `> Knut XMD : 🔍 Vue unique détectée\nType non supporté`,
          });
          continue;
        }

        if (buffer.length > 0) {
          const messageOptions = {
            [mediaType]: buffer,
            ...options,
            caption: options.caption ? `\( {options.caption}\n\n👤 De : @ \){getBareNumber(sender)}` : `👤 De : @${getBareNumber(sender)}`
          };
          
          await sock.sendMessage(from, messageOptions, { quoted: msg });
          
          if (global.config?.autoVV?.sendReaction !== false) {
            await sock.sendMessage(from, { react: { text: "👁️‍🗨️", key: msg.key } }).catch(() => {});
          }
          
          ProtectionLogger.log('AUTO-VV', `Média ${mediaType} récupéré`, sender, from, { size: buffer.length });
        }

      } catch (error) {
        ProtectionLogger.error('AUTO-VV', error.message || error, { from, sender: getBareNumber(sender) });
      }
    }
  });
}

// Configuration globale autoVV
if (!global.config) global.config = {};
if (!global.config.autoVV) {
  global.config.autoVV = {
    ignoreAdmins: false,
    sendReaction: true
  };
}

// =================== ANTI-PROMOTE1 ===================
export function antipromote1(sock) {
  sock.ev.on("group-participants.update", async (update) => {
    const { id: groupId, action, participants, actor } = update;

    if (action !== "promote") return;

    const groupProtections = getGroupProtections(groupId);
    if (!groupProtections?.antipromote1) return;

    const botIsAdmin = await isBotAdmin(sock, groupId);
    if (!botIsAdmin) {
      ProtectionLogger.warn('ANTIPROMOTE1', 'Bot non admin → impossible de démoter', null, groupId);
      return;
    }

    try {
      const metadata = await sock.groupMetadata(groupId);
      const groupName = metadata.subject || "Groupe inconnu";
      const time = new Date().toLocaleString("fr-FR", { timeZone: "Africa/Algiers" });

      const promotedUser = participants[0];
      const promoter = actor;

      if (!promotedUser || !promoter) return;

      const promotedNum = getBareNumber(promotedUser);
      const promoterNum = getBareNumber(promoter);

      if (protectionManager.isWhitelisted(promotedUser, 'user') ||
          protectionManager.isWhitelisted(promoter, 'user')) {
        return;
      }

      if (promoter === sock.user?.id) return;

      const toDemote = [];
      if (promotedUser) toDemote.push(promotedUser);
      if (promoter && promoter !== promotedUser) toDemote.push(promoter);

      if (toDemote.length > 0) {
        await sock.groupParticipantsUpdate(groupId, toDemote, "demote");

        const alertText = `
🚫 *ANTI-PROMOTE ACTIVÉ* 🚫

👤 Tentative de promotion : @${promotedNum}
🔥 Par : @${promoterNum}
📛 Action bloquée !

➡️ Les deux ont été rétrogradés automatiquement.

📍 Groupe : ${groupName}
🕐 ${time}`;

        await sock.sendMessage(groupId, {
          text: alertText,
          mentions: [promotedUser, promoter].filter(Boolean)
        });

        const admins = metadata.participants.filter(p => p.admin).map(p => p.id);
        if (admins.length > 0) {
          await sock.sendMessage(groupId, { text: "‎".repeat(200), mentions: admins }).catch(() => {});
        }

        ProtectionLogger.log('ANTIPROMOTE1', `Promotion bloquée → démotion de @\( {promotedNum} et @ \){promoterNum}`, promoter, groupId);

        const ownerNumber = protectionManager.ownerNumber || global.owners?.[0];
        if (ownerNumber) {
          const ownerJid = ownerNumber + "@s.whatsapp.net";
          await sock.sendMessage(ownerJid, {
            text: `🔴 *ANTI-PROMOTE DÉCLENCHÉ*\n\n👤 @\( {promotedNum}\n👮 Par : @ \){promoterNum}\n📍 \( {groupName}\n🕐 \){time}\n\n➡️ Démotés automatiquement.`,
            mentions: [promotedUser, promoter].filter(Boolean)
          }).catch(() => {});
        }
      }
    } catch (error) {
      ProtectionLogger.error('ANTIPROMOTE1', error.message || error, { groupId, action, participants, actor });
    }
  });
}

// =================== ANTI-MESSAGE ===================
export function antiMessage(sock) {
  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;
      const from = msg.key.remoteJid;
      if (!from.endsWith('@g.us')) continue;

      const groupProtections = getGroupProtections(from);
      if (!groupProtections.antiMessage) continue;

      if (await shouldSkipProtection(sock, msg)) continue;

      const sender = msg.key.participant || from;
      const text = protectionManager.getMessageContent(msg);
      if (!text.trim()) continue;

      try {
        await sock.sendMessage(from, { delete: msg.key });
        await sock.sendMessage(from, { 
          text: `> Knut XMD: Message supprimé ! @${getBareNumber(sender)}`, 
          mentions: [sender] 
        });
        await sock.sendMessage(from, { react: { text: REACTIONS.antiMessage, key: msg.key } });
        ProtectionLogger.log('ANTI-MESSAGE', 'Message texte supprimé', sender, from);
      } catch (error) {
        ProtectionLogger.error('ANTI-MESSAGE', error);
      }
    }
  });
}

// =================== ANTI-LINK (AVEC CONFIG.blockedLinks) ===================
export function antiLink(sock) {
  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages) {
      if (!msg.message) continue;
      const from = msg.key.remoteJid;
      if (!from.endsWith('@g.us')) continue;

      const groupProtections = getGroupProtections(from);
      if (!groupProtections.antiLink) continue;

      if (await shouldSkipProtection(sock, msg)) continue;

      const sender = msg.key.participant || from;
      const text = protectionManager.getMessageContent(msg);
      if (!text) continue;

      const hasBlockedLink = CONFIG.blockedLinks.some(link => 
        text.toLowerCase().includes(link)
      );

      if (!hasBlockedLink) continue;

      try {
        await sock.sendMessage(from, { delete: msg.key });
        await sock.sendMessage(from, { 
          text: `> Knut XMD: Lien interdit détecté ! @${getBareNumber(sender)}`, 
          mentions: [sender] 
        });
        await sock.sendMessage(from, { react: { text: REACTIONS.antiLink, key: msg.key } });
        ProtectionLogger.log('ANTI-LINK', 'Lien bloqué supprimé', sender, from, { snippet: text.slice(0, 50) });
      } catch (error) {
        ProtectionLogger.error('ANTI-LINK', error);
      }
    }
  });
}

// =================== ANTI-BOT ===================
export function antiBot(sock) {
  const forbiddenStarters = [
    '.', '?', '!', ';', ':', "'", '"', '*', '^', '§', '∆', '×', '÷', 'π', '√',
    '•', '|', '`', '~', '%', '/', '-', '+', '=', '#', '@', '&', '(', ')', '[', ']',
    '{', '}', '<', '>', '\\', '±', '∞', '°', '©', '®', '™', '¤', '¥', '€', '£'
  ];

  const processedKeys = new Set();

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      const msgId = msg.key.id;
      if (processedKeys.has(msgId)) continue;
      processedKeys.add(msgId);
      setTimeout(() => processedKeys.delete(msgId), 10_000);

      if (!msg.message) continue;

      const from = msg.key.remoteJid;
      if (!from?.endsWith("@g.us")) continue;

      const groupProtections = getGroupProtections(from);
      if (!groupProtections?.antiBot) continue;

      if (await shouldSkipProtection(sock, msg)) continue;

      const sender = msg.key.participant || from;
      const text = protectionManager.getMessageContent(msg)?.trim();
      if (!text) continue;

      const firstChar = text[0];
      if (!forbiddenStarters.includes(firstChar)) continue;

      if (text.length < 3 || msg.message?.extendedTextMessage?.contextInfo?.quotedMessage) continue;

      try {
        await sock.sendMessage(from, { delete: msg.key });

        const botIsAdmin = await isBotAdmin(sock, from);
        if (botIsAdmin) {
          await sock.groupParticipantsUpdate(from, [sender], "remove");
        }

        await sock.sendMessage(from, {
          text: `> Knut XMD: ⚠️ Bot détecté et neutralisé !\n\n@\( {getBareNumber(sender)} kické pour message automatisé.\nPréfixe : \` \){firstChar}\``,
          mentions: [sender]
        });

        await sock.sendMessage(from, { react: { text: "🤖", key: msg.key } });

        ProtectionLogger.log('ANTI-BOT', `Bot kické (préfixe: ${firstChar})`, sender, from, { message: text.slice(0, 100) });

      } catch (error) {
        ProtectionLogger.error('ANTI-BOT', error.message || error, { sender, group: from });
      }
    }
  });
}

// =================== AUTO-KNUT-CHAT (CHATBOT) ===================
export function autoKnutChat(sock) {
  const cooldownMap = new Map();
  const userCooldown = 5000;

  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;
      
      const from = msg.key.remoteJid;
      if (!from.endsWith('@g.us')) continue;

      const groupProtections = getGroupProtections(from);
      if (!groupProtections.autoKnutChat) continue;

      const sender = msg.key.participant || from;
      const cooldownKey = `\( {from}: \){sender}`;
      const now = Date.now();
      
      if (cooldownMap.has(cooldownKey) && now - cooldownMap.get(cooldownKey) < userCooldown) continue;

      const text = protectionManager.getMessageContent(msg);
      if (!text || text.trim().length < 3) continue;

      if (text.startsWith('.') || text.startsWith('!') || text.startsWith('/') || 
          text.startsWith('#') || text.startsWith('*') || text.startsWith('$') ||
          text.startsWith('-') || text.startsWith('+')) continue;

      if (protectionManager.isWhitelisted(sender, 'user')) continue;
      if (getBareNumber(sender) === protectionManager.ownerNumber) continue;

      cooldownMap.set(cooldownKey, now);

      try {
        const apiUrl = `https://api.maherapi.my.id/ai/gemini?query=${encodeURIComponent(text)}`;
        const { data } = await axios.get(apiUrl);

        if (!data.result) throw new Error("Pas de réponse");

        await sock.sendMessage(from, { 
          text: `> Knut XMD: ${data.result}`
        }, { quoted: msg });

        ProtectionLogger.log('AUTO-KNUT-CHAT', 'Réponse envoyée', sender, from);

      } catch (error) {
        ProtectionLogger.error('AUTO-KNUT-CHAT', error.message || error, { group: from, sender });
        try {
          await sock.sendMessage(from, { text: "> Knut XMD: Désolé, je suis en pause pour le moment." });
        } catch {}
      }
    }
  });
}

// =================== AUTRES PROTECTIONS (antiSticker, antiVoice, antiVideo, autoReact, antiSpam, welcome, goodbye) ===================
// (inchangées – elles étaient déjà bonnes)

export function antiSticker(sock) { /* ... ton code existant ... */ }
export function antiVoice(sock) { /* ... */ }
export function antiVideo(sock) { /* ... */ }
export function autoReact(sock) { /* ... */ }
export function antiSpam(sock) { /* ... */ }
export function welcome(sock) { /* ... */ }
export function goodbye(sock) { /* ... */ }

// =================== INIT PROTECTIONS ===================
export function initProtections(sock, ownerNumber) {
  if (!ownerNumber) {
    ProtectionLogger.error('INIT', 'ownerNumber manquant !');
    return;
  }

  if (!global.autoVVIB) global.autoVVIB = { enabled: true };
  if (!global.autoWrite) global.autoWrite = { enabled: false };

  protectionManager = new ProtectionManager(ownerNumber);

  const availableProtections = [
    { name: 'antiMessage', func: antiMessage },
    { name: 'antiLink', func: antiLink },
    { name: 'antiBot', func: antiBot },
    { name: 'antiSticker', func: antiSticker },
    { name: 'antiVoice', func: antiVoice },
    { name: 'antiVideo', func: antiVideo },
    { name: 'autoReact', func: autoReact },
    { name: 'autoVV', func: autoVV },
    { name: 'welcome', func: welcome },
    { name: 'goodbye', func: goodbye },
    { name: 'antiSpam', func: antiSpam },
    { name: 'autoKnutChat', func: autoKnutChat },
    { name: 'antipromote1', func: antipromote1 }
  ];

  ProtectionLogger.log('SYSTÈME', 'Démarrage des protections...');

  for (const protection of availableProtections) {
    if (typeof protection.func === 'function') {
      protection.func(sock);
      ProtectionLogger.log('SYSTÈME', `${protection.name} activée ✓`);
    }
  }

  ProtectionLogger.log('SYSTÈME', 'Toutes les protections sont ACTIVES ✓');
}