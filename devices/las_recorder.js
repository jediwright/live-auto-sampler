// las_recorder.js - LAS Recorder (Max for Live audio effect), build stage 4.
// Job (spec 5.1, D15): listen; write the Raw file of each slot and the safety take, nothing else on disk;
// report each slot's onset, length, sample peak and flags to the Driver.
// Slot edges (F24): the gen~ patcher records every slot continuously into buffer~ las_rec_slot and counts
// onset and decay in samples; this script then cuts the file from that recording at the detected samples.
// Where a file starts (D17, spec 5.2): riseIndex() walks back from the onset through the recorded samples.
// Comparing two sounds (spec 5.2 step 2.2 and 9.1 B3): a slot can be held in memory under a tag instead of being written; "compare" gives
// the normalized cross-correlation at the best lag between the same keys of two tags; "commit" writes a held slot as its file.
// W6 (spec 9.2, D23; stage 4): "w6" tells whether held check keys are the same sound moved up by the distance between the keys (a pitched part).
// Send/receive names (spec 5.1): set at run time from the token the Driver sends on "las_hello", so they are unique per loaded Set.
autowatch = 0;
inlets = 1;
outlets = 6;   // 0 sfrecord~ (safety take)  1 gen~ params  2 to Driver  3 buffer~ las_rec_out  4 buffer~ las_rec_slot  5 send/receive names
var VERSION = "1.0.0";
// Build stage 10: a status line and an input level on the device (spec section 9). The level shown is the signal the Recorder records.
var devDir = null, levelMax = -200, lastUi = "";
function rlog(s) {          // development only: written when the dev hook has named its folder
    if (!devDir) { return; }
    var f = new File(devDir + "ui_log_recorder.txt", "readwrite", "TEXT");
    if (!f.isopen) { f = new File(devDir + "ui_log_recorder.txt", "write", "TEXT"); }
    if (!f.isopen) { return; }
    f.position = f.eof; f.writeline(stamp() + "  " + s); f.eof = f.position; f.close();
}
function devdir(d) { devDir = String(d); }
function ui(t) { if (t == lastUi) { return; } lastUi = t; try { var b = this.patcher.getnamed("las_status"); if (b) { b.message("set", t); } } catch (e) { } rlog("STATUS " + t); }
function level(v) {         // the peak of the last 200 ms, linear, from the patcher
    var d = db(Number(v)); if (d > levelMax) { levelMax = d; }
    try { var b = this.patcher.getnamed("las_level"); if (b) { b.message("set", "Level: " + (d < -119 ? "silence" : d.toFixed(1) + " dBFS")); } } catch (e) { }
}
function uiOp(m) {
    if (m.op == "setup") { ui("set up for a run"); }
    else if (m.op == "slot") { levelMax = -200; ui(m.probe ? "listening: a test note" : (m.file ? "recording: " + String(m.file).replace(/^.*\//, "") : "recording: a check key")); }
    else if (m.op == "measure") { ui("measuring the noise floor"); }
    else if (m.op == "take_start") { ui("the safety take is running"); }
    else if (m.op == "take_stop") { ui("idle: the run has ended"); }
    else if (m.op == "abort") { ui("idle: stopped"); }
}
var REC_ID = "rec" + Math.floor(Math.random() * 1e9) + "_" + (new Date()).getTime();   // tells two Recorders in one Set apart
var boundToken = null;
var CHUNK = 8192;
var ready = false, slotBuf = null, outBuf = null, resBuf = null;
var S = null;          // settings from the Driver's "setup"
var cur = null;        // slot or measurement in progress
var held = {};         // tag -> { note: { L, R, n } }: cut slots kept in memory (check keys, before they are written or dropped)
var statusPath = null, current = null, keep = [], apiLines = [], apiLogPath = null;

function p2(n) { return (n < 10 ? "0" : "") + n; }
function stamp() { var d = new Date(); return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + "_" + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds()); }
function db(v) { return v > 0 ? 20 * Math.log(v) / Math.LN10 : -200; }
function lin(d) { return Math.pow(10, d / 20); }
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
    if (!f.isopen) { post("LAS Recorder: cannot open for write: " + path + "\n"); return false; }
    f.eof = 0;
    var i = 0, n = text.length;
    while (i < n) { f.writestring(text.substr(i, 4000)); i += 4000; }
    f.eof = f.position; f.close();
    return true;
}
function fileExists(path) { var f = new File(path, "read"); var ok = f.isopen; if (ok) { f.close(); } return ok; }
function fileSize(path) { var f = new File(path, "read"); if (!f.isopen) { return -1; } var n = f.eof; f.close(); return n; }
function later(ms, fn) {
    var t = new Task(function () { try { fn(); } catch (e) { fail(e); } });
    keep.push(t); if (keep.length > 200) { keep.shift(); }
    t.schedule(ms);
    return t;
}
function errText(e) { return String(e) + (e && e.lineNumber ? " line " + e.lineNumber : ""); }
function fail(e) {
    post("LAS Recorder error: " + errText(e) + "\n");
    toDriver({ op: "error", where: "recorder", error: errText(e), serial: cur ? cur.serial : null });
    if (current && statusPath) { writeText(statusPath, JSON.stringify({ id: current.id, role: "recorder", fn: current.fn, state: "error", error: errText(e), at: stamp() })); }
}
function toDriver(o) { outlet(2, encodeURIComponent(JSON.stringify(o))); }
function sampleRate() { var v = resBuf.peek(1, 15, 1); return (v instanceof Array) ? v[0] : v; }
function vectorSize() { var v = resBuf.peek(1, 14, 1); return (v instanceof Array) ? v[0] : v; }
function apilog(s) { if (!apiLogPath) { return; } apiLines.push(stamp() + " " + s); writeText(apiLogPath, apiLines.join("\n") + "\n"); }
function g1(api, k) { apilog("about to: get " + k + " on " + api.unquotedpath); var v = api.get(k); apilog("done: " + v); return (v && v.length == 1) ? v[0] : v; }

function init() {
    slotBuf = new Buffer("las_rec_slot"); outBuf = new Buffer("las_rec_out"); resBuf = new Buffer("las_rec_res");
    ready = true; cur = null; held = {};
    outlet(1, "test", 0);
    ui("idle: waiting for the Driver");
    post("LAS Recorder " + VERSION + " ready\n");
}

function applyParams() {
    var sr = sampleRate(), t = S.test || null;
    outlet(1, "onthr", lin(S.onset_threshold_dbfs));
    outlet(1, "decthr", lin(S.decay_threshold_dbfs));
    outlet(1, "tailthr", lin(S.tail_threshold_dbfs));
    outlet(1, "hold", Math.round(S.decay_hold_ms * sr / 1000));
    outlet(1, "maxlen", Math.round(S.max_slot_ms * sr / 1000));
    outlet(1, "timeout", Math.round(S.onset_timeout_ms * sr / 1000));
    outlet(1, "test", t ? 1 : 0);
}
function testParams(t) {
    outlet(1, "tamp", t.tamp); outlet(1, "tdelay", t.tdelay); outlet(1, "tlen", t.tlen); outlet(1, "ttau", t.ttau); outlet(1, "tattack", t.tattack || 0);
    outlet(1, "tbed", t.tbed || 0); outlet(1, "tgap", t.tgap || 0);
    outlet(1, "tfreq", t.tfreq || 1000); outlet(1, "tnoise", t.tnoise || 0);
}

// ---- per-Set names (spec 5.1). The Driver broadcasts its token on the fixed name "las_hello"; this Recorder then
// listens and answers only on names that carry the token. A Recorder in the middle of a slot keeps its names.
function hello(enc) {
    try {
        if (!ready) { return; }
        var m = JSON.parse(decodeURIComponent(String(enc)));
        if (m.op != "bind" || !/^[A-Za-z0-9_]+$/.test(String(m.token))) { return; }
        if (cur && boundToken && boundToken != m.token) { return; }
        boundToken = m.token;
        outlet(5, "rcv", "set", "las_d2r_" + m.token);
        outlet(5, "rrt", "set", "las_d2r_rt_" + m.token);
        outlet(5, "snd", "send", "las_r2d_" + m.token);
        toDriver({ op: "bound", bid: m.bid, token: m.token, rec_id: REC_ID, version: VERSION, sample_rate: sampleRate(), vector_size: vectorSize(), slot_buffer_ms: slotBuf.length(), busy: !!cur });
    } catch (e) { fail(e); }
}

// ---- where a file starts (D17, spec 5.2) ----
// Walk back from the onset to the end of the last stretch of at least quiet_ms in which every sample (both channels)
// is under the start threshold; the sound rises out of the noise at the next sample. Never earlier than the earliest
// moment a sound can arrive: the note-on plus the latency B2 measured, less earliest_margin_ms.
// Build stage 18 (13.1 item 35): the Driver gives the latency in force with each slot of a run (c.latency_ms) and sets c.early_rule.
// A slot whose onset is before the limit is early: the delay has dropped since it was measured. Its limit is then the note-on,
// since a sound cannot arrive before its note. The Driver lowers the latency from the next slot on.
function riseIndex(res, sr, c) {
    var onset = res.onset, R = { rise: onset, why: "rule_off" };
    if (S.start_rule != "rise" || S.start_threshold_dbfs === undefined || S.start_threshold_dbfs === null) { return R; }
    var thr = lin(S.start_threshold_dbfs), Q = Math.max(1, Math.round(S.quiet_ms * sr / 1000)), lim = 0;
    var lat = (c && c.latency_ms !== null && c.latency_ms !== undefined) ? c.latency_ms : S.latency_ms;
    R.latency_ms = (lat === undefined) ? null : lat;
    if (res.nidx >= 0 && lat !== null && lat !== undefined) {
        lim = res.nidx + Math.round((lat - S.earliest_margin_ms) * sr / 1000);
        if (c && c.early_rule && onset < lim) { R.early = true; R.before_limit = lim - onset; lim = res.nidx; }
    }
    lim = Math.max(0, Math.min(lim, onset));
    R.limit_index = lim;
    var lo = Math.max(0, lim - Q), n = onset - lo, i, q = 0, a, b, L, Rr;
    if (n <= 0) { R.rise = lim; R.why = "earliest_limit"; return R; }
    L = slotBuf.peek(1, lo, n); Rr = slotBuf.peek(2, lo, n); if (n == 1) { L = [L]; Rr = [Rr]; }
    for (i = n - 1; i >= 0; i--) {                      // i is the index of the sample lo + i; count the quiet run that ends at each sample
        a = L[i] < 0 ? -L[i] : L[i]; b = Rr[i] < 0 ? -Rr[i] : Rr[i]; if (b > a) { a = b; }
        if (a < thr) { q++; if (q >= Q) { break; } } else { q = 0; }
    }
    if (q >= Q) {
        // the run of Q quiet samples found first when walking back starts at lo + i; it may extend further back, but its end is what matters:
        // the last quiet sample of that run is lo + i + (run length so far) - 1, and the sound rises at the sample after it
        var end = lo + i + Q - 1, k;
        for (k = end + 1 - lo; k < n; k++) { a = L[k] < 0 ? -L[k] : L[k]; b = Rr[k] < 0 ? -Rr[k] : Rr[k]; if (b > a) { a = b; } if (a < thr) { end = lo + k; } else { break; } }
        R.rise = Math.max(end + 1, lim); R.why = (end + 1 >= lim) ? "quiet_stretch" : "earliest_limit";
    } else { R.rise = lim; R.why = "earliest_limit"; }
    if (R.rise > onset) { R.rise = onset; }
    return R;
}

// ---- comparing two sounds (spec 5.2 step 2.2, 9.1 B3) ----
// fft(): in-place radix-2 FFT of the complex array (re, im), length a power of two; inverse is not scaled.
var fftTab = null;
function fftTables(N) {
    if (fftTab && fftTab.N == N) { return fftTab; }
    var c = new Array(N / 2), s = new Array(N / 2), rev = new Array(N), bits = 0, i, r, x, b;
    for (i = 0; i < N / 2; i++) { c[i] = Math.cos(2 * Math.PI * i / N); s[i] = Math.sin(2 * Math.PI * i / N); }
    while ((1 << bits) < N) { bits++; }
    for (i = 0; i < N; i++) { r = 0; x = i; for (b = 0; b < bits; b++) { r = (r << 1) | (x & 1); x >>= 1; } rev[i] = r; }
    fftTab = { N: N, c: c, s: s, rev: rev };
    return fftTab;
}
function fft(re, im, inverse) {
    var N = re.length, T = fftTables(N), c = T.c, s = T.s, rev = T.rev, i, j, k, len, half, step, tr, ti, wr, wi, a, b;
    for (i = 0; i < N; i++) { j = rev[i]; if (j > i) { tr = re[i]; re[i] = re[j]; re[j] = tr; tr = im[i]; im[i] = im[j]; im[j] = tr; } }
    for (len = 2; len <= N; len <<= 1) {
        half = len >> 1; step = N / len;
        for (i = 0; i < N; i += len) {
            for (j = 0, k = 0; j < half; j++, k += step) {
                wr = c[k]; wi = inverse ? s[k] : -s[k]; a = i + j; b = a + half;
                tr = re[b] * wr - im[b] * wi; ti = re[b] * wi + im[b] * wr;
                re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
            }
        }
    }
}
// nccBestLag(): normalized cross-correlation of two mono signals at the best lag within +-maxLag samples.
// c[k] = sum of y[n + k] * x[n], divided by sqrt(energy of x * energy of y); a positive lag means y's sound sits later.
function nccBestLag(x, y, maxLag) {
    var n1 = x.length, n2 = y.length, N = 1, i, ex = 0, ey = 0, a, b;
    if (!n1 || !n2) { return null; }
    while (N < n1 + n2) { N <<= 1; }
    var xr = new Array(N), xi = new Array(N), yr = new Array(N), yi = new Array(N);
    for (i = 0; i < N; i++) { xr[i] = i < n1 ? x[i] : 0; xi[i] = 0; yr[i] = i < n2 ? y[i] : 0; yi[i] = 0; }
    for (i = 0; i < n1; i++) { ex += x[i] * x[i]; }
    for (i = 0; i < n2; i++) { ey += y[i] * y[i]; }
    fft(xr, xi, false); fft(yr, yi, false);
    for (i = 0; i < N; i++) { a = yr[i] * xr[i] + yi[i] * xi[i]; b = yi[i] * xr[i] - yr[i] * xi[i]; xr[i] = a; xi[i] = b; }
    fft(xr, xi, true);
    var best = -Infinity, bk = 0, L = Math.min(maxLag, N / 2 - 1), k;
    for (k = 0; k <= L; k++) { if (xr[k] > best) { best = xr[k]; bk = k; } }
    for (k = N - L; k < N; k++) { if (xr[k] > best) { best = xr[k]; bk = k - N; } }
    return { ncc: (best / N) / (Math.sqrt(ex * ey) + 1e-30), lag: bk };
}
function monoOf(h, W) { var n = Math.min(h.n, W), m = new Array(n), i; for (i = 0; i < n; i++) { m[i] = h.L[i] + h.R[i]; } return m; }   // L + R, the first W samples
function compareHeld(m) {
    var sr = sampleRate(), t0 = (new Date()).getTime(), vals = [], A = held[m.a] || {}, B = held[m.b] || {}, i, note, ha, hb, r;
    var W = Math.round(S.ms_window_ms * sr / 1000), ML = Math.round(S.ms_max_lag_ms * sr / 1000);
    for (i = 0; i < m.keys.length; i++) {
        note = m.keys[i]; ha = A[note]; hb = B[note];
        if (!ha || !hb) { vals.push({ note: note, comparable: false }); continue; }
        r = nccBestLag(monoOf(ha, W), monoOf(hb, W), ML);
        if (!r) { vals.push({ note: note, comparable: false }); continue; }
        vals.push({ note: note, comparable: true, ncc: r.ncc, lag_ms: r.lag * 1000 / sr, frames_a: Math.min(ha.n, W), frames_b: Math.min(hb.n, W) });
    }
    return { values: vals, compute_ms: (new Date()).getTime() - t0 };
}

// ---- W6: is a check key the same sound as its neighbour, moved up by the distance between the keys? (spec 9.2, D23; build stage 4) ----
// A pitched part does that; a kit does not. The measure does not rest on note length or level: it looks at a fixed stretch after the onset,
// inside the time the key is held. Each sound: L + R; frames of P.frame_ms starting P.w0_ms after the onset, every P.hop_ms, ending by P.w1_ms.
// Each frame: Hann window, magnitude spectrum, read on a pitch scale (P.cent-cent steps from P.fmin to P.fmax), in log, nothing counted lower than
// P.floor_db under the frame's strongest point, its own envelope (a moving average P.smooth_cents wide) taken off, mean taken off.
// The figure for two keys: the normalized correlation of all frames together, with the lower key's spectra moved up by the key distance
// (the best within P.tol_cents of it). Worked out in build stage 4 on recordings of three Part 2 patches and the 26 kits of the reference capture.
function w6Feature(h, sr, P) {
    var N = P.nfft, n = Math.round(P.frame_ms * sr / 1000), frames = [], a, i, j, st, re, im, half = N / 2, mag = new Array(half + 1);
    var npts = Math.ceil(1200 * Math.log(P.fmax / P.fmin) / Math.LN2 / P.cent - 1e-9), k = (Math.floor(P.smooth_cents / P.cent)) | 1, hw = (k - 1) / 2;
    var on = (h.on === undefined || h.on === null) ? 0 : h.on;
    for (a = P.w0_ms; a + P.frame_ms <= P.w1_ms + 1e-9; a += P.hop_ms) {
        st = on + Math.round(a * sr / 1000); re = new Array(N); im = new Array(N);
        for (i = 0; i < N; i++) { re[i] = 0; im[i] = 0; }
        for (i = 0; i < n; i++) { j = st + i; if (j >= 0 && j < h.n) { re[i] = (h.L[j] + h.R[j]) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1))); } }
        fft(re, im, false);
        for (i = 0; i <= half; i++) { mag[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]); }
        var v = new Array(npts), pk = 0, pos, i0, fr;
        for (i = 0; i < npts; i++) {
            pos = P.fmin * Math.pow(2, i * P.cent / 1200) * N / sr; i0 = Math.floor(pos); fr = pos - i0;
            v[i] = (i0 >= half) ? mag[half] : mag[i0] + fr * (mag[i0 + 1] - mag[i0]);
            if (v[i] > pk) { pk = v[i]; }
        }
        var ls = new Array(npts), fl = pk * Math.pow(10, P.floor_db / 20), cum = new Array(npts + 1), lo, hi, s, mean = 0;
        if (pk <= 0) { for (i = 0; i < npts; i++) { ls[i] = 0; } frames.push(ls); continue; }
        for (i = 0; i < npts; i++) { ls[i] = Math.log(v[i] > fl ? v[i] : fl); }
        cum[0] = 0; for (i = 0; i < npts; i++) { cum[i + 1] = cum[i] + ls[i]; }
        var out = new Array(npts);
        for (i = 0; i < npts; i++) {            // moving average of k points, the ends padded with the end values
            lo = i - hw; hi = i + hw; s = 0;
            if (lo < 0) { s += -lo * ls[0]; lo = 0; }
            if (hi > npts - 1) { s += (hi - (npts - 1)) * ls[npts - 1]; hi = npts - 1; }
            s += cum[hi + 1] - cum[lo];
            out[i] = ls[i] - s / k; mean += out[i];
        }
        mean /= npts; for (i = 0; i < npts; i++) { out[i] -= mean; }
        frames.push(out);
    }
    return frames;
}
function w6Corr(A, B, d) {      // B against A moved up by d steps
    var num = 0, ea = 0, eb = 0, f, i, n, u, v;
    for (f = 0; f < A.length; f++) {
        n = A[f].length;
        for (i = 0; i < n - Math.abs(d); i++) {
            if (d >= 0) { u = A[f][i]; v = B[f][i + d]; } else { u = A[f][i - d]; v = B[f][i]; }
            num += u * v; ea += u * u; eb += v * v;
        }
    }
    return num / (Math.sqrt(ea * eb) + 1e-30);
}
function w6Pair(A, B, semis, P) {
    var d0 = Math.round((100 * semis - P.tol_cents) / P.cent), d1 = Math.round((100 * semis + P.tol_cents) / P.cent), d, c, best = -2, bd = d0;
    for (d = d0; d <= d1; d++) { c = w6Corr(A, B, d); if (c > best) { best = c; bd = d; } }
    return { ncc: best, shift_cents: bd * P.cent, at_zero: w6Corr(A, B, 0) };
}
function w6Held(m) {
    var sr = sampleRate(), t0 = (new Date()).getTime(), H = held[m.tag] || {}, keys = m.keys.slice().sort(function (x, y) { return x - y; }), F = {}, vals = [], i, r;
    for (i = 0; i < keys.length; i++) { if (H[keys[i]]) { F[keys[i]] = w6Feature(H[keys[i]], sr, m.params); } }
    for (i = 0; i + 1 < keys.length; i++) {
        if (!F[keys[i]] || !F[keys[i + 1]]) { vals.push({ a: keys[i], b: keys[i + 1], comparable: false }); continue; }
        r = w6Pair(F[keys[i]], F[keys[i + 1]], keys[i + 1] - keys[i], m.params);
        vals.push({ a: keys[i], b: keys[i + 1], semitones: keys[i + 1] - keys[i], comparable: true, ncc: r.ncc, shift_cents: r.shift_cents, at_zero: r.at_zero, onset_frame_a: H[keys[i]].on, onset_frame_b: H[keys[i + 1]].on });
    }
    return { values: vals, compute_ms: (new Date()).getTime() - t0 };
}

