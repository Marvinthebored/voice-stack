// Puck live-voice bridge (hot-swap design, 16 Nov 2026). Runs beside OpenClaw, supervised by launchd.
//
//   puck (ESPHome, house mode untouched)  --UDP 18860-->  this bridge  --Gateway WS-->  Talk relay  -->  xAI Grok (voice eve)
//                                         <--UDP-------                <--talk.event--                     └─ consult -> Fastbot
//
// The puck stays an HA voice satellite the whole time; live mode is a second, independent audio path that the
// firmware opens only while select.puck_mode = live. Protocol: PROTOCOL.md (same folder). No prewarmed xAI session:
// a Talk session is created when the puck says hello and closed when it leaves.
//
// Run (launchd does this):  node <oc-root>/node_modules/tsx/dist/cli.mjs --tsconfig <oc-root>/tsconfig.json bridge.mts
// OC_ROOT must point to a compatible OpenClaw source checkout.
import dgram from "node:dgram";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---------------- settings (env) ----------------
const env = process.env;
function required(name: string): string {
  const value = env[name];
  if (!value) throw new Error("Set " + name);
  return value;
}
const ROOT = required("OC_ROOT");
const PORT = Number(env.PUCK_LIVE_PORT ?? 18860);
const PUCK_IP = required("PUCK_LIVE_PUCK_IP"); // only this source is accepted ("*" = any, tests only)
const sessionKeyNow = () => required("PUCK_LIVE_SESSION");
const SESSION_KEY = sessionKeyNow();
const CONSULT_TIMEOUT_MS = Number(env.PUCK_LIVE_CONSULT_TIMEOUT_MS ?? 25_000);
const PROVIDER = env.PUCK_LIVE_PROVIDER ?? ""; // empty = talk.realtime.provider (xai)
const VOICE = env.PUCK_LIVE_VOICE ?? ""; // empty = talk.realtime.speakerVoice (eve)
const SILENCE_EXIT_S = Number(env.PUCK_LIVE_SILENCE_S ?? 60);
const LEAD_MS = Number(env.PUCK_LIVE_LEAD_MS ?? 200); // how far ahead of real time reply audio is pushed to the puck
const APPEND_MS = Number(env.PUCK_LIVE_APPEND_MS ?? 80); // mic audio batched per appendAudio RPC
const DUPLEX = (env.PUCK_LIVE_DUPLEX ?? "gated") as "full" | "gated" | "half";
const GATE_DBFS = Number(env.PUCK_LIVE_GATE_DBFS ?? -35); // gated: while Grok speaks, mic frames quieter than this are sent as silence
const LOCAL_BARGE_MS = Number(env.PUCK_LIVE_LOCAL_BARGE_MS ?? 400);
// 16 Nov 19:13-19:14: 6 false local barge-ins, 4 of them 0.42-0.52 s after a reply started = the puck's own
// reply onset (speaker -> echo in the post-AEC mic while the AEC settles), not the user. So: no local barge-in during
// the first BARGE_HOLDOFF_MS of playback, and a stricter level/duration while Grok speaks.
const BARGE_HOLDOFF_MS = Number(env.PUCK_LIVE_BARGE_HOLDOFF_MS ?? 1200);
const BARGE_DBFS = Number(env.PUCK_LIVE_BARGE_DBFS ?? -30); // 0 = off; loud mic this long while Grok speaks -> cut Grok
// Grok speech measured 16 Nov: median -25.5 dBFS, peaks ~-5 dBFS; the house voice is compressed to ~-16.5.
const OUT_GAIN = 10 ** (Number(env.PUCK_LIVE_OUT_GAIN_DB ?? 4) / 20);
const PUCK_TIMEOUT_MS = Number(env.PUCK_LIVE_PUCK_TIMEOUT_MS ?? 3000);
const READY_TIMEOUT_MS = Number(env.PUCK_LIVE_READY_TIMEOUT_MS ?? 10000);
const LOCK = env.PUCK_LIVE_LOCK ?? path.join(os.homedir(), ".openclaw/state/puck-live-bridge.lock");
// Exit phrases: the WHOLE final user transcript must be one of these (after normalising), so they never fire
// mid-sentence. The configured house wake word always exits too.
const EXIT_PHRASES = (env.PUCK_LIVE_EXIT_PHRASES ??
  "back to house|house mode|end live|stop live|live off|goodbye|bye|bye bye|bye for now|that's all|thats all")
  .split("|").map((s) => norm(s)).filter(Boolean);

// ---------------- protocol ----------------
const MAGIC0 = 0x50, MAGIC1 = 0x4c, VER = 1; // "PL" v1
const T = { HELLO: 0x48, AUDIO: 0x41, BYE: 0x42, PING: 0x50, READY: 0x52, FLUSH: 0x46, KEEP: 0x4b, EXIT: 0x58 } as const;
const STATE = { CONNECTING: 0, LISTENING: 1, SPEAKING: 2, CONSULTING: 3 } as const;
const EXIT = { PHRASE: 1, SILENCE: 2, PROVIDER: 3, GATEWAY: 4, BUSY: 5, BRIDGE: 6 } as const;
const MIC_BYTES = 640; // 20 ms 16 kHz s16 mono
const OUT_BYTES = 960; // 20 ms 24 kHz s16 mono (the relay's own frame)

