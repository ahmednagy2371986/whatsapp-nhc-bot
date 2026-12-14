import fs from 'fs';
import path from 'path';
import dgram from 'dgram';
import crypto from 'crypto';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { fileURLToPath } from 'url';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  Browsers,
  generateMessageIDV2,
  isJidBroadcast,
  isJidNewsletter,
  isJidStatusBroadcast,
} from '@whiskeysockets/baileys';
import {
  AUTH_DIR,
  ENC_FILE,
  getOrCreateKeyHex,
  encryptAuthFolder,
  decryptAuthFolder,
} from './session-crypto.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, 'config.json');

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// Global crash shield: never allow internal unawaited Baileys background tasks
// (such as week-old offline message retry/placeholder requests) to crash Node.js.
process.on('unhandledRejection', (reason) => {
  const msg = reason?.stack || reason?.message || String(reason);
  log(`[Shield] Suppressed background unhandledRejection: ${msg.split('\n')[0]}`);
});

process.on('uncaughtException', (err) => {
  const msg = err?.stack || err?.message || String(err);
  log(`[Shield] Suppressed background uncaughtException: ${msg.split('\n')[0]}`);
});

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

function normalizeName(str) {
  if (!str) return '';
  return str
    .normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function getNtpOffsetMs(host = 'time.google.com', timeoutMs = 2500) {
  return new Promise((resolve) => {
    const client = dgram.createSocket('udp4');
    const packet = Buffer.alloc(48);
    packet[0] = 0x1b;

    let doneFlag = false;
    const finish = (val) => {
      if (doneFlag) return;
      doneFlag = true;
      try {
        client.close();
      } catch (_) {}
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    const t0 = Date.now();

    client.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });

    client.on('message', (msg) => {
      const t3 = Date.now();
      clearTimeout(timer);
      if (msg.length < 48) return finish(null);
      const secsSince1900 = msg.readUInt32BE(40);
      const fraction = msg.readUInt32BE(44);
      const ntpEpochOffset = 2208988800;
      const serverMs =
        (secsSince1900 - ntpEpochOffset) * 1000 +
        Math.round((fraction * 1000) / 0x100000000);
      const rtt = t3 - t0;
      finish(serverMs + Math.round(rtt / 2) - t3);
    });

    client.send(packet, 0, 48, 123, host, (err) => {
      if (err) {
        clearTimeout(timer);
        finish(null);
      }
    });
  });
}

async function syncClockOffset() {
  for (const host of ['time.google.com', 'time.cloudflare.com', 'time.windows.com']) {
    const offset = await getNtpOffsetMs(host);
    if (offset !== null && Math.abs(offset) < 600000) {
      log(`Atomic NTP sync (${host}): offset = ${offset >= 0 ? '+' : ''}${offset} ms`);
      return offset;
    }
  }
  log('NTP UDP blocked or unavailable; using system clock (offset = 0 ms).');
  return 0;
}

async function resolveWaWebVersion(preferFallback = false) {
  if (!preferFallback && typeof fetchLatestWaWebVersion === 'function') {
    try {
      const live = await Promise.race([
        fetchLatestWaWebVersion(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000)),
      ]);
      if (Array.isArray(live?.version) && live.version.length === 3) {
        log(`Resolved LIVE WhatsApp Web version: v${live.version.join('.')}`);
        return live.version;
      }
    } catch (e) {
      log(`fetchLatestWaWebVersion fallback (${e.message})`);
    }
  }
  try {
    const fallback = await fetchLatestBaileysVersion();
    if (Array.isArray(fallback?.version)) {
      log(`Resolved Baileys fallback version: v${fallback.version.join('.')}`);
      return fallback.version;
    }
  } catch (_) {}
  return [2, 3000, 1058925602];
}

function randomIntInclusive(min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return crypto.randomInt(lo, hi + 1);
}