// ---- messages from the Driver ----
function dmsg(enc) {
    try {
        if (!ready) { return; }
        var m = JSON.parse(decodeURIComponent(String(enc)));
        uiOp(m);
        if (m.op == "hello") {
            toDriver({ op: "reply", rid: m.rid, version: VERSION, rec_id: REC_ID, sample_rate: sampleRate(), vector_size: vectorSize(), slot_buffer_ms: slotBuf.length(), busy: !!cur });
        } else if (m.op == "setup") {
            S = m.settings;
            var need = S.max_slot_ms + S.arm_lead_ms + 1000;
            if (slotBuf.length() < need) { outlet(4, "size", need + 1000); }
            applyParams();
            later(150, function () { toDriver({ op: "reply", rid: m.rid, sample_rate: sampleRate(), slot_buffer_ms: slotBuf.length(), slot_buffer_channels: slotBuf.channelcount() }); });
        } else if (m.op == "slot") {
            cur = { serial: m.serial, file: m.file || "", probe: !!m.probe, hold: m.hold || null, dump: m.dump || null, note: m.note,
                    early_rule: !!m.early_rule, latency_ms: (m.latency_ms === undefined) ? null : m.latency_ms };
            if (m.test) { testParams(m.test); }
        } else if (m.op == "measure") {
            cur = { serial: m.serial, measure: true, rid: m.rid, ms: m.ms, dump: m.dump || null };
            var n = Math.round(m.ms * sampleRate() / 1000);
            outlet(1, "test", 0); outlet(1, "onthr", 100); outlet(1, "timeout", n); outlet(1, "maxlen", n);
            outlet(1, "arm", m.serial);
        } else if (m.op == "take_start") {
            if (fileExists(m.path)) { toDriver({ op: "reply", rid: m.rid, error: "safety take file exists: " + m.path }); return; }
            outlet(0, "samptype", "int24"); outlet(0, "open", m.path); outlet(0, 1);
            toDriver({ op: "reply", rid: m.rid, recording: m.path });
        } else if (m.op == "take_stop") {
            outlet(0, 0);
            later(300, function () { toDriver({ op: "reply", rid: m.rid, stopped: true, bytes: m.path ? fileSize(m.path) : null }); });
        } else if (m.op == "track") {
            apiLogPath = m.api_log || null;
            toDriver({ op: "reply", rid: m.rid, track: trackInfo(m) });
        } else if (m.op == "compare") {
            var cr = compareHeld(m); cr.op = "reply"; cr.rid = m.rid; toDriver(cr);
        } else if (m.op == "w6") {
            var wr = w6Held(m); wr.op = "reply"; wr.rid = m.rid; toDriver(wr);
        } else if (m.op == "commit") {            // write a held slot as its file
            var hc = held[m.tag] ? held[m.tag][m.note] : null;
            if (!hc) { toDriver({ op: "reply", rid: m.rid, error: "nothing held under " + m.tag + " for note " + m.note }); return; }
            writeCut(hc, m.file, function (err, w) {
                if (err) { toDriver({ op: "reply", rid: m.rid, error: err }); return; }
                toDriver({ op: "reply", rid: m.rid, peak_dbfs: w.peak_dbfs, clipped: (w.peak_dbfs >= S.clip_dbfs), file_bytes: w.file_bytes, frames: hc.n });
            });
        } else if (m.op == "hold_move") {
            held[m.to] = held[m.from] || {}; delete held[m.from];
            toDriver({ op: "reply", rid: m.rid, moved: true });
        } else if (m.op == "hold_drop") {
            delete held[m.tag];
            toDriver({ op: "reply", rid: m.rid, dropped: true });
        } else if (m.op == "abort") {
            cur = null;
        }
    } catch (e) { fail(e); }
}