function norm(s: string) {
  return s.toLowerCase().replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim();
}
// Short utterance that ends with (or is) an exit phrase, after optional fillers: "okay bye", "alright, that's all thanks".
const EXIT_FILLERS = new Set(["ok","okay","alright","right","well","so","then","cool","great","thanks","thank","you","please","now","for","now","cheers","and"]);
function isExitUtterance(n: string) {
  if (!n) return false;
  if (EXIT_PHRASES.includes(n)) return true;
  const words = n.split(" ");
  if (words.length > 6) return false;
  for (const ph of EXIT_PHRASES) {
    const i = n.indexOf(ph);
    if (i < 0) continue;
    const rest = (n.slice(0, i) + " " + n.slice(i + ph.length)).split(" ").filter(Boolean);
    if (rest.every((w) => EXIT_FILLERS.has(w))) return true;
  }
  return false;
}
const t0 = Date.now();
const ts = () => {
  const d = new Date();
  return d.toTimeString().slice(0, 8) + "." + String(d.getMilliseconds()).padStart(3, "0");
};
const log = (...a: unknown[]) => console.log(ts(), ...a);

// ---------------- single instance (per-run lock) ----------------
function takeLock() {
  fs.mkdirSync(path.dirname(LOCK), { recursive: true });
  try {
    const fd = fs.openSync(LOCK, "wx");
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
  } catch {
    const pid = Number(fs.readFileSync(LOCK, "utf8").trim());
    let alive = false;
    try { process.kill(pid, 0); alive = pid !== process.pid; } catch { alive = false; }
    if (alive) { log(`another bridge holds ${LOCK} (pid ${pid}); exiting`); process.exit(0); }
    fs.writeFileSync(LOCK, String(process.pid));
  }
  const release = () => { try { if (fs.readFileSync(LOCK, "utf8").trim() === String(process.pid)) fs.unlinkSync(LOCK); } catch {} };
  process.on("exit", release);
}
takeLock();

// ---------------- Gateway client (imports from the deployed OpenClaw source tree) ----------------
const { GatewayClient } = await import(`${ROOT}/src/gateway/client.ts`);
const { buildGatewayConnectionDetails } = await import(`${ROOT}/src/gateway/call.ts`);
const { resolveDeviceIdentityForGatewayCall } = await import(`${ROOT}/src/gateway/call-device-auth.ts`);
const details = buildGatewayConnectionDetails();
const deviceIdentity = await resolveDeviceIdentityForGatewayCall("read-only");
let gwUp = false;
const gw: any = new GatewayClient({
  url: details.url,
  token: env.OPENCLAW_GATEWAY_TOKEN ?? (details as any).token,
  password: env.OPENCLAW_GATEWAY_PASSWORD ?? (details as any).password,
  clientName: "gateway-client",
  clientDisplayName: "puck-live-bridge",
  mode: "backend",
  role: "operator",
  scopes: ["operator.write"],
  deviceIdentity: deviceIdentity ?? undefined,
  onHelloOk: () => { gwUp = true; log(`[gw] connected (${Date.now() - t0} ms after start)`); },
  onConnectError: (e: Error) => log("[gw] connect error", e.message),
  onClose: (i: unknown) => {
    const was = gwUp; gwUp = false;
    log("[gw] closed", JSON.stringify(i));
    if (was && live) endLive(EXIT.GATEWAY, "gateway connection lost");
  },
  onEvent: (evt: any) => {
    if (evt.event === "chat") return onChatEvent(evt.payload);
    if (evt.event !== "talk.event") return;
    if (creating) return void held.push(evt.payload);
    onTalkEvent(evt.payload);
  },
});
gw.start();

// ---------------- live session state ----------------
type Live = {
  puck: { address: string; port: number };
  sid: number; // puck session id (u16)
  relayId: string | null;
  helloAt: number; createdAt: number; readyAt: number;
  lastPuckPacket: number;
  lastActivity: number; // user transcript, Grok audio or consult
  epoch: number; // output epoch, bumped on barge-in
  state: number;
  outQueue: Buffer[]; outPending: Buffer; outStart: number; outSentMs: number; lastOutAt: number;
  outQueuedTotal: number; outSentTotal: number; // 20 ms frames ever queued / sent (mark bookkeeping)
  marks: { name: string; atFrame: number }[];
  micPending: Buffer; micFrames: number; micInflight: number;
  speechEndAt: number; firstAudioLogged: boolean;
  consults: number;
  closing: boolean;
  loudFrames: number; dropOutUntil: number; lastInAt: number; outSeq: number;
  lastPlayedAt: number;
  capture?: number | null; loudMs: number; lastLoud: number; inSpeech: boolean; micSpeechEnd: number; awaitReply: boolean;
  xaiFirstAt: number; floor: number[]; // last Grok frame sent to the puck; unlike lastOutAt never reset by barge-in (silence timer) rttSum: number; rttN: number; rttMax: number;
};
let live: Live | null = null;
let creating = false;
const held: any[] = [];
let txSeq = 0;

