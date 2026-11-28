// las_driver.js - LAS Driver (Max for Live MIDI effect), build stage 4: capture, the checks that guard it, and normalizing.
// Job (spec 5.1): load the machine config; create the run folders; send bank select, program change and notes;
// run the kit-mode sequence (5.2) with the missed-switch check (step 2.2); write _capture_log.csv and _run.json (7.2);
// normalize (7.3) through the file helper las_fs.js (Node for Max, part of this device) and write _normalize_log.csv and _tone_map.csv.
// Preflight in this stage: B1, B4, B6, B5, W2, B2, W6, W1, B3.
// Send/receive names (5.1): this script makes a token when it loads and broadcasts it on "las_hello"; the Recorder then
// listens and answers only on names that carry the token, so two loaded Sets cannot cross.
// Timing (F23): this script decides WHAT happens next. WHEN it happens (settle wait, lead before the note, gate)
// is set by delay and makenote objects in the patcher's scheduler; see build/build_devices.py.
autowatch = 0;
inlets = 1;
outlets = 6;   // 0 raw MIDI bytes to midiout  1 timed chain (slot / wait / chan)  2 to Recorder  3 node.script (folders)  4 send/receive names  5 to the controls script (las_ui.js)
var VERSION = "1.0.0";
// Build stage 18 (13.1 item 35): the name of the early-onset rule, written into settings so that the take check judges a run by the rule it was made with
var EARLY_RULE = "note_on_limit_then_lower_latency";
function latNow(R) { return (R.latency_now !== null && R.latency_now !== undefined) ? R.latency_now : R.settings.latency_ms; }
var BASELINE_LIVE = "12.4.16";
// Built-in values the spec does not name. Each is a design default, no measurement, unless noted.
var ARM_LEAD_MS = 20;        // the Recorder starts a slot this long before the note-on, so the preroll is always recorded
var NOISE_FLOOR_MIN_DBFS = -120;
var B2_LIMIT_MS = 200;       // spec 9.1 B2
var W2_MS = 3000;
var QUIET_MS = 5;            // start rule (5.2, D17): the quiet stretch that marks "before the sound" is at least this long
// W6 (spec 9.2, D23), replaced in build stage 4. The stage 3 measure (check keys of nearly the same length and level) missed the wrong part on the
// MC-505: a Part 2 patch changed its note lengths by up to 48 ms from one try to the next (F36). The measure now: is each check key the same sound
// as the check key below it, moved up by the distance between the keys? A pitched part does that, a kit does not. It is taken from a fixed stretch
// after the onset, inside the time the key is held, so it does not rest on length or level (the definition is in las_recorder.js, w6Feature).
// Figures are design defaults from ONE machine, set on recordings before any try on the MC-505: three Part 2 patches gave 0.54 or more on every
// one of 130 runs of three neighbouring keys; the 26 kits of the reference capture gave 0.20 at most on 1,612 such runs (0.07 at most on the check keys).
var W6_MIN_KEYS = 3, W6_NCC = 0.35;
var W6_P = { w0_ms: 20, w1_ms: 220, frame_ms: 100, hop_ms: 50, fmin: 150, fmax: 6000, cent: 5, smooth_cents: 800, floor_db: -50, tol_cents: 20, nfft: 16384 };
var W6_GATE_MARGIN_MS = 25;  // the stretch that is measured ends at least this long before the note-off
// Missed-switch check and B3 (5.2 step 2.2, 9.1): two sounds count as the same at or over this normalized cross-correlation at the best lag.
// Confirmed after P5 (2026-11-27; D16). Set in build stage 3 from recordings: the check keys of P01, P14 and P26 captured twice gave 0.9975 or more;
// no two of the 26 kits of the reference capture have all three check keys at 0.9 or more (highest lowest-of-three 0.53).
var MS_THRESHOLD = 0.9;
// B5 (9.1): the estimate takes this length for every key, for its file and again for its share of the safety take. Design default, no measurement
// behind the rule; for scale, three MC-505 runs of build stage 3 used 0.37 MB per key against the 0.58 MB this gives. Twice the estimate must be free.
var B5_TYPICAL_MS = 1000, B5_FACTOR = 2;
// W1 (9.2): design defaults, no measurement
var W1_TARGET_LO = -12, W1_TARGET_HI = -3, W1_WARN_BELOW = -30;
// Normalizing (7.3). Default -1 dBTP. method "ideal": true peak by ideal band-limited interpolation at 4x (zero-padding in the frequency domain), the
// measurement the spec names as the reference. method "fir": the windowed sinc of 7.3 with 2 * half taps per phase (256 with half 128), Kaiser beta.
// Build stage 4 found the windowed sinc more than 0.05 dB away from the ideal figure on some MC-505 sounds at 256 taps per phase and at 2048.
var NORM = { target: -1, target_type: "dBTP", method: "ideal", half: 128, beta: 14, high_gain_over_dbfs: -60 };
var MS_WINDOW_MS = 1000;     // compared: L + R, the first second of each sound (design default)
var MS_MAX_LAG_MS = 50;      // the best lag is looked for within this (design default)
// capture_defaults keys added in spec v0.5 (8.2) and their defaults; long_hold_ms has none and is not used yet (D18)
// earliest_margin_ms (D21, spec v0.6): the start rule never starts a file earlier than note-on + B2 latency - this margin
var CD_DEFAULTS = { tail_pad_ms: 50, tail_noise_margin_db: 12, start_margin_db: 3, earliest_margin_ms: 15, late_onset_tolerance_ms: 20, clip_dbfs: -0.1 };
var TOKEN = "t" + (new Date()).getTime().toString(36) + Math.floor(Math.random() * 1e9).toString(36);   // per loaded Set (5.1)
var bindWait = null;
// Build stage 16 (spec 5.1, 8.2, 9.1; Jedi, 2026-11-25, S1 to S6): setup SysEx through LAS SysEx, a helper on its own MIDI track (F10).
// The Driver binds it on the fixed name "las_sx_hello" and talks to it on "las_d2s_<token>"; it answers on the Driver's own name "las_r2d_<token>".
// Design defaults, no measurement (Jedi, 22:03): 50 ms between messages; 500 ms after the last one before B2's first program change.
var SYSEX_GAP_MS = 50, SYSEX_AFTER_MS = 500, SYSEX_BIND_MS = 400;
var sxBindWait = null;

var ready = false, keep = [], serial = 0, ridc = 0;
var pending = {}, waitCb = null, waitT0 = null, slotP = null, run = null, tt = null;
var current = null, statusPath = null, statusDir = null, apiLines = [], apiLogPath = null;