function computeTargetTime(trueNowMs, cfg, jitterMs = 0) {
  const tzOffsetMs = (cfg.timezoneOffsetHours ?? 3) * 3600 * 1000;
  const localShifted = new Date(trueNowMs + tzOffsetMs);

  const year = localShifted.getUTCFullYear();
  const month = localShifted.getUTCMonth();
  const day = localShifted.getUTCDate();
  const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

  const targetUtcMs =
    Date.UTC(
      year,
      month,
      day,
      cfg.targetHour24 ?? 13,
      cfg.targetMinute ?? 0,
      cfg.targetSecond ?? 0,
      jitterMs
    ) - tzOffsetMs;

  return { dateStr, targetUtcMs };
}

function formatLocalClock(trueMs, tzOffsetHours = 3) {
  const d = new Date(trueMs + tzOffsetHours * 3600 * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  const ms = String(d.getUTCMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function waitUntilExact(targetTrueMs, offsetMs, shouldAbortFn = null) {
  return new Promise((resolve) => {
    const tick = () => {
      if (shouldAbortFn && shouldAbortFn()) return resolve();
      const remaining = targetTrueMs - (Date.now() + offsetMs);
      if (remaining <= 0) return resolve();
      if (remaining > 2000) {
        setTimeout(tick, Math.min(remaining - 1000, 1000));
      } else if (remaining > 40) {
        setTimeout(tick, 8);
      } else {
        setImmediate(tick);
      }
    };
    tick();
  });
}

async function findGroup(sock, cfg) {
  const groupsObj = await sock.groupFetchAllParticipating();
  const groups = Object.values(groupsObj || {});
  const targetNorm = normalizeName(cfg.groupName);

  let match = groups.find((g) => normalizeName(g.subject) === targetNorm);
  if (match) return { target: match, allGroups: groups, groupsObj };

  if (cfg.groupId && groupsObj[cfg.groupId]) {
    const byId = groupsObj[cfg.groupId];
    if (normalizeName(byId.subject).includes(targetNorm)) {
      return { target: byId, allGroups: groups, groupsObj };
    }
  }

  match = groups.find((g) => normalizeName(g.subject).includes(targetNorm));
  if (match) return { target: match, allGroups: groups, groupsObj };

  const tokens = targetNorm.split(' ').filter(Boolean);
  if (tokens.length > 0) {
    match = groups.find((g) => {
      const gNorm = normalizeName(g.subject);
      return tokens.every((t) => gNorm.includes(t));
    });
    if (match) return { target: match, allGroups: groups, groupsObj };
  }

  if (cfg.groupId && groupsObj[cfg.groupId]) {
    return { target: groupsObj[cfg.groupId], allGroups: groups, groupsObj };
  }

  return { target: null, allGroups: groups, groupsObj };
}

function bareJid(jid) {
  if (!jid) return '';
  return jid.replace(/:\d+@/, '@');
}

/**
 * Sends plain text with an official WhatsApp Web V2 message ID (3EB0...)
 * AND awaits the real WhatsApp server `<ack class="message" id="...">` frame:
 * - Returns `{ ok: true, msgId, serverT, rttMs }` ONLY when WhatsApp server
 *   confirms the message was accepted & written (no `attrs.error`).
 * - Returns `{ ok: false, msgId, reason }` if server rejected it (e.g. `error=403`
 *   when group is locked) or if the socket disconnected/failed before server ACK.
 */
async function sendAndConfirmServerAck(sock, jid, exactText, ackTimeoutMs = 5200, onLateSuccess = null) {
  const msgId = generateMessageIDV2(sock.user?.id);
  const tStart = Date.now();

  try {
    await sock.sendPresenceUpdate('paused', jid);
  } catch (_) {}

  return await new Promise((resolve) => {
    let settled = false;

    const cleanup = () => {
      try {
        sock.ws?.off('CB:ack,class:message', onAckFrame);
        sock.ws?.off('close', onWsClose);
      } catch (_) {}
    };

    const finish = (result, keepLateWatcher = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!keepLateWatcher) {
        cleanup();
      }
      resolve(result);
    };

    const onAckFrame = (node) => {
      const attrs = node?.attrs || {};
      if (attrs.id !== msgId) return;

      const errChild = Array.isArray(node?.content) ? node.content.find((c) => c?.tag === 'error') : null;
      const errCode = attrs.error || errChild?.attrs?.code || (errChild ? 'error_node' : '');

      if (errCode) {
        cleanup();
        finish({ ok: false, msgId, reason: `server_rejected_error_${errCode}` });
      } else {
        cleanup();
        if (settled) {
          if (onLateSuccess) onLateSuccess({ msgId, serverT: attrs.t, rttMs: Date.now() - tStart });
          return;
        }
        finish({ ok: true, msgId, serverT: attrs.t || '', rttMs: Date.now() - tStart });
      }
    };

    const onWsClose = () => {
      finish({ ok: false, msgId, reason: 'websocket_closed_before_ack' });
    };

    const timer = setTimeout(() => {
      // Keep onAckFrame attached in case a delayed server ACK arrives a moment later
      finish({ ok: false, msgId, reason: 'ack_timeout' }, true);
    }, ackTimeoutMs);

    try {
      sock.ws?.on('CB:ack,class:message', onAckFrame);
      sock.ws?.on('close', onWsClose);
    } catch (_) {}

    sock
      .sendMessage(jid, { text: exactText }, { messageId: msgId })
      .catch((err) => {
        finish({ ok: false, msgId, reason: err?.message || String(err) });
      });
  });
}

async function run() {
  const args = new Set(process.argv.slice(2));
  const envMode = (process.env.BOT_MODE || '').trim().toLowerCase();
  const isSetup = args.has('--setup') || envMode === 'setup';
  const isDryRun = args.has('--dry-run') || envMode === 'dry-run';
  const isTestMe = args.has('--test-me') || envMode === 'test-me';
  const modeName = isSetup ? 'SETUP' : isDryRun ? 'DRY-RUN' : isTestMe ? 'TEST-ME' : 'LIVE';

  const config = loadConfig();
  log(`Starting Cloud WhatsApp Bot (${config.groupName}) | mode=${modeName}`);

  const keyHex = getOrCreateKeyHex(isSetup);

  if (isSetup) {
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
  } else {
    if (fs.existsSync(ENC_FILE)) {
      const count = decryptAuthFolder(keyHex);
      log(`Decrypted ${count} session files from session.enc`);
    } else if (!fs.existsSync(AUTH_DIR)) {
      throw new Error('Neither session.enc nor auth_info/ exists! Run `npm run setup` first.');
    }
  }

  const offsetMs = await syncClockOffset();
  const jitterMs = randomIntInclusive(config.minJitterMs ?? 120, config.maxJitterMs ?? 380);
  const { dateStr } = computeTargetTime(Date.now() + offsetMs, config, jitterMs);

  if (modeName === 'LIVE' && config.lastSentDate === dateStr) {
    log(`Already sent "${config.messageText}" today (${dateStr}). Exiting cleanly without duplicate send.`);
    process.exit(0);
  }

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let waVersion = await resolveWaWebVersion(false);

  const groupMetaCache = new Map();
  let activeSock = null;
  let socketOpen = false;
  let consecutive405 = 0;
  let consecutiveCloses = 0;
  let workflowStarted = false;
  let completed = false;
  let unlockWakeResolvers = [];

  function triggerUnlockWake() {
    const list = unlockWakeResolvers;
    unlockWakeResolvers = [];
    list.forEach((fn) => fn());
  }

  async function waitForSocketOpen(timeoutMs = 20000) {
    if (socketOpen && activeSock) return activeSock;
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (socketOpen && activeSock) return activeSock;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Timed out waiting for WhatsApp WebSocket to open');
  }

  async function persistAndExit(code = 0) {
    if (completed) return;
    completed = true;
    try {
      if (socketOpen && activeSock) {
        await activeSock.sendPresenceUpdate('unavailable');
      }
    } catch (_) {}
    try {
      const n = encryptAuthFolder(keyHex);
      log(`Saved & encrypted ${n} updated session files -> session.enc`);
    } catch (e) {
      log(`Warning while encrypting session: ${e.message}`);
    }
    try {
      activeSock?.end(undefined);
    } catch (_) {}
    process.exit(code);
  }

  function startSocket() {
    if (completed) return;
    socketOpen = false;

    const sock = makeWASocket({
      version: waVersion,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: Browsers.windows('Desktop'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      maxMsgRetryCount: 0,
      shouldSyncHistoryMessage: () => false,
      shouldIgnoreJid: (jid) =>
        Boolean(isJidBroadcast(jid) || isJidNewsletter(jid) || isJidStatusBroadcast?.(jid)),
      cachedGroupMetadata: async (jid) => groupMetaCache.get(jid),
    });
    activeSock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('groups.update', (updates) => {
      for (const u of updates || []) {
        if (u.id && groupMetaCache.has(u.id)) {
          groupMetaCache.set(u.id, { ...groupMetaCache.get(u.id), ...u });
        }
        if (u.id === config.groupId && u.announce === false) {
          log('Detected real-time group UNLOCK event!');
          triggerUnlockWake();
        }
      }
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        if (!isSetup) {
          log('ERROR: Session expired or invalid (QR requested in non-setup mode). Please re-run `npm run setup`.');
          process.exit(1);
        }
        console.log('\n=======================================================');
        console.log(' امسح كود الـ QR التالي من واتساب في موبايلك:');
        console.log(' (الأجهزة المرتبطة -> ربط جهاز)');
        console.log('=======================================================\n');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'close') {
        socketOpen = false;
        if (completed) return;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        consecutiveCloses += 1;
        log(`Connection closed (status=${statusCode}, attempt=${consecutiveCloses}).`);

        if (statusCode === DisconnectReason.loggedOut) {
          log('ERROR: Device was logged out from WhatsApp (401). Re-run `npm run setup`.');
          process.exit(1);
        }

        if (statusCode === 405) {
          consecutive405 += 1;
          if (consecutive405 >= 8) {
            log('ERROR: Repeated status=405 protocol rejection after version fallbacks. Aborting.');
            process.exit(1);
          }
          waVersion = await resolveWaWebVersion(consecutive405 % 2 === 1);
          log(`Switched WhatsApp Web protocol after 405 -> v${waVersion.join('.')}`);
        }

        if (consecutiveCloses >= 20) {
          log('ERROR: Too many consecutive connection drops (20). Aborting.');
          process.exit(1);
        }

        const backoffMs = Math.min(800 * consecutiveCloses, 4000);
        log(`Reconnecting socket in ${backoffMs}ms...`);
        setTimeout(startSocket, backoffMs);
      }

      if (connection === 'open') {
        socketOpen = true;
        consecutive405 = 0;
        consecutiveCloses = 0;
        log(`Connected to WhatsApp as: ${sock.user?.id || 'unknown'}`);

        if (!workflowStarted && !completed) {
          workflowStarted = true;
          runWorkflowCoordinator().catch(async (err) => {
            log(`Coordinator error: ${err.stack || err.message}`);
            await persistAndExit(1);
          });
        }
      }
    });
  }

  async function checkIsGroupLockedForMe(sock, groupId) {
    try {
      const meta = await Promise.race([
        sock.groupMetadata(groupId),
        new Promise((_, rej) => setTimeout(() => rej(new Error('metadata_timeout')), 2500)),
      ]);
      if (meta) groupMetaCache.set(groupId, meta);
      if (meta?.announce) {
        const meBare = bareJid(sock.user?.id);
        const meLid = bareJid(sock.user?.lid);
        const meP = (meta.participants || []).find((p) => {
          const pid = bareJid(p.id);
          return pid === meBare || (meLid && pid === meLid);
        });
        const isAdmin = Boolean(meP?.admin === 'admin' || meP?.admin === 'superadmin');
        if (!isAdmin) return true;
      }
    } catch (_) {}
    return false;
  }

  async function runWorkflowCoordinator() {
    const sock = await waitForSocketOpen(20000);
    const { target, allGroups, groupsObj } = await findGroup(sock, config);

    if (!target) {
      log(`ERROR: Could not find group matching "${config.groupName}".`);
      log(`Found ${allGroups.length} groups on your account:`);
      allGroups.slice(0, 30).forEach((g, i) => {
        console.log(`  [${i + 1}] "${g.subject}" -> ${g.id}`);
      });
      await persistAndExit(1);
      return;
    }

    for (const [gid, meta] of Object.entries(groupsObj || {})) {
      groupMetaCache.set(gid, meta);
    }

    log(`Matched Group: "${target.subject}" (${target.id})`);
    if (config.groupId !== target.id) {
      config.groupId = target.id;
      saveConfig(config);
      log(`Saved exact groupId to config.json: ${config.groupId}`);
    }

    if (isSetup) {
      log('Waiting 4 seconds for initial Signal keys sync...');
      await new Promise((r) => setTimeout(r, 4000));
      const n = encryptAuthFolder(keyHex);
      console.log('\n====================================================================');
      console.log(' تم ربط الواتساب وتشفير الجلسة بنجاح! (session.enc جاهز)');
      console.log(` الجروب المستهدف: ${target.subject} (${target.id})`);
      console.log(` عدد ملفات الجلسة المشفرة: ${n}`);
      console.log('--------------------------------------------------------------------');
      console.log(' انسخ مفتاح التشفير السري ده وحطه في GitHub Secrets باسم SESSION_KEY:');
      console.log(`\n${keyHex}\n`);
      console.log(' (محفوظ أيضاً على جهازك في ملف session-key.txt)');
      console.log('====================================================================\n');
      completed = true;
      try {
        activeSock?.end(undefined);
      } catch (_) {}
      process.exit(0);
    }

    const totalAttempts = Math.max(1, Number(config.post1pmAttempts ?? 20));
    const windowSeconds = Math.max(10, Number(config.post1pmWindowSeconds ?? 120));
    const windowMs = windowSeconds * 1000;
    const intervalMs = totalAttempts > 1 ? Math.floor(windowMs / totalAttempts) : 0;

    if (isDryRun) {
      const nowTrue = Date.now() + offsetMs;
      const { targetUtcMs } = computeTargetTime(nowTrue, config, jitterMs);
      log(
        `DRY-RUN OK! Local Time (UTC+${config.timezoneOffsetHours}): ${formatLocalClock(
          nowTrue,
          config.timezoneOffsetHours
        )} | Target #1: ${formatLocalClock(
          targetUtcMs,
          config.timezoneOffsetHours
        )} | Retry schedule: ${totalAttempts} attempts over ${windowSeconds}s (every ${(intervalMs / 1000).toFixed(
          1
        )}s, hard-stop on first confirmed server write ACK)`
      );
      await new Promise((r) => setTimeout(r, 4000));
      await persistAndExit(0);
      return;
    }

    if (isTestMe) {
      const liveSock = await waitForSocketOpen(15000);
      const selfJid = bareJid(liveSock.user.id);
      log(`Sending exact message "${config.messageText}" to self-chat (${selfJid}) and verifying Server ACK...`);
      if (config.simulateHumanTyping !== false) {
        try {
          await liveSock.sendPresenceUpdate('available');
          await liveSock.sendPresenceUpdate('composing', selfJid);
          await new Promise((r) => setTimeout(r, randomIntInclusive(900, 1500)));
        } catch (_) {}
      }
      const res = await sendAndConfirmServerAck(liveSock, selfJid, config.messageText, 6000);
      if (!res.ok) {
        log(`Self-test send did not receive clean ACK: ${res.reason}`);
        await persistAndExit(1);
        return;
      }
      log(`CONFIRMED Server Write ACK (msgId=${res.msgId}, rtt=${res.rttMs}ms)! Stopping immediately with zero extra attempts.`);
      await new Promise((r) => setTimeout(r, 3000));
      await persistAndExit(0);
      return;
    }

    // LIVE MODE:
    // 20 attempts distributed evenly across the first 2 minutes after 1:00:00 PM (every 6s),
    // stopping IMMEDIATELY and permanently as soon as 1 write receives WhatsApp Server ACK!
    const nowTrue = Date.now() + offsetMs;
    const { dateStr: todayStr, targetUtcMs: baseTargetUtcMs } = computeTargetTime(nowTrue, config, jitterMs);
    const endOfWindowUtcMs = baseTargetUtcMs + windowMs;

    if (nowTrue > endOfWindowUtcMs + 1000) {
      log(
        `Current time (${formatLocalClock(nowTrue, config.timezoneOffsetHours)}) is past the 2-minute window ending at ${formatLocalClock(
          endOfWindowUtcMs,
          config.timezoneOffsetHours
        )}. Exiting safely without sending.`
      );
      await persistAndExit(0);
      return;
    }

    const initialWaitMs = baseTargetUtcMs - nowTrue;
    if (initialWaitMs > 15000) {
      log(
        `Waiting ${((initialWaitMs - 12000) / 1000).toFixed(1)}s until warm-up before ${formatLocalClock(
          baseTargetUtcMs,
          config.timezoneOffsetHours
        )} (${totalAttempts} attempts armed across ${windowSeconds}s)...`
      );
      await waitUntilExact(baseTargetUtcMs - 12000, offsetMs);
      try {
        const warmSock = await waitForSocketOpen(10000);
        const freshMeta = await warmSock.groupMetadata(config.groupId);
        if (freshMeta) groupMetaCache.set(config.groupId, freshMeta);
        log('Pre-1:00 PM socket & group metadata warm-up complete.');
      } catch (e) {
        log(`Warm-up metadata check note: ${e.message}`);
      }
    }

    const typingLeadMs = randomIntInclusive(2600, 3800);
    if (config.simulateHumanTyping !== false && baseTargetUtcMs - typingLeadMs > Date.now() + offsetMs) {
      await waitUntilExact(baseTargetUtcMs - typingLeadMs, offsetMs);
      try {
        const typeSock = await waitForSocketOpen(5000);
        await typeSock.sendPresenceUpdate('available');
        await typeSock.sendPresenceUpdate('composing', config.groupId);
      } catch (_) {}
    }

    // Build the 20 scheduled attempt timestamps across [13:00:00, 13:02:00)
    const slotTimes = [];
    for (let i = 0; i < totalAttempts; i++) {
      const slotJitter = i === 0 ? 0 : randomIntInclusive(-180, 180);
      slotTimes.push(baseTargetUtcMs + i * intervalMs + slotJitter);
    }

    let confirmedWritten = false;

    const markSuccessAndRecord = (attemptIdx, info) => {
      if (confirmedWritten) return;
      confirmedWritten = true;
      config.lastSentDate = todayStr;
      saveConfig(config);
      const fireTrue = Date.now() + offsetMs;
      log(
        `SUCCESS on Attempt #${attemptIdx}/${totalAttempts}! Server confirmed write of "${config.messageText}" to "${target.subject}" at ${formatLocalClock(
          fireTrue,
          config.timezoneOffsetHours
        )} (msgId=${info.msgId}, ackRtt=${info.rttMs}ms). Stopping all remaining attempts immediately!`
      );
      triggerUnlockWake();
    };

    for (let i = 0; i < totalAttempts; i++) {
      if (confirmedWritten) break;

      const attemptNum = i + 1;
      const slotUtcMs = slotTimes[i];
      const nowBeforeWait = Date.now() + offsetMs;

      // If bot restarted mid-window (e.g., at 13:00:35), skip slots already >4s in the past
      if (i < totalAttempts - 1 && nowBeforeWait - slotUtcMs > 4000) {
        continue;
      }

      if (slotUtcMs > nowBeforeWait) {
        await waitUntilExact(slotUtcMs, offsetMs, () => confirmedWritten);
      }

      if (confirmedWritten) break;

      let liveSock;
      try {
        liveSock = await waitForSocketOpen(5000);
      } catch (e) {
        log(`[Attempt #${attemptNum}/${totalAttempts}] Socket still reconnecting (${e.message}) — will retry on next slot.`);
        continue;
      }

      // Check if group is locked (Admins Only) before transmitting
      const locked = await checkIsGroupLockedForMe(liveSock, config.groupId);
      if (confirmedWritten) break;

      if (locked) {
        const nowClock = formatLocalClock(Date.now() + offsetMs, config.timezoneOffsetHours);
        log(`[Attempt #${attemptNum}/${totalAttempts}] Group is still locked (Admins Only) at ${nowClock}.`);
        // If a real-time unlock arrives before the next 6s slot, wake early to send immediately!
        if (i < totalAttempts - 1) {
          const nextSlotMs = slotTimes[i + 1];
          const sleepMs = Math.max(0, nextSlotMs - (Date.now() + offsetMs));
          if (sleepMs > 0) {
            let unlockedEarly = false;
            await new Promise((resolve) => {
              const t = setTimeout(resolve, sleepMs);
              unlockWakeResolvers.push(() => {
                unlockedEarly = true;
                clearTimeout(t);
                resolve();
              });
            });
            if (unlockedEarly && !confirmedWritten) {
              log(`[Attempt #${attemptNum} -> #${attemptNum + 1}] Group unlocked mid-slot! Advancing immediately...`);
              // Re-align next slot to fire immediately right now
              slotTimes[i + 1] = Date.now() + offsetMs;
            }
          }
        }
        continue;
      }

      // Group is open: transmit and await real WhatsApp Server Write ACK
      const result = await sendAndConfirmServerAck(
        liveSock,
        config.groupId,
        config.messageText,
        5200,
        (lateInfo) => markSuccessAndRecord(attemptNum, lateInfo)
      );

      if (result.ok || confirmedWritten) {
        markSuccessAndRecord(attemptNum, result);
        break; // HARD STOP: never attempt again once writing succeeded!
      }

      // If ack timed out on an open socket without an explicit error/close, wait a brief extra safety
      // buffer before next slot in case server ACK arrives slightly late (prevents duplicate messages).
      if (result.reason === 'ack_timeout' && socketOpen) {
        log(`[Attempt #${attemptNum}/${totalAttempts}] Waiting 1.5s extra for possible delayed server ACK...`);
        await new Promise((r) => setTimeout(r, 1500));
        if (confirmedWritten) break;
      }

      log(
        `[Attempt #${attemptNum}/${totalAttempts}] Write not confirmed (${result.reason}) at ${formatLocalClock(
          Date.now() + offsetMs,
          config.timezoneOffsetHours
        )}.`
      );
    }

    if (!confirmedWritten) {
      log(`ERROR: Completed all ${totalAttempts} attempts over ${windowSeconds}s without confirmed server write.`);
      await persistAndExit(1);
      return;
    }

    log('Waiting 4 seconds to guarantee WhatsApp session & ratchet sync...');
    await new Promise((r) => setTimeout(r, 4000));
    await persistAndExit(0);
  }

  startSocket();
}

run().catch((err) => {
  log(`Fatal error: ${err.stack || err.message}`);
  process.exit(1);
});