const sock = dgram.createSocket("udp4");
function send(type: number, payload?: Buffer) {
  if (!live) return;
  const h = Buffer.alloc(8);
  h[0] = MAGIC0; h[1] = MAGIC1; h[2] = VER; h[3] = type;
  h.writeUInt16LE(live.sid, 4); h.writeUInt16LE(txSeq++ & 0xffff, 6);
  sock.send(payload ? Buffer.concat([h, payload]) : h, live.puck.port, live.puck.address);
}
function setState(s: number) {
  if (!live || live.state === s) return;
  live.state = s;
  send(T.KEEP, Buffer.from([s]));
}

sock.on("message", (msg, rinfo) => {
  if (PUCK_IP !== "*" && rinfo.address !== PUCK_IP) return;
  if (msg.length < 8 || msg[0] !== MAGIC0 || msg[1] !== MAGIC1 || msg[2] !== VER) return;
  const type = msg[3], sid = msg.readUInt16LE(4);
  if (type === T.HELLO) return void onHello(sid, rinfo);
  if (!live || sid !== live.sid) return; // stale session
  live.lastPuckPacket = Date.now();
  if (type === T.AUDIO && msg.length === 10 + MIC_BYTES) onMic(msg.subarray(10), msg.readInt8(8), msg.readInt8(9)); // 2 bytes of puck levels precede the PCM
  else if (type === T.BYE) endLive(0, `puck left (reason ${msg[8] ?? 0})`, false);
  else if (type === T.PING && msg.length >= 20) {
    const micDrops = msg.readUInt32LE(8), outDrops = msg.readUInt32LE(12), under = msg.readUInt32LE(16);
    if (msg.length >= 24) { const lost = msg.readUInt32LE(20); const me2 = live as any;
      if (me2 && lost > (me2.puckLost ?? 0)) log(`[puck] lost audio packets +${lost - (me2.puckLost ?? 0)} (total ${lost})`);
      if (me2) me2.puckLost = lost; }
    const me = live as any;
    if (me) {
      const prev = me.puckStats;
      if (prev && (under > prev[2] || outDrops > prev[1] || micDrops > prev[0]))
        log(`[puck] underruns +${under - prev[2]} out_drops +${outDrops - prev[1]} mic_drops +${micDrops - prev[0]} (totals ${under}/${outDrops}/${micDrops})`);
      me.puckStats = [micDrops, outDrops, under];
    }
  }
});
sock.bind(PORT, "0.0.0.0", () => log(`[udp] listening on 0.0.0.0:${PORT}; puck ${PUCK_IP}; session ${SESSION_KEY}; duplex ${DUPLEX}`));

async function onHello(sid: number, rinfo: dgram.RemoteInfo) {
  if (live && live.sid === sid) return; // hello retransmit
  if (live) await endLive(0, "replaced by a new hello", false);
  const now = Date.now();
  live = {
    puck: { address: rinfo.address, port: rinfo.port }, sid, relayId: null,
    helloAt: now, createdAt: 0, readyAt: 0, lastPuckPacket: now, lastActivity: now,
    epoch: 0, state: -1, outQueue: [], outPending: Buffer.alloc(0), outStart: 0, outSentMs: 0, lastOutAt: 0,
    outQueuedTotal: 0, outSentTotal: 0, marks: [],
    micPending: Buffer.alloc(0), micFrames: 0, micInflight: 0, speechEndAt: 0, firstAudioLogged: false, consults: 0,
    closing: false, loudFrames: 0, dropOutUntil: 0, lastInAt: 0, outSeq: 0, lastPlayedAt: 0,
    loudMs: 0, lastLoud: 0, inSpeech: false, micSpeechEnd: 0, awaitReply: false, xaiFirstAt: 0, floor: [], rttSum: 0, rttN: 0, rttMax: 0,
  };
  const me = live;
  setState(STATE.CONNECTING);
  log(`[live] hello from ${rinfo.address}:${rinfo.port} sid=${sid}`);
  if (!gwUp) return void endLive(EXIT.GATEWAY, "gateway not connected");
  creating = true;
  try {
    const res = await gw.request("talk.session.create", {
      mode: "realtime", transport: "gateway-relay", brain: "agent-consult", sessionKey: SESSION_KEY,
      ...(PROVIDER ? { provider: PROVIDER } : {}), ...(VOICE ? { voice: VOICE } : {}),
    });
    if (live !== me) { // puck left while we were creating
      creating = false;
      void gw.request("talk.session.close", { sessionId: String(res.relaySessionId ?? res.sessionId ?? res.id) }).catch(() => {});
      return;
    }
    me.relayId = String(res.relaySessionId ?? res.sessionId ?? res.id ?? "");
    me.createdAt = Date.now();
    log(`[live] talk session ${me.relayId} created in ${me.createdAt - me.helloAt} ms (provider ${res.provider ?? "?"}, voice ${res.voice ?? "?"}, audio ${JSON.stringify(res.audio ?? {})})`);
  } catch (e) {
    creating = false;
    return void endLive(EXIT.PROVIDER, `talk.session.create failed: ${(e as Error).message}`);
  }
  creating = false;
  held.splice(0).forEach(onTalkEvent);
  drainMic(me);
  setTimeout(() => { if (live === me && !me.readyAt) endLive(EXIT.PROVIDER, `provider not ready after ${READY_TIMEOUT_MS} ms`); }, READY_TIMEOUT_MS);
}