// ---------- small helpers ----------
function p2(n) { return (n < 10 ? "0" : "") + n; }
function stamp() { var d = new Date(); return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + "_" + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds()); }
function today() { var d = new Date(); return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()); }
function nowMs() { return (new Date()).getTime(); }
function fx(v, n) { return (v === null || v === undefined || isNaN(v)) ? "" : Number(v).toFixed(n); }
function readText(path) {
    var f = new File(path, "read");
    if (!f.isopen) { return null; }
    var s = "", n = f.eof, chunk;
    while (f.position < n) { chunk = f.readstring(16000); if (chunk === null || chunk === undefined || chunk.length === 0) { break; } s += chunk; }
    f.close();
    return s;
}
function writeText(path, text) {
    var f = new File(path, "write", "TEXT");
    if (!f.isopen) { post("LAS Driver: cannot open for write: " + path + "\n"); return false; }
    f.eof = 0;
    var i = 0, n = text.length;
    while (i < n) { f.writestring(text.substr(i, 4000)); i += 4000; }
    f.eof = f.position; f.close();
    return true;
}
function fileExists(path) { var f = new File(path, "read"); var ok = f.isopen; if (ok) { f.close(); } return ok; }
function later(ms, fn) {
    var t = new Task(function () { try { fn(); } catch (e) { fail(e); } });
    keep.push(t); if (keep.length > 400) { keep.shift(); }
    t.schedule(ms);
    return t;
}
function errText(e) { return String(e) + (e && e.lineNumber ? " line " + e.lineNumber : ""); }
function status(o) { if (statusPath) { writeText(statusPath, JSON.stringify(o)); } uiEvent(o, statusPath); }
// Build stage 10: every status also goes to the controls script as a short event; the controls read the status file for the rest.
function uiPhase(o) {
    var r = o.report || {}, ph = o.phase || "";
    if (o.state == "error") { return "error: " + o.error; }
    if (o.state == "refused") { return "refused: " + o.error; }
    if (o.state != "running") { return o.state; }
    if (ph == "preflight") { return "preflight is running"; }
    if (ph == "capture") { return "capturing" + (r.current_kit ? " " + r.current_kit : "") + (run ? " (kit " + (run.ki + 1) + " of " + run.kits.length + ")" : ""); }
    if (ph == "normalizing") { return r.normalizing || "normalizing"; }
    if (ph == "report and racks") { return r.finishing || "writing the report and the racks"; }
    return ph || o.fn;
}
function uiEvent(o, path) {
    try { outlet(5, "drv", encodeURIComponent(JSON.stringify({ id: o.id, fn: o.fn, state: o.state, text: uiPhase(o), from: (String(o.id).indexOf("ui") == 0) ? "controls" : "job file", path: path || null }))); } catch (e) { }
}
function fail(e) {
    post("LAS Driver error: " + errText(e) + "\n");
    if (run) { run.aborted = true; try { toRecorder({ op: "take_stop" }); toRecorder({ op: "abort" }); } catch (e2) { } }
    if (current) { status({ id: current.id, role: "driver", fn: current.fn, state: "error", error: errText(e), at: stamp(), partial: run ? run.report : null }); }
    run = null; slotP = null; waitCb = null; tt = null;
}
function csvField(s) { s = String(s); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
function csvParse(text) {
    var rows = [], row = [], cur = "", q = false, i, c, n = text.length;
    for (i = 0; i < n; i++) {
        c = text.charAt(i);
        if (q) { if (c == '"') { if (text.charAt(i + 1) == '"') { cur += '"'; i++; } else { q = false; } } else { cur += c; } }
        else if (c == '"') { q = true; }
        else if (c == ",") { row.push(cur); cur = ""; }
        else if (c == "\n") { row.push(cur); rows.push(row); row = []; cur = ""; }
        else if (c != "\r") { cur += c; }
    }
    if (cur.length || row.length) { row.push(cur); rows.push(row); }
    return rows;
}
function safeName(s) { return String(s).replace(/[\\\/:*?"<>|\x00-\x1f]/g, "-"); }
function p3(n) { return (n < 10 ? "00" : (n < 100 ? "0" : "")) + n; }
function median(a) { var b = a.slice().sort(function (x, y) { return x - y; }), n = b.length; return n ? (n % 2 ? b[(n - 1) / 2] : (b[n / 2 - 1] + b[n / 2]) / 2) : null; }

// ---------- Live API: reads only, each with a log line on disk before the call (spec 5.1, F29) ----------
function apilog(s) { if (!apiLogPath) { return; } apiLines.push(stamp() + " " + s); writeText(apiLogPath, apiLines.join("\n") + "\n"); }
function g1(api, k) { apilog("about to: get " + k + " on " + api.unquotedpath); var v = api.get(k); apilog("done: " + v); return (v && v.length == 1) ? v[0] : v; }
function liveVersion() {
    var app = new LiveAPI("live_app"), a, b, c;
    apilog("about to: call get_major_version on live_app"); a = app.call("get_major_version"); apilog("done: " + a);
    apilog("about to: call get_minor_version on live_app"); b = app.call("get_minor_version"); apilog("done: " + b);
    apilog("about to: call get_bugfix_version on live_app"); c = app.call("get_bugfix_version"); apilog("done: " + c);
    return a + "." + b + "." + c;
}
function trackInfo(set) {
    var tr = new LiveAPI("this_device canonical_parent"), R = { tried: [] };
    function parse(k) { var v = g1(tr, k); try { return JSON.parse(String(v))[k]; } catch (e) { return String(v); } }
    function setDict(prop, list, re) {
        var i, hit = null, rx = new RegExp(re, "i");
        for (i = 0; i < list.length; i++) { if (rx.test(list[i].display_name)) { hit = list[i]; break; } }
        if (!hit) { R.tried.push(prop + ": no match for " + re); return; }
        apilog("about to: set " + prop + " identifier " + hit.identifier + " (" + hit.display_name + ")");
        tr.set(prop, { identifier: hit.identifier });
        apilog("done");
        R.tried.push(prop + " -> " + hit.display_name);
    }
    if (set) {
        setDict("output_routing_type", parse("available_output_routing_types"), set.output_type);
        setDict("output_routing_channel", parse("available_output_routing_channels"), set.output_channel);
    }
    R.name = String(g1(tr, "name"));
    R.has_midi_input = g1(tr, "has_midi_input");
    R.has_audio_input = g1(tr, "has_audio_input");
    R.output_type = parse("output_routing_type");
    R.output_channel = parse("output_routing_channel");
    return R;
}

// ---------- machine config (spec section 8) ----------
function loadConfig(path) {
    var txt = readText(path), E = [], c, i, j;
    if (txt === null) { return { errors: ["config not found: " + path] }; }
    try { c = JSON.parse(txt); } catch (e) { return { errors: ["config is not JSON: " + e] }; }
    function need(o, k, where) { if (o[k] === undefined) { E.push(where + ": missing " + k); return false; } return true; }
    need(c, "schema_version", "config"); need(c, "maker", "config"); need(c, "model", "config"); need(c, "status", "config");
    if (!(c.parts instanceof Array) || !c.parts.length) { E.push("config: no parts"); }
    if (!(c.banks instanceof Array) || !c.banks.length) { E.push("config: no banks"); }
    if (E.length) { return { errors: E }; }
    if (!/^1\./.test(String(c.schema_version))) { E.push("schema_version " + c.schema_version + " is not 1.x"); }
    var parts = {}, ids = {};
    for (i = 0; i < c.parts.length; i++) {
        var p = c.parts[i], w = "part " + (p.id || i);
        if (need(p, "id", w) && need(p, "channel", w) && need(p, "mode", w) && need(p, "note_range", w)) {
            if (!(p.channel >= 1 && p.channel <= 16)) { E.push(w + ": channel " + p.channel); }
            if (p.mode != "kit" && p.mode != "pitched") { E.push(w + ": mode " + p.mode); }
            if (!(p.note_range instanceof Array) || p.note_range.length != 2 || p.note_range[0] > p.note_range[1] || p.note_range[0] < 0 || p.note_range[1] > 127) { E.push(w + ": note_range"); }
            // build stage 13, pitched mode (6.1): a note every 3, 6 or 12 semitones; 3 when the config does not say
            if (p.mode == "pitched") { if (p.note_spacing === undefined) { p.note_spacing = 3; } if (p.note_spacing !== 3 && p.note_spacing !== 6 && p.note_spacing !== 12) { E.push(w + ": note_spacing " + JSON.stringify(p.note_spacing) + " is not 3, 6 or 12"); } }
            if (p.silent_notes === undefined) { p.silent_notes = []; }
            if (p.gate_ms === undefined) { p.gate_ms = 100; }
            if (p.capture_velocity === undefined) { p.capture_velocity = 100; }
            parts[p.id] = p;
        }
    }
    for (i = 0; i < c.banks.length; i++) {
        var b = c.banks[i], wb = "bank " + (b.name || i);
        if (need(b, "name", wb) && need(b, "msb", wb) && need(b, "lsb", wb) && need(b, "part", wb) && need(b, "programs", wb)) {
            if (!parts[b.part]) { E.push(wb + ": unknown part " + b.part); }
            if (b.msb !== null && !(b.msb >= 0 && b.msb <= 127)) { E.push(wb + ": msb " + b.msb); }
            if (b.lsb !== null && !(b.lsb >= 0 && b.lsb <= 127)) { E.push(wb + ": lsb " + b.lsb); }
            for (j = 0; j < b.programs.length; j++) {
                var g = b.programs[j];
                // build stage 12: a program number of null means "send no program change" (manual mode with no program list, 6.1)
                if (g.number === undefined || (g.number !== null && !(g.number >= 0 && g.number <= 127))) { E.push(wb + ": program number " + g.number); }
                if (!g.file_id || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(g.file_id)) { E.push(wb + ": file_id " + g.file_id); }
                else if (ids[g.file_id]) { E.push("file_id not unique: " + g.file_id); }
                else { ids[g.file_id] = { bank: b, program: g }; }
                if (g.name === undefined) { g.name = ""; }
            }
        }
    }
    if (c.settle_ms === undefined) { c.settle_ms = 2000; }
    var d = c.capture_defaults || {};
    if (d.max_slot_ms === undefined) { d.max_slot_ms = 8000; }
    if (d.onset_timeout_ms === undefined) { d.onset_timeout_ms = d.max_slot_ms; }
    if (d.preroll_ms === undefined) { d.preroll_ms = 3; }
    if (d.fade_ms === undefined) { d.fade_ms = 5; }
    if (d.tail_threshold_dbfs === undefined) { d.tail_threshold_dbfs = -72; }
    if (d.silent_threshold_dbfs === undefined) { d.silent_threshold_dbfs = -60; }
    var ck;
    for (ck in CD_DEFAULTS) { if (d[ck] === undefined) { d[ck] = CD_DEFAULTS[ck]; } }
    function num(k, isInt, lo, hi) {
        var v = d[k]; if (v === undefined) { return; }
        if (typeof v != "number" || isNaN(v) || (isInt && Math.floor(v) !== v) || (lo !== null && v < lo) || (hi !== null && v > hi)) { E.push("capture_defaults: " + k + " " + JSON.stringify(v)); }
    }
    num("tail_pad_ms", true, 0, null); num("tail_noise_margin_db", false, 0, null); num("start_margin_db", false, 0, null);
    num("late_onset_tolerance_ms", true, 0, null); num("clip_dbfs", false, null, 0); num("long_hold_ms", true, 1, null); num("earliest_margin_ms", true, 0, null);
    if (c.level_hints && c.level_hints.program !== undefined) {   // D22: the kit in which B2 (and W1) play their notes
        var hp = ids[c.level_hints.program];
        if (!hp) { E.push("level_hints.program " + c.level_hints.program + " is not a file_id of this config"); }
        else if ((hp.program.mode || (parts[hp.bank.part] || {}).mode) != "kit") { E.push("level_hints.program " + c.level_hints.program + " is not a kit"); }
    }
    // build stage 15 (spec 8.2; Jedi, 2026-11-25): choke groups from the config. Group n is entry n of choke_groups (from 1). A group applies to
    // every kit of the banks (by name) and programs (by file_id) in its scope; all kits when a scope is absent. Refused: an unknown bank name or
    // file_id in a scope; a key outside the note range of the part of a kit it applies to; a key in two groups that apply to the same kit.
    // A key in a group that is silent or not captured has no pad, so it is skipped. Pitched programs are not kits: groups do not apply to them.
    var CHK = {}, CHN = 0, cg = c.choke_groups, gi, gk, kfid, seenE = {};
    function e1(s) { if (!seenE[s]) { seenE[s] = 1; E.push(s); } }
    if (cg !== undefined) {
        if (!(cg instanceof Array) || cg.length > 16) { E.push("choke_groups must be a list of at most 16 groups"); }
        else {
            CHN = cg.length;
            var bankNames = {}; for (i = 0; i < c.banks.length; i++) { bankNames[c.banks[i].name] = true; }
            for (gi = 0; gi < cg.length; gi++) {
                var G = cg[gi], wg = "choke group " + (gi + 1), gb, gp, bad = false;
                if (!G || !(G.notes instanceof Array)) { E.push(wg + ": no list of keys (notes)"); continue; }
                gb = G.banks; gp = G.programs;
                if (gb !== undefined) { if (!(gb instanceof Array)) { E.push(wg + ": banks is not a list"); bad = true; } else { for (j = 0; j < gb.length; j++) { if (!bankNames[gb[j]]) { E.push(wg + ": unknown bank " + gb[j]); bad = true; } } } }
                if (gp !== undefined) { if (!(gp instanceof Array)) { E.push(wg + ": programs is not a list"); bad = true; } else { for (j = 0; j < gp.length; j++) { if (!ids[gp[j]]) { E.push(wg + ": unknown file_id " + gp[j]); bad = true; } } } }
                if (bad) { continue; }
                for (kfid in ids) {
                    var hb = ids[kfid].bank, hpg = ids[kfid].program, hpart = parts[hb.part];
                    if (!hpart || !(hpart.note_range instanceof Array) || (hpg.mode || hpart.mode) != "kit") { continue; }
                    if (gb !== undefined && gb.indexOf(hb.name) < 0) { continue; }
                    if (gp !== undefined && gp.indexOf(kfid) < 0) { continue; }
                    for (j = 0; j < G.notes.length; j++) {
                        gk = G.notes[j];
                        if (typeof gk != "number" || Math.floor(gk) !== gk) { e1(wg + ": " + JSON.stringify(gk) + " is not a key number"); continue; }
                        if (gk < hpart.note_range[0] || gk > hpart.note_range[1]) { e1(wg + ": key " + gk + " is outside the range of part " + hpart.id); continue; }
                        if (!CHK[kfid]) { CHK[kfid] = {}; }
                        if (CHK[kfid][gk] && CHK[kfid][gk] != gi + 1) { e1("key " + gk + " is in choke groups " + CHK[kfid][gk] + " and " + (gi + 1) + " for the same kit"); continue; }
                        CHK[kfid][gk] = gi + 1;
                    }
                }
            }
        }
    }
    // build stage 16 (8.2; S4): each setup_sysex entry is hex bytes separated by spaces, F0 first, F7 last, data bytes 00 to 7F between them
    var SX = [], sxc = c.setup_sysex, sxr;
    if (sxc !== undefined) {
        if (!(sxc instanceof Array)) { E.push("setup_sysex is not a list"); }
        else { for (i = 0; i < sxc.length; i++) { sxr = sysexBytes(sxc[i]); if (sxr.error) { E.push("setup_sysex " + (i + 1) + ": " + JSON.stringify(sxc[i]) + " " + sxr.error); } else { SX.push(sxr.bytes); } } }
    }
    c.capture_defaults = d;
    var tones = {}, tonesPath = path.replace(/\.json$/, ".tones.csv"), ttxt = readText(tonesPath), nt = 0;
    if (ttxt !== null) {
        var rows = csvParse(ttxt);
        if (!rows.length || rows[0].join(",") != "bank,program,note,group,name") { E.push("tones CSV columns are not bank,program,note,group,name"); }
        else { for (i = 1; i < rows.length; i++) { if (rows[i].length == 5) { tones[rows[i][0] + "|" + parseInt(rows[i][1], 10) + "|" + parseInt(rows[i][2], 10)] = { group: rows[i][3], name: rows[i][4] }; nt++; } } }
    }
    return { errors: E, cfg: c, raw: JSON.parse(txt), parts: parts, ids: ids, choke: CHK, choke_groups: CHN, setup_sysex: SX, tones: tones, tone_rows: nt, path: path, tones_path: ttxt !== null ? tonesPath : null };
}
function hx2(b) { return (b < 16 ? "0" : "") + b.toString(16).toUpperCase(); }
function hexOf(a) { var o = [], i; for (i = 0; i < a.length; i++) { o.push(hx2(a[i])); } return o.join(" "); }
function sysexBytes(s) {      // build stage 16 (S4); the words approved by Jedi at 22:03
    if (typeof s != "string" || !/^[0-9A-Fa-f]{2}( [0-9A-Fa-f]{2})*$/.test(s)) { return { error: "is not hex bytes separated by spaces" }; }
    var p = s.split(" "), b = [], k;
    for (k = 0; k < p.length; k++) { b.push(parseInt(p[k], 16)); }
    if (b[0] != 0xF0) { return { error: "does not start with F0" }; }
    if (b.length < 2 || b[b.length - 1] != 0xF7) { return { error: "does not end with F7" }; }
    if (b.length < 3) { return { error: "has nothing between F0 and F7" }; }
    for (k = 1; k < b.length - 1; k++) { if (b[k] > 0x7F) { return { error: "byte " + (k + 1) + " is " + hx2(b[k]) + ", over 7F" }; } }
    return { bytes: b };
}
// ---------- manual mode (spec 6.1, D11; build stage 12, Jedi's answers of 2026-11-25): no machine config. The typed values become a
// machine config, which is loaded like any other; the same file is the "starter config". Kit capture only in this stage.
// m: { name, channel, note_range: [low, high], programs: [numbers as the machine shows them] or "1 14" or "1-8" (optional),
//      first_program_number: 1 (default) or 0, bank_msb, bank_lsb (optional), gate_ms, settle_ms, decay_hold_ms, decay_threshold_db_above_noise (optional) }
// With no program list nothing is sent and one kit, K01, is captured from whatever is selected on the machine.
// The defaults are the MC-505's working values and a 2 s settle wait: design defaults, no measurement on any other machine.
var MANUAL_DEFAULTS = { gate_ms: 245, settle_ms: 2000, decay_hold_ms: 300, decay_threshold_db_above_noise: 26 };
var MANUAL_PITCHED_DEFAULTS = { spacing: 3, hold_ms: 2000 };      // build stage 13: design defaults, no measurement (Jedi, 2026-11-25)
function manualConfig(m) {
    var E = [], i, t;
    function isInt(v) { return typeof v == "number" && Math.floor(v) === v; }
    function opt(k, lo) { var v = (m[k] === undefined || m[k] === null) ? MANUAL_DEFAULTS[k] : m[k]; if (typeof v != "number" || isNaN(v) || v < lo) { E.push(k + " " + JSON.stringify(m[k]) + " is not a number of " + lo + " or more"); } return v; }
    if (!m || typeof m != "object") { return { errors: ["the manual settings are missing"] }; }
    var name = String(m.name === undefined ? "" : m.name).replace(/^\s+|\s+$/g, "");
    if (!name.length) { E.push("type a name for the machine"); }
    else if (safeName(name) != name) { E.push("the name holds a character that cannot be used in a file name: " + name); }
    if (!isInt(m.channel) || m.channel < 1 || m.channel > 16) { E.push("the channel must be 1 to 16, not " + JSON.stringify(m.channel)); }
    var nr = m.note_range;
    if (!(nr instanceof Array) || nr.length != 2 || !isInt(nr[0]) || !isInt(nr[1]) || nr[0] < 0 || nr[1] > 127) { E.push("the lowest and highest key must be two whole numbers from 0 to 127, not " + JSON.stringify(nr)); }
    else if (nr[0] > nr[1]) { E.push("the lowest key (" + nr[0] + ") is above the highest key (" + nr[1] + ")"); }
    var first = (m.first_program_number === undefined || m.first_program_number === null) ? 1 : m.first_program_number;
    if (first !== 0 && first !== 1) { E.push("first_program_number must be 1 or 0, not " + JSON.stringify(m.first_program_number)); first = 1; }
    var typed = [], pl = m.programs, a, b, mm;
    if (typeof pl == "string") {
        t = pl.split(/[\s,]+/); pl = [];
        for (i = 0; i < t.length; i++) {
            if (!t[i].length) { continue; }
            mm = t[i].match(/^(\d+)-(\d+)$/);
            if (mm) { a = parseInt(mm[1], 10); b = parseInt(mm[2], 10); if (b < a || b - a > 127) { E.push("cannot read the span of programs " + t[i]); } else { for (; a <= b; a++) { pl.push(a); } } }
            else if (/^\d+$/.test(t[i])) { pl.push(parseInt(t[i], 10)); }
            else { E.push("cannot read the program " + t[i]); }
        }
    }
    if (pl === undefined || pl === null) { pl = []; }
    if (!(pl instanceof Array)) { E.push("the program list cannot be read: " + JSON.stringify(m.programs)); pl = []; }
    var programs = [], seen = {};
    for (i = 0; i < pl.length; i++) {
        var n = pl[i];
        if (!isInt(n)) { E.push("program " + JSON.stringify(n) + " is not a whole number"); continue; }
        if (n - first < 0 || n - first > 127) { E.push("program " + n + " is outside " + first + " to " + (127 + first) + " (programs are typed as the machine shows them, counting from " + first + ")"); continue; }
        if (seen[n]) { E.push("program " + n + " is typed twice"); continue; }
        seen[n] = true; typed.push(n);
        programs.push({ number: n - first, file_id: "PC" + p3(n), name: "" });
    }
    function bankNum(k) { var v = m[k]; if (v === undefined || v === null || v === "") { return null; } if (!isInt(v) || v < 0 || v > 127) { E.push(k + " must be 0 to 127, not " + JSON.stringify(v)); return null; } return v; }
    var msb = bankNum("bank_msb"), lsb = bankNum("bank_lsb");
    if (!programs.length && !pl.length) {
        if (msb !== null || lsb !== null) { E.push("a bank is typed but no program: type a program list, or leave the bank empty"); }
        programs.push({ number: null, file_id: "K01", name: "" });
    }
    // build stage 13: pitched capture in manual mode (D11), and the level-check keys (spec 6.1, v0.15)
    var mode = (m.mode === undefined || m.mode === null) ? "kit" : m.mode, pitched = (mode == "pitched"), spacing = null, holdMs = null, lk = m.level_keys, levelKeys = null;
    if (mode != "kit" && mode != "pitched") { E.push("the mode must be \"kit\" or \"pitched\", not " + JSON.stringify(m.mode)); }
    function typedV(k) { return m[k] !== undefined && m[k] !== null; }
    if (pitched) {
        spacing = typedV("spacing") ? m.spacing : MANUAL_PITCHED_DEFAULTS.spacing;
        if (spacing !== 3 && spacing !== 6 && spacing !== 12) { E.push("the spacing must be 3, 6 or 12 semitones, not " + JSON.stringify(m.spacing)); }
        holdMs = typedV("hold_ms") ? m.hold_ms : MANUAL_PITCHED_DEFAULTS.hold_ms;
        if (!isInt(holdMs) || holdMs < 1 || holdMs >= 8000) { E.push("hold_ms must be a whole number from 1 to 7999 (a slot is cut at 8000 ms), not " + JSON.stringify(m.hold_ms)); }
        if (typedV("gate_ms")) { E.push("gate_ms is for a kit: in pitched mode the note length is hold_ms"); }
    } else {
        if (typedV("spacing")) { E.push("spacing is for pitched mode"); }
        if (typedV("hold_ms")) { E.push("hold_ms is for pitched mode: a kit's note length is gate_ms"); }
    }
    if (typeof lk == "string") { t = lk.split(/[\s,]+/); lk = []; for (i = 0; i < t.length; i++) { if (!t[i].length) { continue; } if (/^\d+$/.test(t[i])) { lk.push(parseInt(t[i], 10)); } else { E.push("cannot read the level-check key " + t[i]); } } }
    if (lk !== undefined && lk !== null) {
        if (!(lk instanceof Array)) { E.push("the level-check keys cannot be read: " + JSON.stringify(m.level_keys)); }
        else if (lk.length) {
            levelKeys = [];
            for (i = 0; i < lk.length; i++) {
                if (!isInt(lk[i]) || !(nr instanceof Array) || lk[i] < nr[0] || lk[i] > nr[1]) { E.push("level-check key " + JSON.stringify(lk[i]) + " is not a key from the lowest to the highest key"); }
                else if (levelKeys.indexOf(lk[i]) >= 0) { E.push("level-check key " + lk[i] + " is typed twice"); }
                else { levelKeys.push(lk[i]); }
            }
        }
    }
    if (pitched && programs.length == 1 && programs[0].number === null) { programs[0].file_id = "PT01"; }      // a patch captured with no program list
    var gate = pitched ? holdMs : opt("gate_ms", 1), settle = opt("settle_ms", 0), hold = opt("decay_hold_ms", 1), thr = opt("decay_threshold_db_above_noise", 0);
    if (E.length) { return { errors: E }; }
    var ids = []; for (i = 0; i < programs.length; i++) { ids.push(programs[i].file_id); }
    var cfg = {
        schema_version: "1.0", maker: (m.maker !== undefined && String(m.maker).length) ? String(m.maker) : "not given", model: name, status: "typed_in_manual_mode",
        notes: "Starter config written by the Live Auto-Sampler in manual mode from the values the user typed. Nothing in it was checked against the machine or its manual. There are no tone names. gate_ms, settle_ms, decay_hold_ms and decay_threshold_db_above_noise are design defaults unless they were typed.",
        parts: [pitched ? { id: "manual", channel: m.channel, mode: "pitched", note_spacing: spacing, note_range: [nr[0], nr[1]], gate_ms: gate, capture_velocity: 100 }
                        : { id: "manual", channel: m.channel, mode: "kit", note_range: [nr[0], nr[1]], gate_ms: gate, capture_velocity: 100 }],
        banks: [{ name: "manual", msb: msb, lsb: lsb, part: "manual", display_format: "{nnn}", display_offset: first, programs: programs }],
        settle_ms: settle,
        capture_defaults: { decay_hold_ms: hold, decay_threshold_db_above_noise: thr }
    };
    var tv = { name: name, channel: m.channel, note_range: [nr[0], nr[1]], programs: typed, first_program_number: first, bank_msb: msb, bank_lsb: lsb,
               gate_ms: gate, settle_ms: settle, decay_hold_ms: hold, decay_threshold_db_above_noise: thr, defaults_used: [] };
    for (t in MANUAL_DEFAULTS) { if ((m[t] === undefined || m[t] === null) && !(pitched && t == "gate_ms")) { tv.defaults_used.push(t); } }
    tv.mode = mode; tv.level_keys = levelKeys;
    if (levelKeys) { cfg.level_hints = { loudest_notes: levelKeys.slice() }; }
    var sweep = null;
    if (pitched) {
        tv.spacing = spacing; tv.hold_ms = holdMs;
        for (t in MANUAL_PITCHED_DEFAULTS) { if (!typedV(t)) { tv.defaults_used.push(t); } }
        var sk = sweepKeys(cfg.parts[0]), z; sweep = [];
        for (i = 0; i < sk.length; i++) { z = zoneOf(cfg.parts[0], sk[i]); sweep.push({ note: sk[i], name: noteName(sk[i]), low: z[0], high: z[1] }); }
    }
    return { errors: [], cfg: cfg, ids: ids, typed: tv, sends_program_change: programs[0].number !== null, mode: mode, sweep: sweep, check_keys: pitched ? checkKeys(cfg.parts[0]) : null };
}
// A pad with no tone name (manual mode, or a key the tones CSV does not name) is called by its key number (Jedi, 2026-11-25, build stage 12).
function noToneName(note) { return "#" + p3(parseInt(note, 10)) + " - no tone"; }
function partKeys(part) { var a = [], n; for (n = part.note_range[0]; n <= part.note_range[1]; n++) { a.push(n); } return a; }
function isSilentCfg(part, n) { return part.silent_notes.indexOf(n) >= 0; }
// ---------- pitched mode (spec 6.1; build stage 13, Jedi's answers of 2026-11-25) ----------
// A pitched part is played at every note_spacing-th key from the lowest key of its range (the "sweep notes"). Each sweep note stands for a zone of
// keys: itself in the middle, with the extra key below when the spacing is even; the lowest zone reaches down to the bottom of the range and the
// highest up to the top, so every key of the range is in exactly one zone.
function sweepKeys(part) { var a = [], n, s = part.note_spacing || 3; for (n = part.note_range[0]; n <= part.note_range[1]; n += s) { a.push(n); } return a; }
function zoneOf(part, root) {
    var s = part.note_spacing || 3, lo = part.note_range[0], hi = part.note_range[1], below = Math.floor(s / 2), zl = root - below, zh = root + (s - below) - 1;
    if (zl < lo) { zl = lo; }
    if (root + s > hi || zh > hi) { zh = hi; }
    return [zl, zh];
}
var NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
function noteName(n) { n = parseInt(n, 10); return NOTE_NAMES[n % 12] + (Math.floor(n / 12) - 2); }   // as Live shows them: C3 = 60
function checkKeys(part) {
    if (part.check_notes && part.check_notes.length) { return part.check_notes.slice(); }
    if (part.mode == "pitched") {       // the three sweep notes nearest the middle of the range (the lower one first on a tie)
        var r = sweepKeys(part), mid = (part.note_range[0] + part.note_range[1]) / 2;
        r.sort(function (x, y) { return (Math.abs(x - mid) - Math.abs(y - mid)) || (x - y); });
        r = r.slice(0, 3); r.sort(function (x, y) { return x - y; });
        return r;
    }
    var a = [], k = partKeys(part), i;
    for (i = 0; i < k.length && a.length < 3; i++) { if (!isSilentCfg(part, k[i])) { a.push(k[i]); } }
    return a;
}
function configSummary(L) {
    var c = L.cfg, banks = [], i;
    for (i = 0; i < c.banks.length; i++) {
        var b = c.banks[i], part = L.parts[b.part];
        banks.push({ name: b.name, msb: b.msb, lsb: b.lsb, part: b.part, programs: b.programs.length, first_file_id: b.programs[0].file_id, last_file_id: b.programs[b.programs.length - 1].file_id,
                     first_name: b.programs[0].name, last_name: b.programs[b.programs.length - 1].name });
    }
    var p0 = c.parts[0], keys = partKeys(p0), played = [];
    for (i = 0; i < keys.length; i++) { if (!isSilentCfg(p0, keys[i])) { played.push(keys[i]); } }
    return { maker: c.maker, model: c.model, status: c.status, schema_version: c.schema_version, parts: c.parts.length, part0: { id: p0.id, channel: p0.channel, mode: p0.mode, note_range: p0.note_range,
             silent_notes: p0.silent_notes, gate_ms: p0.gate_ms, capture_velocity: p0.capture_velocity, played_keys: played.length, first_played: played[0], last_played: played[played.length - 1], check_keys: checkKeys(p0) },
             banks: banks, settle_ms: c.settle_ms, capture_defaults: c.capture_defaults, tone_rows: L.tone_rows, receive_setup: c.receive_setup || [], capture_conditions: c.capture_conditions || [] };
}
function kitFor(L, fileId) {
    var hit = L.ids[fileId]; if (!hit) { return null; }
    var part = L.parts[hit.bank.part], g = hit.program;
    return { file_id: g.file_id, name: g.name, number: g.number, bank: hit.bank, part: part, mode: g.mode || part.mode,
             label: safeName(g.name ? g.file_id + " " + g.name : g.file_id), keys: ((g.mode || part.mode) == "pitched") ? sweepKeys(part) : partKeys(part) };
}
function fileName(L, kit, note) {
    var t = L.tones[kit.bank.name + "|" + kit.number + "|" + note], base = L.cfg.model + " " + kit.file_id + " #" + p3(note);
    if (kit.mode == "pitched") { return safeName(base + " " + noteName(note) + ".wav"); }       // build stage 13: a patch's file carries the note name
    return safeName(t ? base + " " + t.name + " (" + t.group + ").wav" : base + ".wav");
}

// ---------- talking to the Recorder, the patcher's timers and the folder helper ----------
function toRecorder(o, cb, timeoutMs) {
    if (cb) {
        o.rid = ++ridc; var rid = o.rid;
        pending[rid] = { cb: cb, task: later(timeoutMs || 4000, function () { if (pending[rid]) { delete pending[rid]; cb({ error: "no answer from the Recorder to " + o.op }); } }) };
    }
    outlet(2, encodeURIComponent(JSON.stringify(o)));
}
// Per-Set names (5.1): broadcast the token on the fixed name "las_hello" and wait for exactly one Recorder to answer on the token's names.
function setNames() {
    outlet(4, "rcv", "set", "las_r2d_" + TOKEN);
    outlet(4, "snd", "send", "las_d2r_" + TOKEN);
    outlet(4, "srt", "send", "las_d2r_rt_" + TOKEN);
}
function bindRecorder(cb) {
    var bid = ++ridc, got = [];
    setNames();
    bindWait = { bid: bid, got: got };
    messnamed("las_hello", encodeURIComponent(JSON.stringify({ op: "bind", token: TOKEN, bid: bid })));
    later(400, function () {
        bindWait = null;
        if (!got.length) { cb({ error: "no LAS Recorder answered: is LAS Recorder on an audio track in this Set?" }); }
        else if (got.length > 1) { cb({ error: got.length + " LAS Recorders answered: keep only one in the Set" }); }
        else { cb(got[0]); }
    });
}
// Build stage 16: the SysEx helper. The same command-and-reply form as the Recorder (S2); replies share the Recorder's reply ids.
function toHelper(o, cb, timeoutMs) {
    o.rid = ++ridc; var rid = o.rid;
    pending[rid] = { cb: cb, task: later(timeoutMs || 4000, function () { if (pending[rid]) { delete pending[rid]; cb({ error: "no answer from LAS SysEx to " + o.op }); } }) };
    messnamed("las_d2s_" + TOKEN, encodeURIComponent(JSON.stringify(o)));
}
function bindHelpers(cb) {   // every helper that answers within SYSEX_BIND_MS; B1 decides what that means
    var bid = ++ridc, got = [];
    setNames();
    sxBindWait = { bid: bid, got: got };
    messnamed("las_sx_hello", encodeURIComponent(JSON.stringify({ op: "bind", token: TOKEN, bid: bid, api_log: apiLogPath ? apiLogPath.replace("api_log_driver", "api_log_sysex") : null })));
    later(SYSEX_BIND_MS, function () { sxBindWait = null; cb(got); });
}
// B1's part for setup SysEx (S4; words approved by Jedi, 2026-11-25 17:59 and 22:03). Nothing is read here: hs are the helpers' answers, tr the Driver's track.
function sysexB1(msgs, hs, tr, manual) {
    var s = { needed: !!(msgs && msgs.length), messages: msgs ? msgs.length : 0, helpers: [], why: [] }, i, hn, dn;
    if (manual) { s.needed = false; s.note = "not used: manual mode"; s.result = "pass"; return s; }
    for (i = 0; i < hs.length; i++) { s.helpers.push({ version: hs[i].version, sx_id: hs[i].sx_id, track: hs[i].track || null }); }
    function dname(t) { return (t && t.output_type && t.output_type.display_name !== undefined) ? String(t.output_type.display_name) : "(not read)"; }
    if (!s.needed) { s.note = hs.length ? "LAS SysEx is in the Set; this config has no setup SysEx, so nothing is sent" : "this config has no setup SysEx"; }
    else if (!hs.length) { s.why.push("This config needs setup SysEx: put LAS SysEx on its own MIDI track routed to the machine's port."); }
    else if (hs.length > 1) { s.why.push(hs.length + " LAS SysEx helpers answered: keep only one in the Set"); }
    else {
        hn = dname(hs[0].track); dn = dname(tr);
        if (hn != dn || hn == "(not read)") { s.why.push("LAS SysEx's track sends to " + hn + "; the Driver's track sends to " + dn + ": set the SysEx track's MIDI To to " + dn); }
    }
    s.result = s.why.length ? "fail" : "pass";
    return s;
}
function rmsg(enc) {
    try {
        var m = JSON.parse(decodeURIComponent(String(enc)));
        if (m.op == "sx_bound") { if (sxBindWait && m.bid == sxBindWait.bid && m.token == TOKEN) { sxBindWait.got.push(m); } return; }
        if (m.op == "bound") { if (bindWait && m.bid == bindWait.bid && m.token == TOKEN) { bindWait.got.push(m); } return; }
        if (m.op == "reply" && pending[m.rid]) { var p = pending[m.rid]; delete pending[m.rid]; p.task.cancel(); p.cb(m); }
        else if (m.op == "slotdone" && slotP && m.serial == slotP.serial) { slotP.done = m; slotFinish(); }
        else if (m.op == "error") { fail("Recorder: " + m.error); }
    } catch (e) { fail(e); }
}
function waitMs(ms, cb) { waitCb = cb; waitT0 = null; outlet(1, "wait", ms); }
function waitstart(t) { waitT0 = t; }
function waited(t) {
    try {
        var cb = waitCb; waitCb = null;
        if (cb) { cb(waitT0 !== null ? t - waitT0 : null); }
    } catch (e) { fail(e); }
}
function midiev(st, pitch, vel, t) {
    try {
        if (slotP) { slotP.midi.push([st, pitch, vel, t]); if (slotP.done) { slotFinish(); } }
        if (tt && tt.onMidi) { tt.onMidi(st, pitch, vel, t); }
    } catch (e) { fail(e); }
}
function sendBytes(a) { var i; for (i = 0; i < a.length; i++) { outlet(0, a[i]); } }
function selectKit(kit) {
    var ch = kit.part.channel - 1, a = [];
    if (kit.bank.msb !== null) { a.push(0xB0 | ch, 0, kit.bank.msb); }
    if (kit.bank.lsb !== null) { a.push(0xB0 | ch, 32, kit.bank.lsb); }
    if (kit.number !== null) { a.push(0xC0 | ch, kit.number); }
    sendBytes(a);
    if (run && run.report) { if (!run.report.selections) { run.report.selections = []; } run.report.selections.push({ kit: kit.file_id, bytes: a.slice() }); }   // build stage 12: what was sent, for _run.json
    outlet(1, "chan", ch);
}
function nextSerial() { if (!serial) { serial = (Math.floor(nowMs() / 1000) % 80000) * 100; } serial++; return serial; }
function doSlot(o, cb) {
    var sn = nextSerial(), maxMs = o.max_ms + ARM_LEAD_MS + 15000;
    slotP = { serial: sn, cb: cb, midi: [], wd: later(maxMs, function () { if (slotP && slotP.serial == sn) { slotP = null; cb({ error: "no slot result from the Recorder after " + maxMs + " ms (note " + o.note + ")" }); } }) };
    toRecorder({ op: "slot", serial: sn, file: o.file || "", probe: !!o.probe, hold: o.hold || null, dump: o.dump || null, note: o.note, test: o.test || null, early_rule: !!o.early_rule, latency_ms: (o.latency_ms === undefined) ? null : o.latency_ms });
    outlet(1, "slot", sn, (o.send_note === undefined) ? o.note : o.send_note, o.vel, o.gate, ARM_LEAD_MS);
}
function fsJob(job, cb, maxPolls) {
    var id = nowMs(), jp = statusDir + "fsjob_" + id + ".json", rp = statusDir + "fsresult_" + id + ".json", n = 0;
    job.id = id; job.result = rp;
    if (!writeText(jp, JSON.stringify(job))) { cb({ error: "cannot write the folder job file" }); return; }
    function poll() {
        var txt = readText(rp);
        if (txt !== null && txt.length > 2) { try { cb(JSON.parse(txt)); } catch (e) { cb({ error: "bad folder result: " + e }); } return; }
        if (n > (maxPolls || 80)) { cb({ error: "no answer from the file helper (Node for Max) after " + Math.round((maxPolls || 80) / 4) + " s" }); return; }
        if (n % 8 == 0) { outlet(3, "job", jp); }
        n++; later(250, poll);
    }
    poll();
}
var workDir = null;   // build stage 10: a folder in the system's temporary folder, made by the file helper, for the job files of controls-started commands
function fs() {       // "ready", "done" and "workdir <path>" from node.script; results are read from the result file
    var a = arrayfromargs(arguments);
    if (a[0] == "ready") { outlet(3, "workdir"); }
    else if (a[0] == "workdir" && a.length > 1) { workDir = String(a[1]).replace(/\/*$/, "/"); }
}

// ---------- preflight: B1, B4, B6, B5, W2, B2, W6, W1, B3 (spec section 9; W3 to W5 are not built in this stage) ----------
function preflight(R, cb) {
    var P = { at: stamp(), checks: {} }, L = R.L, first = R.b2kit;   // D22: the kit level_hints.program names, or the first kit of the run list
    R.report.preflight = P;
    function b1() {
        var v = liveVersion(), tr = trackInfo(null), c = { live_version: v, tested_baseline: BASELINE_LIVE, driver_track: tr };
        c.untested_live_version = (v != BASELINE_LIVE);
        toRecorder({ op: "track", api_log: apiLogPath ? apiLogPath.replace("driver", "recorder") : null }, function (m) {
            var why = [];
            if (m.error) { why.push(m.error); }
            else {
                c.recorder_track = m.track;
                if (!(tr.has_midi_input == 1 && tr.has_audio_input == 0)) { why.push("the Driver is not on a MIDI track"); }
                if (m.track.has_audio_input != 1) { why.push("the Recorder is not on an audio track"); }
                if (!(m.track.monitoring == 0 || (m.track.monitoring == 1 && m.track.arm == 1))) { why.push("the Recorder's track does not pass its input (set Monitor to In)"); }
            }
            // B1, build stage 14 (Jedi, 2026-11-25; v0.16 list item 11): the Driver track's MIDI channel must be the channel of every part in the run.
            // It uses the channel trackInfo already read; no new Live API call.
            var chName = (tr.output_channel && tr.output_channel.display_name !== undefined) ? String(tr.output_channel.display_name) : String(tr.output_channel);
            var chM = chName.match(/^Ch\.\s*(\d+)$/), chSeen = {}, ki, pc;
            c.midi_channel = { track: chName, parts: [] };
            for (ki = 0; ki < R.kits.length; ki++) { pc = R.kits[ki].part.channel; if (!chSeen[pc]) { chSeen[pc] = true; c.midi_channel.parts.push(pc); } }
            if (!chM) { why.push("the Driver track's MIDI channel cannot be read (" + chName + "): set the track's MIDI To channel to " + c.midi_channel.parts.join(" or ")); }
            else { for (ki = 0; ki < c.midi_channel.parts.length; ki++) { if (parseInt(chM[1], 10) != c.midi_channel.parts[ki]) { why.push("The Driver track sends on " + chName + "; the part is on channel " + c.midi_channel.parts[ki] + ": set the track's MIDI To channel to " + c.midi_channel.parts[ki]); } } }
            // B1 (9.1, build stage 5): a valid rack template is in place, or the job chose files only (racks: false)
            function b1end() {        // build stage 16 (S4): setup SysEx needs exactly one helper, on the Driver's port; manual mode sends none (S5)
                function fin() { c.result = why.length ? "fail" : "pass"; c.why = why; P.checks.B1 = c; b4(); }
                R.sxHelper = null;
                if (R.manual) { c.setup_sysex = sysexB1([], [], tr, true); fin(); return; }
                bindHelpers(function (hs) {
                    var s = sysexB1(R.L.setup_sysex, hs, tr, false), q;
                    c.setup_sysex = s; for (q = 0; q < s.why.length; q++) { why.push(s.why[q]); }
                    if (s.needed && s.result == "pass") { R.sxHelper = hs[0]; }
                    fin();
                });
            }
            if (R.pitched) { c.rack_template = "not checked: a pitched run builds no instrument, so it has no racks (spec 6.1)"; b1end(); return; }
            if (!R.racks) { c.rack_template = byControls(R.args) ? "not checked: you chose 'files only', so this run is files only" : "not checked: the job says racks: false, so this run is files only"; b1end(); return; }
            if (!R.rack_template) { c.rack_template = "none named"; why.push("no rack template: name one in the job (rack_template), or choose files only (racks: false)"); b1end(); return; }
            fsJob({ op: "template_check", template: R.rack_template }, function (t) {
                c.rack_template = { path: R.rack_template, valid: !t.error, template: t.template || null, error: t.error || null };
                if (t.error) { why.push("the rack template cannot be used: " + t.error); }
                b1end();
            });
        });
    }
    // B4 (9.1): no clip playing on the Driver's track. Four reads that spec v0.6 section 5.1 does not list yet; each has a log line on disk before it.
    // playing_slot_index and fired_slot_index see Session clips only (0 or more = a slot is playing, or is about to). An Arrangement clip plays
    // only while the transport runs, so the transport state and the number of Arrangement clips on the track stand in for it.
    function b4() {
        var c = { why: [] };
        try {
            var tr = new LiveAPI("this_device canonical_parent"), song = new LiveAPI("live_set");
            c.playing_slot_index = g1(tr, "playing_slot_index");
            c.fired_slot_index = g1(tr, "fired_slot_index");
            c.transport_playing = g1(song, "is_playing");
            apilog("about to: getcount arrangement_clips on " + tr.unquotedpath); c.arrangement_clips = tr.getcount("arrangement_clips"); apilog("done: " + c.arrangement_clips);
            if (c.playing_slot_index >= 0) { c.why.push("a Session clip is playing on the Driver's track (slot " + (c.playing_slot_index + 1) + "): stop the clip itself (the track's clip stop button); stopping only the transport leaves the clip launched"); }
            if (c.fired_slot_index >= 0) { c.why.push("a Session clip is about to play on the Driver's track (slot " + (c.fired_slot_index + 1) + "): stop the clip itself (the track's clip stop button); stopping only the transport leaves the clip launched"); }
            if (c.transport_playing == 1 && c.arrangement_clips > 0) { c.why.push("the transport is running and the Driver's track holds " + c.arrangement_clips + " Arrangement clip(s): stop the transport"); }
            c.result = c.why.length ? "fail" : "pass";
        } catch (e) { c.result = "fail"; c.why.push("could not read the track: " + errText(e)); }
        P.checks.B4 = c;
        b6();
    }
    function b6() {
        fsJob({ op: "check", destination: R.destination, model: L.cfg.model, run: R.run_name }, function (r) {
            var c = { run_folder: r.run_folder, free_bytes: r.free_bytes };
            if (r.error) { c.result = "fail"; c.why = [r.error]; }
            else if (r.exists) { c.result = "fail"; c.why = ["the run folder exists"]; c.offered_name = r.offered_name; }
            else { c.result = "pass"; c.why = []; }
            P.checks.B6 = c;
            // B5 (9.1): disk space. Estimate = keys x typical length x channels x rate x 3 bytes, once for the files and once for the safety take; twice that must be free.
            var b5 = { why: [] }, keysN = 0, q, w, sr0 = 48000, srFrom = "assumed: the Recorder gave no sample rate";
            // stage 4: the Recorder gives its sample rate when it answers the Driver's first call, before preflight starts
            if (R.recorder_sample_rate > 0) { sr0 = R.recorder_sample_rate; srFrom = "the Recorder"; }
            if (R.args.test_sample_rate !== undefined) { sr0 = R.args.test_sample_rate; srFrom = "test option test_sample_rate"; }   // a test option
            for (q = 0; q < R.kits.length; q++) { for (w = 0; w < R.kits[q].keys.length; w++) { if (!isSilentCfg(R.kits[q].part, R.kits[q].keys[w])) { keysN++; } } }
            b5.kits = R.kits.length; b5.keys = keysN; b5.typical_ms = B5_TYPICAL_MS; b5.factor = B5_FACTOR; b5.sample_rate = sr0; b5.sample_rate_from = srFrom;
            b5.estimate_bytes = Math.round(2 * keysN * (B5_TYPICAL_MS / 1000) * sr0 * 2 * 3);
            b5.required_bytes = B5_FACTOR * b5.estimate_bytes;
            b5.free_bytes = (R.args.test_free_bytes !== undefined) ? R.args.test_free_bytes : (r.free_bytes === undefined ? null : r.free_bytes);   // test_free_bytes: a test option
            if (r.error) { b5.result = "fail"; b5.why.push("the destination cannot be used: " + r.error); }
            else if (b5.free_bytes === null) { b5.result = "fail"; b5.why.push("the free space of the destination could not be read"); }
            else if (b5.free_bytes < b5.required_bytes) { b5.result = "fail"; b5.why.push("not enough free space: " + fx(b5.free_bytes / 1e9, 2) + " GB free, " + fx(b5.required_bytes / 1e9, 2) + " GB wanted (twice the estimate for " + R.kits.length + " kits)"); }
            else { b5.result = "pass"; }
            P.checks.B5 = b5;
            P.racks_in_set = racksInSetNote(R, keysN);
            w2();
        });
    }
    function w2() {
        if (R.args.noise_floor_dbfs !== undefined) {
            if (R.args.noise_peak_dbfs === undefined) { P.checks.W2 = { result: "fail", why: ["a job that gives noise_floor_dbfs must give noise_peak_dbfs too (the start rule needs it)"] }; finish(); return; }
            setThresholds(R.args.noise_floor_dbfs, R.args.noise_peak_dbfs, { result: "pass", why: [], given: true }); return;
        }
        toRecorder({ op: "measure", serial: nextSerial(), ms: W2_MS, dump: R.args.w2_dump || null }, function (m) {   // dump: a development check, writes the measured recording to a WAV
            if (m.error) { P.checks.W2 = { result: "fail", why: [m.error] }; finish(); return; }
            setThresholds(m.rms_dbfs, m.peak_dbfs, { result: "pass", why: [], measured_ms: W2_MS, measured_frames: m.frames, skipped_frames: m.skipped_frames, rms_dbfs_l: m.rms_dbfs_l, rms_dbfs_r: m.rms_dbfs_r, peak_dbfs: m.peak_dbfs, dc_l: m.dc_l, dc_r: m.dc_r });
        }, W2_MS + 6000);
    }
    function setThresholds(floor, peak, c) {
        var S = R.settings, f = Math.max(floor, NOISE_FLOOR_MIN_DBFS), pkf = Math.max(peak, NOISE_FLOOR_MIN_DBFS);
        c.noise_floor_dbfs = floor; c.noise_peak_dbfs = peak;
        S.noise_floor_dbfs = floor; S.noise_peak_dbfs = peak;
        S.decay_threshold_dbfs = f + S.decay_threshold_db_above_noise;
        // tail rule (stage 6, spec 13.1 item 29): the tail threshold is never below the decay threshold, so the slot cannot end while the
        // sound is still over the tail threshold, and every file that is not cut_tail gets its full tail_pad_ms
        S.tail_threshold_before_decay_rule_dbfs = Math.max(S.tail_threshold_dbfs_config, f + S.noise_margin_db);
        S.tail_threshold_dbfs = Math.max(S.tail_threshold_before_decay_rule_dbfs, S.decay_threshold_dbfs);
        S.tail_rule = "never_below_decay_threshold";
        // start rule (5.2, D17): the start threshold is the noise peak W2 measured plus start_margin_db, never above the onset threshold
        S.start_threshold_dbfs = pkf + S.start_margin_db;
        if (S.start_threshold_dbfs >= S.onset_threshold_dbfs) { S.start_threshold_dbfs = S.onset_threshold_dbfs; c.result = "warn"; c.why.push("the noise peak is so high that the start threshold equals the onset threshold: files start at the onset, with no lead-in"); }
        c.decay_threshold_dbfs = S.decay_threshold_dbfs; c.tail_threshold_dbfs = S.tail_threshold_dbfs; c.start_threshold_dbfs = S.start_threshold_dbfs;
        if (S.decay_threshold_dbfs >= S.onset_threshold_dbfs) { c.result = "warn"; c.why.push("the decay threshold is at or above the onset threshold: the noise floor is high"); }
        P.checks.W2 = c;
        toRecorder({ op: "setup", settings: S }, function (m) {
            if (m.error) { P.checks.W2.result = "fail"; P.checks.W2.why.push(m.error); finish(); return; }
            S.sample_rate = m.sample_rate; R.report.sample_rate = m.sample_rate;
            // the Recorder compares every slot with this rate (9.3: a sample-rate change stops the run)
            toRecorder({ op: "setup", settings: S }, function (m2) { sendSetup(); });
        });
    }
    // Build stage 16 (S3): the setup SysEx goes out once per preflight, just before B2's first program change. Start runs preflight first, so this
    // is also the send before a run's first program change (Jedi, 22:03: one send). No "harmless event" after it (S3; P4 needed none).
    function sendSetup() {
        var msgs = R.L.setup_sysex || [], rec, i;
        if (!msgs.length || !R.sxHelper) { b2(); return; }
        rec = { helper_version: R.sxHelper.version, helper_track: (R.sxHelper.track || {}).name || null, helper_port: ((R.sxHelper.track || {}).output_type || {}).display_name || null,
                gap_ms: SYSEX_GAP_MS, after_ms: SYSEX_AFTER_MS, defaults: "design defaults, no measurement", messages_in_config: msgs.length, sent: 0, messages: [] };
        P.setup_sysex = rec; R.report.setup_sysex = rec;
        toHelper({ op: "send", messages: msgs, gap_ms: SYSEX_GAP_MS }, function (m) {
            if (m.error || m.sent !== msgs.length) {
                rec.error = m.error || (m.sent + " of " + msgs.length + " messages sent");
                P.checks.B2 = { result: "fail", why: ["the setup SysEx was not sent: " + rec.error] }; finish(); return;
            }
            rec.sent = m.sent; rec.messages = m.log || [];
            waitMs(SYSEX_AFTER_MS, function (ms) { rec.waited_ms = ms; b2(); });
        }, 4000 + msgs.length * (SYSEX_GAP_MS + 250));
    }
    function b2() {
        var keys = checkKeys(first.part), i = 0, heard = [], all = [];
        selectKit(first);
        waitMs(L.cfg.settle_ms, function () { one(); });
        function one() {
            if (i >= keys.length) { done2(); return; }
            var note = keys[i++];
            var pt = R.test ? (R.test.probes ? R.test.probes[(i - 1) % R.test.probes.length] : R.test.probe) : null;
            var dump = R.args.probe_dump ? R.args.probe_dump + "/B2 test note " + p3(note) + ".wav" : null;   // development check: the test notes written out
            doSlot({ note: note, vel: first.part.capture_velocity, gate: first.part.gate_ms, probe: true, hold: "w6", dump: dump, max_ms: R.settings.max_slot_ms, test: pt }, function (res) {
                all.push({ note: note, onset_ms: res.onset_ms, silent: !!res.silent, peak_dbfs: res.gen_peak_dbfs, length_ms: res.length_ms === undefined ? null : res.length_ms, error: res.error || null });
                if (!res.error && !res.silent && res.onset_ms !== null) { heard.push(res.onset_ms); }
                one();
            });
        }
        function done2() {
            var c = { kit: first.label, kit_from: (R.b2kit === R.kits[0] && !R.b2hint) ? "first kit of the run list" : "level_hints.program", keys: all, limit_ms: B2_LIMIT_MS, why: [] }, mn = null, j;
            for (j = 0; j < heard.length; j++) { if (mn === null || heard[j] < mn) { mn = heard[j]; } }
            c.latency_ms = mn;
            if (mn === null) { c.result = "fail"; c.why.push("no test note was heard: check the MIDI port and channel, the machine's receive settings and the audio input"); }
            else if (mn > B2_LIMIT_MS) { c.result = "fail"; c.why.push("the first test note arrived after " + fx(mn, 1) + " ms"); }
            else { c.result = "pass"; }
            R.settings.latency_ms = mn; R.latency_now = mn; R.latency_changes = [];
            P.checks.B2 = c;
            // the Recorder needs the latency for the start rule's earliest-arrival limit (5.2)
            toRecorder({ op: "setup", settings: R.settings }, function (m) { if (m.error) { c.result = "fail"; c.why.push(m.error); } w6(all); });
        }
    }
    // W6 (9.2, D23; measure replaced in stage 4): in kit mode, warn when every check key is the same sound as the check key below it, moved up by the
    // distance between the keys. The Recorder works the figures out from B2's test notes, which it holds in memory.
    function w6(keys) {
        var c = { why: [], limits: { ncc_at_or_over: W6_NCC, at_least_keys: W6_MIN_KEYS }, params: {}, keys: [] }, j, k, heard = [], lmin = null, lmax = null, pmin = null, pmax = null;
        function out() { P.checks.W6 = c; toRecorder({ op: "hold_drop", tag: "w6" }, function () { w1(); }); }
        for (k in W6_P) { c.params[k] = W6_P[k]; }
        c.params.w1_ms = Math.min(W6_P.w1_ms, first.part.gate_ms - W6_GATE_MARGIN_MS);
        if (first.mode != "kit") { c.result = "not run"; c.why.push("a pitched run: W6 looks for a pitched part in a kit run"); out(); return; }
        for (j = 0; j < keys.length; j++) {
            k = keys[j];
            if (k.error || k.silent || k.length_ms === null || k.peak_dbfs === null) { continue; }
            c.keys.push({ note: k.note, length_ms: k.length_ms, peak_dbfs: k.peak_dbfs }); heard.push(k.note);
            if (lmin === null || k.length_ms < lmin) { lmin = k.length_ms; } if (lmax === null || k.length_ms > lmax) { lmax = k.length_ms; }
            if (pmin === null || k.peak_dbfs < pmin) { pmin = k.peak_dbfs; } if (pmax === null || k.peak_dbfs > pmax) { pmax = k.peak_dbfs; }
        }
        if (heard.length < W6_MIN_KEYS) { c.result = "not run"; c.why.push("fewer than " + W6_MIN_KEYS + " check keys were heard"); out(); return; }
        c.length_spread_ms = lmax - lmin; c.peak_spread_db = pmax - pmin;   // for information; the stage 3 measure, no longer used for the result
        if (c.params.w1_ms - c.params.w0_ms < c.params.frame_ms) { c.result = "not run"; c.why.push("the note length (gate_ms " + first.part.gate_ms + ") is too short for the stretch this check measures"); out(); return; }
        toRecorder({ op: "w6", tag: "w6", keys: heard, params: c.params }, function (m) {
            if (m.error) { c.result = "not run"; c.why.push(m.error); out(); return; }
            var all = m.values.length > 0, names = [];
            c.values = m.values; c.compute_ms = m.compute_ms;
            for (j = 0; j < m.values.length; j++) { if (!(m.values[j].comparable && m.values[j].ncc >= W6_NCC)) { all = false; } names.push(m.values[j].a + " and " + m.values[j].b); }
            if (all) {
                c.result = "warn";
                c.why.push("each check key sounds like the one below it moved up by the distance between the keys (keys " + names.join(", ") + "): the machine may be playing a pitched part, not the kit. Check the machine's setup" + ((L.cfg.receive_setup || []).length ? ": " + L.cfg.receive_setup.join("; ") : ""));
            } else { c.result = "pass"; }
            out();
        }, 30000);
    }
    // W1 (9.2): input level. Plays level_hints.loudest_notes (or the check keys when there are none) in the kit B2 used, which is still selected.
    function w1() {
        var hints = (L.cfg.level_hints && L.cfg.level_hints.loudest_notes && L.cfg.level_hints.loudest_notes.length) ? L.cfg.level_hints.loudest_notes.slice() : null;
        var keys = hints || checkKeys(first.part), i = 0, c = { kit: first.label, notes_from: hints ? "level_hints.loudest_notes" : "the check keys", keys: [], why: [],
                    target_dbfs: [W1_TARGET_LO, W1_TARGET_HI], warn_below_dbfs: W1_WARN_BELOW, clip_dbfs: R.settings.clip_dbfs }, pk = null;
        function one() {
            if (i >= keys.length) { done1(); return; }
            var idx = i, note = keys[i++];
            var pt = R.test ? (R.test.w1 ? R.test.w1[idx % R.test.w1.length] : R.test.probe) : null;
            var dump = R.args.probe_dump ? R.args.probe_dump + "/W1 test note " + p3(note) + ".wav" : null;
            doSlot({ note: note, vel: first.part.capture_velocity, gate: first.part.gate_ms, probe: true, dump: dump, max_ms: R.settings.max_slot_ms, test: pt }, function (res) {
                c.keys.push({ note: note, silent: !!res.silent, peak_dbfs: res.silent ? null : res.gen_peak_dbfs, error: res.error || null });
                if (!res.error && !res.silent && (pk === null || res.gen_peak_dbfs > pk)) { pk = res.gen_peak_dbfs; }
                one();
            });
        }
        function done1() {
            c.peak_dbfs = pk;
            if (pk === null) { c.result = "warn"; c.why.push("none of the level notes was heard, so the input level was not judged"); }
            else if (pk >= R.settings.clip_dbfs) { c.result = "fail"; c.why.push("the input clips (peak " + fx(pk, 1) + " dBFS): turn the audio interface gain down by at least " + fx(pk - W1_TARGET_HI, 0) + " dB"); }
            else if (pk < W1_WARN_BELOW) { c.result = "warn"; c.why.push("the input is very quiet (peak " + fx(pk, 1) + " dBFS): turn the audio interface gain up by about " + fx(W1_TARGET_LO - pk, 0) + " dB or more"); }
            else {
                c.result = "pass";
                if (pk < W1_TARGET_LO) { c.note = "peak " + fx(pk, 1) + " dBFS, under the target of " + W1_TARGET_LO + " to " + W1_TARGET_HI + ": the gain could go up by about " + fx(W1_TARGET_LO - pk, 0) + " dB. This only means something if these are the machine's loudest sounds."; }
                else if (pk > W1_TARGET_HI) { c.note = "peak " + fx(pk, 1) + " dBFS, over the target of " + W1_TARGET_LO + " to " + W1_TARGET_HI + ": little headroom; the gain could come down by about " + fx(pk - W1_TARGET_HI, 0) + " dB"; }
                else { c.note = "peak " + fx(pk, 1) + " dBFS, inside the target of " + W1_TARGET_LO + " to " + W1_TARGET_HI; }
            }
            P.checks.W1 = c; b3();
        }
        one();
    }
    // B3 (9.1): switch between two kits of the run list (the first, and the last one that is another kit), play the check keys in each, compare as in 5.2
    function probeKit(kit, tag, cb) {
        var keys = checkKeys(kit.part), i = 0;
        selectKit(kit);
        waitMs(L.cfg.settle_ms, function () { one(); });
        function one() {
            if (i >= keys.length) { cb(null); return; }
            var idx = i, note = keys[i++];
            doSlot({ note: note, vel: kit.part.capture_velocity, gate: kit.part.gate_ms, probe: true, hold: tag, max_ms: R.settings.max_slot_ms, test: kitTest(R, kit, idx, true) }, function (res) { if (res.error) { cb(res.error); return; } one(); });
        }
    }
    function b3() {
        var A = R.kits[0], B = null, i, c = { why: [], threshold: R.settings.ms_threshold };
        for (i = R.kits.length - 1; i > 0; i--) { if (R.kits[i].file_id != A.file_id) { B = R.kits[i]; break; } }
        if (!B) { c.result = "not run"; c.why.push("the run list holds one kit"); P.checks.B3 = c; finish(); return; }
        c.kits = [A.label, B.label];
        function done3(err) { if (err) { c.result = "fail"; c.why.push(err); } P.checks.B3 = c; toRecorder({ op: "hold_drop", tag: "b3a" }, function () { toRecorder({ op: "hold_drop", tag: "b3b" }, function () { finish(); }); }); }
        probeKit(A, "b3a", function (e1) {
            if (e1) { done3(e1); return; }
            probeKit(B, "b3b", function (e2) {
                if (e2) { done3(e2); return; }
                toRecorder({ op: "compare", a: "b3a", b: "b3b", keys: checkKeys(A.part) }, function (m) {
                    if (m.error) { done3(m.error); return; }
                    c.values = m.values; c.compute_ms = m.compute_ms; c.all_match = allMatch(m.values, R.settings.ms_threshold);
                    if (c.all_match) { c.result = "fail"; c.why.push("the check keys sound the same in " + A.label + " and " + B.label + ": program change or bank select may not be reaching the machine (its receive settings, the bank numbers, or a playing clip)"); }
                    else { c.result = "pass"; }
                    done3(null);
                }, 30000);
            });
        });
    }
    function finish() {
        var k, failed = [], ov = R.args.override || [];
        for (k in P.checks) { if (P.checks[k].result == "fail") { failed.push(k); } }
        P.failed = failed; P.overridden = [];
        for (k = 0; k < failed.length; k++) { if (ov.indexOf(failed[k]) >= 0) { P.overridden.push(failed[k]); } }
        P.ok = (failed.length == P.overridden.length);
        // spec section 9 (Jedi, 2026-11-25): a run started from a job file stops on a W6 warning unless the job carries continue_on_warning: ["W6"].
        // W1 and W2 warnings do not stop a run. Every warning that fired is listed for the report's first lines (5.2 step 6).
        // Build stage 10: a run started from the controls needs a tick for every warning that fired (W1, W2 or W6); a warning without its tick stops the run.
        var cw = R.args.continue_on_warning || [], fromControls = (R.args.started_from == "controls"), ticked = R.args.confirmed_warnings || [];
        P.warnings = warnList(P); P.warnings_that_stop = STOP_ON_WARNING.slice(); P.warning_stop = []; P.warnings_continued = []; P.started_from = fromControls ? "controls" : "job file";
        for (k = 0; k < P.warnings.length; k++) {
            if (fromControls) { if (ticked.indexOf(P.warnings[k].check) >= 0) { P.warnings_continued.push(P.warnings[k].check); } else { P.warning_stop.push(P.warnings[k].check); } continue; }
            if (STOP_ON_WARNING.indexOf(P.warnings[k].check) < 0) { continue; }
            if (cw.indexOf(P.warnings[k].check) >= 0) { P.warnings_continued.push(P.warnings[k].check); } else { P.warning_stop.push(P.warnings[k].check); }
        }
        cb(P);
    }
    b1();
}

var STOP_ON_WARNING = ["W6"];   // design default until P5 and a second machine have confirmed W6's figures (D23)
function warnList(P) {          // the preflight checks that warned, in the order they ran, each with its own words
    var o = [], k;
    if (!P || !P.checks) { return o; }
    for (k in P.checks) { if (P.checks[k] && P.checks[k].result == "warn") { o.push({ check: k, why: (P.checks[k].why || []).join("; ") }); } }
    return o;
}
// ---------- a run (spec 5.2, kit mode) ----------
// Every check key must have been heard in both kits and correlate at or over the threshold for the two kits to count as the same.
function allMatch(values, thr) {
    var j;
    if (!values || !values.length) { return false; }
    for (j = 0; j < values.length; j++) { if (!(values[j].comparable && values[j].ncc >= thr)) { return false; } }
    return true;
}
// Test signal only: which pattern a slot gets. test.by_kit gives a list per kit (by the key's place in the kit); otherwise the patterns cycle slot by slot.
function kitTest(R, kit, idx, probe) {
    if (!R.test) { return null; }
    var bk = R.test.by_kit ? R.test.by_kit[kit.file_id] : null;
    if (bk && bk.length) { return bk[idx % bk.length]; }
    if (probe) { return R.test.probe || null; }
    return R.test.patterns[idx % R.test.patterns.length];
}
function prepare(args) {
    var manual = null;
    if (args.mono !== undefined && typeof args.mono != "boolean") { return { error: "mono must be true or false, not " + JSON.stringify(args.mono) }; }      // build stage 15 (7.4)
    if (args.manual) {        // manual mode: the typed values become a config file in the work folder; a copy goes into the run folder as _starter_config.json
        manual = manualConfig(args.manual);
        if (manual.errors.length) { return { error: "manual mode: " + manual.errors.join("; ") }; }
        manual.text = JSON.stringify(manual.cfg, null, 1);
        args.config = (statusDir || workDir) + "manual_config_" + stamp() + ".json";
        if (!writeText(args.config, manual.text)) { return { error: "manual mode: cannot write " + args.config }; }
        if (!args.run_list || !args.run_list.length) { args.run_list = manual.ids; }
    }
    var L = loadConfig(args.config), i;
    if (L.errors.length) { return { error: "config refused: " + L.errors.join("; ") }; }
    var kits = [], list = args.run_list || [];
    if (!list.length) { return { error: "empty run list" }; }
    for (i = 0; i < list.length; i++) {
        var k = kitFor(L, list[i]);
        if (!k) { return { error: "run list: no program with file_id " + list[i] }; }
        if (k.mode != "kit" && k.mode != "pitched") { return { error: "run list: " + list[i] + " has the mode " + k.mode }; }
        if (kits.length && k.mode != kits[0].mode) { return { error: "run list: " + list[i] + " is a " + (k.mode == "pitched" ? "patch" : "kit") + " and " + kits[0].file_id + " is a " + (kits[0].mode == "pitched" ? "patch" : "kit") + ": kits and patches cannot be captured in one run (not built)" }; }
        if (args.note_limit) { k.keys = k.keys.filter(function (n) { return n >= args.note_limit[0] && n <= args.note_limit[1]; }); }   // a test option: play part of the note range
        kits.push(k);
    }
    var d = L.cfg.capture_defaults, o = args.overrides || {}, S = {};
    function pick(k) { return o[k] !== undefined ? o[k] : d[k]; }
    S.max_slot_ms = pick("max_slot_ms"); S.onset_timeout_ms = o.onset_timeout_ms !== undefined ? o.onset_timeout_ms : (o.max_slot_ms !== undefined ? o.max_slot_ms : d.onset_timeout_ms);
    S.preroll_ms = pick("preroll_ms"); S.fade_ms = pick("fade_ms");
    S.decay_hold_ms = pick("decay_hold_ms"); S.decay_threshold_db_above_noise = pick("decay_threshold_db_above_noise");
    S.tail_threshold_dbfs_config = pick("tail_threshold_dbfs"); S.tail_threshold_dbfs = S.tail_threshold_dbfs_config;
    S.onset_threshold_dbfs = pick("silent_threshold_dbfs");
    S.tail_pad_ms = pick("tail_pad_ms"); S.clip_dbfs = pick("clip_dbfs"); S.late_tolerance_ms = pick("late_onset_tolerance_ms"); S.noise_margin_db = pick("tail_noise_margin_db");
    S.start_margin_db = pick("start_margin_db"); S.long_hold_ms = (pick("long_hold_ms") === undefined) ? null : pick("long_hold_ms");
    S.arm_lead_ms = ARM_LEAD_MS; S.quiet_ms = QUIET_MS; S.earliest_margin_ms = pick("earliest_margin_ms"); S.early_rule = EARLY_RULE;
    S.ms_threshold = MS_THRESHOLD; S.ms_window_ms = MS_WINDOW_MS; S.ms_max_lag_ms = MS_MAX_LAG_MS;
    S.start_rule = (o.start_rule == "onset") ? "onset" : "rise";   // "onset" is the stage 1 rule, kept as a test option
    S.test = args.test ? true : null;
    if (S.decay_hold_ms === undefined || S.decay_threshold_db_above_noise === undefined) { return { error: "decay_hold_ms and decay_threshold_db_above_noise have no default (spec 8.2): give them in the config or the job" }; }
    var first = kits[0].file_id, last = kits[kits.length - 1].file_id, pitched = (kits[0].mode == "pitched");     // build stage 13: a run is all kits or all patches
    var hint = (L.cfg.level_hints && L.cfg.level_hints.program !== undefined) ? kitFor(L, L.cfg.level_hints.program) : null;
    var R = { args: args, L: L, kits: kits, settings: S, destination: String(args.destination).replace(/\/+$/, ""), test: args.test || null,
              run_name: args.run_name || (today() + (pitched ? " patches " : " kits ") + first + "-" + last), pitched: pitched, b2kit: hint || kits[0], b2hint: !!hint, pend: [], ck: [], kitFlags: [], ki: 0, ni: 0, slotCount: 0, nrows: 0, aborted: false, waits: [], gates: [], nidx: [], slots: [], slotsWritten: 0, racks: pitched ? false : args.racks !== false, rack_template: args.rack_template || null };     // a pitched run builds no instrument (6.1)
    R.manual = manual;
    R.report = { driver_version: VERSION, started: stamp(), manual: manual ? manual.typed : null, config: L.path, tones: L.tones_path, model: L.cfg.model, run_name: R.run_name, run_list: list, settings: S,
                 settle_ms: L.cfg.settle_ms, files_only: pitched || args.racks === false, mode: pitched ? "pitched" : "kit", counts: {},
                 missed_switch: { threshold: MS_THRESHOLD, threshold_status: "confirmed after P5 (2026-11-27)", window_ms: MS_WINDOW_MS, max_lag_ms: MS_MAX_LAG_MS,
                                  method: "normalized cross-correlation at the best lag between the same check key of this kit and the kit before it (L + R, the first window_ms of each)", kits: [], flagged: [] } };
    return R;
}
var HEAD = "run,kit,program,note,file,onset_ms,length_ms,peak_dbfs,true_peak_dbtp,flags";
// The capture log is appended to, one row per slot; rows already on disk are never rewritten (stage 2).
function appendText(path, text) {
    var f = new File(path, "write", "TEXT");
    if (!f.isopen) { return false; }
    f.position = f.eof; f.writestring(text); f.close();
    return true;
}
function startLog(R) {
    var p = R.run_folder + "/_capture_log.csv";
    if (fileExists(p)) { return false; }          // a new run folder holds no log; never write over one
    if (fileExists(R.run_folder + "/_slot_positions.csv")) { return false; }
    return writeText(p, HEAD + "\n") && writeText(R.run_folder + "/_slot_positions.csv", SLOT_HEAD + "\n");
}
function addRow(R, kit, note, file, res, flags) {
    var c = R.report.counts, i;
    var row = [csvField(R.run_name), csvField(kit.label), kit.number, note, csvField(file || ""), res ? fx(res.onset_ms, 3) : "", res ? fx(res.length_ms, 3) : "", res ? fx(res.peak_dbfs, 3) : "", "", flags.join(";")].join(",");
    if (!appendText(R.run_folder + "/_capture_log.csv", row + "\n")) { throw new Error("cannot append to _capture_log.csv"); }
    R.nrows++;
    c.rows = (c.rows || 0) + 1; if (file) { c.files = (c.files || 0) + 1; }
    for (i = 0; i < flags.length; i++) { c[flags[i]] = (c[flags[i]] || 0) + 1; }
}
// The audio buffer size the measured gates imply (F23): the largest common size of which every measured gate is a whole multiple.
// A size that divides it would give the same gates, so this is an upper figure, not a proof. Settle waits are left out: a wait
// starts when the script asks for it, inside a buffer, so it is not a whole number of buffers (seen in stage 2: 252.6 ms for 250).
function impliedBuffer(sr, gates) {
    var cands = [4096, 2048, 1024, 512, 256, 128], tol = sr / 1000, i, j, all = [], ok, s, d;
    for (i = 0; i < gates.length; i++) { all.push(gates[i]); }
    if (!all.length || !sr) { return null; }
    for (j = 0; j < cands.length; j++) {
        ok = true;
        for (i = 0; i < all.length && ok; i++) { s = all[i] * sr / 1000; d = Math.abs(s - Math.round(s / cands[j]) * cands[j]); if (d > tol) { ok = false; } }
        if (ok) { return cands[j]; }
    }
    return null;
}
function isoLocal(d) {
    var o = -d.getTimezoneOffset(), a = Math.abs(o);
    return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + "T" + p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds()) + (o < 0 ? "-" : "+") + p2(Math.floor(a / 60)) + ":" + p2(a % 60);
}
// _run.json (spec 7.2). Written when capture starts (state "running") and written again, complete, when the run ends.
// ---------- pitched runs (build stage 13): the section of _run.json and _zone_map.csv (spec 7.2) ----------
var ZMAP_HEAD = "patch,file,root_note,low_note,high_note,velocity,hold_ms,velocity_low,velocity_high,round_robin,loop_start,loop_end,loop_mode";
function pitchedInfo(R) {
    var o = { zone_rule: "each sweep note stands for a zone of keys: itself in the middle, with the extra key below when the spacing is even; the lowest zone reaches down to the bottom of the range and the highest up to the top",
              note_names: "as Live shows them: C3 = 60", ended_before_note_off: 0, patches: [], zone_map: R.report.zone_map || null }, i, j, k, z, sw;
    for (i = 0; i < R.kits.length; i++) {
        k = R.kits[i]; sw = [];
        for (j = 0; j < k.keys.length; j++) { z = zoneOf(k.part, k.keys[j]); sw.push({ note: k.keys[j], name: noteName(k.keys[j]), low: z[0], high: z[1] }); }
        o.patches.push({ patch: k.file_id, label: k.label, note_range: k.part.note_range, note_spacing: k.part.note_spacing, hold_ms: k.part.gate_ms, velocity: k.part.capture_velocity, check_keys: checkKeys(k.part), sweep: sw });
    }
    for (i = 0; i < R.slots.length; i++) { if (R.slots[i].ended_before_note_off) { o.ended_before_note_off++; } }
    return o;
}
// One row per file, by patch and note; the reserved columns are empty. A sweep note with no file (silent) has no row, and its keys are listed as not covered.
function writeZoneMap(R) {
    var rows = [], i, s, k, z, by = {}, idx = {}, have = {}, miss = [], L = [ZMAP_HEAD], p = R.run_folder + "/_zone_map.csv";
    for (i = 0; i < R.kits.length; i++) { by[R.kits[i].file_id] = R.kits[i]; idx[R.kits[i].file_id] = i; }
    for (i = 0; i < R.slots.length; i++) {
        s = R.slots[i]; k = by[s.kit];
        if (!k || s.silent || s.discarded || !s.file) { continue; }
        z = zoneOf(k.part, s.note); have[s.kit + "|" + s.note] = true;
        rows.push({ ki: idx[s.kit], note: s.note, text: [csvField(k.label), csvField(s.file), s.note, z[0], z[1], k.part.capture_velocity, k.part.gate_ms, "", "", "", "", "", ""].join(",") });
    }
    rows.sort(function (a, b) { return (a.ki - b.ki) || (a.note - b.note); });
    for (i = 0; i < rows.length; i++) { L.push(rows[i].text); }
    for (i = 0; i < R.kits.length && i <= R.ki; i++) {
        k = R.kits[i];
        for (s = 0; s < k.keys.length; s++) { if (!have[k.file_id + "|" + k.keys[s]]) { z = zoneOf(k.part, k.keys[s]); miss.push({ patch: k.file_id, note: k.keys[s], low: z[0], high: z[1] }); } }
    }
    R.report.zone_map = { file: null, rows: rows.length, not_covered: miss };
    if (fileExists(p)) { R.report.zone_map.error = "_zone_map.csv exists, not overwritten"; return; }
    if (!writeText(p, L.join("\n") + "\n")) { R.report.zone_map.error = "cannot write _zone_map.csv"; return; }
    R.report.zone_map.file = "_zone_map.csv";
}
function writeRunJson(R, state, err) {
    var rep = R.report, P = rep.preflight || {}, ch = P.checks || {}, b1 = ch.B1 || {}, g = R.gates, sr = rep.sample_rate, i, mn = null, mx = null, kit0 = R.kits[0];
    for (i = 0; i < g.length; i++) { if (mn === null || g[i] < mn) { mn = g[i]; } if (mx === null || g[i] > mx) { mx = g[i]; } }
    var buf = impliedBuffer(sr, g), osinfo = {};
    try { osinfo.max_os = String(max.os); osinfo.os_version = String(max.osversion); } catch (e) { }
    osinfo.node_platform = rep.node_platform || null; osinfo.os_release = rep.os_release || null;
    var dt = (b1.driver_track || {}), rt = (b1.recorder_track || {});
    var J = {
        written_by: "LAS Driver " + VERSION, state: state, stopped: err || null, stopped_at: err ? stopInfo(R) : null,
        date_time: { started: R.startedIso, finished: state == "running" ? null : isoLocal(new Date()), clock: "local time of this computer, with its UTC offset" },
        manual: rep.manual ? { typed: rep.manual, starter_config: rep.starter_config || null, note: "manual mode: no machine config was chosen; the config below was made from the typed values" } : null,
        selections_sent: rep.selections || [],
        setup_sysex: rep.setup_sysex || null,      // build stage 16: what LAS SysEx sent, with its version and track
        pitched: R.pitched ? pitchedInfo(R) : null,
        run: { name: R.run_name, mode: R.pitched ? "pitched" : "kit", manual: !!rep.manual, run_list: rep.run_list, destination: R.destination, run_folder: R.run_folder, files_only: !R.racks, safety_take: rep.safety_take || null },
        versions: { driver: VERSION, recorder: rep.recorder_version || null, live: b1.live_version || null, tested_baseline_live: BASELINE_LIVE,
                    live_note: b1.untested_live_version ? "untested Live version" : "tested baseline", max: String(max.version), node: rep.node_version || null },
        os: osinfo,
        ports: { midi: { track: dt.name || null, to: dt.output_type ? dt.output_type.display_name : null, channel: dt.output_channel ? dt.output_channel.display_name : null },
                 audio: { track: rt.name || null, from: rt.input_type ? rt.input_type.display_name : null, channel: rt.input_channel ? rt.input_channel.display_name : null, monitoring_state: rt.monitoring === undefined ? null : rt.monitoring },
                 notes: "These are the tracks' routings as the Live API gives them. The audio interface's own name cannot be read with the calls named in spec 5.1." },
        sample_rate: sr || null,
        gate: { requested_ms: kit0.part.gate_ms, notes_measured: g.length, measured_ms_min: mn, measured_ms_median: median(g), measured_ms_max: mx,
                audio_buffer_samples_implied: buf, audio_buffer_ms_implied: (buf && sr) ? buf * 1000 / sr : null,
                signal_vector_size_in_recorder: rep.recorder_vector_size || null,
                notes: "Measured on the patcher's clock at each note-on and note-off the Driver sent. In Live the timers fire once per audio buffer (F23); the implied size is the largest of 4096 to 128 samples of which every measured gate is a whole multiple, within 1 ms; a size that divides it would give the same gates. The Recorder's signal vector size is Max's own and is not Live's audio buffer size." },
        settle: { requested_ms: R.L.cfg.settle_ms, waits_measured_ms: R.waits },
        settings: R.settings,
        latency_changes: R.latency_changes || [],
        overrides: { started_from: R.args.started_from || "job file", confirmations: R.args.confirmations || null, development_extra_args: R.args.development_extra_args || null, job_settings: R.args.overrides || {}, preflight_checks_overridden: P.overridden || [], preflight_warnings_continued: P.warnings_continued || [], given_noise_figures: R.args.noise_floor_dbfs !== undefined, note_limit: R.args.note_limit || null, test_signal: !!R.args.test,
                     test_withhold_select: R.args.test_withhold_select || null, test_mute_note: R.args.test_mute_note || null, racks_in_set_detail: R.args.racks_in_set_detail || null, rack_method: R.args.rack_method || null, test_copy_pad_fault: R.args.test_copy_pad_fault || null, development_copies: { w2_dump: R.args.w2_dump || null, probe_dump: R.args.probe_dump || null, check_dump: R.args.check_dump || null } },
        preflight: P,
        counts: rep.counts,
        missed_switch: rep.missed_switch,
        logs: { capture_log: "_capture_log.csv", rows: R.nrows },
        normalize: rep.normalize || null,
        take_check: { slot_positions: "_slot_positions.csv", safety_take: rep.safety_take ? rep.safety_take.replace(/^.*\//, "") : null, sample_rate: sr || null,
                      notes: "One row per note played. The indices count samples from the slot's own sample 0, where the Recorder was armed (arm_lead_ms before the note-on). The take check finds each file in the safety take and works the start out afresh from the take, the start threshold and the latency in settings." },
        report: rep.end_report || null,
        report_file: rep.report_file || null,
        racks: rep.racks || null,
        logs_written: (rep.normalize && !rep.normalize.error && !rep.normalize.skipped ? (R.pitched ? ["_capture_log.csv", "_slot_positions.csv", "_normalize_log.csv"] : ["_capture_log.csv", "_slot_positions.csv", "_normalize_log.csv", "_tone_map.csv"]) : ["_capture_log.csv", "_slot_positions.csv"]).concat(rep.zone_map && rep.zone_map.file ? [rep.zone_map.file] : []).concat(rep.report_file ? [rep.report_file] : []),
        not_built_in_this_stage: ["the rack build in the Set through the API", "preflight W3, W4, W5"],
        rights_notice: R.L.raw.rights_notice || "",
        machine_config_path: R.L.path, tones_path: R.L.tones_path,
        machine_config: R.L.raw
    };
    return writeText(R.run_folder + "/_run.json", JSON.stringify(J, null, 1));
}
// Build stage 13: a held note can die away under its key, so that its slot ends before the note-off (a plucked sound held for 2 s). The next
// note must not start while that key is down: the slot's result is kept until the note-off has been seen. A kit's slot never ends that early.
function slotFinish() {
    var s = slotP, i, on = false;
    if (!s || !s.done) { return; }
    for (i = 0; i < s.midi.length; i++) { if (s.midi[i][2] > 0) { on = true; } }
    if (on && gateOf(s.midi) === null) { s.early = true; return; }      // midiev calls again at the note-off; the slot's watchdog still runs
    slotP = null; s.wd.cancel(); s.done.midi = s.midi; s.done.ended_before_note_off = !!s.early; s.cb(s.done);
}
function gateOf(midi) {   // measured note length from the patcher's clock: [status, pitch, vel, t] for note-on and note-off
    var on = null, i;
    for (i = 0; i < midi.length; i++) { if (midi[i][2] > 0 && on === null) { on = midi[i][3]; } else if (midi[i][2] == 0 && on !== null) { return midi[i][3] - on; } }
    return null;
}
function warnWords(P, which) {
    var i, t = [];
    for (i = 0; i < P.warnings.length; i++) { if (which.indexOf(P.warnings[i].check) >= 0) { t.push(P.warnings[i].check + ": " + P.warnings[i].why + "."); } }
    return t.join(" ");
}
function startRun(args, done, preflightOnly) {
    var R = prepare(args);
    if (R.error) { done({ stopped: true, error: R.error }); return; }
    run = R;
    function st(phase) { status({ id: current.id, role: "driver", fn: current.fn, state: "running", phase: phase, at: stamp(), report: R.report }); }
    st("preflight");
    R.startedIso = isoLocal(new Date());
    bindRecorder(function (h) {
        if (h.error) { end(h.error); return; }
        R.report.recorder_version = h.version; R.report.recorder_vector_size = h.vector_size; R.recorder_sample_rate = h.sample_rate; R.report.names_token = TOKEN;
        preflight(R, function (P) {
            if (preflightOnly) { end(null); return; }
            if (!P.ok) { end("preflight failed: " + P.failed.join(", ")); return; }
            if (P.warning_stop.length) { end("preflight warning " + P.warning_stop.join(", ") + ": the run was not started. " + warnWords(P, P.warning_stop) + (P.started_from == "controls" ? " To go on anyway, run Preflight again and tick the box of each warning" : " To go on anyway, set continue_on_warning: " + JSON.stringify(P.warning_stop) + " in the job")); return; }
            var labels = [], i; for (i = 0; i < R.kits.length; i++) { labels.push(R.kits[i].label); }
            fsJob({ op: "mkrun", destination: R.destination, model: R.L.cfg.model, run: R.run_name, kits: labels, no_racks: R.pitched }, function (r) {
                if (r.error) { end("folders: " + r.error); return; }
                if (r.refused) { R.report.offered_name = r.offered_name; end("the run folder exists; nothing was written. A free name is: " + r.offered_name); return; }
                R.run_folder = r.run_folder; R.report.run_folder = r.run_folder; R.report.folders_created = r.created.length;
                if (R.manual) {       // manual mode: the starter config, in the run folder (a new folder, so nothing is overwritten)
                    if (!writeText(R.run_folder + "/_starter_config.json", R.manual.text)) { end("cannot write _starter_config.json"); return; }
                    R.report.starter_config = "_starter_config.json"; R.L.path = R.run_folder + "/_starter_config.json";
                }
                R.report.node_version = r.node || null; R.report.node_platform = r.platform || null; R.report.os_release = r.os_release || null;
                if (!startLog(R)) { end("cannot start _capture_log.csv"); return; }
                R.take = R.run_folder + "/Safety take/" + safeName(R.run_name) + " safety take.wav";
                toRecorder({ op: "take_start", path: R.take }, function (m) {
                    if (m.error) { end(m.error); return; }
                    R.report.safety_take = R.take; R.takeOn = true;
                    if (!writeRunJson(R, "running", null)) { end("cannot write _run.json"); return; }
                    st("capture");
                    waitMs(1000, function () { nextKit(); });
                });
            });
        });
    });
    // One kit (5.2 step 2). The check keys are captured first and held in the Recorder's memory. From the second kit on they are compared
    // with the same keys of the kit before (step 2.2): if all match, the selection is sent once more and the check keys are captured again;
    // if they still match, the kit is flagged possible_missed_switch. The captures that are kept become the kit's files for those keys.
    function nextKit() {
        if (R.aborted) { end(R.stop_reason || "stopped"); return; }
        if (R.ki >= R.kits.length) { waitMs(1000, function () { end(null); }); return; }
        var kit = R.kits[R.ki], all = checkKeys(kit.part), ck = [], i;
        for (i = 0; i < all.length; i++) { if (kit.keys.indexOf(all[i]) >= 0 && !isSilentCfg(kit.part, all[i])) { ck.push(all[i]); } }
        R.ni = 0; R.ck = ck; R.pend = []; R.kitFlags = []; R.report.current_kit = kit.label; R.started_ki = R.ki; st("capture");
        var rec = { kit: kit.file_id, compared_with: R.ki > 0 ? R.kits[R.ki - 1].file_id : null, check_keys: ck, attempts: [], resent: false, flagged: false, selections_withheld_by_test: 0 };
        R.report.missed_switch.kits.push(rec);
        function sendSelect(n) {
            var wh = (R.args.test_withhold_select || {})[kit.file_id] || 0;   // a test: leave out the first n selections of this kit, as if the machine had missed them
            if (n <= wh) { rec.selections_withheld_by_test++; outlet(1, "chan", kit.part.channel - 1); } else { selectKit(kit); }
        }
        function attempt(n) {
            sendSelect(n);
            waitMs(R.L.cfg.settle_ms, function (ms) { R.waits.push(ms); R.pend = []; capCheck(0); });
            function capCheck(j) {
                if (R.aborted) { end(R.stop_reason || "stopped"); return; }
                if (j >= ck.length) { decide(); return; }
                var dump = R.args.check_dump ? R.args.check_dump + "/" + kit.file_id + " kit " + (R.ki + 1) + " attempt " + n + " #" + p3(ck[j]) + ".wav" : null;   // development copy
                slotOnce(kit, ck[j], { hold: "cur", dump: dump }, function (e) { R.pend.push(e); capCheck(j + 1); });
            }
            function decide() {
                if (R.ki == 0 || !ck.length) { commit(); return; }
                toRecorder({ op: "compare", a: "prev", b: "cur", keys: ck }, function (m) {
                    if (m.error) { end(m.error); return; }
                    var same = allMatch(m.values, R.settings.ms_threshold), q;
                    rec.attempts.push({ attempt: n, values: m.values, all_match: same, compute_ms: m.compute_ms });
                    if (same && n == 1) {
                        rec.resent = true;
                        for (q = 0; q < R.pend.length; q++) { R.pend[q].sd.discarded = true; R.pend[q].sd.discarded_file = R.pend[q].sd.file; R.pend[q].sd.file = ""; }
                        toRecorder({ op: "hold_drop", tag: "cur" }, function () { attempt(2); });
                        return;
                    }
                    if (same) { rec.flagged = true; R.kitFlags = ["possible_missed_switch"]; R.report.missed_switch.flagged.push(kit.file_id); }
                    commit();
                }, 30000);
            }
        }
        function commit() {
            var j, q = 0;
            flushSlots(R);     // the check keys' slots, now that it is decided which captures are kept
            for (j = 0; j < kit.keys.length; j++) { if (isSilentCfg(kit.part, kit.keys[j])) { addRow(R, kit, kit.keys[j], "", null, ["skipped_config_silent"].concat(R.kitFlags)); } }
            function one() {
                if (R.aborted) { end(R.stop_reason || "stopped"); return; }
                if (q >= R.pend.length) { R.pend = []; toRecorder({ op: "hold_move", from: "cur", to: "prev" }, function () { R.ni = 0; nextKey(); }); return; }
                var e = R.pend[q++];
                if (e.res.silent) { rowFor(e); one(); return; }
                toRecorder({ op: "commit", tag: "cur", note: e.note, file: e.path }, function (m) {
                    if (m.error) { end(m.error); return; }
                    e.res.peak_dbfs = m.peak_dbfs; e.res.clipped = m.clipped;
                    rowFor(e); one();
                }, 20000);
            }
            one();
        }
        attempt(1);
    }
    function nextKey() {
        var kit = R.kits[R.ki], note;
        while (true) {
            if (R.aborted) { end(R.stop_reason || "stopped"); return; }
            if (R.ni >= kit.keys.length) { R.ki++; nextKit(); return; }
            note = kit.keys[R.ni];
            if (!isSilentCfg(kit.part, note) && R.ck.indexOf(note) < 0) { break; }   // config-silent keys and check keys are already done
            R.ni++;
        }
        slotOnce(kit, note, {}, function (e) { rowFor(e); flushSlots(R); R.ni++; nextKey(); });
    }
    // One key: play it, record it, retry once when nothing was heard (5.2 step 2.3.4). opt.hold keeps the capture in the Recorder's memory, unwritten.
    function slotOnce(kit, note, opt, cb) {
        var name = fileName(R.L, kit, note), path = R.run_folder + "/Raw/" + kit.label + "/" + name;
        var test = kitTest(R, kit, R.test && R.test.by_kit && R.test.by_kit[kit.file_id] ? kit.keys.indexOf(note) : R.slotCount + R.pend.length, false);
        var muted = ((R.args.test_mute_note || {})[kit.file_id] || []).indexOf(note) >= 0;   // a test: play key 0 in place of this key, so that nothing sounds
        function go(retried) {
            var latUsed = latNow(R);
            doSlot({ early_rule: true, latency_ms: latUsed, note: note, send_note: muted ? 0 : note, vel: kit.part.capture_velocity, gate: kit.part.gate_ms, file: opt.hold ? "" : path, hold: opt.hold || null, dump: opt.dump || null, max_ms: R.settings.max_slot_ms, test: test }, function (res) {
                if (res.error) { end(res.error); return; }
                var g = gateOf(res.midi || []); if (g !== null) { R.gates.push(g); }
                if (res.early_onset && !res.silent) {
                    if (!R.latency_changes) { R.latency_changes = []; }
                    R.latency_changes.push({ kit: kit.file_id, kit_label: kit.label, note: note, retry: retried ? 1 : 0, onset_ms: res.onset_ms, from_ms: latUsed, to_ms: res.onset_ms, before_limit_ms: res.before_limit_ms });
                    R.latency_now = res.onset_ms;
                }
                res.latency_after_ms = latNow(R);
                var sd = { kit: kit.file_id, kit_label: kit.label, note: note, file: res.silent ? "" : name, retried: retried, silent: !!res.silent, reason: res.reason, gate_ms: g, noteon_index: res.noteon_index, onset_index: res.onset_index,
                           rise_index: res.rise_index === undefined ? null : res.rise_index, rise_why: res.rise_why || null, limit_index: res.limit_index === undefined ? null : res.limit_index,
                           start_index: res.start_index === undefined ? null : res.start_index, end_index: res.end_index, frames: res.frames === undefined ? null : res.frames, lead_in_ms: res.lead_in_ms === undefined ? null : res.lead_in_ms,
                           held: !!opt.hold, discarded: false, early_onset: !!res.early_onset, latency_ms: latUsed, dump: res.dump || null, dump_error: res.dump_error || null, ended_before_note_off: !!res.ended_before_note_off };
                R.slots.push(sd);
                if (res.silent && !retried) { go(true); return; }
                cb({ kit: kit, note: note, name: name, path: path, res: res, retried: retried, sd: sd });
            });
        }
        go(false);
    }
    function rowFor(e) {
        var res = e.res, flags = [];
        R.slotCount++;
        if (res.silent) { flags.push("silent"); }
        if (e.retried) { flags.push("retried"); }
        if (res.cut_tail) { flags.push("cut_tail"); }
        if (res.clipped) { flags.push("clipped"); }
        if (res.early_onset && !res.silent) { flags.push("early_onset"); }
        var lt = (res.latency_after_ms !== null && res.latency_after_ms !== undefined) ? res.latency_after_ms : R.settings.latency_ms;
        if (!res.silent && lt !== null && lt !== undefined && res.onset_ms > lt + R.settings.late_tolerance_ms) { flags.push("late_onset"); }
        addRow(R, e.kit, e.note, res.silent ? "" : e.name, res.silent ? { onset_ms: null, length_ms: null, peak_dbfs: null } : res, flags.concat(R.kitFlags));
    }
    function end(err) {
        function fin() {
            run = null;
            var w = R.waits, g = R.gates, i, we = 0, ge = 0;
            for (i = 0; i < w.length; i++) { if (w[i] !== null) { we = Math.max(we, Math.abs(w[i] - R.L.cfg.settle_ms)); } }
            for (i = 0; i < g.length; i++) { ge = Math.max(ge, Math.abs(g[i] - R.kits[0].part.gate_ms)); }
            R.report.timing = { settle_waits: w.length, settle_worst_error_ms: we, gates_measured: g.length, gate_worst_error_ms: ge, gate_median_ms: median(g), clock: "cpuclock read in the patcher at each event" };
            R.report.finished = stamp();
            if (err) { R.report.stopped = err; }
            function close() {
                function wr() {
                    if (R.run_folder) { R.report.run_json_written = writeRunJson(R, err ? "stopped" : "finished", err); }
                    R.report.slot_detail = R.slots;   // development detail; since stage 5 the take check reads _slot_positions.csv in the run folder
                    done(R.report);
                }
                if (!R.run_folder) { wr(); return; }
                // 5.2 steps 5 and 6: the rack files and the end-of-run report
                st("report and racks");
                finishRun({ started_from: R.args.started_from || null, pitched: R.pitched, run_folder: R.run_folder, L: R.L, racks: R.racks, rack_template: R.rack_template, trim: R.args.trim, stopped: err || null, stopped_at: err ? stopInfo(R) : null, preflight_warnings: warnList(R.report.preflight), latency_changes: R.latency_changes || [], setup_sysex: R.report.setup_sysex || null, racks_in_set: R.racks && R.args.racks_in_set === true, racks_in_set_detail: R.args.racks_in_set_detail || null, rack_method: R.args.rack_method || null, test_copy_pad_fault: R.args.test_copy_pad_fault || null,
                            progress: function (t) { R.report.finishing = t; st("report and racks"); } }, function (m) {
                    R.report.end_report = m.report || null; R.report.racks = m.racks || null; R.report.report_file = m.report_file || null;
                    if (m.error || m.report_file_error) { R.report.end_report_error = m.error || m.report_file_error; }
                    wr();
                });
            }
            if (R.pitched && R.run_folder) { writeZoneMap(R); }        // build stage 13: before normalizing, so a stopped run has it too
            // 5.2 step 4: normalize, unless the run stopped early or the job says normalize: false
            if (!err && R.run_folder && R.args.normalize !== false) {
                st("normalizing");
                normalizeRun({ run_folder: R.run_folder, L: R.L, pitched: R.pitched, mono: R.args.mono === true, noise_floor_dbfs: R.settings.noise_floor_dbfs, opts: (typeof R.args.normalize == "object") ? R.args.normalize : {},
                               progress: function (t) { R.report.normalizing = t; st("normalizing"); } }, function (m) {
                    R.report.normalize = m; if (m.error) { err = "normalizing: " + m.error; R.report.stopped = err; }
                    close();
                });
            } else { if (!err && R.run_folder) { R.report.normalize = { skipped: "the job says normalize: false" }; } close(); }
        }
        if (R.takeOn) { R.takeOn = false; toRecorder({ op: "take_stop", path: R.take }, function (m) { R.report.safety_take_bytes = m.bytes; fin(); }); } else { fin(); }
    }
}

// ---------- normalizing, _normalize_log.csv, _tone_map.csv, true_peak_dbtp in the capture log (spec 7.2, 7.3; build stage 4) ----------
// Works from the run folder: the files are those _capture_log.csv lists. The file helper measures each Raw file and writes its Normalized file;
// Raw files are only read. N: { run_folder, L (loaded config), noise_floor_dbfs, opts (job's "normalize" object), progress(text) }
var MONO_PANNED_DB = 1;      // build stage 15 (Jedi, 2026-11-25): design default, from 16 MC-505 files on one rig (centred 0.45 dB apart, placed 3.4 dB or more)
var NLOG_HEAD = "file,sample_rate,channels,bits,frames,original_peak,gain_db,normalized_peak,target,target_type,flags";
var TMAP_HEAD = "kit,note,group,tone_name,file";
function normalizeRun(N, cb) {
    var o = N.opts || {}, k, P = {}, t0 = nowMs();
    for (k in NORM) { P[k] = (o[k] !== undefined) ? o[k] : NORM[k]; }
    if (P.target_type != "dBTP" && P.target_type != "dBFS") { cb({ error: "normalize: target_type must be dBTP or dBFS" }); return; }
    if (P.method != "ideal" && P.method != "fir") { cb({ error: "normalize: method must be ideal or fir" }); return; }
    if (!(P.target <= 0)) { cb({ error: "normalize: the target must be 0 or lower" }); return; }
    var logPath = N.run_folder + "/_capture_log.csv", txt = readText(logPath);
    if (txt === null) { cb({ error: "no _capture_log.csv in " + N.run_folder }); return; }
    var rows = csvParse(txt), i, kits = [], byKit = {}, r;
    if (!rows.length || rows[0].join(",") != HEAD) { cb({ error: "_capture_log.csv does not have the columns this version writes" }); return; }
    if (fileExists(N.run_folder + "/_normalize_log.csv")) { cb({ error: "_normalize_log.csv exists: this run is already normalized; nothing was written" }); return; }
    if (!N.pitched && fileExists(N.run_folder + "/_tone_map.csv")) { cb({ error: "_tone_map.csv exists; nothing was written" }); return; }
    for (i = 1; i < rows.length; i++) {
        r = rows[i];
        if (r.length != 10) { cb({ error: "_capture_log.csv: row " + (i + 1) + " does not have 10 fields; nothing was written" }); return; }
        if (!r[4]) { continue; }
        if (!byKit[r[1]]) { byKit[r[1]] = []; kits.push(r[1]); }
        byKit[r[1]].push(r[4]);
    }
    var res = {}, out = { method: P.method, target: P.target, target_type: P.target_type, noise_floor_dbfs: N.noise_floor_dbfs, high_gain_over_dbfs: P.high_gain_over_dbfs, kits: [], files: 0, errors: [], high_gain: 0 }, ki = 0;
    if (N.mono === true) { out.mono = { on: true, how: "each Normalized file is (L+R)/2 of its Raw file, which stays stereo", levels: "the gain, true_peak_dbtp in _capture_log.csv and the report's levels are measured on the mono file before its gain", panned_over_db: MONO_PANNED_DB, panned_rule: "flag panned: R against L more than this many dB apart once their shapes are matched, or one channel silent", panned: [] }; }
    else { out.mono = { on: false }; }
    // build stage 13 (Jedi, 2026-11-25): a patch gets one gain for all its notes, the one that takes its loudest note to the target, so the balance across the keys is kept
    if (N.pitched) { out.gain_rule = "one gain per patch: the gain that takes the patch's loudest file to the target is applied to every file of the patch"; }
    if (P.method == "fir") { out.taps_per_phase = 2 * P.half; out.kaiser_beta = P.beta; out.oversampling = 4; }
    else { out.method_note = "true peak by ideal band-limited interpolation at 4x (zero-padding in the frequency domain, zeros outside the file)"; }
    function nextKit() {
        if (ki >= kits.length) { writeLogs(); return; }
        var kit = kits[ki++];
        if (N.progress) { N.progress("normalizing " + kit + " (" + ki + " of " + kits.length + ")"); }
        fsJob({ op: "normalize", one_gain: !!N.pitched, raw_dir: N.run_folder + "/Raw/" + kit, out_dir: N.run_folder + "/Normalized/" + kit, files: byKit[kit], target: P.target, target_type: P.target_type,
                method: P.method, half: P.half, beta: P.beta, noise_floor_dbfs: (typeof N.noise_floor_dbfs == "number") ? N.noise_floor_dbfs : null, high_gain_over_dbfs: P.high_gain_over_dbfs, mono: N.mono === true, panned_over_db: MONO_PANNED_DB }, function (m) {
            if (m.error) { cb({ error: "normalize " + kit + ": " + m.error, partial: out }); return; }
            var j, gmin = null, gmax = null, n = 0, hg = 0, tpmax = null;
            for (j = 0; j < m.rows.length; j++) {
                var w = m.rows[j];
                if (w.error) { out.errors.push(kit + "/" + w.file + ": " + w.error); continue; }
                res[kit + "|" + w.file] = w; n++;
                if (gmin === null || w.gain_db < gmin) { gmin = w.gain_db; } if (gmax === null || w.gain_db > gmax) { gmax = w.gain_db; }
                if (tpmax === null || w.true_peak_dbtp > tpmax) { tpmax = w.true_peak_dbtp; }
                if (w.flags.indexOf("high_gain") >= 0) { hg++; }
                if (w.flags.indexOf("panned") >= 0 && out.mono.panned) { out.mono.panned.push({ kit: kit, file: w.file, lr_level_diff_db: w.lr_level_diff_db }); }
            }
            out.kits.push({ kit: kit, files: n, gain_db_min: gmin, gain_db_max: gmax, loudest_true_peak_dbtp: tpmax, high_gain: hg, helper_ms: m.total_ms, one_gain_db: (m.one_gain_db === undefined ? null : m.one_gain_db) });
            out.files += n; out.high_gain += hg; out.helper_version = m.fs_version || null;
            nextKit();
        }, 4800);     // up to 20 minutes for one kit
    }
    function writeLogs() {
        var nl = [NLOG_HEAD], cl = [HEAD], tm = [TMAP_HEAD], labels = {}, id, kk, j, w, t, key;
        for (id in N.L.ids) { kk = kitFor(N.L, id); labels[kk.label] = kk; }
        for (i = 1; i < rows.length; i++) {
            r = rows[i].slice(); if (r.length < 10) { continue; }
            w = r[4] ? res[r[1] + "|" + r[4]] : null;
            if (w) {
                r[8] = fx(w.true_peak_dbtp, 3);
                nl.push([csvField(w.file), w.sample_rate, w.channels, w.bits, w.frames, fx(w.original_peak, 3), fx(w.gain_db, 3), fx(w.normalized_peak, 3), P.target, P.target_type, w.flags.join(";")].join(","));
            }
            if (r[4]) {
                kk = labels[r[1]]; t = kk ? N.L.tones[kk.bank.name + "|" + kk.number + "|" + parseInt(r[3], 10)] : null;
                tm.push([csvField(r[1]), r[3], csvField(t ? t.group : ""), csvField(t ? t.name : ""), csvField(r[4])].join(","));
            }
            for (j = 0; j < r.length; j++) { r[j] = csvField(r[j]); }
            cl.push(r.join(","));
        }
        if (!writeText(N.run_folder + "/_normalize_log.csv", nl.join("\n") + "\n")) { cb({ error: "cannot write _normalize_log.csv", partial: out }); return; }
        if (!N.pitched && !writeText(N.run_folder + "/_tone_map.csv", tm.join("\n") + "\n")) { cb({ error: "cannot write _tone_map.csv", partial: out }); return; }
        out.normalize_log_rows = nl.length - 1; out.tone_map_rows = N.pitched ? null : tm.length - 1;
        // the capture log with its true_peak_dbtp column filled is written beside the old one, then put in its place by a rename
        if (!writeText(logPath + ".new", cl.join("\n") + "\n")) { cb({ error: "cannot write the capture log", partial: out }); return; }
        fsJob({ op: "replace_log", from: logPath + ".new", to: logPath }, function (m) {
            if (m.error) { cb({ error: "capture log: " + m.error, partial: out }); return; }
            out.capture_log_true_peak_filled = out.files; out.total_ms = nowMs() - t0;
            cb(out);
        });
    }
    nextKit();
}

// ---------- the end of a run (build stage 5): slot positions, the end-of-run report with the trim proposal, the rack files ----------
// _slot_positions.csv (13.1 item 27): one row per note played, appended like the capture log, so the take check works from the run folder alone.
// The indices count samples from the slot's own sample 0, where the Recorder was armed (ARM_LEAD_MS before the note-on); the take check finds
// each file in the safety take itself. status: file (written), silent (nothing heard), discarded (a check-key capture replaced after a re-send).
var SLOT_HEAD = "kit,note,file,status,retry,gate_ms,noteon_index,onset_index,limit_index,rise_index,rise_why,start_index,end_index,frames";
function ix(v) { return (v === null || v === undefined) ? "" : String(v); }
function flushSlots(R) {
    var t = "", s;
    while (R.slotsWritten < R.slots.length) {
        s = R.slots[R.slotsWritten++];
        t += [csvField(s.kit_label), s.note, csvField(s.file || ""), s.discarded ? "discarded" : (s.silent ? "silent" : "file"), s.retried ? 1 : 0, fx(s.gate_ms, 3), ix(s.noteon_index), ix(s.onset_index),
              ix(s.limit_index), ix(s.rise_index), s.rise_why || "", ix(s.start_index), ix(s.end_index), ix(s.frames)].join(",") + "\n";
    }
    if (t.length && !appendText(R.run_folder + "/_slot_positions.csv", t)) { throw new Error("cannot append to _slot_positions.csv"); }
}
// The report (5.2 step 6, 7.3). All figures come from the run's own logs, so a run folder that is already captured and normalized can be finished later.
// Trim proposal: the median kit is the middle one by loudest Raw true peak (the lower middle of an even count); the trim lifts its loudest pad to
// TRIM.target_dbtp. A kit whose loudest pad is more than hot_db above the median kit's, or more than quiet_db below it, is an outlier and is offered
// a trim of its own. Design defaults, no measurement. Kits that hold a slot flagged with one of RERUN_FLAGS go on the re-run list (D12).
var TRIM = { target_dbtp: -6, hot_db: 5, quiet_db: 12, simpler_min_db: -36, simpler_max_db: 36 };
var RERUN_FLAGS = ["silent", "cut_tail", "clipped", "possible_missed_switch", "early_onset"];
var STOP_BY_USER = "stopped by the user";
var CHAIN_VOL_MIN_DB = -70, CHAIN_VOL_MAX_DB = 6;
function r1(v) { return Math.round(v * 10) / 10; }
function r3(v) { return Math.round(v * 1000) / 1000; }
function sdb(v, n) { return (v === null || v === undefined) ? "-" : ((v > 0 ? "+" : "") + Number(v).toFixed(n === undefined ? 1 : n)); }
function padR(s, n) { s = String(s); while (s.length < n) { s += " "; } return s; }
function padL(s, n) { s = String(s); while (s.length < n) { s = " " + s; } return s; }
// Where a run stopped (Jedi, 2026-11-24): the kits that were finished, the kit in progress and the kits not reached, in run-list order.
function stopInfo(R) {
    var o = { run_list: [], finished: [], in_progress: null, not_reached: [] }, i, id;
    for (i = 0; i < R.kits.length; i++) {
        id = R.kits[i].file_id; o.run_list.push(id);
        if (i < R.ki) { o.finished.push(id); }
        else if (i == R.ki && R.started_ki === R.ki) { o.in_progress = { file_id: id, kit: R.kits[i].label, rows_when_complete: R.kits[i].keys.length }; }
        else { o.not_reached.push(id); }
    }
    return o;
}
// Release 1.0.0 (13.1 item 38; Jedi, 2026-11-27; T121b): the climb of the note-to-sound delay through a kit run, from _capture_log.csv.
// Each kit's figure is the 10th percentile of onset_ms over its files: the kit's quickest sounds, since a kit of slow sounds still has a few quick ones.
// A kit counts when it has CLIMB_MIN_SOUNDS files or more (design default, no measurement). The rise is the largest (a later kit's figure - the first kit's).
var CLIMB_LIMIT_MS = 10, CLIMB_MIN_SOUNDS = 8;
function p10(a) { var b = a.slice().sort(function (x, y) { return x - y; }), m = b.length - 1, j = Math.floor(m / 10), d = m - j * 10; return m == 0 ? b[0] : (b[j] * (10 - d) + b[j + 1] * d) / 10; }
function delayClimb(kits) {
    var C = { limit_ms: CLIMB_LIMIT_MS, min_sounds: CLIMB_MIN_SOUNDS, figure: "each kit's 10th-percentile onset_ms over its files", kits: [], first: null, rise_ms: null, at: null, warns: false }, i, K, v;
    for (i = 0; i < kits.length; i++) {
        K = kits[i]; if (K.on.length < CLIMB_MIN_SOUNDS) { continue; }
        v = r3(p10(K.on)); C.kits.push({ kit: K.file_id, sounds: K.on.length, p10_ms: v });
        if (!C.first) { C.first = { kit: K.file_id, ms: v }; continue; }
        if (C.rise_ms === null || r3(v - C.first.ms) > C.rise_ms) { C.rise_ms = r3(v - C.first.ms); C.at = { kit: K.file_id, ms: v }; }
    }
    C.warns = C.rise_ms !== null && C.rise_ms >= CLIMB_LIMIT_MS;
    return C;
}
function computeReport(F) {
    var txt = readText(F.run_folder + "/_capture_log.csv"), i, j, r, k, f;
    if (txt === null) { return { error: "no _capture_log.csv in " + F.run_folder }; }
    var rows = csvParse(txt);
    if (!rows.length || rows[0].join(",") != HEAD) { return { error: "_capture_log.csv does not have the columns this version writes" }; }
    var ntxt = readText(F.run_folder + "/_normalize_log.csv"), nrows = (ntxt === null) ? null : csvParse(ntxt), nby = {};
    if (nrows) { for (i = 1; i < nrows.length; i++) { if (nrows[i].length == 11) { nby[nrows[i][0]] = nrows[i]; } } }
    var ids = {}, id, kk; for (id in F.L.ids) { kk = kitFor(F.L, id); ids[kk.label] = id; }
    var kits = [], by = {}, K, tot = { kits: 0, rows: 0, files: 0, flags: {}, high_gain: 0, mono_files: 0, panned: 0 }, allTp = true, runName = null;
    for (i = 1; i < rows.length; i++) {
        r = rows[i]; if (r.length != 10) { continue; }
        if (runName === null) { runName = r[0]; }
        K = by[r[1]];
        if (!K) { K = by[r[1]] = { kit: r[1], file_id: ids[r[1]] || r[1].split(" ")[0], rows: 0, files: 0, flags: {}, notes: {}, high_gain: 0, lv: [], on: [] }; kits.push(K); }
        K.rows++; tot.rows++;
        var fl = r[9] ? r[9].split(";") : [];
        for (j = 0; j < fl.length; j++) {
            K.flags[fl[j]] = (K.flags[fl[j]] || 0) + 1; tot.flags[fl[j]] = (tot.flags[fl[j]] || 0) + 1;
            if (fl[j] != "skipped_config_silent" && fl[j] != "possible_missed_switch") { if (!K.notes[fl[j]]) { K.notes[fl[j]] = []; } K.notes[fl[j]].push(parseInt(r[3], 10)); }
        }
        if (r[4]) {
            K.files++; tot.files++;
            if (r[5] !== "" && !isNaN(parseFloat(r[5]))) { K.on.push(parseFloat(r[5])); }      // release 1.0.0: for the climb warning
            if (r[8] === "") { allTp = false; }
            K.lv.push({ note: parseInt(r[3], 10), file: r[4], tp: r[8] === "" ? null : parseFloat(r[8]), sp: parseFloat(r[7]) });
            if (nby[r[4]] && nby[r[4]][10].indexOf("high_gain") >= 0) { K.high_gain++; tot.high_gain++; }
            if (nby[r[4]] && nby[r[4]][2] == "1") { tot.mono_files++; if (nby[r[4]][10].indexOf("panned") >= 0) { tot.panned++; } }      // build stage 15, the mono option
        }
    }
    tot.kits = kits.length;
    var rep = { written_by: "LAS Driver " + VERSION, at: isoLocal(new Date()), run_name: runName, stopped: F.stopped || null, preflight_warnings: F.preflight_warnings || [], setup_sysex: F.setup_sysex || null, normalized: !!nrows, totals: tot, kits: [], rerun: null, trim: null,
                level_basis: allTp ? "Raw true peak, dBTP (true_peak_dbtp in _capture_log.csv)" : "Raw sample peak, dBFS (peak_dbfs in _capture_log.csv): the run is not normalized, so no true peak is on record",
                rerun_flags: RERUN_FLAGS, flags_counted_only: ["late_onset", "retried"] };
    var rerun = [], lev = [];
    for (i = 0; i < kits.length; i++) {
        K = kits[i];
        var o = { kit: K.kit, file_id: K.file_id, rows: K.rows, files: K.files, flags: K.flags, flagged_keys: K.notes, high_gain: K.high_gain, rerun: false, rerun_why: [], level: null };
        for (j = 0; j < RERUN_FLAGS.length; j++) { if (K.flags[RERUN_FLAGS[j]]) { o.rerun = true; o.rerun_why.push(RERUN_FLAGS[j]); } }
        if (o.rerun) { rerun.push(K.file_id); }
        if (K.lv.length) {
            var v = [], hi = null, lo = null, x;
            for (j = 0; j < K.lv.length; j++) { x = allTp ? K.lv[j].tp : K.lv[j].sp; v.push(x); if (hi === null || x > hi.db) { hi = { db: x, note: K.lv[j].note, file: K.lv[j].file }; } if (lo === null || x < lo.db) { lo = { db: x, note: K.lv[j].note, file: K.lv[j].file }; } }
            o.level = { loudest: hi, quietest: lo, median_db: r3(median(v)), spread_db: r3(hi.db - lo.db) };
            lev.push(o);
        }
        rep.kits.push(o);
    }
    // build stage 18 (13.1 item 35): the delay changes of the run, and the files that started at the earliest-arrival limit (from _slot_positions.csv)
    rep.latency_changes = F.latency_changes || []; rep.at_limit = [];
    var stxt = readText(F.run_folder + "/_slot_positions.csv"), srows = (stxt === null) ? [] : csvParse(stxt), si, sr2, alk = {}, alo;
    if (srows.length && srows[0].join(",") == SLOT_HEAD) {
        for (si = 1; si < srows.length; si++) {
            sr2 = srows[si]; if (sr2.length != 14 || sr2[3] != "file" || sr2[10] != "earliest_limit") { continue; }
            alo = alk[sr2[0]]; if (!alo) { alo = alk[sr2[0]] = { kit: sr2[0], file_id: ids[sr2[0]] || sr2[0].split(" ")[0], notes: [] }; rep.at_limit.push(alo); }
            alo.notes.push(parseInt(sr2[1], 10));
        }
    }
    rep.delay_climb = F.pitched ? null : delayClimb(kits);      // release 1.0.0 (13.1 item 38): kit runs only
    rep.rerun = { kits: rerun, run_list: rerun, note: "kits that hold at least one slot flagged " + RERUN_FLAGS.join(", ") + "; late_onset and retried are counted and do not list a kit" };
    if (F.stopped) {
        // a stopped run also lists the kit that was in progress and the kits not reached (Jedi, 2026-11-24)
        var SA = F.stopped_at || null, why = {}, lst = [], seen = {};
        for (i = 0; i < rerun.length; i++) { why[rerun[i]] = "flagged"; }
        rep.rerun.stopped = { reason: F.stopped, in_progress: null, not_reached: [], known: !!SA };
        if (SA) {
            if (SA.in_progress) {
                K = by[SA.in_progress.kit];
                rep.rerun.stopped.in_progress = { file_id: SA.in_progress.file_id, rows: K ? K.rows : 0, files: K ? K.files : 0, rows_when_complete: SA.in_progress.rows_when_complete };
                why[SA.in_progress.file_id] = "in progress";
            }
            for (i = 0; i < SA.not_reached.length; i++) { why[SA.not_reached[i]] = "not reached"; rep.rerun.stopped.not_reached.push(SA.not_reached[i]); }
            for (i = 0; i < SA.run_list.length; i++) { if (why[SA.run_list[i]] && !seen[SA.run_list[i]]) { lst.push(SA.run_list[i]); seen[SA.run_list[i]] = true; } }
            for (i = 0; i < rerun.length; i++) { if (!seen[rerun[i]]) { lst.push(rerun[i]); seen[rerun[i]] = true; } }
            rep.rerun.kits = lst; rep.rerun.run_list = lst; rep.rerun.why = why;
            for (i = 0; i < rep.kits.length; i++) { if (why[rep.kits[i].file_id] == "in progress") { rep.kits[i].rerun = true; rep.kits[i].rerun_why.push("in progress when the run stopped"); } }
            rep.rerun.note += "; a stopped run also lists the kit that was in progress and the kits not reached";
        } else { rep.rerun.note += "; this run stopped and its record does not say where, so unfinished and unreached kits are not listed"; }
    }
    if (lev.length && allTp) {
        var srt = lev.slice().sort(function (a, b) { return a.level.loudest.db - b.level.loudest.db; }), med = srt[Math.floor((srt.length - 1) / 2)], M = med.level.loudest.db, uni = r1(TRIM.target_dbtp - M);
        var T = { rule: "lift the loudest pad of the median kit to " + TRIM.target_dbtp + " dBTP; the median kit is the middle one by loudest Raw true peak (the lower middle of an even count)",
                  target_dbtp: TRIM.target_dbtp, hot_over_db: TRIM.hot_db, quiet_under_db: TRIM.quiet_db, figures_status: "design defaults, no measurement",
                  median_kit: med.file_id, median_kit_loudest_dbtp: M, uniform_trim_db: uni, outliers: [], kits: [], proposed: {}, uniform: {} };
        for (i = 0; i < lev.length; i++) {
            var L0 = lev[i].level.loudest.db, d = r3(L0 - M), out = d > TRIM.hot_db ? "hot" : (d < -TRIM.quiet_db ? "quiet" : null), own = r1(TRIM.target_dbtp - L0);
            var e = { kit: lev[i].file_id, loudest_dbtp: L0, vs_median_kit_db: d, outlier: out, with_uniform_trim_dbtp: r3(L0 + uni), own_trim_db: own, proposed_trim_db: out ? own : uni,
                      moved_against_the_other_kits_db: out ? r1(own - uni) : 0 };
            lev[i].level.vs_median_kit_db = d; lev[i].level.outlier = out;
            T.kits.push(e); T.proposed[e.kit] = e.proposed_trim_db; T.uniform[e.kit] = uni;
            if (out) { T.outliers.push({ kit: e.kit, kind: out, loudest_dbtp: L0, vs_median_kit_db: d, with_uniform_trim_dbtp: e.with_uniform_trim_dbtp, own_trim_db: own }); }
        }
        rep.trim = T;
    }
    return { report: rep, rows: rows, nby: nby, ids: ids };
}
// Which trim each kit gets (7.3): the job key "trim" is "proposed" (default), "uniform", a number for all kits, or a table {file_id: dB, "default": dB}.
function chooseTrim(rep, want) {
    var T = rep.trim, C = { choice: null, by_kit: {}, notes: [] }, i, kid, v;
    if (!T) { return { error: "no trim: the run has no true peaks on record (not normalized)" }; }
    if (want === undefined || want === null || want === "proposed") { C.choice = "proposed"; for (kid in T.proposed) { C.by_kit[kid] = T.proposed[kid]; } }
    else if (want === "uniform") { C.choice = "uniform"; for (kid in T.uniform) { C.by_kit[kid] = T.uniform[kid]; } }
    else if (typeof want == "number") { C.choice = "one figure from the job"; for (kid in T.proposed) { C.by_kit[kid] = want; } }
    else if (typeof want == "object") {
        C.choice = "per-kit table from the job";
        for (kid in T.proposed) { v = (want[kid] !== undefined) ? want[kid] : want["default"]; if (typeof v != "number") { return { error: "trim: the job's table has no figure for " + kid + " and no default" }; } C.by_kit[kid] = v; }
    } else { return { error: "trim: must be \"proposed\", \"uniform\", a number or a table" }; }
    for (kid in C.by_kit) {
        v = C.by_kit[kid];
        if (v < TRIM.simpler_min_db || v > TRIM.simpler_max_db) { C.notes.push(kid + ": trim " + v + " dB is outside Simpler's Volume range and was capped"); C.by_kit[kid] = Math.max(TRIM.simpler_min_db, Math.min(TRIM.simpler_max_db, v)); }
    }
    return C;
}
function renderReport(F, rep, racks) {
    var L = [], i, j, k, o, tot = rep.totals, T = F.pitched ? null : rep.trim, fl, s, NK = F.pitched ? "patch" : "kit", NKS = F.pitched ? "patches" : "kits";     // build stage 13: a pitched run has patches and no trim
    function ln(t) { L.push(t === undefined ? "" : t); }
    ln("LAS end-of-run report"); ln("Run:    " + rep.run_name); ln("Folder: " + F.run_folder); ln("Written by " + rep.written_by + " at " + rep.at); ln();
    ln("RESULT");
    var PW = rep.preflight_warnings || [], pwt = PW.length ? ", with " + PW.length + " preflight warning" + (PW.length == 1 ? "" : "s") : "";
    ln("  " + (rep.stopped ? "Run STOPPED" + pwt + ": " + rep.stopped + ". So far: " : "Run complete" + pwt + ": ") + tot.kits + " " + (tot.kits == 1 ? NK : NKS) + ", " + tot.files + " files.");
    for (i = 0; i < PW.length; i++) { ln("  Preflight warning " + PW[i].check + ": " + PW[i].why + "."); }
    var DC = rep.delay_climb;      // release 1.0.0 (13.1 item 38); the words approved by Jedi on 2026-11-27
    if (DC && DC.warns) { ln("  WARNING: the note-to-sound delay rose by " + fx(DC.rise_ms, 1) + " ms during this run (" + fx(DC.first.ms, 1) + " ms at " + DC.first.kit + ", " + fx(DC.at.ms, 1) + " ms at " + DC.at.kit + "). This usually means Live's audio input and output are set to two different audio devices. Set both to the same device in Live's Settings, under Audio, and capture again. Some files from this run may start early, in faint sound."); }
    if (rep.setup_sysex && rep.setup_sysex.sent) {    // build stage 16; the words approved by Jedi at 22:03
        var SXr = rep.setup_sysex, sxn = 0, sxq; for (sxq = 0; sxq < SXr.messages.length; sxq++) { sxn += String(SXr.messages[sxq].bytes).split(" ").length; }
        ln("  Setup SysEx: " + SXr.sent + " message" + (SXr.sent == 1 ? "" : "s") + " (" + sxn + " bytes) sent by LAS SysEx " + String(SXr.helper_version).split("-")[0] + " before B2's test notes.");
    }
    if (tot.mono_files) { ln("  Normalized files are mono, (L+R)/2 (job key mono); the Raw files stay stereo. " + tot.panned + " of " + tot.mono_files + " flagged panned: left and right were more than " + MONO_PANNED_DB + " dB apart."); }
    if (rep.rerun.kits.length) { ln("  " + rep.rerun.kits.length + " " + (rep.rerun.kits.length == 1 ? NK + " needs" : NKS + " need") + " a re-run: " + rep.rerun.kits.join(" ")); ln("  Re-run list, ready for a job's run_list: " + JSON.stringify(rep.rerun.run_list)); }
    else if (rep.stopped && !(rep.rerun.stopped && rep.rerun.stopped.known)) { ln("  No kit is flagged. The record does not say where the run stopped: compare the kits above with your run list."); }
    else { ln("  No " + NK + " needs a re-run."); }
    if (rep.rerun.stopped && rep.rerun.stopped.known) {
        var SP = rep.rerun.stopped, wy = rep.rerun.why || {};
        for (i = 0; i < rep.rerun.kits.length; i++) {
            k = rep.rerun.kits[i];
            if (wy[k] == "in progress") { s = "in progress when the run stopped: " + SP.in_progress.rows + " of " + SP.in_progress.rows_when_complete + " keys on record"; }
            else if (wy[k] == "not reached") { s = "not reached"; }
            else { s = "finished, with flagged slots (see FLAGS BY KIT)"; }
            ln("    " + padR(k, 6) + s);
        }
    }
    var LC = rep.latency_changes || [], AL = rep.at_limit || [], aln = 0, alt = [];     // build stage 18; the words approved by Jedi on 2026-11-26
    for (i = 0; i < LC.length; i++) { ln("  Delay change: at " + LC[i].kit + " key " + LC[i].note + " the sound arrived " + fx(LC[i].before_limit_ms, 1) + " ms before the earliest moment preflight allowed. The limit was lowered from that key on."); }
    for (i = 0; i < AL.length; i++) { aln += AL[i].notes.length; alt.push(AL[i].file_id + (AL[i].notes.length == 1 ? " key " : " keys ") + AL[i].notes.join(" ")); }
    if (aln) { ln("  Started at the earliest-arrival limit: " + aln + (aln == 1 ? " file (" : " files (") + alt.join("; ") + "). " + (aln == 1 ? "Its lead-in" : "Their lead-ins") + " may be cut short. Counted only."); }
    for (k in F.L.ids) { if (F.L.ids[k].program.number === null) { ln("  " + k + ": no program list was typed, so nothing was selected on the machine. This is whatever it had selected when the run started."); } }     // build stage 13 (Jedi, 2026-11-25)
    if (T) {
        s = "  Suggested trim: " + sdb(T.uniform_trim_db) + " dB (lifts the loudest pad of the median kit, " + T.median_kit + ", to " + T.target_dbtp + " dBTP).";
        ln(s);
        for (i = 0; i < T.outliers.length; i++) { o = T.outliers[i]; ln("  Outlier: " + o.kit + " is " + o.kind + " (" + sdb(o.vs_median_kit_db, 1) + " dB against the median kit); its own trim would be " + sdb(o.own_trim_db) + " dB."); }
        if (!T.outliers.length) { ln("  No outlier kits."); }
    } else if (F.pitched) { ln("  No trim: a pitched run builds no instrument. Each patch has one gain for all its notes (_normalize_log.csv)."); }
    else { ln("  No trim is suggested: " + (rep.normalized ? "no files" : "the run is not normalized") + "."); }
    if (racks && racks.written) { ln("  Racks: " + racks.written + " .adg file" + (racks.written == 1 ? "" : "s") + " written to Racks/ (trim choice: " + racks.trim_choice + ")." + (racks.errors && racks.errors.length ? " " + racks.errors.length + " NOT written, see RACKS." : "")); }
    else if (racks && racks.error) { ln("  Racks: NOT written: " + racks.error); }
    else if (racks && racks.errors && racks.errors.length) { ln("  Racks: NOT written: " + racks.errors.length + " rack file" + (racks.errors.length == 1 ? "" : "s") + " refused, see RACKS."); }
    else { ln("  Racks: none (" + ((racks && racks.skipped) || "files only") + ")."); }
    var IS = racks && racks.in_set, ks;
    if (IS && IS.kits.length) {
        ks = IS.kits.length + IS.not_built.length;
        if (!IS.incomplete.length && !IS.not_built.length) { ln("  Racks in the Set: " + IS.complete + " of " + ks + " kits built and read back, on tracks " + IS.kits[0].track_number + " to " + IS.kits[IS.kits.length - 1].track_number + " (" + fx(IS.ms / 60000, 1) + " min). They are in the Set and not saved."); }
        else { ln("  Racks in the Set: NOT complete for: " + IS.incomplete.concat(IS.not_built).join(" ") + ". Built and read back: " + IS.complete + " of " + ks + " kits. See RACKS IN THE SET. The .adg files are not affected."); }
    } else if (IS) { ln("  Racks in the Set: none (" + IS.skipped + ")."); }
    if (IS && IS.fallback) { ln("  Racks in the Set: copy_pad failed at " + IS.fallback.from_kit + " key " + IS.fallback.key + "; the rest of that kit and the remaining kits were built per pad."); }
    ln(); ln("COUNTS");
    ln("  " + NKS + " " + tot.kits + "   log rows " + tot.rows + "   files " + tot.files + "   high_gain files " + tot.high_gain);
    fl = []; for (k in tot.flags) { fl.push(k + " " + tot.flags[k]); } ln("  flags: " + (fl.length ? fl.join(", ") : "none"));
    ln(); ln("FLAGS BY " + NK.toUpperCase());
    for (i = 0; i < rep.kits.length; i++) {
        o = rep.kits[i]; fl = [];
        for (k in o.flags) { if (k == "skipped_config_silent") { continue; } fl.push(k + " " + o.flags[k] + (o.flagged_keys[k] ? " (keys " + o.flagged_keys[k].join(" ") + ")" : (k == "possible_missed_switch" ? " (every row of the kit)" : ""))); }
        ln("  " + padR(o.kit, 28) + (fl.length ? fl.join("; ") : "none") + (o.rerun ? "   -> RE-RUN" : ""));
    }
    ln("  A " + NK + " is listed for a re-run when a slot is flagged " + rep.rerun_flags.join(", ") + ". late_onset and retried are counted only: the audio is kept.");
    ln(); ln("LEVELS BY " + NK.toUpperCase() + " (" + rep.level_basis + ")");
    ln("  " + padR(NK, 28) + padL("files", 6) + padL("loudest", 10) + padL("key", 5) + padL("median", 10) + padL("quietest", 10) + padL("key", 5) + padL("spread", 9) + padL("vs median kit", 15) + "  outlier");
    for (i = 0; i < rep.kits.length; i++) {
        o = rep.kits[i]; if (!o.level) { ln("  " + padR(o.kit, 28) + padL(0, 6) + "   no files"); continue; }
        ln("  " + padR(o.kit, 28) + padL(o.files, 6) + padL(o.level.loudest.db.toFixed(3), 10) + padL(o.level.loudest.note, 5) + padL(o.level.median_db.toFixed(3), 10) + padL(o.level.quietest.db.toFixed(3), 10) + padL(o.level.quietest.note, 5) +
           padL(o.level.spread_db.toFixed(3), 9) + padL(o.level.vs_median_kit_db === undefined ? "-" : sdb(o.level.vs_median_kit_db, 3), 15) + "  " + (o.level.outlier || "-"));
    }
    if (T) {
        ln(); ln("TRIM (a uniform gain on every pad's Simpler Volume; chain volumes already restore each kit's own balance)");
        ln("  Rule: " + T.rule + ".");
        ln("  Outlier: loudest pad more than " + T.hot_over_db + " dB above the median kit's (hot) or more than " + T.quiet_under_db + " dB below it (quiet). " + T.figures_status + ".");
        ln("  " + padR("kit", 8) + padL("loudest", 10) + padL("with " + sdb(T.uniform_trim_db) + " dB", 16) + padL("own trim", 10) + padL("proposed", 10) + padL("moved vs others", 17));
        for (i = 0; i < T.kits.length; i++) { o = T.kits[i]; ln("  " + padR(o.kit, 8) + padL(o.loudest_dbtp.toFixed(3), 10) + padL(sdb(o.with_uniform_trim_dbtp, 3), 16) + padL(sdb(o.own_trim_db), 10) + padL(sdb(o.proposed_trim_db), 10) + padL(o.outlier ? sdb(o.moved_against_the_other_kits_db) : "0", 17)); }
        ln("  Levels are for a pad played at full velocity. Above 0 dBTP a pad would clip.");
        ln("  Choices, job key \"trim\": \"proposed\" (the table's proposed column; the default), \"uniform\" (" + sdb(T.uniform_trim_db) + " dB for all kits), a number, or a table per kit. 0 is the exact-level rack.");
    }
    ln(); ln("RACKS");
    if (racks && racks.files) {
        for (i = 0; i < racks.files.length; i++) { o = racks.files[i]; ln("  " + padR(o.file, 44) + padL(o.pads, 4) + " pads   trim " + sdb(o.trim_db) + " dB" + (o.capped ? "   " + o.capped + " chain volume(s) capped" : "") + (o.choke && o.choke.groups ? "   choke groups: " + o.choke.groups + " group" + (o.choke.groups == 1 ? "" : "s") + " on " + o.choke.pads + " pad" + (o.choke.pads == 1 ? "" : "s") : "")); }
        for (i = 0; i < racks.errors.length; i++) { ln("  NOT written: " + racks.errors[i]); }
        for (i = 0; i < (racks.notes || []).length; i++) { ln("  note: " + racks.notes[i]); }
        ln("  Template: " + racks.template); ln("  Samples are referenced relative to Racks/ and by absolute path, so the run folder can be moved.");
    } else { ln("  " + ((racks && (racks.error || racks.skipped)) || "none: files only")); }
    if (IS) {
        ln(); ln("RACKS IN THE SET");
        if (IS.skipped) { ln("  none: " + IS.skipped); }
        for (i = 0; i < IS.kits.length; i++) {
            o = IS.kits[i];
            ln("  " + padR(o.kit, 5) + (o.complete ? "built and read back" : "NOT COMPLETE") + "   track " + o.track_number + " \"" + o.track_name + "\"   " + o.pads_right + " of " + o.pads_expected + " pads right on " + IS.values_judged_per_pad + " values each   " + fx(o.ms / 1000, 0) + " s");
            if (o.method) { ln("        method: " + o.method); }
            for (j = 0; j < o.problems.length && j < 3; j++) { ln("        " + o.problems[j]); }
            if (o.problem_count > 3) { ln("        and " + (o.problem_count - 3) + " more, in _run.json"); }
        }
        for (i = 0; i < IS.not_built.length; i++) { ln("  " + padR(IS.not_built[i], 5) + "not built: " + IS.stopped_all); }
        if (IS.kits.length) { ln("  A kit that is not complete keeps its track, renamed INCOMPLETE; build it again with the one-kit rack build. The racks in the Set are not saved by the product."); }
    }
    ln();
    return L.join("\n");
}
// F: { run_folder, L (loaded config), racks (bool), rack_template, trim (job key), stopped }. cb({report, racks, report_file} or {error}).
function finishRun(F, cb) {
    var c = computeReport(F); if (c.error) { cb({ error: c.error }); return; }
    var rep = c.report, racks = null;
    function write() {
        rep.at = isoLocal(new Date());     // the moment the report is written, which is after the builds in the Set
        var p = F.run_folder + "/_run_report.txt", res = { report: rep, racks: racks };
        if (fileExists(p)) { res.report_file_error = "_run_report.txt exists, not overwritten"; }
        else if (!writeText(p, renderReport(F, rep, racks))) { res.report_file_error = "cannot write _run_report.txt"; }
        else { res.report_file = "_run_report.txt"; }
        cb(res);
    }
    if (F.pitched) { racks = { skipped: "a pitched run builds no instrument" }; write(); return; }
    if (!F.racks) { racks = { skipped: byControls(F) ? "files only (you chose 'files only' on the Driver)" : "files only (the job says racks: false)" }; write(); return; }
    if (F.stopped) { racks = { skipped: "the run stopped early" }; write(); return; }
    if (!rep.normalized || !rep.trim) { racks = { skipped: "the run is not normalized" }; write(); return; }
    if (!F.rack_template) { racks = { error: "no rack template named (rack_template)" }; write(); return; }
    var ch = chooseTrim(rep, F.trim); if (ch.error) { racks = { error: ch.error }; write(); return; }
    var tmt = readText(F.run_folder + "/_tone_map.csv"), tone = {}, i, r, t = tmt === null ? [] : csvParse(tmt);
    for (i = 1; i < t.length; i++) { if (t[i].length == 5) { tone[t[i][4]] = t[i][3]; } }
    var jobs = [], byKit = {}, J, model = F.L.cfg.model;
    for (i = 1; i < c.rows.length; i++) {
        r = c.rows[i]; if (r.length != 10 || !r[4]) { continue; }
        var n = c.nby[r[4]]; if (!n) { racks = { error: "no row in _normalize_log.csv for " + r[4] }; write(); return; }
        J = byKit[r[1]];
        if (!J) { var kid = c.ids[r[1]] || r[1].split(" ")[0]; J = byKit[r[1]] = { kit: r[1], file_id: kid, file: safeName(model + " " + r[1]) + ".adg", trim_db: ch.by_kit[kid], pads: [], capped: 0 }; jobs.push(J); }
        var vol = -parseFloat(n[6]);        // chain volume = -(normalize gain): restores the kit's balance (7.3)
        if (vol > CHAIN_VOL_MAX_DB) { vol = CHAIN_VOL_MAX_DB; J.capped++; } else if (vol < CHAIN_VOL_MIN_DB) { vol = CHAIN_VOL_MIN_DB; J.capped++; }
        J.pads.push({ note: parseInt(r[3], 10), name: tone[r[4]] || noToneName(r[3]), part_name: r[4].replace(/\.wav$/i, ""), frames: parseInt(n[4], 10), chain_db: vol, choke: chokeOf(F.L, J.file_id, parseInt(r[3], 10)),
                      rel: "../Normalized/" + r[1] + "/" + r[4], path: F.run_folder + "/Normalized/" + r[1] + "/" + r[4] });
    }
    // 5.3, the build in the Set for every kit of the run (stage 6): after the .adg files, before the report, which lists its result
    function inSet() {
        var IS = racks.in_set = { requested: !!F.racks_in_set, kits: [], complete: 0, incomplete: [], not_built: [], values_judged_per_pad: RACK_VALUES_PER_PAD }, k = 0, t0 = nowMs(), padsN = 0, lv, a;
        var meth = (F.rack_method == "per_pad") ? "per_pad" : "copy_pad";      // spec 5.3: copy_pad is the method; "per_pad" is the job option and the fallback
        IS.method = meth; IS.method_chosen_by = (F.rack_method == "per_pad" || F.rack_method == "copy_pad") ? "the job (rack_method)" : "default";
        if (F.test_note_limit || F.test_readback_fault || F.test_copy_pad_fault) { IS.test_options = { note_limit: F.test_note_limit || null, test_readback_fault: F.test_readback_fault || null, test_copy_pad_fault: F.test_copy_pad_fault || null }; }
        if (!F.racks_in_set) { IS.skipped = byControls(F) ? "you chose '.adg racks only' on the Driver: racks are the .adg files only" : "the job does not say racks_in_set: true: racks are the .adg files only"; write(); return; }
        lv = liveVersion(); a = lv.split("."); IS.live_version = lv;
        if (!(parseInt(a[0], 10) > 12 || (parseInt(a[0], 10) == 12 && parseInt(a[1], 10) >= 4))) { IS.skipped = "Live " + lv + " is below 12.4: racks are the .adg files only"; write(); return; }
        function one() {
            var j, ps = [], i;
            if (k >= jobs.length || IS.stopped_all) {
                for (; k < jobs.length; k++) { IS.not_built.push(jobs[k].file_id); }
                IS.ms = nowMs() - t0; IS.pads = padsN; IS.seconds_per_pad = padsN ? Math.round(IS.ms / padsN) / 1000 : null; write(); return;
            }
            j = jobs[k++];
            if (F.progress) { F.progress("building racks in the Set: kit " + k + " of " + jobs.length + " (" + j.file_id + "). Files, logs and .adg racks are already on disk. The report follows."); }
            for (i = 0; i < j.pads.length; i++) { if (F.test_note_limit && (j.pads[i].note < F.test_note_limit[0] || j.pads[i].note > F.test_note_limit[1])) { continue; } ps.push({ note: j.pads[i].note, name: j.pads[i].name, file: j.pads[i].path, chain_db: j.pads[i].chain_db, frames: j.pads[i].frames, choke: j.pads[i].choke }); }
            buildRackInSet({ run_folder: F.run_folder, kit: j.file_id, label: j.kit, pads: ps, trim: j.trim_db, vol_vel: RACK_API.vol_vel, capped: j.capped, model: model, track_name: j.file.replace(/\.adg$/, ""), test_fault_note: (F.test_readback_fault && F.test_readback_fault.kit == j.file_id) ? F.test_readback_fault.note : null, method: meth, test_copy_fault_note: (F.test_copy_pad_fault && F.test_copy_pad_fault.kit == j.file_id) ? F.test_copy_pad_fault.note : null,
                             log_path: statusDir ? statusDir + "api_log_rack_build_" + stamp() + "_" + j.file_id + ".txt" : null }, function (B) {
                padsN += B.pads.length;
                IS.kits.push({ kit: j.file_id, track_number: B.track_number || null, track_name: B.track_name || null, pads_expected: ps.length, pads_built: B.pads.length, pads_right: B.pads_right, complete: B.complete,
                               stopped: B.stopped || null, problems: B.problems.slice(0, 10), problem_count: B.problems.length, trim_db: j.trim_db, capped: j.capped, step1: B.step1 || null, scroll: B.scroll || null, ms: B.ms, method: B.method, copy_pad_failed: B.copy_pad_failed || null, chain_order_ascending: (B.chain_order_ascending === undefined ? null : B.chain_order_ascending) });
                if (B.copy_pad_failed && meth == "copy_pad") { meth = "per_pad"; IS.fallback = { from_kit: j.file_id, key: B.copy_pad_failed.key, why: B.copy_pad_failed.why, note: "copy_pad failed: the rest of that kit and the remaining kits are built per pad" }; }
                if (B.complete) { IS.complete++; } else { IS.incomplete.push(j.file_id); }
                if (B.all_notes_stop) { IS.stopped_all = B.stopped; }
                if (F.racks_in_set_detail) { writeText(String(F.racks_in_set_detail).replace(/\/+$/, "") + "/build " + j.file_id + ".json", JSON.stringify(B, null, 1)); }   // development: every value read back, for check_rack_build.py
                later(500, one);
            });
        }
        one();
    }
    racks = { template: F.rack_template, trim_choice: ch.choice, trim_by_kit: ch.by_kit, notes: ch.notes, files: [], errors: [], written: 0, choke_groups_in_config: F.L.choke_groups || 0,
              chain_volume: "-(gain_db) from _normalize_log.csv, capped to " + CHAIN_VOL_MIN_DB + " to +" + CHAIN_VOL_MAX_DB + " dB", simpler_volume: "the trim" };
    var q = 0;
    function next() {
        if (q >= jobs.length) { inSet(); return; }
        var j = jobs[q++];
        if (F.progress) { F.progress("rack " + j.file_id + " (" + q + " of " + jobs.length + ")"); }
        fsJob({ op: "write_rack", template: F.rack_template, out: F.run_folder + "/Racks/" + j.file, trim_db: j.trim_db, pads: j.pads }, function (m) {
            if (m.error) { racks.errors.push(j.file + ": " + m.error); }
            else { racks.written++; racks.files.push({ kit: j.file_id, file: j.file, pads: m.rack.pads, trim_db: j.trim_db, capped: j.capped, bytes: m.rack.bytes, pad_scroll_field: m.rack.pad_scroll_field, choke: chokeSummary(j.pads) }); racks.template_report = m.rack.template; }
            next();
        }, 240);
    }
    next();
}

// ---------- commands (the development hook today; a control surface later) ----------
var C = {};
C.info = function (args, done) {
    var o = { version: VERSION, names_token: TOKEN, max_version: String(max.version), live_version: liveVersion(), track: trackInfo(null) };
    bindRecorder(function (h) { o.recorder = h; fsJob({ op: "check", destination: statusDir.replace(/\/$/, ""), model: "x", run: "x" }, function (r) { o.folder_helper = r; done(o); }); });
};
C.sysex_check = function (args, done) {     // development (build stage 16): binds LAS SysEx and reads its track; nothing is sent to any port
    var L = args.config ? loadConfig(args.config) : null, tr = trackInfo(null);
    if (L && L.errors.length) { done({ refused: true, errors: L.errors }); return; }
    bindHelpers(function (hs) { done({ driver_track: tr, helpers: hs, b1: sysexB1(L ? L.setup_sysex : [], hs, tr, false), messages: L ? L.setup_sysex.map(hexOf) : [] }); });
};
C.load_config = function (args, done) {
    var L = loadConfig(args.config);
    done(L.errors.length ? { refused: true, errors: L.errors } : { refused: false, summary: configSummary(L) });
};
C.routing = function (args, done) {   // sets the two tracks' routing through the Live API; the Set is saved first (asked in chat)
    var o = { driver: trackInfo({ output_type: args.output_type, output_channel: args.output_channel }) };
    bindRecorder(function (h) { if (h.error) { done({ error: h.error }); return; } routing2(); });
    function routing2() { toRecorder({ op: "track", api_log: apiLogPath ? apiLogPath.replace("driver", "recorder") : null, set: { input_type: args.input_type, input_channel: args.input_channel } }, function (m) {
        later(500, function () { o.recorder = m.track || m; o.driver_after = trackInfo(null); done(o); });
    }); }
};
C.folders = function (args, done) { fsJob({ op: args.op || "mkrun", destination: args.destination, model: args.model, run: args.run, kits: args.kits || [] }, done); };
C.template_check = function (args, done) {   // build stage 10, for the controls: the template check on its own (5.3 export step 2)
    fsJob({ op: "template_check", template: args.rack_template }, function (t) { done({ path: args.rack_template, valid: !t.error, error: t.error || null, template: t.template || null }); });
};
C.manual_check = function (args, done) {   // build stage 12: the typed values of manual mode checked on their own; nothing is sent and nothing is written
    var M = manualConfig(args.manual);
    done(M.errors.length ? { refused: true, errors: M.errors } : { refused: false, kits: M.ids, sends_program_change: M.sends_program_change, typed: M.typed, config: M.cfg, mode: M.mode, sweep: M.sweep, check_keys: M.check_keys });
};
C.preflight = function (args, done) { startRun(args, done, true); };
C.start_run = function (args, done) { startRun(args, done, false); };
C.normalize_run = function (args, done) {   // normalize a run folder that is already captured (a re-run entry; also how stage 4 tested a copy of a stage 3 run)
    var rj = readText(args.run_folder + "/_run.json"), J = null;
    try { J = JSON.parse(rj); } catch (e) { done({ error: "no readable _run.json in " + args.run_folder }); return; }
    if (args.mono !== undefined && typeof args.mono != "boolean") { done({ error: "mono must be true or false, not " + JSON.stringify(args.mono) }); return; }      // build stage 15 (7.4)
    var L = loadConfig(args.config || J.machine_config_path);
    if (L.errors.length) { done({ error: "config refused: " + L.errors.join("; ") }); return; }
    normalizeRun({ run_folder: String(args.run_folder).replace(/\/+$/, ""), L: L, mono: args.mono === true, pitched: !!(J.run && J.run.mode == "pitched"), noise_floor_dbfs: (J.settings || {}).noise_floor_dbfs, opts: args.normalize || {},
                   progress: function (t) { status({ id: current.id, role: "driver", fn: current.fn, state: "running", phase: t, at: stamp() }); } }, done);
};
C.finish_run = function (args, done) {   // the report and the rack files for a run folder that is already captured and normalized
    var rf = String(args.run_folder).replace(/\/+$/, ""), J = null;
    try { J = JSON.parse(readText(rf + "/_run.json")); } catch (e) { done({ error: "no readable _run.json in " + rf }); return; }
    if (fileExists(rf + "/_run_report.txt")) { done({ error: "_run_report.txt exists: this run has its report; nothing was written" }); return; }
    var L = loadConfig(args.config || J.machine_config_path);
    if (L.errors.length) { done({ error: "config refused: " + L.errors.join("; ") }); return; }
    finishRun({ run_folder: rf, L: L, pitched: !!(J.run && J.run.mode == "pitched"), racks: args.racks !== false, rack_template: args.rack_template || null, trim: args.trim, stopped: J.stopped || null, stopped_at: J.stopped_at || null, preflight_warnings: warnList(J.preflight), latency_changes: J.latency_changes || [], setup_sysex: J.setup_sysex || null, test_note_limit: args.note_limit || null, test_readback_fault: args.test_readback_fault || null, rack_method: args.rack_method || null, test_copy_pad_fault: args.test_copy_pad_fault || null, racks_in_set: args.racks !== false && args.racks_in_set === true, racks_in_set_detail: args.racks_in_set_detail || null,
                progress: function (t) { status({ id: current.id, role: "driver", fn: current.fn, state: "running", phase: t, at: stamp() }); } }, function (m) {
        if (m.error) { done(m); return; }
        J.report = m.report; J.report_file = m.report_file || null; J.racks = m.racks; J.report_added = "by LAS Driver " + VERSION + " (finish_run) at " + isoLocal(new Date());
        if (J.run) { J.run.files_only = !(m.racks && m.racks.written); }
        if (!writeText(rf + "/_run.json.new", JSON.stringify(J, null, 1))) { m.run_json = "cannot write"; done(m); return; }
        fsJob({ op: "replace_log", from: rf + "/_run.json.new", to: rf + "/_run.json" }, function (x) { m.run_json = x.error || "replaced by a rename"; done(m); });
    });
};
// Reads a Drum Rack back through the Live API (5.3 step 5, 6.3 criterion 7): reads only, nothing is set. args: { track: 1-based track number, out: result file }.
// Every read has a log line on disk before it (5.1, F29). A pad counts as loaded only when Sample.file_path is not empty and equals the expected
// path (F28); that comparison is made outside, against the run's logs.
C.rack_read = function (args, done) {
    var lp = statusDir + "api_log_rack_read_" + stamp() + ".txt", tp = "live_set tracks " + (args.track - 1), t0 = nowMs();
    if (fileExists(args.out)) { done({ error: "the result file exists, not overwritten" }); return; }
    function lg(sx) { if (lp) { appendText(lp, stamp() + " " + sx + "\n"); } }
    function mk(path) { lg("about to: open " + path); return new LiveAPI(path); }
    function get(api, k) { lg("about to: get " + k + " on " + api.unquotedpath); var v = api.get(k); return (v && v.length == 1) ? v[0] : v; }
    function cnt(api, k) { lg("about to: count " + k + " on " + api.unquotedpath); return api.getcount(k); }
    writeText(lp, stamp() + " rack_read, track " + args.track + "\n");
    var song = mk("live_set"), nt = cnt(song, "tracks");
    if (!(args.track >= 1 && args.track <= nt)) { done({ error: "no track " + args.track + " (the Set has " + nt + ")" }); return; }
    var tr = mk(tp), R = { track: args.track, track_name: String(get(tr, "name")), at: stamp(), pads: [] };
    R.devices = cnt(tr, "devices"); if (R.devices < 1) { done({ error: "no device on track " + args.track }); return; }
    var rp = tp + " devices 0", rack = mk(rp);
    R.rack_name = String(get(rack, "name")); R.rack_class = String(get(rack, "class_name"));
    if (R.rack_class != "DrumGroupDevice") { done({ error: "the first device on track " + args.track + " is not a Drum Rack (" + R.rack_class + ")" }); return; }
    R.chains = cnt(rack, "chains"); R.scroll = get(mk(rp + " view"), "drum_pads_scroll_position");
    var i = 0, volIdx = -1;
    function one() {
        var n = 0;
        while (i < R.chains && n < 4) {
            var cp = rp + " chains " + i, ch = mk(cp), o = { in_note: get(ch, "in_note"), out_note: get(ch, "out_note"), name: String(get(ch, "name")), devices: cnt(ch, "devices") };
            o.chain_volume_db = get(mk(cp + " mixer_device volume"), "display_value");
            if (o.devices > 0) {
                var sp = cp + " devices 0", sd = mk(sp), smp = mk(sp + " sample"), j, np, pm;
                o.device_class = String(get(sd, "class_name"));
                if (o.device_class == "OriginalSimpler") {
                    o.playback_mode = get(sd, "playback_mode"); o.sample_id = String(smp.id);
                    if (o.sample_id != "0") { o.file_path = String(get(smp, "file_path")); o.length = get(smp, "length"); o.end_marker = get(smp, "end_marker"); }
                    if (volIdx >= 0) { pm = mk(sp + " parameters " + volIdx); if (String(get(pm, "name")) != "Volume") { volIdx = -1; } }
                    if (volIdx < 0) { np = cnt(sd, "parameters"); for (j = 0; j < np; j++) { pm = mk(sp + " parameters " + j); if (String(get(pm, "name")) == "Volume") { volIdx = j; break; } } }
                    if (volIdx >= 0) { pm = mk(sp + " parameters " + volIdx); o.simpler_volume_db = get(pm, "display_value"); o.simpler_volume_value = get(pm, "value"); }
                }
            }
            R.pads.push(o); i++; n++;
        }
        if (i < R.chains) { later(20, one); return; }
        R.ms = nowMs() - t0; R.api_log = lp;
        done(writeText(args.out, JSON.stringify(R, null, 1)) ? { file: args.out, chains: R.chains, ms: R.ms, rack_name: R.rack_name } : { error: "cannot write the result file" });
    }
    one();
};
// The rack build in the Set through the Live API (spec 5.3, Live 12.4 and later), one kit, from a run folder that has its report. The calls and
// values are those proved in P1. Every set and call has a log line on disk before it (5.1, F29). args: { run_folder, kit (file_id), out (result file),
// trim_db (optional; default the kit's trim in _run.json), vol_vel (default 0.45) }. The track is made with live_set create_midi_track (named to Jedi
// in build stage 5; used in P1). Any read-back mismatch in step 2 stops the build for the kit.
// The build in the Set takes minutes, and the report is written after it: say so before the run (Jedi, 2026-11-24). A note, not a check.
// Design defaults from one rig: the first 64-pad kit takes first_s, and each kit takes more_s longer than the one before it, because the build slows as
// the Set grows. per_pad: build stage 6 (45, 86 and 127 s for three kits). copy_pad: build stage 7 (23 to 96 s over nine kits).
// Two forms (Jedi, 2026-11-24): under 30 minutes the short note; from 30 minutes the long one.
var RACK_SET_EST = { per_pad: { first_s: 45, more_s: 41 }, copy_pad: { first_s: 23, more_s: 9 } }, RACK_SET_PADS = 64, RACK_SET_LONG_S = 1800;
// Build stage 11 (Jedi, 2026-11-25): a run started from the controls names the choice by its label on the Driver, not by the job key.
function byControls(a) { return !!a && a.started_from == "controls"; }
function rackSetEstimate(n, pads, method, ctl) {
    var E = RACK_SET_EST[method == "per_pad" ? "per_pad" : "copy_pad"], sec = (pads / (n * RACK_SET_PADS)) * (E.first_s * n + E.more_s * n * (n - 1) / 2), min = Math.max(1, Math.round(sec / 60)), t, h, m;
    if (sec < RACK_SET_LONG_S) { t = "Racks will also be built in the Set: " + n + " kit" + (n == 1 ? "" : "s") + ", about " + min + " minute" + (min == 1 ? "" : "s") + " after the files are done. The report is written after that. " + (ctl ? "For .adg racks only, choose '.adg racks only' on the Driver." : "Set racks_in_set to false for .adg racks only."); }
    else { h = Math.floor(min / 60); m = min % 60; t = "Building " + n + " racks in the Set will take about " + (h ? h + " hour" + (h == 1 ? "" : "s") + " " : "") + m + " minute" + (m == 1 ? "" : "s") + ", after the files are done. Your files, logs and .adg racks are complete before it starts; only the racks in the Set and the report wait for it. Live responds slowly while it runs. " + (ctl ? "For .adg racks only, choose '.adg racks only' on the Driver." : "For .adg racks only, set racks_in_set to false."); }
    return { seconds: Math.round(sec), minutes: min, form: (sec < RACK_SET_LONG_S) ? "short" : "long", first_kit_s: E.first_s, each_kit_longer_by_s: E.more_s, note: t };
}
function racksInSetNote(R, pads) {
    if (R.pitched) { return { planned: false, note: "No racks: a pitched run builds no instrument." }; }
    if (!R.racks) { return { planned: false, note: byControls(R.args) ? "No racks in the Set: you chose 'files only'." : "No racks in the Set: this run is files only (racks: false)." }; }
    if (R.args.racks_in_set !== true) { return { planned: false, note: byControls(R.args) ? "No racks in the Set: you chose '.adg racks only', so racks are the .adg files only." : "No racks in the Set: the job does not say racks_in_set: true, so racks are the .adg files only." }; }     // release 1.0.0 (13.1 item 14; Jedi, 2026-11-27): off unless asked for
    var meth = (R.args.rack_method == "per_pad") ? "per_pad" : "copy_pad", e = rackSetEstimate(R.kits.length, pads, meth, byControls(R.args));
    post("LAS Driver: " + e.note + "\n");
    return { planned: true, kits: R.kits.length, pads: pads, method: meth, first_kit_s: e.first_kit_s, each_kit_longer_by_s: e.each_kit_longer_by_s, per_pads: RACK_SET_PADS, estimate_status: "design defaults from one rig; each kit takes longer than the one before", estimate_seconds: e.seconds, estimate_minutes: e.minutes, form: e.form, note: e.note };
}
var RACK_API = { voices: 3, retrigger: 1, vol_vel: 0.45, fade_in_ms: 0, fade_out_ms: 0.1, ve_decay_ms: 300, ve_release_ms: 60000 };
C.rack_build = function (args, done) {
    var rf = String(args.run_folder).replace(/\/+$/, ""), J = null, lp = statusDir + "api_log_rack_build_" + stamp() + ".txt", t0 = nowMs();
    if (fileExists(args.out)) { done({ error: "the result file exists, not overwritten" }); return; }
    try { J = JSON.parse(readText(rf + "/_run.json")); } catch (e) { done({ error: "no readable _run.json in " + rf }); return; }
    var L = loadConfig(args.config || J.machine_config_path); if (L.errors.length) { done({ error: "config refused: " + L.errors.join("; ") }); return; }
    var c = computeReport({ run_folder: rf, L: L }); if (c.error) { done({ error: c.error }); return; }
    var trim = (typeof args.trim_db == "number") ? args.trim_db : ((J.racks && J.racks.trim_by_kit) ? J.racks.trim_by_kit[args.kit] : undefined);
    if (typeof trim != "number") { done({ error: "no trim for " + args.kit + ": give trim_db, or finish the run first" }); return; }
    var tmt = readText(rf + "/_tone_map.csv"), tone = {}, i, r, t = tmt === null ? [] : csvParse(tmt), pads = [], label = null, capped = 0;
    for (i = 1; i < t.length; i++) { if (t[i].length == 5) { tone[t[i][4]] = t[i][3]; } }
    for (i = 1; i < c.rows.length; i++) {
        r = c.rows[i]; if (r.length != 10 || !r[4] || (c.ids[r[1]] || r[1].split(" ")[0]) != args.kit) { continue; }
        if (args.note_limit && (parseInt(r[3], 10) < args.note_limit[0] || parseInt(r[3], 10) > args.note_limit[1])) { continue; }   // development: a short rack, for timing
        var n = c.nby[r[4]]; if (!n) { done({ error: "no row in _normalize_log.csv for " + r[4] }); return; }
        var vol = -parseFloat(n[6]); if (vol > CHAIN_VOL_MAX_DB) { vol = CHAIN_VOL_MAX_DB; capped++; } else if (vol < CHAIN_VOL_MIN_DB) { vol = CHAIN_VOL_MIN_DB; capped++; }
        label = r[1]; pads.push({ note: parseInt(r[3], 10), name: tone[r[4]] || noToneName(r[3]), file: rf + "/Normalized/" + r[1] + "/" + r[4], chain_db: vol, frames: parseInt(n[4], 10), choke: chokeOf(L, args.kit, parseInt(r[3], 10)) });
    }
    if (!pads.length) { done({ error: "no files for kit " + args.kit + " in " + rf }); return; }
    var VV = (typeof args.vol_vel == "number") ? args.vol_vel : RACK_API.vol_vel;
    buildRackInSet({ run_folder: rf, kit: args.kit, label: label, pads: pads, trim: trim, vol_vel: VV, capped: capped, log_path: lp, model: L.cfg.model, track_name: args.track_name || null, method: args.method || null, test_copy_fault_note: (typeof args.test_copy_fault_note == "number") ? args.test_copy_fault_note : null }, function (R) {
        done(writeText(args.out, JSON.stringify(R, null, 1)) ? { file: args.out, pads: R.pads.length, problems: R.problems, complete: R.complete, ms: R.ms, track: R.track_number } : { error: "cannot write the result file" });
    });
};
// One kit's rack in the Set (5.3 steps 1 to 5), used by the rack_build command and, since stage 6, by the end of a run for every kit (racks_in_set).
// A: { run_folder, kit, label, pads [{note, name, file, chain_db, frames}], trim, vol_vel, capped, log_path (or null), model, track_name (or null) }. cb(R).
// The track goes at the end of the track list; an existing track is never touched, and a name already in use gets a number. The read-back is judged
// here, with the figures of check_rack_build.py: a kit that is not complete keeps its track, renamed "INCOMPLETE ...".
function trackNames() { var song = new LiveAPI("live_set"), n = song.getcount("tracks"), i, o = [], t; for (i = 0; i < n; i++) { t = new LiveAPI("live_set tracks " + i); o.push(String(t.get("name"))); if (t.freepeer) { t.freepeer(); } } if (song.freepeer) { song.freepeer(); } return o; }
function freeTrackName(want, names) { var k = 2, nm = want; while (names.indexOf(nm) >= 0) { nm = want + " (" + k + ")"; k++; } return nm; }
// build stage 15: the choke group of a kit's key from the config (0 = none), and a kit's count of groups and of pads in a group
function chokeOf(L, fid, note) { return (L && L.choke && L.choke[fid] && L.choke[fid][note]) || 0; }
function chokeSummary(pads) { var G = {}, n = 0, m = 0, i, k; for (i = 0; i < pads.length; i++) { k = pads[i].choke || 0; if (k) { m++; if (!G[k]) { G[k] = []; n++; } G[k].push(pads[i].note); } } return { groups: n, pads: m, by_group: G }; }
function rackPadProblems(rec, p, trim, VV) {
    var rb = rec.readback, e = [], P, k, v;
    if (!rb) { return ["no read-back"]; }
    if (!rb.file_path || rb.file_path != p.file) { e.push("file_path " + rb.file_path); }
    if (rb.in_note != p.note) { e.push("in_note " + rb.in_note); }
    if (rb.name != p.name) { e.push("name " + rb.name); }
    if (rb.simpler_class != "OriginalSimpler") { e.push("device " + rb.simpler_class); }
    if (!(Math.abs(rb.chain_db - p.chain_db) <= 0.001)) { e.push("chain volume " + rb.chain_db + ", wanted " + p.chain_db); }
    var PROP = { playback_mode: 1, voices: RACK_API.voices, retrigger: RACK_API.retrigger, warping: 0, start_marker: 0, out_note: 60, choke_group: (p.choke || 0), chain_devices: 1 };
    for (k in PROP) { if (rb[k] != PROP[k]) { e.push(k + " " + rb[k] + ", wanted " + PROP[k]); } }
    if (rb.end_marker != p.frames - 1 || rb.length != p.frames) { e.push("end marker " + rb.end_marker + ", length " + rb.length + ", frames " + p.frames); }
    P = rb.params || {};
    var VALUE = { "Trigger Mode": 0, "Snap": 1, "S Start": 0, "S Length": 1, "S Loop On": 0, "Volume": trim, "Vol < Vel": VV, "Transpose": 0, "Detune": 0, "F On": 0, "Pe On": 0, "L On": 0 };
    var DISPLAY = { "Fade In": RACK_API.fade_in_ms, "Fade Out": RACK_API.fade_out_ms, "Ve Decay": RACK_API.ve_decay_ms, "Ve Release": RACK_API.ve_release_ms };
    for (k in VALUE) { v = VALUE[k]; if (!P[k] || !(Math.abs(P[k][0] - v) <= 1e-4)) { e.push(k + " = " + (P[k] ? P[k][0] : "absent") + ", wanted " + v); } }
    for (k in DISPLAY) { v = DISPLAY[k]; if (!P[k] || !(Math.abs(P[k][1] - v) <= Math.max(1e-3, Math.abs(v) * 1e-4))) { e.push(k + " = " + (P[k] ? P[k][1] : "absent") + ", wanted " + v); } }
    if (rec.missing_parameters && rec.missing_parameters.length) { e.push("parameters not present when set: " + rec.missing_parameters.join(", ")); }
    if (rec.sample_error) { e.push(rec.sample_error); }
    return e;
}
var RACK_VALUES_PER_PAD = 30;   // file path, key, name, device, chain volume, 8 properties, end marker and length, 12 values, 4 times
var RACK_RING = [], RACK_RING_AT = 0, RACK_NAV = null, RACK_HANDLES = 0, RACK_ID_FALLBACKS = 0;
function buildRackInSet(A, cb) {
    var rf = A.run_folder, pads = A.pads, label = A.label, trim = A.trim, VV = A.vol_vel, capped = A.capped, lp = A.log_path, t0 = nowMs(), args = { kit: A.kit }, tp = null, rack, rp;
    var R = { built_by: "LAS Driver " + VERSION, started: stamp(), run_folder: rf, kit: args.kit, trim_db: trim, vol_vel: VV, settings: RACK_API, capped: capped, pads: [], problems: [], api_log: lp };
    // Live API handles are reused, not made afresh (stage 6). The build used to make a new LiveAPI object for every parameter it named, about 290 per
    // pad; they were never released, and the first reading of a Simpler's parameters after its mode was set then took longer with every pad and every
    // kit (4 s per 8 pads rising to 98 s). Now: a ring of 12 handles for the few objects a step holds at once, one more handle for the loops over
    // parameters, and one handle per kit for the rack. A handle is pointed at its object by path, or by id.
    function point(o, path) {      // null when the handle did not take an id; mk then makes a new handle (counted)
        var m = /^id (\d+)$/.exec(String(path));
        if (m) { o.id = Number(m[1]); if (Number(o.id) != Number(m[1])) { return null; } } else { o.path = String(path); }
        return o;
    }
    function fresh(path) { RACK_HANDLES++; return new LiveAPI(path); }
    function mk(path) {
        if (RACK_RING.length < 12) { RACK_RING.push(fresh(path)); return RACK_RING[RACK_RING.length - 1]; }
        RACK_RING_AT = (RACK_RING_AT + 1) % 12;
        var o = point(RACK_RING[RACK_RING_AT], path); if (!o) { o = RACK_RING[RACK_RING_AT] = fresh(path); RACK_ID_FALLBACKS++; }
        return o;
    }
    function nav(path) { if (!RACK_NAV) { RACK_NAV = fresh(path); return RACK_NAV; } return point(RACK_NAV, path); }
    function drain() { }
    function lg(sx) { if (lp) { appendText(lp, stamp() + " " + sx + "\n"); } }
    function g(api, k) { var v = api.get(k); return (v && v.length == 1) ? v[0] : v; }
    function pathOf(api) { return String(api.path).replace(/"/g, ""); }
    // how long each kind of call takes, in ms (stage 6: the build slows as the Set grows, and three calls carry it)
    var TM = R.timing_ms = {};
    function tick(k, t) { var d = nowMs() - t; if (!TM[k]) { TM[k] = { n: 0, ms: 0, max: 0 }; } TM[k].n++; TM[k].ms += d; if (d > TM[k].max) { TM[k].max = d; } }
    function setv(api, k, v) { lg("about to: set " + k + " = " + v + " on " + api.unquotedpath); var t = nowMs(); api.set(k, v); tick("set " + k, t); }
    function callv(api, fn, a) { lg("about to: call " + fn + (a === undefined ? "" : " " + a) + " on " + api.unquotedpath); var t = nowMs(), ret = (a === undefined) ? api.call(fn) : api.call(fn, a); tick("call " + fn + (fn == "insert_device" ? " " + a : ""), t); lg("done: " + ret); return ret; }
    function byId(ret) { return mk("id " + ret[1]); }
    function pmap(devpath) { var t0p = nowMs(), mm = pmap0(devpath); tick("read the parameter names", t0p); return mm; }
    function pmap0(devpath) { lg("about to: read the parameter names of " + devpath); var d = mk(devpath), np = d.getcount("parameters"), m = {}, k, pp; for (k = 0; k < np; k++) { pp = nav(devpath + " parameters " + k); m[String(pp.get("name"))] = devpath + " parameters " + k; } return m; }
    function setp(m, name, how, val, rec) { if (!m[name]) { rec.missing_parameters.push(name); return; } setv(nav(m[name]), how, val); }
    function finish(err) {
        var i, e, right = 0;
        if (err) { R.problems.push(err); R.stopped = err; }
        else {
            for (i = 0; i < pads.length; i++) {
                e = R.pads[i] ? rackPadProblems(R.pads[i], pads[i], trim, VV) : ["not built"];
                if (A.test_fault_note === pads[i].note) { e.push("TEST: a read-back fault acted out by the job (test_readback_fault); the pad itself was built normally"); }
                if (e.length) { R.problems.push("key " + pads[i].note + ": " + e.join("; ")); } else { right++; }
            }
            if (R.rack_chains_final !== undefined && R.rack_chains_final != pads.length) { R.problems.push("the rack holds " + R.rack_chains_final + " chains for " + pads.length + " pads"); }
            if (!R.scroll || R.scroll.row_read != R.scroll.row_set) { R.problems.push("pad scroll read back " + (R.scroll ? R.scroll.row_read : "nothing")); }
        }
        R.pads_expected = pads.length; R.pads_right = right; R.values_judged_per_pad = RACK_VALUES_PER_PAD; R.complete = (!R.problems.length && right == pads.length);
        if (!R.complete && tp) { try { R.track_name_wanted = R.track_name; R.track_name = "INCOMPLETE " + R.track_name; setv(mk(tp), "name", R.track_name); } catch (e2) { R.problems.push("renaming the track: " + errText(e2)); } }
        R.api_handles_made_since_load = RACK_HANDLES; R.api_id_fallbacks_since_load = RACK_ID_FALLBACKS; try { if (rack && rack.freepeer) { rack.freepeer(); R.rack_handle_freed = true; } } catch (e3) { }
        R.finished = stamp(); R.ms = nowMs() - t0; cb(R);
    }
    if (lp) { writeText(lp, stamp() + " rack build in the Set, " + args.kit + " from " + rf + "\n"); }
    try {
        var song = mk("live_set"), namesBefore; lg("about to: read the names of the tracks"); namesBefore = trackNames();
        callv(song, "create_midi_track", -1);
        var ti = song.getcount("tracks") - 1, track; tp = "live_set tracks " + ti; track = mk(tp);
        R.track_number = ti + 1; R.track_name = freeTrackName(A.track_name || (A.model + " " + label), namesBefore); setv(track, "name", R.track_name);
        rp = pathOf(byId(callv(track, "insert_device", "Drum Rack"))); rack = new LiveAPI(rp); RACK_HANDLES++; R.rack_path = rp;
        // step 1: the inserted rack must be empty; a user's default Drum Rack can carry chains (F3). A chain on no pad is never touched (F29).
        var C1 = R.step1 = { chains_after_insert: rack.getcount("chains"), cleared: false }, notes = [], q, nn;
        if (C1.chains_after_insert > 0) {
            for (q = 0; q < C1.chains_after_insert; q++) { nn = Number(g(mk(rp + " chains " + q), "in_note")); if (notes.indexOf(nn) < 0) { notes.push(nn); } }
            C1.in_notes = notes;
            for (q = 0; q < notes.length; q++) { if (!(notes[q] >= 0 && notes[q] <= 127)) { R.all_notes_stop = true; finish("the inserted Drum Rack holds a chain on no pad (in_note " + notes[q] + "): reset your default Drum Rack; nothing was cleared"); return; } }
            for (q = 0; q < notes.length; q++) { callv(mk(rp + " drum_pads " + notes[q]), "delete_all_chains"); }
            C1.chains_after_clear = rack.getcount("chains"); C1.cleared = true;
            if (C1.chains_after_clear > 0) { finish("the inserted Drum Rack still has " + C1.chains_after_clear + " chains after clearing: reset your default Drum Rack"); return; }
        }
        R.scroll_after_insert = g(mk(rp + " view"), "drum_pads_scroll_position");
    } catch (e) { finish("step 1: " + errText(e)); return; }
    // The method (spec 5.3; Jedi, 2026-11-24). copy_pad, the default: the pad on the lowest key is built in full by steps 2 and 3; every other pad is one
    // copy_pad from it, made in descending key order (Live puts a copy directly after its source, so the chain list should end in ascending key order),
    // then its name, sample and chain volume, then the values that follow the sample. Each pad's chain is found again by its key after the last copy.
    // "per_pad" (the job option) builds every pad by steps 2 and 3; it is also the fallback: when a copy_pad fails, that pad and every pad still to make
    // are built per pad.
    var idx = 0, COPY0 = (A.method != "per_pad"), COPY = COPY0, ORD = [], oi = 0, SL = [], si = 0, afterSet = null, q0, lowI = 0;
    for (q0 = 1; q0 < pads.length; q0++) { if (pads[q0].note < pads[lowI].note) { lowI = q0; } }
    if (COPY0) { for (q0 = 0; q0 < pads.length; q0++) { if (q0 != lowI) { ORD.push(q0); } } ORD.sort(function (a, b) { return pads[b].note - pads[a].note; }); ORD.unshift(lowI); }
    else { for (q0 = 0; q0 < pads.length; q0++) { ORD.push(q0); } }
    R.method = COPY0 ? "copy_pad" : "per pad (spec 5.3 steps 2 and 3)"; R.method_asked = A.method || null; R.build_order = [];
    for (q0 = 0; q0 < ORD.length; q0++) { R.build_order.push(pads[ORD[q0]].note); }
    function chainOrder() { var n = rack.getcount("chains"), o = [], k; for (k = 0; k < n; k++) { o.push(Number(g(mk(rp + " chains " + k), "in_note"))); } return o; }
    function ascending(o) { var k; for (k = 1; k < o.length; k++) { if (!(o[k] > o[k - 1])) { return false; } } return true; }
    function nextAdd() {
        if (oi < ORD.length) { later(25, addPad); return; }
        later(2000, function () {
            try {
                if (COPY0) {       // copy_pad does not append: find every pad's chain again by its key, once, now that no chain will be added
                    var order = chainOrder(), where = {}, k;
                    for (k = 0; k < order.length; k++) { where[order[k]] = k; }
                    R.chain_order_after_copies = order;
                    for (k = 0; k < pads.length; k++) {
                        if (where[pads[k].note] === undefined) { finish("key " + pads[k].note + ": no chain on this key after the pads were made"); return; }
                        R.pads[k].chain_path = rp + " chains " + where[pads[k].note]; R.pads[k].simpler_path = R.pads[k].chain_path + " devices 0";
                    }
                    SL = ORD.slice(1);
                } else { SL = ORD.slice(0); }
                si = 0; afterSet = function () { idx = 0; later(1500, scroll); };
                if (SL.length) { setPad(); } else { afterSet(); }
            } catch (e) { finish("after the pads were made: " + errText(e)); }
        });
    }
    function addPad() {       // step 2
        var i = ORD[oi], p = pads[i];
        try {
            drain();
            var rec = { note: p.note, name: p.name, file: p.file, frames: p.frames, target_chain_db: p.chain_db, target_choke_group: p.choke || 0, missing_parameters: [] };
            if (COPY && oi > 0) {     // this pad is a copy of the first pad
                var src = pads[ORD[0]].note, tcp = nowMs(), nb = rack.getcount("chains"), cret, na = nb, ci = -1, qq, why = null;
                if (A.test_copy_fault_note === p.note) { why = "TEST: a copy_pad failure acted out by the job (test_copy_pad_fault); copy_pad was not called for this key"; }
                else {
                    try {
                        lg("about to: call copy_pad " + src + " " + p.note + " on " + rack.unquotedpath);
                        cret = rack.call("copy_pad", src, p.note); tick("call copy_pad", tcp); lg("done: " + cret);
                        na = rack.getcount("chains");
                        for (qq = na - 1; qq >= 0; qq--) { if (Number(g(mk(rp + " chains " + qq), "in_note")) == p.note) { ci = qq; break; } }
                        if (ci < 0) { why = "no chain on key " + p.note + " after copy_pad from " + src + " (chains: " + nb + " before, " + na + " after)"; }
                    } catch (ec) { why = "copy_pad from " + src + " to " + p.note + " failed: " + errText(ec); }
                }
                if (!why) {
                    rec.copied_from = src; rec.chains_before_copy = nb; rec.chains_after_copy = na; rec.copy_chain_index = ci;
                    var ccp = rp + " chains " + ci, cch = mk(ccp); rec.chain_path = ccp; rec.simpler_path = ccp + " devices 0"; rec.in_note_set = Number(g(cch, "in_note")); rec.name_after_copy = String(cch.get("name"));
                    setv(cch, "name", p.name); callv(mk(rec.simpler_path), "replace_sample", p.file);
                    var cvol = mk(ccp + " mixer_device volume"); setv(cvol, "display_value", p.chain_db); rec.chain_db_set = g(cvol, "display_value");
                    setv(cch, "choke_group", p.choke || 0);        // build stage 15: a copy keeps the first pad's choke group, so each copy is given its own
                    R.pads[i] = rec;
                    if (!(Math.abs(rec.chain_db_set - p.chain_db) <= 0.001)) { finish("key " + p.note + ": chain volume read back " + rec.chain_db_set + ", wanted " + p.chain_db); return; }
                    oi++; nextAdd(); return;
                }
                // the fallback: this pad and every pad still to make are built per pad
                COPY = false; R.copy_pad_failed = { key: p.note, why: why, pads_copied_before: oi - 1 }; lg("copy_pad failed: " + why + "; this pad and the pads still to make are built per pad");
                R.method = "copy_pad for " + (oi - 1) + " pad" + (oi - 1 == 1 ? "" : "s") + ", then per pad from key " + p.note + " on (" + why + ")";
            }
            var chain = byId(callv(rack, "insert_chain")), cp = pathOf(chain); rec.chain_path = cp; rec.in_note_fresh = g(chain, "in_note");
            setv(chain, "in_note", p.note); rec.in_note_set = g(chain, "in_note");
            R.pads[i] = rec;
            if (rec.in_note_set != p.note) { finish("key " + p.note + ": in_note read back " + rec.in_note_set); return; }
            setv(chain, "out_note", 60); setv(chain, "name", p.name);
            var simp = byId(callv(chain, "insert_device", "Simpler")); rec.simpler_path = pathOf(simp);
            callv(simp, "replace_sample", p.file);
            var vol = mk(cp + " mixer_device volume"); setv(vol, "display_value", p.chain_db); rec.chain_db_set = g(vol, "display_value");
            if (!(Math.abs(rec.chain_db_set - p.chain_db) <= 0.001)) { finish("key " + p.note + ": chain volume read back " + rec.chain_db_set + ", wanted " + p.chain_db); return; }
            setv(chain, "choke_group", p.choke || 0);        // build stage 15: from the config (8.2); 0 = none
            oi++;
            if (COPY0 && oi == 1) { SL = [i]; si = 0; afterSet = function () { later(500, nextAdd); }; later(2000, setPad); }     // the first pad is finished before it is copied
            else { nextAdd(); }
        } catch (e) { finish("step 2, key " + p.note + ": " + errText(e)); }
    }
    function setPad() {       // step 3: every Simpler value, parameters found by name after each change (F25)
        var rec = R.pads[SL[si]];
        try {
            drain();
            var sp = rec.simpler_path, simp = mk(sp);
            if (rec.copied_from !== undefined) {     // a copy keeps the first pad's values; only what follows the sample is set again
                var m2 = pmap(sp); setp(m2, "S Start", "value", 0, rec); setp(m2, "S Length", "value", 1, rec);
                var smp2 = mk(sp + " sample");
                if (String(smp2.id) == "0") { rec.sample_error = "no sample object 2 s after replace_sample"; }
                else { setv(smp2, "warping", 0); var len2 = Number(g(smp2, "length")); setv(smp2, "start_marker", 0); setv(smp2, "end_marker", len2 - 1); }
            } else {
                setv(simp, "playback_mode", 1); setv(simp, "voices", RACK_API.voices); setv(simp, "retrigger", RACK_API.retrigger);
                var m = pmap(sp);
                setp(m, "F On", "value", 0, rec); setp(m, "Pe On", "value", 0, rec); setp(m, "L On", "value", 0, rec);
                m = pmap(sp);
                setp(m, "Snap", "value", 1, rec); setp(m, "Trigger Mode", "value", 0, rec); setp(m, "S Start", "value", 0, rec); setp(m, "S Length", "value", 1, rec); setp(m, "S Loop On", "value", 0, rec);
                setp(m, "Volume", "value", trim, rec); setp(m, "Vol < Vel", "value", VV, rec); setp(m, "Transpose", "value", 0, rec); setp(m, "Detune", "value", 0, rec);
                setp(m, "Fade In", "display_value", RACK_API.fade_in_ms, rec); setp(m, "Fade Out", "display_value", RACK_API.fade_out_ms, rec);
                setp(m, "Ve Decay", "display_value", RACK_API.ve_decay_ms, rec); setp(m, "Ve Release", "display_value", RACK_API.ve_release_ms, rec);
                var smp = mk(sp + " sample");
                if (String(smp.id) == "0") { rec.sample_error = "no sample object 2 s after replace_sample"; }
                else { setv(smp, "warping", 0); var len = Number(g(smp, "length")); setv(smp, "start_marker", 0); setv(smp, "end_marker", len - 1); }
            }
            si++;
            if (si < SL.length) { later(25, setPad); } else { afterSet(); }
        } catch (e) { finish("step 3, key " + rec.note + ": " + errText(e)); }
    }
    function scroll() {       // step 4 (D13)
        try {
            drain();
            var lowest = 127, k; for (k = 0; k < pads.length; k++) { if (pads[k].note < lowest) { lowest = pads[k].note; } }
            var row = Math.min(28, Math.floor(lowest / 4)), view = mk(rp + " view"); setv(view, "drum_pads_scroll_position", row);
            R.scroll = { lowest_key: lowest, row_set: row, row_read: g(view, "drum_pads_scroll_position") }; R.rack_chains_final = rack.getcount("chains");
            R.chain_order = chainOrder(); R.chain_order_ascending = ascending(R.chain_order);
            later(500, readPad);
        } catch (e) { finish("step 4: " + errText(e)); }
    }
    function readPad() {      // step 5: read everything back
        try {
            drain();
            var rec = R.pads[idx], cp = rec.chain_path, sp = rec.simpler_path, RB = rec.readback = {}; lg("about to: read back key " + rec.note);
            var chain = mk(cp), simp = mk(sp), smp = mk(sp + " sample"), d, np, k, pp, P;
            RB.in_note = g(chain, "in_note"); RB.out_note = g(chain, "out_note"); RB.name = String(chain.get("name")); RB.choke_group = g(chain, "choke_group"); RB.chain_devices = chain.getcount("devices");
            RB.chain_db = g(mk(cp + " mixer_device volume"), "display_value");
            RB.simpler_class = String(simp.get("class_name")); RB.playback_mode = g(simp, "playback_mode"); RB.voices = g(simp, "voices"); RB.retrigger = g(simp, "retrigger");
            if (String(smp.id) != "0") { RB.file_path = String(smp.get("file_path")); RB.length = g(smp, "length"); RB.start_marker = g(smp, "start_marker"); RB.end_marker = g(smp, "end_marker"); RB.warping = g(smp, "warping"); } else { RB.file_path = null; }
            d = mk(sp); np = d.getcount("parameters"); P = RB.params = {};
            for (k = 0; k < np; k++) { pp = nav(sp + " parameters " + k); P[String(pp.get("name"))] = [g(pp, "value"), g(pp, "display_value")]; }
            idx++;
            if (idx < R.pads.length) { later(15, readPad); } else { finish(null); }
        } catch (e) { finish("read-back, key " + R.pads[idx].note + ": " + errText(e)); }
    }
    later(200, addPad);
};
C.fs_reload = function (args, done) {       // development: restart the file helper so that a changed las_fs.js is read
    outlet(3, "script", "stop");
    later(1500, function () { outlet(3, "script", "start"); later(3000, function () { fsJob({ op: "check", destination: statusDir.replace(/\/$/, ""), model: "x", run: "x" }, done); }); });
};
C.undo_fill = function (args, done) {      // development (stage 7, item 3c)
    var api = new LiveAPI("live_set"), list = [], ti, n, q, t0 = nowMs(), sets = 0, i = 0, round = 0, rounds = args.rounds || 1, worst = 0, cur = current;
    for (ti = 0; ti < args.tracks.length; ti++) { api.path = "live_set tracks " + (args.tracks[ti] - 1) + " devices 0"; n = api.getcount("chains"); for (q = 0; q < n; q++) { list.push("live_set tracks " + (args.tracks[ti] - 1) + " devices 0 chains " + q); } }
    function step() {
        var k, nm, t;
        for (k = 0; k < 8 && i < list.length; k++, i++) {
            api.path = list[i]; nm = String(api.get("name")); t = nowMs();
            api.set("name", nm + " ."); api.set("name", nm); sets += 2; t = nowMs() - t; if (t > worst) { worst = t; }
        }
        if (i >= list.length) { i = 0; round++; status({ id: cur.id, role: "driver", fn: "undo_fill", state: "running", phase: "round " + round + " of " + rounds + ", " + sets + " sets", at: stamp() }); }
        if (round >= rounds) { done({ chains: list.length, rounds: rounds, sets: sets, ms: nowMs() - t0, worst_pair_ms: worst }); return; }
        later(1, step);
    }
    step();
};
C.stop = function (args, done) { if (run) { run.aborted = true; run.stop_reason = STOP_BY_USER; } done({ stopping: !!run }); };
C.timing_test = function (args, done) {   // T5: settle waits and gates as the patcher's clock sees them
    var i = 0, waits = [], gates = [], on = null;
    outlet(1, "chan", (args.channel || 10) - 1);
    tt = { onMidi: function (st, pitch, vel, t) { if (vel > 0) { on = t; } else if (on !== null) { gates.push(t - on); on = null; later(30, step); } } };
    function step() {
        if (i >= args.n) { tt = null; done({ n: args.n, settle_ms: args.settle_ms, gate_ms: args.gate_ms, waits: waits, gates: gates }); return; }
        i++;
        waitMs(args.settle_ms, function (ms) { waits.push(ms); outlet(1, "slot", nextSerial(), args.note, args.velocity || 1, args.gate_ms, ARM_LEAD_MS); });
    }
    step();
};
function command(path) {
    var cmd;
    try { cmd = JSON.parse(readText(path)); } catch (e) { post("LAS Driver: bad command file\n"); return; }
    if (!ready) { post("LAS Driver: not ready\n"); return; }
    var dir = path.replace(/[^\/]*$/, "") + "status/";
    runCommand(cmd, dir, dir + "status_driver_" + cmd.id + ".json");
}
// Build stage 10: a command from the controls script. It takes the same road as a command from a job file; only the folder of its
// status and job files differs (the work folder the file helper made in the system's temporary folder).
var uiSeq = 0;
function uicmd(enc) {
    var cmd;
    try { cmd = JSON.parse(decodeURIComponent(String(enc))); } catch (e) { post("LAS Driver: bad command from the controls\n"); return; }
    if (!ready) { post("LAS Driver: not ready\n"); return; }
    if (!workDir) {
        cmd.tries = (cmd.tries || 0) + 1; outlet(3, "workdir");
        if (cmd.tries > 24) { uiEvent({ id: "ui0", fn: cmd.fn, state: "refused", error: "the file helper (Node for Max) gave no work folder" }, null); return; }
        later(250, function () { uicmd(encodeURIComponent(JSON.stringify(cmd))); }); return;
    }
    cmd.id = "ui" + nowMs() + "_" + (++uiSeq);
    runCommand(cmd, workDir, workDir + "status_" + cmd.id + ".json");
}
function runCommand(cmd, dir, mine) {
    if (run && cmd.fn != "stop") { var rf = { id: cmd.id, role: "driver", fn: cmd.fn, state: "refused", error: "a run is in progress" }; writeText(mine, JSON.stringify(rf)); uiEvent(rf, mine); return; }
    if (!run) { statusDir = dir; }
    if (!apiLogPath) { apiLogPath = statusDir + "api_log_driver_" + stamp() + ".txt"; }
    var keepCur = (cmd.fn == "stop") ? current : null, keepPath = statusPath;
    current = cmd; statusPath = mine;
    var st = { id: cmd.id, role: "driver", fn: cmd.fn, started: stamp(), state: "running" };
    status(st);
    try {
        if (!C[cmd.fn]) { throw new Error("unknown command " + cmd.fn); }
        C[cmd.fn](cmd.args || {}, function (result) {
            st.state = "done"; st.finished = stamp(); st.result = result; writeText(mine, JSON.stringify(st)); uiEvent(st, mine);
            if (keepCur) { current = keepCur; statusPath = keepPath; }
        });
    } catch (e) { fail(e); }
}
function init() { ready = true; pending = {}; waitCb = null; slotP = null; run = null; tt = null; bindWait = null; sxBindWait = null; setNames(); post("LAS Driver " + VERSION + " ready\n"); }
function bang() { }
