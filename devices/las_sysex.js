// las_sysex.js - LAS SysEx (Max for Live MIDI effect), build stage 16 (spec 5.1, 8.2; Jedi, 2026-11-25, S1 to S6).
// Job: send the machine config's setup SysEx when the Driver asks, before the run (D4a: SysEx only in setup, never mid-run); idle otherwise.
// It sits on its own MIDI track routed to the machine's port: Max for Live cannot send and receive SysEx on one track (F10), and it keeps
// the Driver's track free of SysEx (F11). It takes no audio and writes nothing on disk except the Live API log lines the Driver asks for.
// Names (5.1): the Driver broadcasts its token on the fixed name "las_sx_hello"; this helper then listens on "las_d2s_<token>" and answers on
// the Driver's own name "las_r2d_<token>". Timing (F23): the gap between two messages is timed by a delay object in the patcher.
autowatch = 0;
inlets = 1;
outlets = 4;   // 0 raw MIDI bytes to midiout  1 delay (ms) before the next message  2 to the Driver  3 send/receive names
var VERSION = "1.0.0";
var NAME = "LAS SysEx " + VERSION.split("-")[0];
var ready = false, boundToken = null, Q = null, apiLogPath = null, apiLines = [], devDir = null, lastUi = "";
var SX_ID = "sx" + (new Date()).getTime().toString(36) + Math.floor(Math.random() * 1e9).toString(36);
function p2(n) { return (n < 10 ? "0" : "") + n; }
function stamp() { var d = new Date(); return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + "_" + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds()); }
function clock() { var d = new Date(); return p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds()); }
function hx2(b) { return (b < 16 ? "0" : "") + b.toString(16).toUpperCase(); }
function hexOf(a) { var o = [], i; for (i = 0; i < a.length; i++) { o.push(hx2(a[i])); } return o.join(" "); }
function writeText(path, text) { var f = new File(path, "write", "TEXT"); if (!f.isopen) { return false; } f.eof = 0; f.writestring(text); f.eof = f.position; f.close(); return true; }
function slog(s) {          // development only: written when the dev hook has named its folder
    if (!devDir) { return; }
    var f = new File(devDir + "ui_log_sysex.txt", "readwrite", "TEXT");
    if (!f.isopen) { f = new File(devDir + "ui_log_sysex.txt", "write", "TEXT"); }
    if (!f.isopen) { return; }
    f.position = f.eof; f.writeline(stamp() + "  " + s); f.eof = f.position; f.close();
}
function devdir(d) { devDir = String(d); }
function command(p) { post("LAS SysEx: commands come from the Driver\n"); }
function ui(t) { t = NAME + ": " + t; if (t == lastUi) { return; } lastUi = t; try { var b = this.patcher.getnamed("las_status"); if (b) { b.message("set", t); } } catch (e) { } slog("STATUS " + t); }
function apilog(s) { if (!apiLogPath) { return; } apiLines.push(stamp() + " " + s); writeText(apiLogPath, apiLines.join("\n") + "\n"); }
function g1(api, k) { apilog("about to: get " + k + " on " + api.unquotedpath); var v = api.get(k); apilog("done: " + v); return (v && v.length == 1) ? v[0] : v; }
// The reads 5.1 names for "the track a device sits on", each with a log line on disk before it (S4)
function trackInfo() {
    var tr = new LiveAPI("this_device canonical_parent"), R = {};
    function parse(k) { var v = g1(tr, k); try { return JSON.parse(String(v))[k]; } catch (e) { return String(v); } }
    R.name = String(g1(tr, "name"));
    R.has_midi_input = g1(tr, "has_midi_input");
    R.has_audio_input = g1(tr, "has_audio_input");
    R.output_type = parse("output_routing_type");
    R.output_channel = parse("output_routing_channel");
    return R;
}
function toDriver(o) { outlet(2, encodeURIComponent(JSON.stringify(o))); }
function init() { ready = true; Q = null; ui("waiting for the Driver"); post(NAME + " (" + VERSION + ") ready\n"); }
function hello(enc) {
    try {
        if (!ready) { return; }
        var m = JSON.parse(decodeURIComponent(String(enc))), t;
        if (m.op != "bind" || !/^[A-Za-z0-9_]+$/.test(String(m.token))) { return; }
        if (Q && boundToken && boundToken != m.token) { return; }     // sending for one Driver: another is not answered until it is done
        boundToken = m.token;
        apiLogPath = m.api_log ? String(m.api_log) : null;
        outlet(3, "rcv", "set", "las_d2s_" + m.token);
        outlet(3, "snd", "send", "las_r2d_" + m.token);
        t = trackInfo();
        toDriver({ op: "sx_bound", bid: m.bid, token: m.token, sx_id: SX_ID, version: VERSION, busy: !!Q, track: t });
        ui("bound to the Driver");
    } catch (e) { post(NAME + ": " + e + "\n"); }
}
// {op: "send", rid, messages: [[bytes]], gap_ms}. Each message is checked again here: F0 first, F7 last, data bytes 00 to 7F.
function checkMsg(a) {
    var k;
    if (!(a instanceof Array) || a.length < 3 || a[0] != 0xF0 || a[a.length - 1] != 0xF7) { return false; }
    for (k = 1; k < a.length - 1; k++) { if (typeof a[k] != "number" || Math.floor(a[k]) !== a[k] || a[k] < 0 || a[k] > 0x7F) { return false; } }
    return true;
}
function dmsg(enc) {
    try {
        var m = JSON.parse(decodeURIComponent(String(enc))), i;
        if (m.op != "send") { toDriver({ op: "reply", rid: m.rid, error: "LAS SysEx does not know " + m.op }); return; }
        if (Q) { toDriver({ op: "reply", rid: m.rid, error: "LAS SysEx is already sending" }); return; }
        if (!(m.messages instanceof Array) || !m.messages.length) { toDriver({ op: "reply", rid: m.rid, error: "no messages to send" }); return; }
        for (i = 0; i < m.messages.length; i++) { if (!checkMsg(m.messages[i])) { toDriver({ op: "reply", rid: m.rid, error: "message " + (i + 1) + " is not F0 ... F7 with data bytes 00 to 7F; nothing was sent" }); return; } }
        Q = { rid: m.rid, msgs: m.messages, gap: Math.max(0, Math.round(Number(m.gap_ms) || 0)), i: 0, log: [], bytes: 0 };
        sendNext();
    } catch (e) { Q = null; post(NAME + ": " + e + "\n"); }
}
function sendNext() {
    var a, k;
    if (!Q) { return; }
    a = Q.msgs[Q.i];
    for (k = 0; k < a.length; k++) { outlet(0, a[k]); }
    Q.log.push({ bytes: hexOf(a), at: stamp() }); Q.bytes += a.length; Q.i++;
    if (Q.i < Q.msgs.length) { outlet(1, Q.gap); return; }       // the patcher's delay answers with "next"
    var done = Q; Q = null;
    ui("sent " + done.i + " message" + (done.i == 1 ? "" : "s") + " (" + done.bytes + " bytes) at " + clock());
    toDriver({ op: "reply", rid: done.rid, sent: done.i, log: done.log });
}
function next() { try { sendNext(); } catch (e) { Q = null; post(NAME + ": " + e + "\n"); } }
function bang() { }