async function endLive(reason: number, why: string, tellPuck = true) {
  const me = live;
  if (!me || me.closing) return;
  me.closing = true;
  const dur = ((Date.now() - me.helloAt) / 1000).toFixed(1);
  if ((me as any).puckStats) log(`[puck] session totals: underruns ${(me as any).puckStats[2]} out_drops ${(me as any).puckStats[1]} mic_drops ${(me as any).puckStats[0]}`);
  log(`[live] end: ${why} (after ${dur} s, ${me.consults} consults; appendAudio rtt avg ${me.rttN ? (me.rttSum / me.rttN).toFixed(1) : "-"} ms max ${me.rttMax} ms over ${me.rttN} calls)`);
  if (me.capture) { try { fs.closeSync(me.capture); } catch {} me.capture = null; }
  if (tellPuck && reason) { send(T.EXIT, Buffer.from([reason])); send(T.EXIT, Buffer.from([reason])); }
  live = null;
  if (me.relayId) {
    const t = Date.now();
    await gw.request("talk.session.close", { sessionId: me.relayId }).then(
      () => log(`[live] talk session closed in ${Date.now() - t} ms`),
      (e: Error) => log("[live] close failed", e.message),
    );
  }
}

// ---------------- mic: puck 16 kHz -> relay 24 kHz ----------------
let resampleTail = 0; // last 16 kHz sample of the previous frame (for continuity)
function up16to24(pcm: Buffer): Buffer {
  // 2 input samples -> 3 output samples, linear interpolation (upsampling; no anti-alias filter needed).
  const n = pcm.length >> 1, out = Buffer.alloc(Math.floor(n * 3 / 2) * 2);
  let o = 0;
  for (let i = 0; i + 1 < n; i += 2) {
    const a = i === 0 ? resampleTail : pcm.readInt16LE((i - 1) * 2);
    const b = pcm.readInt16LE(i * 2), c = pcm.readInt16LE((i + 1) * 2);
    // output positions at 0, 2/3, 4/3 of an input step, measured from sample i
    out.writeInt16LE(b, o); o += 2;
    out.writeInt16LE(Math.round(b + (c - b) * (2 / 3)), o); o += 2;
    const d = i + 2 < n ? pcm.readInt16LE((i + 2) * 2) : c;
    out.writeInt16LE(Math.round(c + (d - c) * (1 / 3)), o); o += 2;
    void a;
  }
  resampleTail = pcm.readInt16LE((n - 1) * 2);
  return out;
}
function rmsDbfs(pcm: Buffer) {
  let s = 0; const n = pcm.length >> 1;
  for (let i = 0; i < n; i++) { const v = pcm.readInt16LE(i * 2); s += v * v; }
  return n ? 20 * Math.log10(Math.sqrt(s / n) / 32768 + 1e-9) : -120;
}
let gateDropped = 0, gatePassed = 0;
const levelHist: string[] = [];
// Turn latency measurement (16 Nov): end of the user's speech from the puck's post-AEC mic level, not from xAI's
// transcript (which arrives with the reply). Speech = >= SPEECH_DBFS; end = last loud frame before 400 ms of quiet.
const SPEECH_DBFS = Number(env.PUCK_LIVE_SPEECH_DBFS ?? -38);
const CAPTURE_DIR = env.PUCK_LIVE_CAPTURE_DIR ?? path.join(os.homedir(), "Library/Logs/puck-live-captures");
function onMic(pcm: Buffer, rawMicDb = 0, refDb = 0) {
  const me = live;
  // Mic audio is accepted from hello on: before the relay exists it waits here (bounded below); after
  // talk.session.create it is appended at once and the xAI bridge queues it until the provider is ready.
  if (!me || pcm.length !== MIC_BYTES) return;
  if ((me as any).exitAt) return; // goodbye playing: no more input, no barge-in
  me.micFrames++;
  const now0 = Date.now(), lvl = rmsDbfs(pcm);
  if (me.capture === undefined) {
    try { fs.mkdirSync(CAPTURE_DIR, { recursive: true });
      const old = fs.readdirSync(CAPTURE_DIR).filter((f) => f.endsWith(".raw")).sort();
      for (const f of old.slice(0, Math.max(0, old.length - 5))) fs.unlinkSync(path.join(CAPTURE_DIR, f));
      me.capture = fs.openSync(path.join(CAPTURE_DIR, `${new Date().toISOString().slice(0, 19).replace(/:/g, "")}-${me.sid}.raw`), "a");
    } catch { me.capture = null; }
  }
  if (me.capture) { try { fs.writeSync(me.capture, pcm); } catch {} } // 16 kHz s16 mono, as received (pre-gate)
  if (now0 - me.lastOutAt >= 300) { // Grok not audible: track the user's speech
    if (lvl >= SPEECH_DBFS) { me.loudMs += 20; me.lastLoud = now0; if (me.loudMs >= 100) me.inSpeech = true; }
    else if (me.inSpeech && now0 - me.lastLoud > 400) { me.inSpeech = false; me.loudMs = 0; me.micSpeechEnd = me.lastLoud; me.awaitReply = true; }
    else if (!me.inSpeech && now0 - me.lastLoud > 200) me.loudMs = 0;
  }
  me.floor.push(lvl); if (me.floor.length > 500) me.floor.shift();
  const grokSpeaking = Date.now() - me.lastOutAt < 300;
  let frame = pcm;
  if (grokSpeaking && DUPLEX !== "full") {
    const db = rmsDbfs(pcm);
    levelHist.push(`${db.toFixed(0)}/${rawMicDb}/${refDb}`); if (levelHist.length > 25) levelHist.shift();
    if (DUPLEX === "half" || db < GATE_DBFS) { frame = Buffer.alloc(MIC_BYTES); gateDropped++; me.loudFrames = Math.max(0, me.loudFrames - 0.5); }
    else {
      gatePassed++;
      if (env.PUCK_LIVE_DEBUG && me.loudFrames < 1) log(`[dbg] loud mic frame ${db.toFixed(1)} dBFS while Grok speaks`);
      // leaky count: speech has short gaps (plosives), so quiet frames only drain it at half rate
      const inHoldoff = me.outStart && Date.now() - me.outStart < BARGE_HOLDOFF_MS;
      if (db >= BARGE_DBFS && !inHoldoff) me.loudFrames++; else me.loudFrames = Math.max(0, me.loudFrames - 0.5);
      if (LOCAL_BARGE_MS > 0 && me.loudFrames * 20 >= LOCAL_BARGE_MS) { // user talks over Grok: cut it now
        me.loudFrames = 0;
        log(`[live] local barge-in: ${LOCAL_BARGE_MS} ms of mic above ${BARGE_DBFS} dBFS, ${Date.now() - me.outStart} ms into playback; last frames (postAEC/rawMic/ref dBFS): ${levelHist.slice(-12).join(" ")}`);
        // Silence the puck now, but let xAI's own VAD cancel the response: talk.session.cancelOutput here made
        // xAI's turn detection hang for ~15 s (test 16 Nov, run 14). Grok audio still in flight is dropped until
        // the provider's clear arrives (or 2 s pass, if this was a false trigger).
        bargeIn("local mic");
        me.dropOutUntil = Date.now() + 2000;
      }
    }
  } else {
    me.loudFrames = 0;
    if (rmsDbfs(pcm) >= GATE_DBFS) me.lastActivity = Date.now(); // the user is talking now (no transcript yet)
  }
  me.micPending = Buffer.concat([me.micPending, up16to24(frame)]);
  const batch = (24000 * 2 * APPEND_MS) / 1000;
  const keep = me.relayId ? batch * 40 : 24000 * 2 * 1.5; // bound: 3.2 s once streaming, 1.5 s before the relay exists
  if (me.micPending.length > keep) me.micPending = me.micPending.subarray(me.micPending.length - keep);
  drainMic(me);
}
function drainMic(me: Live) {
  const batch = (24000 * 2 * APPEND_MS) / 1000;
  while (me.relayId && me.micPending.length >= batch && me.micInflight < 4) {
    const chunk = me.micPending.subarray(0, batch);
    me.micPending = me.micPending.subarray(batch);
    me.micInflight++;
    const t = Date.now();
    gw.request("talk.session.appendAudio", { sessionId: me.relayId, audioBase64: chunk.toString("base64") })
      .then(() => { const rtt = Date.now() - t; me.rttSum += rtt; me.rttN++; me.rttMax = Math.max(me.rttMax, rtt); if (rtt > 250) log(`[gw] slow appendAudio ${rtt} ms`); })
      .catch((e: Error) => { if (live === me) log("[gw] appendAudio", e.message); })
      .finally(() => { me.micInflight--; drainMic(me); });
  }
}