// B1, Recorder half: the track this device sits on. Reads only, unless m.set is given (routing, as in block 1).
function trackInfo(m) {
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
    if (m.set) {
        setDict("input_routing_type", parse("available_input_routing_types"), m.set.input_type);
        setDict("input_routing_channel", parse("available_input_routing_channels"), m.set.input_channel);
        apilog("about to: set current_monitoring_state 0"); tr.set("current_monitoring_state", 0); apilog("done");
    }
    R.name = String(g1(tr, "name"));
    R.has_audio_input = g1(tr, "has_audio_input");
    R.has_midi_input = g1(tr, "has_midi_input");
    R.input_type = parse("input_routing_type");
    R.input_channel = parse("input_routing_channel");
    R.monitoring = g1(tr, "current_monitoring_state");
    R.arm = g1(tr, "arm");
    return R;
}

// ---- the gen~ patcher reports a finished slot ----
function slotdone() {
    if (cur && !cur.measure) { rlog("SLOT " + cur.serial + " done; highest level shown during it: " + levelMax.toFixed(1) + " dBFS"); }
    try {
        if (!ready || !cur) { return; }
        var r = resBuf.peek(1, 0, 8), c = cur;
        var res = { serial: r[0], reason: r[1], onset: r[2], end: r[3], last: r[4], pk: r[5], nidx: r[6] };
        if (res.serial != c.serial) { fail("slot serial mismatch: expected " + c.serial + ", got " + res.serial); cur = null; return; }
        if (c.measure) { measured(c, res); return; }
        finishSlot(c, res);
    } catch (e) { fail(e); }
}

