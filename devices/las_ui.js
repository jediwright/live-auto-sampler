// las_ui.js - Live Auto-Sampler, the controls on the Driver and its floating window (build stage 10; spec v0.12 section 9, 5.1, 5.3 export step 1).
// This script only holds what the user chose and shows what the Driver says. Every run, preflight and check is done by las_driver.js:
// a press here becomes the same command a job file carries, sent as "uicmd". It calls no Live API function.
// Trim, the normalizing options and the development keys stay in the job file (section 9).
// Never send a js object the message "open": it opens the script editor (build stage 9).
autowatch = 0;
inlets = 1;
outlets = 5;   // 0 to las_driver.js (uicmd)   1 to pattr (what was chosen, saved with the Set)   2 pcontrol (the window)   3 into the window (thispatcher)   4 the file dialogs
var VERSION = "1.0.0";
var WIN_TITLE = "Live Auto-Sampler";
var WIN_RECT = [160, 90, 1070, 710];           // left top right bottom: 910 by 620
var st = { config: "", destination: "", template: "", run_list: "", run_name: "", mode: 1,      // release 1.0.0 (13.1 item 14; Jedi, 2026-11-27): ".adg racks only" unless the user chooses otherwise
          
           capture: 0, m_name: "", m_channel: "", m_low: "", m_high: "", m_programs: "", m_count: 0, m_msb: "", m_lsb: "", m_level: "", m_spacing: 0, m_hold: "", mono: 0 };
// build stage 16: mono, the tick box "Mono Normalized files" (spec 7.4; Jedi, 2026-11-25): 1 sends the job key mono: true
// build stage 14: the fields for manual and pitched mode (spec 6.1; Jedi, 2026-11-25). capture: 0 machine config, 1 manual kit, 2 manual pitched.
var CAPTURES = ["machine config", "manual kit", "manual pitched"], SPACINGS = [3, 6, 12];
var NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
var RUNLIST_MANUAL = "not used: manual mode";
var inited = false, devDir = null, keep = [], queue = [], inflight = null, lastStatus = null, lastResult = null;
var pre = null;        // the last preflight: { fp, ok, need: [box ids], texts: {id: words}, warnings: [ids], at }
var ticks = {}, cfgInfo = null, tmplInfo = null, wstep = 0, startOn = false, running = false;
var MODES = [".adg racks and racks in the Set", ".adg racks only", "files only"];
var CHECK_NAMES = { B1: "Live, the two tracks and the rack template", B4: "Driver track idle", B6: "Run folder", B5: "Disk space", W2: "Noise floor", B2: "Test note", W6: "Pitched part", W1: "Input level", B3: "Kit switch" };
var BOXES = ["w4a", "w4b", "w4c", "w5", "wx0", "wx1", "wx2"];
var ALL_CONFIRMED = "All confirmed. Press Start.";   // build stage 12: the result line and the window's summary once every line is ticked
// The template walk-through (5.3 export step 1). Written in build stage 11 from Jedi's screenshots of each step in Live 12.4.16 (2026-11-25);
// the preset saved by following them passed the template check. It names only controls seen in those screenshots. Not shown in a screenshot,
// so given without a position: how an empty MIDI track is made, and how Live reveals the saved file.
var STEPS = [
    "This is done once. You make a Drum Rack with one pad and save it as a preset. The auto-sampler uses that preset as the pattern for every rack file it writes. No Ableton preset ships with it.",
    "You need an empty MIDI track: add one if the Set has none. In Live's browser, click Drums under Library. Drum Rack is the first entry in the list. Drag it onto the empty MIDI track. An empty rack appears at the bottom of Live: a grid of pads, and beside it the words \"Drop an Instrument or Sample Here\".",
    "In the browser, click Samples under Library and drag any short sample onto one pad of the rack. The pad then shows the sample's name, and a second device opens to the right of the rack, showing the sample's waveform. That device is the Simpler. Its title is the sample's name; the word Simpler is not on it. Any sample will do: it is replaced in every rack that is written.",
    "On the Simpler, find the three buttons down its left side: Classic, 1-Shot and Slice. 1-Shot, the middle one, must be lit. It may be lit already; click it if it is not.",
    "Save the rack, not the Simpler. Use the title bar of the rack, the device on the left with the pads. After its name are four round icons: click the third, which looks like a disk. (Hovering over it shows no name.) Live's browser jumps to User Library, Instruments, Drum Rack, with a name field open. Type a name you will know again and confirm it.",
    "The preset is now a file with the name you typed, ending in .adg. In Live's browser it is listed under User Library, Instruments, Drum Rack. On disk it is in your User Library folder, under Presets / Instruments / Drum Rack; Finder calls it an Ableton Rack Preset.",
    "On the Driver, press \"Rack template\u2026\" and choose that .adg file. In the file dialog, wait for each folder to list before the next click. The verdict below says whether the file can be used: it must hold exactly one pad with exactly one Simpler in 1-Shot mode. The track you used can be deleted; the saved file is what counts."
];