// ---------------- Grok audio -> puck, paced at real time + LEAD ----------------
function onOutAudio(b64: string) {
  const me = live;
  if (!me) return;
  if (env.PUCK_LIVE_TRACE) fs.appendFileSync(env.PUCK_LIVE_TRACE, `${Date.now()} ${Buffer.byteLength(b64, "base64")}\n`);
  if (me.dropOutUntil && Date.now() < me.dropOutUntil) return; // tail of a response the user talked over
  me.dropOutUntil = 0;
  let buf = Buffer.from(b64, "base64");
  if (OUT_GAIN !== 1) {
    for (let i = 0; i + 1 < buf.length; i += 2) {
      let x = (buf.readInt16LE(i) * OUT_GAIN) / 32768;
      const a = Math.abs(x);
      if (a > 0.7) x = Math.sign(x) * (0.7 + 0.3 * Math.tanh((a - 0.7) / 0.3)); // soft clip above -3 dBFS
      buf.writeInt16LE(Math.round(x * 32767), i);
    }
  }
  me.outPending = Buffer.concat([me.outPending, buf]);
  me.lastInAt = Date.now();
  while (me.outPending.length >= OUT_BYTES) { me.outQueue.push(me.outPending.subarray(0, OUT_BYTES)); me.outPending = me.outPending.subarray(OUT_BYTES); me.outQueuedTotal++; }
  if (me.outQueue.length > 50 * 60) { const d = me.outQueue.length - 50 * 60; me.outQueue.splice(0, d); me.outSentTotal += d; } // bound: 60 s
  me.lastActivity = Date.now();
  if (me.awaitReply) { me.awaitReply = false; me.xaiFirstAt = Date.now(); me.firstAudioLogged = false; }
}
const pacer = setInterval(() => {
  const me = live;
  if (!me) return;
  const now = Date.now();
  // Exit phrase heard: end once Grok's goodbye has played (queue empty + puck playback lag), or if it never starts.
  const exitAt = (me as any).exitAt as number | undefined;
  if (exitAt) {
    const saw = me.lastOutAt > exitAt;
    const played = saw && me.outQueue.length === 0 && now - me.lastOutAt > LEAD_MS + 400;
    if (played || (!saw && now - exitAt > 2500) || now - exitAt > 6000) { void endLive(EXIT.PHRASE, (me as any).exitWhy); return; }
  }
  if (me.outQueue.length === 0 && me.outPending.length && now - me.lastInAt > 80) { // end of a response: flush the tail
    me.outQueue.push(Buffer.concat([me.outPending, Buffer.alloc(OUT_BYTES - me.outPending.length)]));
    me.outPending = Buffer.alloc(0); me.outQueuedTotal++;
  }
  if (me.outQueue.length === 0) {
    if (me.outStart && now - me.lastOutAt > 250) { me.outStart = 0; if (me.state === STATE.SPEAKING) setState(STATE.LISTENING); }
    return;
  }
  if (!me.outStart) { me.outStart = now; me.outSentMs = 0; setState(STATE.SPEAKING); }
  let sent = 0;
  // The puck's lwIP UDP receive mailbox holds only 6 datagrams (CONFIG_LWIP_UDP_RECVMBOX_SIZE=6) and the puck drains it
  // every 10 ms. Bursts (the old cap was 8 per tick, and the whole LEAD at reply start) overflowed it and the puck lost
  // audio. Send at most 1 frame (20 ms) per 10 ms tick: lead builds at 2x real time; 2 only when behind real time.
  // Reply start: one burst of 5 frames (100 ms; the puck's mailbox holds 6 and is empty between replies), so the
  // puck does not start on a 60 ms cushion and re-prebuffer (L1 firmware counted 3-6 underruns per reply start at
  // 1 frame/tick). Then 2 frames/tick (lead builds at 4x), 3 if behind real time.
  const cap = me.outSentMs === 0 ? 5 : me.outSentMs < now - me.outStart ? 3 : 2;
  while (me.outQueue.length && me.outSentMs < now - me.outStart + LEAD_MS && sent < cap) {
    const f = me.outQueue.shift()!;
    me.outSeq = (me.outSeq % 255) + 1; // 1..255, never 0 (0 = "no counter" for older firmware)
    send(T.AUDIO, Buffer.concat([Buffer.from([me.epoch, me.outSeq]), f]));
    me.outSentMs += 20; sent++; me.lastOutAt = now; me.lastPlayedAt = now;
    if (me.xaiFirstAt && !me.firstAudioLogged) {
      me.firstAudioLogged = true;
      const fl = [...me.floor].sort((a, b) => a - b), p20 = fl[Math.floor(fl.length * 0.2)] ?? -99;
      log(`[latency] end of speech (mic) -> first xAI audio ${me.xaiFirstAt - me.micSpeechEnd} ms -> first frame to puck ${now - me.micSpeechEnd} ms (mic floor p20 ${p20.toFixed(0)} dBFS)`);
      me.xaiFirstAt = 0;
    } me.outSentTotal++;
  }
  flushMarks(me);
}, 10);