function measured(c, res) {
    var sr = sampleRate(), n = res.end + 1, skip = Math.min(Math.round(0.1 * sr), Math.floor(n / 4));
    var ch, pos, cnt, part, i, v, a, sum, pk = 0, rms = [], dc = [];
    for (ch = 1; ch <= 2; ch++) {
        sum = 0; var s1 = 0;
        for (pos = skip; pos < n; pos += CHUNK) {
            cnt = Math.min(CHUNK, n - pos); part = slotBuf.peek(ch, pos, cnt); if (cnt == 1) { part = [part]; }
            for (i = 0; i < cnt; i++) { v = part[i]; s1 += v; sum += v * v; a = v < 0 ? -v : v; if (a > pk) { pk = a; } }
        }
        rms.push(db(Math.sqrt(sum / (n - skip)))); dc.push(s1 / (n - skip));
    }
    cur = null;
    if (S) { applyParams(); }
    if (c.dump && !fileExists(c.dump)) { outlet(4, "filetype", "wave"); outlet(4, "format", "int24"); outlet(4, "dither", 0); outlet(4, "quantization", 0); outlet(4, "writewave", c.dump); }   // development check of W2
    toDriver({ op: "reply", rid: c.rid, frames: n - skip, first_frame: skip, end_frame: n, skipped_frames: skip, sample_rate: sr, rms_dbfs_l: rms[0], rms_dbfs_r: rms[1], rms_dbfs: Math.max(rms[0], rms[1]), peak_dbfs: db(pk), dc_l: dc[0], dc_r: dc[1] });
}