// ---------- small tools ----------
function p2(n) { return (n < 10 ? "0" : "") + n; }
function stamp() { var d = new Date(); return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds()); }
function later(ms, fn) { var t = new Task(fn); keep.push(t); if (keep.length > 60) { keep.shift(); } t.schedule(ms); return t; }
function readText(path) {
    var f = new File(path, "read");
    if (!f.isopen) { return null; }
    var s = "", n = f.eof, chunk;
    while (f.position < n) { chunk = f.readstring(16000); if (chunk === null || chunk === undefined || chunk.length === 0) { break; } s += chunk; }
    f.close();
    return s;
}
function log(kind, s) {      // development only: written when the dev hook has named its folder. Every text the device and the window show goes through here.
    if (!devDir) { return; }
    var f = new File(devDir + "ui_log.txt", "readwrite", "TEXT");
    if (!f.isopen) { f = new File(devDir + "ui_log.txt", "write", "TEXT"); }
    if (!f.isopen) { return; }
    f.position = f.eof; f.writeline(stamp() + "  " + kind + "  " + s); f.eof = f.position; f.close();
}
function devdir(d) { var first = !devDir; devDir = String(d); if (first) { log("LOADED", "las_ui.js " + VERSION + "; inited " + inited + "; chosen " + JSON.stringify(st)); } }
function dbox(name) { try { return this.patcher.getnamed(name); } catch (e) { return null; } }
function wbox(name) { try { return this.patcher.getnamed("las_win").subpatcher().getnamed(name); } catch (e) { return null; } }
function winVisible() { try { return this.patcher.getnamed("las_win").subpatcher().wind.visible ? 1 : 0; } catch (e) { return "error " + e; } }
function dset(name, t) { var b = dbox(name); if (b) { b.message("set", String(t)); } }
var WRAP = { las_wverdict: [16, 254, 330, 76] };   // a comment that did not wrap its text in the first build: its place is given again before each text
function wset(name, t) { var b = wbox(name); if (b) { if (WRAP[name]) { b.message("presentation_rect", WRAP[name][0], WRAP[name][1], WRAP[name][2], WRAP[name][3]); } b.message("set", String(t)); } log("WINDOW", name + ": " + t); }
function status(t) { if (t === lastStatus) { return; } lastStatus = t; dset("las_status", t); log("STATUS", t); }
function result(t) { if (t === lastResult) { return; } lastResult = t; dset("las_result", t); log("RESULT", t); }
function tail(p, n) { p = String(p); return p.length > n ? "…" + p.substr(p.length - n + 1) : p; }
function base(p) { return String(p).replace(/^.*\//, ""); }
function posix(p) {          // the patcher sends slash paths (conformpath native boot); this is the guard for a "Volume:/path" that arrives anyway
    p = String(p).replace(/\/+$/, "");
    var m = p.match(/^([^:\/]+):(\/.*)$/);
    if (!m) { return p; }
    return (/^\/(Users|Volumes|Applications|Library|private|tmp)\//.test(m[2] + "/")) ? m[2] : "/Volumes/" + m[1] + m[2];
}
function fingerprint() { return JSON.stringify(st); }

// ---------- what was chosen: saved with the Set through pattr ----------
function save() { outlet(1, encodeURIComponent(JSON.stringify(st))); }
function restore(sym) {
    var o;
    try { o = JSON.parse(decodeURIComponent(String(sym))); } catch (e) { return; }
    if (!o || typeof o != "object") { return; }
    var k, changed = false;
    for (k in st) { if (o[k] !== undefined && o[k] !== st[k]) { st[k] = o[k]; changed = true; } }
    if (!changed) { return; }             // pattr also sends back what it was just given
    log("RESTORED", JSON.stringify(st));
    if (inited) { refresh(); verdicts(); }
}
function changed(what) {
    save(); log("CHOSEN", what + ": " + JSON.stringify(st));
    if (pre) { pre = null; clearBoxes("The settings changed after preflight: press Preflight again."); result("The settings changed after preflight: press Preflight again."); }      // release 1.0.0, R17a (Jedi, 2026-11-27): the Driver's result line no longer keeps the verdict of a preflight the settings have left behind
    refresh(); setStart();
}
function busyNo() { if (running) { status("a run is in progress: the settings cannot be changed until it ends"); refresh(); return true; } return false; }
// A chooser button comes here first. No dialog during a run. Build stage 10 closed the floating window for the dialog, on a conclusion that
// did not hold; build stage 11 tried three choices with the window left open (the dialog came up in front, 3 of 3) and took the closing out.
function choose(tag) {
    if (busyNo()) { return; }
    log("CHOOSER", tag + ": the window was " + (winVisible() === 1 ? "open; it stays open" : "closed"));
    later(20, function () { outlet(4, String(tag)); });
}
function chooser_done() { }      // the patcher still sends this when a dialog ends or is cancelled; nothing to put back since stage 11
function cfgpath(p) { chooser_done(); if (busyNo()) { return; } st.config = posix(p); cfgInfo = null; changed("config"); verdicts(); }
function destpath(p) { chooser_done(); if (busyNo()) { return; } st.destination = posix(p); changed("destination"); }
function tmplpath(p) { chooser_done(); if (busyNo()) { return; } st.template = posix(p); tmplInfo = null; changed("rack template"); verdicts(); }
function textOf(a) { var s = a.join(" ").replace(/^\s+|\s+$/g, ""); return (s == "bang") ? "" : s; }
function runlist() { var s = textOf(arrayfromargs(arguments)); if (st.capture) { if (s != RUNLIST_MANUAL) { refresh(); } return; } if (s == st.run_list) { return; } if (busyNo()) { return; } st.run_list = s; changed("run list"); }
function runname() { var s = textOf(arrayfromargs(arguments)); if (s == st.run_name) { return; } if (busyNo()) { return; } st.run_name = s; changed("run name"); }
function mode(i) { i = Math.max(0, Math.min(2, Math.floor(Number(i)))); if (i == st.mode) { return; } if (busyNo()) { return; } st.mode = i; changed("racks"); }
// build stage 14: the manual fields. A text field sends its text (nothing or "bang" when it is empty); a choice sends its index.
function mset(key, s, what) { if (s === st[key]) { return; } if (busyNo()) { return; } st[key] = s; changed(what); }
function mname() { mset("m_name", textOf(arrayfromargs(arguments)), "name"); }
function mchannel() { mset("m_channel", textOf(arrayfromargs(arguments)), "channel"); }
function mlow() { mset("m_low", textOf(arrayfromargs(arguments)), "lowest key"); }
function mhigh() { mset("m_high", textOf(arrayfromargs(arguments)), "highest key"); }
function mprograms() { var s = textOf(arrayfromargs(arguments)), was = st.m_programs; mset("m_programs", s, "programs"); if (s === was) { return; } var P = readPrograms(s); if (P.error) { status(P.error); } else if (P.n) { status("Programs: " + P.n + " read: " + P.text); } else { status("Programs: none, so nothing is selected on the machine"); } }
// build stage 14, patch 3 (Jedi, 2026-11-25): commas or a range on the Driver, so "1 14" is never read as two programs by mistake (B),
// and the status line shows what was read (A). An empty field is no program list.
var PROGRAMS_WORDS = "separate programs with commas, e.g. 1, 14, or give a range, e.g. 1-8";
function readPrograms(s) {
    s = String(s).replace(/^\s+|\s+$/g, ""); if (!s.length) { return { n: 0, text: "" }; }
    var t = s.split(","), out = [], n = 0, i, m;
    for (i = 0; i < t.length; i++) {
        var x = t[i].replace(/^\s+|\s+$/g, "");
        if (/^\d+$/.test(x)) { out.push(String(parseInt(x, 10))); n += 1; continue; }
        m = x.match(/^(\d+)\s*-\s*(\d+)$/);
        if (m) { var a = parseInt(m[1], 10), b = parseInt(m[2], 10); out.push(a + "-" + b); n += (b >= a) ? b - a + 1 : 1; continue; }
        return { error: "Programs: " + PROGRAMS_WORDS };
    }
    return { n: n, text: out.join(", ") };
}
function mmsb() { mset("m_msb", textOf(arrayfromargs(arguments)), "bank MSB"); }
function mlsb() { mset("m_lsb", textOf(arrayfromargs(arguments)), "bank LSB"); }
function mlevel() { mset("m_level", textOf(arrayfromargs(arguments)), "level keys"); }
function mhold() { mset("m_hold", textOf(arrayfromargs(arguments)), "hold ms"); }
function capture(i) { mset("capture", Math.max(0, Math.min(2, Math.floor(Number(i)))), "capture from"); }
function countfrom(i) { mset("m_count", Math.max(0, Math.min(1, Math.floor(Number(i)))), "count from"); }
function spacing(i) { mset("m_spacing", Math.max(0, Math.min(2, Math.floor(Number(i)))), "spacing"); }
function monofiles(v) {      // build stage 16: the tick box; a change clears the last preflight, like every other setting
    var on = Number(v) ? 1 : 0;
    if (on === st.mono) { return; }
    mset("mono", on, "mono Normalized files");
    if (st.mono === on) { status(on ? "Normalized files: mono" : "Normalized files: stereo"); }
}
function noteLabel(s) { s = String(s); if (!/^\d+$/.test(s)) { return ""; } var n = parseInt(s, 10); return (n > 127) ? "" : "= " + NOTE_NAMES[n % 12] + (Math.floor(n / 12) - 2); }
function setField(name, text) {
    var b = dbox(name); if (!b) { return; }
    var a = String(text).split(/\s+/); if (a.length == 1 && a[0] === "") { a = []; }
    try { b.message.apply(b, ["set"].concat(a)); } catch (e) { b.message("set", String(text)); }
}
function refresh() {
    dset("las_cfg", st.capture ? "not used: " + CAPTURES[st.capture] : st.config ? tail(st.config, 46) + (cfgInfo ? "  — " + cfgInfo.words : "") : "no machine config chosen");
    dset("las_dest", st.destination ? tail(st.destination, 60) : "no destination chosen");
    dset("las_tmpl", (st.capture == 2) ? "not needed: a pitched run makes no racks" : st.template ? tail(st.template, 40) + (tmplInfo ? "  — " + tmplInfo.short : "") : (st.mode == 2 ? "not needed for files only" : "no rack template chosen"));
    setField("las_runlist", st.capture ? RUNLIST_MANUAL : st.run_list); setField("las_runname", st.run_name);
    setField("las_mname", st.m_name); setField("las_mchannel", st.m_channel); setField("las_mlow", st.m_low); setField("las_mhigh", st.m_high);
    setField("las_mprograms", st.m_programs); setField("las_mmsb", st.m_msb); setField("las_mlsb", st.m_lsb); setField("las_mlevel", st.m_level); setField("las_mhold", st.m_hold);
    dset("las_nlow", noteLabel(st.m_low)); dset("las_nhigh", noteLabel(st.m_high));
    var rc = dbox("las_capture"); if (rc) { rc.message("set", st.capture); }
    rc = dbox("las_countfrom"); if (rc) { rc.message("set", st.m_count); }
    rc = dbox("las_spacing"); if (rc) { rc.message("set", st.m_spacing); }
    rc = dbox("las_mono"); if (rc) { rc.message("set", st.mono ? 1 : 0); }      // build stage 16
    var r = dbox("las_mode"); if (r) { r.message("set", st.mode); }
    wshow();
}
function parseRunList(s) {      // "P01 P14", "P01, P14", or a span "P01-P26" (same letters, numbers counted up)
    var t = String(s).split(/[\s,]+/), o = [], i, m, a, b, w;
    for (i = 0; i < t.length; i++) {
        if (!t[i].length) { continue; }
        m = t[i].match(/^([A-Za-z:._]*)(\d+)-\1(\d+)$/);
        if (m) { a = parseInt(m[2], 10); b = parseInt(m[3], 10); w = m[2].length; if (b < a || b - a > 500) { return { error: "run list: cannot read the span " + t[i] }; }
                 for (; a <= b; a++) { var n = String(a); while (n.length < w) { n = "0" + n; } o.push(m[1] + n); } }
        else { o.push(t[i]); }
    }
    return { list: o };
}
// build stage 14: a run in manual mode from the fields: the same "manual" block a job file carries (6.1). The Driver checks every value and
// refuses a wrong one with its reason; here only an empty required field is caught. Empty optional fields are left out: the Driver's defaults apply.
function buildManual() {
    if (!st.destination) { return { error: "choose a destination folder first" }; }
    var pitched = (st.capture == 2), m = { name: st.m_name, mode: pitched ? "pitched" : "kit" };
    function num(s) { s = String(s).replace(/^\s+|\s+$/g, ""); return /^\d+$/.test(s) ? parseInt(s, 10) : s; }
    function has(k) { return String(st[k]).replace(/^\s+|\s+$/g, "").length > 0; }
    if (!has("m_name")) { return { error: "manual mode: type a name for the machine" }; }
    if (!has("m_channel")) { return { error: "manual mode: the channel must be 1 to 16; the field is empty" }; }
    if (!has("m_low") || !has("m_high")) { return { error: "manual mode: the lowest and highest key must be two whole numbers from 0 to 127; a field is empty" }; }
    m.channel = num(st.m_channel); m.note_range = [num(st.m_low), num(st.m_high)];
    if (has("m_programs")) { var PR = readPrograms(st.m_programs); if (PR.error) { return { error: "manual mode: " + PROGRAMS_WORDS }; } m.programs = PR.text; }
    m.first_program_number = st.m_count ? 0 : 1;
    if (has("m_msb")) { m.bank_msb = num(st.m_msb); }
    if (has("m_lsb")) { m.bank_lsb = num(st.m_lsb); }
    if (has("m_level")) { m.level_keys = st.m_level; }
    if (pitched) { m.spacing = SPACINGS[st.m_spacing]; if (has("m_hold")) { m.hold_ms = num(st.m_hold); } }
    if (!pitched && st.mode != 2 && !st.template) { return { error: "choose a rack template first, or choose files only" }; }
    var a = { manual: m, destination: st.destination, started_from: "controls" };
    if (!pitched) { a.racks = st.mode != 2; a.racks_in_set = st.mode == 0; if (st.mode != 2) { a.rack_template = st.template; } }
    if (st.run_name) { a.run_name = st.run_name; }
    return { args: a };
}
function buildArgs() {
    var a;
    if (st.capture) { var mb = buildManual(); if (mb.error) { return mb; } a = mb.args; }
    else {
    if (!st.config) { return { error: "choose a machine config first" }; }
    if (!st.destination) { return { error: "choose a destination folder first" }; }
    var rl = parseRunList(st.run_list);
    if (rl.error) { return rl; }
    if (!rl.list.length) { return { error: "type a run list first, for example P01 P14 or P01-P26" }; }
    if (st.mode != 2 && !st.template) { return { error: "choose a rack template first, or choose files only" }; }
    var a = { config: st.config, destination: st.destination, run_list: rl.list, racks: st.mode != 2, racks_in_set: st.mode == 0, started_from: "controls" };
    if (st.run_name) { a.run_name = st.run_name; }
    if (st.mode != 2) { a.rack_template = st.template; }
    }
    if (st.mono) { a.mono = true; }      // build stage 16 (7.4): Normalized files mono, (L+R)/2; off sends no key, so the Driver's default (stereo) holds
    if (devDir) {          // development only: extra job keys for a test (the test signal, a note limit), named in _run.json when used
        var x = readText(devDir + "ui_extra_args.json"), k, used = [];
        if (x !== null) { try { x = JSON.parse(x); for (k in x) { a[k] = x[k]; used.push(k); } a.development_extra_args = used; log("DEVELOPMENT", "extra job keys merged from ui_extra_args.json: " + used.join(", ")); } catch (e) { log("DEVELOPMENT", "ui_extra_args.json could not be read: " + e); } }
    }
    return { args: a };
}

// ---------- commands to the Driver, one at a time ----------
function send(fn, args, tag) { queue.push({ fn: fn, args: args || {}, tag: tag || fn }); pump(); }
function pump() {
    if (inflight || !queue.length) { return; }
    inflight = queue.shift();
    log("SENT", inflight.fn + (inflight.tag != inflight.fn ? " (" + inflight.tag + ")" : ""));
    outlet(0, "uicmd", encodeURIComponent(JSON.stringify({ fn: inflight.fn, args: inflight.args })));
}
function drv(enc) {
    var e;
    try { e = JSON.parse(decodeURIComponent(String(enc))); } catch (x) { return; }
    if (e.from != "controls") {            // a command from a job file: the status line follows it, nothing else changes here
        if (e.state == "running") { status("job file: " + e.text); }
        else { status("job file: " + e.fn + " " + (e.state == "done" ? "has ended" : e.text)); if (e.fn == "start_run" && e.state == "done") { runResult(readResult(e.path), true); } }
        return;
    }
    if (e.fn == "stop") { return; }
    if (e.state == "running") { if (e.fn == "start_run" || e.fn == "preflight") { status(e.text); } return; }
    var was = inflight; inflight = null;
    if (e.state == "done") {
        var r = readResult(e.path);
        if (e.fn == "preflight") { showPreflight(r); }
        else if (e.fn == "start_run") { running = false; runResult(r, false); }
        else if (e.fn == "template_check") { tmplDone(r); }
        else if (e.fn == "load_config") { cfgDone(r); }
    } else {
        if (e.fn == "start_run") { running = false; }
        status(e.text); if (was && (was.fn == "start_run" || was.fn == "preflight")) { result(was.fn + " did not run: " + e.text); }
    }
    setStart(); pump();
}
function readResult(path) { var t = path ? readText(path) : null; try { return JSON.parse(t).result || {}; } catch (x) { return { error: "the Driver's answer could not be read" }; } }

// ---------- the config and the template with its verdict ----------
function verdicts() {
    if (st.config && !cfgInfo) { send("load_config", { config: st.config }); }
    if (st.template && !tmplInfo) { send("template_check", { rack_template: st.template }); }
}
function cfgDone(r) {
    var cond = [];
    try { cond = JSON.parse(readText(st.config)).capture_conditions || []; } catch (e) { }
    cfgInfo = r.refused ? { ok: false, words: "REFUSED: " + (r.errors || []).join("; "), conditions: [] } : { ok: true, words: "accepted", conditions: cond };
    log("CONFIG", st.config + ": " + cfgInfo.words); refresh();
}
function tmplDone(r) {
    var t = r.template || {};
    tmplInfo = r.valid ? { ok: true, short: "valid", words: "This template can be used: " + base(st.template) + (t.creator ? " (saved by " + t.creator + ")." : ".") }
                       : { ok: false, short: "NOT valid", words: "This template cannot be used: " + (r.error || "no answer from the check") };
    log("TEMPLATE", st.template + ": " + tmplInfo.words); refresh();
}

// ---------- the window ----------
function openwin() {      // not "open" (see the top of this file)
    outlet(2, "open");
    outlet(3, "win", "window", "flags", "float"); outlet(3, "win", "window", "flags", "nogrow"); outlet(3, "win", "window", "flags", "nozoom");
    outlet(3, "win", "window", "size", WIN_RECT[0], WIN_RECT[1], WIN_RECT[2], WIN_RECT[3]); outlet(3, "win", "window", "exec");
    outlet(3, "win", "title", WIN_TITLE);
    wshow();
    later(400, function () { wshow(); log("WINDOW", "open asked; 0.4 s later the window is visible: " + winVisible()); });   // the texts once more when the window is up: a text given while it was closed did not wrap (stage 10, after a reopened Set)
}
function wnav(d) { wstep = Math.max(0, Math.min(STEPS.length - 1, wstep + Number(d))); wshow(); }
function wshow() {
    wset("las_wstep", STEPS[wstep]); wset("las_wcount", "Step " + (wstep + 1) + " of " + STEPS.length);
    wset("las_wverdict", st.template ? (tmplInfo ? tmplInfo.words : "The chosen template is being checked.") : "No rack template is chosen yet.");
}
function boxText(id, words, on) { return (on ? "☑  CONFIRMED:  " : "☐  not confirmed:  ") + words; }
function setBox(id, words, shown) {
    var b = wbox("las_" + id); if (!b) { return; }
    b.message("set", 0); b.message("text", boxText(id, words, false)); b.message("texton", boxText(id, words, true));
    try { b.hidden = !shown; } catch (e) { }
    b.message("active", shown ? 1 : 0);
    if (shown) { log("WINDOW", "box " + id + ": " + words); }
}
function clearBoxes(why) {
    var i; ticks = {};
    for (i = 0; i < BOXES.length; i++) { setBox(BOXES[i], "", false); }
    for (i = 0; i < 9; i++) { wset("las_r" + i, ""); }
    wset("las_summary", why); wset("las_note", "");
}
function showPreflight(R) {
    var P = R.preflight, i, k, n = 0, lines = [];
    openwinIfClosed();
    if (!P || !P.checks) { clearBoxes("Preflight could not run: " + (R.stopped || R.error || "no answer")); status("preflight could not run: " + (R.stopped || R.error || "no answer")); result("Preflight could not run."); return; }
    for (k in P.checks) {
        var c = P.checks[k], w = (c.result == "pass") ? "PASS" : (c.result == "warn" ? "WARNING" : (c.result == "fail" ? "FAILED" : "not run")), why = (c.why || []).join("; ");
        // build stage 12: W1's line carries the level it measured when the check passes (a warning or a failure already names it)
        if (k == "W1") { if (!why && c.note) { why = c.note; } log("W1", "peak_dbfs as the Driver gave it: " + c.peak_dbfs + "; result " + c.result); }
        lines.push(w + "   " + (CHECK_NAMES[k] || k) + " (" + k + ")" + (why ? ": " + why : ""));
    }
    // each line gets the height its words need (a warning's words run to several lines), one under the other
    var y = 76, rb, nl, h;
    for (i = 0; i < 9; i++) {
        nl = i < lines.length ? Math.max(1, Math.ceil(lines[i].length / 84)) : 1; h = (lines.length > 9 - 2 && nl == 1) ? 22 : 13 * nl + 9;
        rb = wbox("las_r" + i); if (rb) { rb.message("presentation_rect", 366, y, 528, h); }
        wset("las_r" + i, i < lines.length ? lines[i] : ""); y += h;
    }
    var failed = P.failed || [], warns = P.warnings || [], note = (P.racks_in_set && P.racks_in_set.note) ? P.racks_in_set.note : "";
    var cond = [], texts = {}, need = [];
    if (!st.capture) { try { cond = JSON.parse(readText(st.config)).capture_conditions || []; } catch (e0) { } }      // release 1.0.0 (Jedi, 2026-11-27; T126): in manual mode no config is used, so its capture conditions are not asked
    var shown = {};
    function want(id, words, short) { texts[id] = words; shown[id] = short || words; need.push(id); }
    ticks = {};
    for (i = 0; i < BOXES.length; i++) { setBox(BOXES[i], "", false); }
    if (cond.length) { want("w4a", "The machine is set as its config asks: " + cond.join("; ")); }
    want("w4b", "Computer sleep and drive sleep are off");
    want("w4c", "The sample rate is " + (R.sample_rate || "?") + " Hz, as I intend");
    want("w5", "I heard the test notes, or my speakers are not on Live's output device (if neither: check the Main Out routing)");      // release 1.0.0, R15 (Jedi, 2026-11-27)
    for (i = 0; i < warns.length && i < 3; i++) { want("wx" + i, "Warning " + warns[i].check + ", go on anyway: " + warns[i].why, "Warning " + warns[i].check + " (" + (CHECK_NAMES[warns[i].check] || "") + "): I have read it in the list above and want to go on anyway"); }
    for (i = 0; i < need.length; i++) { setBox(need[i], shown[need[i]], true); }
    pre = { fp: fingerprint(), ok: failed.length == 0, need: need, texts: texts, warnings: warns.map(function (x) { return x.check; }), at: P.at, sum: null, sumShown: null };
    var sum = failed.length ? "Preflight FAILED: " + failed.join(", ") + ". Start stays off until every blocking check passes."
            : (warns.length ? "Preflight passed with " + warns.length + " warning" + (warns.length == 1 ? "" : "s") + " (" + pre.warnings.join(", ") + "). Tick every box below to turn Start on."
                            : "Preflight passed. Tick every box below to turn Start on.");
    pre.sum = sum; pre.sumShown = sum;
    wset("las_summary", sum); wset("las_note", note);
    status((failed.length ? "preflight FAILED: " + failed.join(", ") + "." : "preflight done.") + (note ? " " + note : ""));
    result(sum);
}
function openwinIfClosed() { if (winVisible() !== 1) { openwin(); } }
function tick(id, v) {
    ticks[String(id)] = Number(v) ? 1 : 0;
    log("TICK", id + " = " + ticks[String(id)]);
    setStart();
}
function startState() {
    var i;
    if (running) { return "a run is in progress"; }
    if (!pre) { return "press Preflight first"; }
    if (pre.fp != fingerprint()) { return "the settings changed after preflight: press Preflight again"; }
    if (!pre.ok) { return "a blocking check failed"; }
    for (i = 0; i < pre.need.length; i++) { if (!ticks[pre.need[i]]) { return "not every box in the window is ticked"; } }
    return "";
}
function setStart() {
    var why = startState(), on = (why === "");
    var b = dbox("las_start"); if (b) { b.message("text", on ? "Start" : "Start (off)"); b.message("active", on ? 1 : 0); }
    if (on !== startOn || !inited) { log("START", on ? "enabled" : "disabled: " + why); }
    // build stage 12: with every line ticked the summary and the result line say so; with a line unticked again they go back to the preflight's own words
    if (pre && pre.sum && pre.fp == fingerprint()) { var t = on ? ALL_CONFIRMED : pre.sum; if (t !== pre.sumShown) { pre.sumShown = t; wset("las_summary", t); result(t); } }
    startOn = on;
}

// ---------- the three buttons ----------
function preflight() {
    if (running || inflight) { status("busy: wait for the Driver to finish"); return; }
    var a = buildArgs();
    if (a.error) { status("Preflight: " + a.error); return; }
    pre = null; clearBoxes("Preflight is running…"); setStart(); openwinIfClosed();
    status("preflight is running"); send("preflight", a.args);
}
function start() {
    var why = startState(), i;
    if (why) { status("Start is off: " + why); return; }
    var a = buildArgs();
    if (a.error) { status("Start: " + a.error); return; }
    var conf = { preflight_at: pre.at, ticked: [], warnings: pre.warnings };
    for (i = 0; i < pre.need.length; i++) { conf.ticked.push({ box: pre.need[i].indexOf("wx") == 0 ? pre.warnings[Number(pre.need[i].substr(2))] : (pre.need[i] == "w5" ? "W5" : "W4"), words: pre.texts[pre.need[i]] }); }
    a.args.confirmations = conf; a.args.confirmed_warnings = pre.warnings.slice();
    running = true; pre = null; clearBoxes("A run is in progress. Run Preflight again for the next run."); setStart();
    result("run started"); status("starting the run"); send("start_run", a.args);
}
function stop() { log("SENT", "stop"); status("stopping after the note that is playing…"); outlet(0, "uicmd", encodeURIComponent(JSON.stringify({ fn: "stop", args: {} }))); }
function runResult(R, fromJob) {
    var line = null, rep = R.run_folder ? readText(R.run_folder + "/_run_report.txt") : null, m;
    if (rep) { m = rep.match(/^\s*(Run (?:complete|STOPPED)[^\n\r]*)/m); if (m) { line = m[1]; } }
    if (!line) { line = R.stopped ? "Not started: " + R.stopped : (R.error ? "Not started: " + R.error : "The run has ended."); }
    result(line + (R.run_folder ? "   Report: " + tail(R.run_folder, 50) + "/_run_report.txt" : ""));
    if (!fromJob) { status("idle: the run has ended. Run Preflight again for the next run."); clearBoxes("The run has ended. Run Preflight again for the next run."); }
}

function init() {
    outlet(1, "bang");        // pattr sends what the Set holds (after a script reload the script has forgotten it)
    inited = false; queue = []; inflight = null; pre = null; ticks = {}; running = false; cfgInfo = null; tmplInfo = null; lastStatus = null; lastResult = null;
    refresh(); clearBoxes("Press Preflight on the Driver."); setStart(); inited = true;
    status("idle: choose the settings, then press Preflight"); result("no run yet");
    log("INIT", "las_ui.js " + VERSION + "; chosen " + JSON.stringify(st) + "; window visible " + winVisible());
    later(1500, verdicts);
}
function bang() { }