// Playback marks: the xAI bridge withholds the next response.create (e.g. the spoken consult answer) until the
// client acknowledges that the audio before each mark has PLAYED. A mark is acknowledged once every frame queued
// before it was sent to the puck plus the puck's playback lag (LEAD + ~150 ms mixer/I2S buffer).
function flushMarks(me: Live, all = false) {
  while (me.marks.length && (all || me.marks[0].atFrame <= me.outSentTotal)) {
    const m = me.marks.shift()!;
    const relayId = me.relayId;
    if (!relayId) continue;
    setTimeout(() => {
      if (live !== me || me.relayId !== relayId) return; // session closed meanwhile
      gw.request("talk.session.acknowledgeMark", { sessionId: relayId, markName: m.name })
        .then(() => { if (env.PUCK_LIVE_DEBUG) log(`[gw] mark ${m.name.slice(0, 14)} acknowledged`); })
        .catch((e: Error) => log("[gw] acknowledgeMark", e.message));
    }, all ? 0 : LEAD_MS + 150);
  }
}

function bargeIn(why: string) {
  const me = live;
  if (!me) return;
  const dropped = me.outQueue.length;
  me.outSentTotal += me.outQueue.length;
  me.outQueue = []; me.outPending = Buffer.alloc(0); me.outStart = 0;
  me.epoch = (me.epoch + 1) & 0xff; me.outSeq = 0;
  me.lastOutAt = 0; me.loudFrames = 0;
  flushMarks(me, true);
  send(T.FLUSH, Buffer.from([me.epoch]));
  if (dropped) log(`[live] barge-in (${why}): dropped ${(dropped * 20 / 1000).toFixed(1)} s of queued reply`);
  setState(STATE.LISTENING);
}