function finishSlot(c, res) {
    var sr = sampleRate();
    var out = { op: "slotdone", serial: c.serial, reason: res.reason, sample_rate: sr, noteon_index: res.nidx, onset_index: res.onset, end_index: res.end,
                onset_ms: (res.onset >= 0 && res.nidx >= 0) ? (res.onset - res.nidx) * 1000 / sr : null, gen_peak_dbfs: db(res.pk) };
    if (sr != S.sample_rate) { out.error = "sample rate changed from " + S.sample_rate + " to " + sr; cur = null; toDriver(out); return; }
    if (res.reason == 3 || res.onset < 0) { out.silent = true; cur = null; toDriver(out); return; }
    var pre = Math.round(S.preroll_ms * sr / 1000), pad = Math.round(S.tail_pad_ms * sr / 1000), fade = Math.round(S.fade_ms * sr / 1000);
    var rs = riseIndex(res, sr, c);
    out.early_onset = !!rs.early; out.latency_used_ms = (rs.latency_ms === undefined) ? null : rs.latency_ms; out.before_limit_ms = rs.early ? rs.before_limit * 1000 / sr : null;
    out.rise_index = rs.rise; out.rise_why = rs.why; out.limit_index = (rs.limit_index === undefined) ? null : rs.limit_index; out.lead_in_ms = (res.onset - rs.rise) * 1000 / sr;
    var start = Math.max(0, rs.rise - pre), recorded = res.end + 1;
    var endx = (res.reason == 1) ? Math.min(recorded, res.last + 1 + pad) : recorded;
    var n = endx - start;
    out.cut_tail = (res.reason != 1); out.start_index = start; out.frames = n; out.length_ms = n * 1000 / sr; out.preroll_frames = res.onset - start;
    function reply() { cur = null; toDriver(out); }
    if (!c.hold && !c.dump && (c.probe || !c.file)) { reply(); return; }
    var h = readCut(start, n);
    h.on = res.onset - start;   // where the onset sits in the cut (W6 measures from it)
    if (c.hold) { if (!held[c.hold]) { held[c.hold] = {}; } held[c.hold][c.note] = h; out.held = c.hold; }
    function main() {
        if (c.hold || c.probe || !c.file) { reply(); return; }
        writeCut(h, c.file, function (err, w) {
            if (err) { out.error = err; } else { out.peak_dbfs = w.peak_dbfs; out.clipped = (w.peak_dbfs >= S.clip_dbfs); out.file_bytes = w.file_bytes; }
            reply();
        });
    }
    if (c.dump) { writeCut(h, c.dump, function (err, w) { if (err) { out.dump_error = err; } else { out.dump = c.dump; } main(); }); }   // a development copy (test notes, discarded check captures)
    else { main(); }
}
// The cut part of the slot recording, both channels, as it will be written (before the fade).
function readCut(start, n) {
    var L = [], Rr = [], pos, cnt, a, b, i;
    for (pos = 0; pos < n; pos += CHUNK) {
        cnt = Math.min(CHUNK, n - pos); a = slotBuf.peek(1, start + pos, cnt); b = slotBuf.peek(2, start + pos, cnt); if (cnt == 1) { a = [a]; b = [b]; }
        for (i = 0; i < cnt; i++) { L.push(a[i]); Rr.push(b[i]); }
    }
    return { L: L, R: Rr, n: n };
}
// Writes a cut as a 24-bit WAV with the fade of fade_ms at its end; never over an existing file. done(error, { peak_dbfs, file_bytes }).
function writeCut(h, file, done) {
    var n = h.n, fade = Math.round(S.fade_ms * sampleRate() / 1000);
    if (fileExists(file)) { done("file exists, not overwritten: " + file); return; }
    outlet(3, "sizeinsamps", n);
    var tries = 0;
    function waitSize() {
        tries++;
        if (outBuf.framecount() != n) { if (tries > 200) { done("output buffer did not resize to " + n + " (is " + outBuf.framecount() + ")"); return; } later(5, waitSize); return; }
        if (outBuf.channelcount() != 2) { done("output buffer has " + outBuf.channelcount() + " channels"); return; }
        var ch, pos, cnt, part, i, a, pk = 0, kk = Math.min(fade, n), f0 = n - kk, g, src;
        for (ch = 1; ch <= 2; ch++) {
            src = (ch == 1) ? h.L : h.R;
            for (pos = 0; pos < n; pos += CHUNK) {
                cnt = Math.min(CHUNK, n - pos); part = src.slice(pos, pos + cnt);
                for (i = 0; i < cnt; i++) {
                    if (pos + i >= f0) { g = (kk > 1) ? 1 - (pos + i - f0) / (kk - 1) : 0; part[i] = part[i] * g; }
                    a = part[i] < 0 ? -part[i] : part[i]; if (a > pk) { pk = a; }
                }
                outBuf.poke(ch, pos, part);
            }
        }
        outlet(3, "filetype", "wave"); outlet(3, "format", "int24"); outlet(3, "dither", 0); outlet(3, "quantization", 0);
        outlet(3, "writewave", file);
        var w = 0;
        function waitFile() {
            w++;
            var sz = fileSize(file);
            if (sz < 44 + n * 6) { if (w > 400) { done("file not complete after write: " + file + " (" + sz + " bytes)"); return; } later(5, waitFile); return; }
            done(null, { peak_dbfs: db(pk), file_bytes: sz });
        }
        later(2, waitFile);
    }
    later(2, waitSize);
}

// ---- commands (development hook or a later control surface) ----
function command(path) {
    var cmd;
    try { cmd = JSON.parse(readText(path)); } catch (e) { post("LAS Recorder: bad command file\n"); return; }
    current = cmd; statusPath = path.replace(/[^\/]*$/, "") + "status/status_recorder_" + cmd.id + ".json";
    try {
        var R = { id: cmd.id, role: "recorder", fn: cmd.fn, state: "done", at: stamp() };
        if (cmd.fn == "info") {
            R.result = { version: VERSION, rec_id: REC_ID, bound_token: boundToken, vector_size: vectorSize(), max_version: String(max.version), sample_rate: sampleRate(), slot_buffer_ms: slotBuf.length(), slot_buffer_frames: slotBuf.framecount(),
                         held_tags: (function () { var a = [], k; for (k in held) { a.push(k); } return a; })(), slot_buffer_channels: slotBuf.channelcount(), out_buffer_channels: outBuf.channelcount(), res_buffer_frames: resBuf.framecount() };
        } else { R.state = "error"; R.error = "unknown command " + cmd.fn; }
        writeText(statusPath, JSON.stringify(R));
    } catch (e) { fail(e); }
}
function bang() { }