// ---------------- relay events ----------------
function onTalkEvent(p: any) {
  const me = live;
  if (!me || !me.relayId || p.relaySessionId !== me.relayId) return;
  switch (p.type) {
    case "ready":
      me.readyAt = Date.now();
      log(`[live] provider ready: ${me.readyAt - me.helloAt} ms after hello (create ${me.createdAt - me.helloAt} ms + connect ${me.readyAt - me.createdAt} ms)`);
      send(T.READY); send(T.READY);
      setState(STATE.LISTENING);
      me.lastActivity = Date.now();
      break;
    case "audio":
      if (p.audioBase64) onOutAudio(p.audioBase64);
      break;
    case "clear":
      me.lastActivity = Date.now(); // xAI clears when it hears the user start speaking
      bargeIn(p.reason ?? "provider clear");
      me.dropOutUntil = 0;
      break;
    case "transcript": {
      if (!p.text) break;
      if (p.role === "user") {
        me.lastActivity = Date.now(); // partial transcripts count too
        if (p.final) {
          me.speechEndAt = Date.now(); me.firstAudioLogged = false;
          log(`[user] ${p.text}`);
          const n = norm(p.text);
          if (isExitUtterance(n) && !(me as any).exitAt) { log(`[live] exit phrase "${n}": letting the goodbye play`); (me as any).exitAt = Date.now(); (me as any).exitWhy = `exit phrase "${n}"`; }
        }
      } else if (p.final) log(`[grok] ${p.text}`);
      break;
    }
    case "toolCall":
      void handleToolCall(p);
      break;
    case "error":
      log("[live] relay error", JSON.stringify(p).slice(0, 300));
      if (!me.readyAt) void endLive(EXIT.PROVIDER, `relay error before ready: ${p.message ?? ""}`);
      break;
    case "close":
      log(`[live] relay closed: ${p.reason}`);
      me.relayId = null; // already closed by the Gateway
      void endLive(p.reason === "completed" ? EXIT.SILENCE : EXIT.PROVIDER, `relay closed (${p.reason})`);
      break;
    case "mark":
      if (env.PUCK_LIVE_DEBUG) log(`[gw] mark ${String(p.markName).slice(0, 14)} at frame ${me.outQueuedTotal}, sent ${me.outSentTotal}`);
      // Marks arrive mid-speech (several per reply). Never pad here: zero padding put 1-19 ms holes into the
      // speech (~1/s, audible clicks). The partial frame counts as the mark's last frame; it is completed by the
      // next audio, or padded by the pacer once audio stops (flushTail).
      if (p.markName) { me.marks.push({ name: String(p.markName), atFrame: me.outQueuedTotal + (me.outPending.length ? 1 : 0) }); flushMarks(me, !!me.dropOutUntil && Date.now() < me.dropOutUntil); }
      break;
    case "audioDone": case "inputAudio": case "responseStarted": case "toolResult": case "toolCallCancelled":
      break;
    default:
      if (env.PUCK_LIVE_DEBUG) log("[gw] event", p.type, JSON.stringify(p).slice(0, 200));
  }
}

// ---------------- consult (Fastbot) — same contract as the Control UI's submitRealtimeTalkConsult ----------------
const chatWaiters = new Map<string, (r: { text?: string; error?: string }) => void>();
function textOf(m: any): string {
  if (!m) return "";
  if (typeof m === "string") return m;
  const c = m.content ?? m.text;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: any) => (typeof b === "string" ? b : b?.type === "text" ? b.text : "")).join("").trim();
  return "";
}
function onChatEvent(p: any) {
  const w = p?.runId && chatWaiters.get(p.runId);
  if (!w) return;
  // An empty final is NOT proof of success: say so, so the voice model asks or checks instead of claiming "done".
  if (p.state === "final") w({ text: textOf(p.message) || "The house agent finished without reporting a result, so the outcome is unknown. Do not claim it worked; tell the user you are not sure and offer to check." });
  else if (p.state === "error" || p.state === "aborted") w({ error: p.errorMessage ?? p.state });
}
async function handleToolCall(p: any) {
  const me = live;
  if (!me || !me.relayId || !p.callId || !p.name) return;
  const relayId = me.relayId;
  const submit = (result: unknown) =>
    gw.request("talk.session.submitToolResult", { sessionId: relayId, callId: p.callId, result }).catch((e: Error) => log("[gw] submitToolResult", e.message));
  if (p.name !== "openclaw_agent_consult") return void submit({ error: `Tool "${p.name}" is not available on the puck` });
  const t = Date.now();
  me.consults++; setState(STATE.CONSULTING);
  const args = typeof p.args === "string" ? JSON.parse(p.args || "{}") : (p.args ?? {});
  log("[consult] start");
  try {
    const run = await gw.request("talk.client.toolCall", { sessionKey: SESSION_KEY, callId: p.callId, name: p.name, args, relaySessionId: relayId });
    const r = await new Promise<{ text?: string; error?: string }>((resolve) => {
      chatWaiters.set(run.runId, resolve);
      setTimeout(() => resolve({ error: "timed out" }), CONSULT_TIMEOUT_MS);
    }).finally(() => chatWaiters.delete(run.runId));
    if (r.error === "timed out") {
      // Abort the Fastbot run: it holds the session lane, so every later consult would queue behind it
      // (16 Nov 19:31: a rename consult ran a recursive grep over the workspace; the next consult waited and timed out).
      gw.request("chat.abort", { sessionKey: SESSION_KEY, runId: run.runId }).then(
        () => log(`[consult] aborted run ${run.runId}`), (e: Error) => log("[consult] abort failed", e.message));
    }
    log(`[consult] ${r.error ? "FAILED " + r.error : "done"} in ${Date.now() - t} ms`);
    await submit(r.error ? { error: r.error } : { result: r.text });
  } catch (e) {
    log("[consult] error", (e as Error).message);
    await submit({ error: (e as Error).message });
  } finally {
    if (live === me) { me.lastActivity = Date.now(); setState(me.outQueue.length ? STATE.SPEAKING : STATE.LISTENING); }
  }
}

// ---------------- housekeeping: keepalive, silence exit, puck timeout ----------------
setInterval(() => {
  const me = live;
  if (!me) return;
  const now = Date.now();
  send(T.KEEP, Buffer.from([Math.max(0, me.state)]));
  if (now - me.lastPuckPacket > PUCK_TIMEOUT_MS) return void endLive(0, `no packets from the puck for ${PUCK_TIMEOUT_MS} ms`, false);
  // Silence counts from the end of PLAYBACK, not from when Grok's audio arrived (it arrives ~12x real time; 16 Nov
  // 18:58 the timer hung up mid-answer). The state can also read LISTENING while audio is queued (after a consult).
  const busy = me.state === STATE.CONSULTING || me.outQueue.length > 0 || me.outPending.length > 0;
  // 16 Nov 19:04: a provider "clear" (xAI detected speech) ran bargeIn(), which zeroed lastOutAt, so the
  // timer fell back to the last FINAL user transcript and ended the session mid-sentence. lastPlayedAt is never reset.
  const lastHeard = Math.max(me.lastActivity, me.lastPlayedAt ? me.lastPlayedAt + LEAD_MS + 400 : 0);
  if (me.readyAt && !busy && now - lastHeard > SILENCE_EXIT_S * 1000) void endLive(EXIT.SILENCE, `${SILENCE_EXIT_S} s without speech`);
}, 500);
setInterval(() => {
  if (gatePassed + gateDropped) { log(`[live] duplex gate: passed ${gatePassed}, silenced ${gateDropped} frames while Grok spoke`); gatePassed = gateDropped = 0; }
}, 60_000);

// ---------------- OpenClaw cutover: restart on the new source tree (launchd KeepAlive brings us back) ----------------
if (!env.OC_ROOT) setInterval(() => {
  let now = ROOT;
  try { now = fs.realpathSync("/opt/homebrew/lib/node_modules/openclaw"); } catch { return; }
  if (now !== ROOT && !live) { log(`[bridge] OpenClaw root changed to ${now}; exiting so launchd restarts on it`); void shutdown("root change"); }
}, 60_000);

// ---------------- clean shutdown (launchd unload / SIGTERM) ----------------
let stopping = false;
async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  log(`[bridge] ${sig}: shutting down`);
  clearInterval(pacer);
  await Promise.race([endLive(EXIT.BRIDGE, "bridge stopping"), new Promise((r) => setTimeout(r, 2000))]);
  try { sock.close(); } catch {}
  try { await gw.stop?.(); } catch {}
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
log(`[bridge] start pid ${process.pid}, OpenClaw root ${ROOT}`);
