// las_fs.js - LAS Driver's file helper (Node for Max). Part of the Driver (D15).
// "check" and "mkrun": the run folder tree of spec 7.1; refuses when the run folder exists (B6).
// "normalize" (build stage 4, spec 7.3): measures the true peak of Raw files and writes the Normalized files. Raw files are only read; an existing
//   Normalized file is never overwritten.
// "replace_log": puts a rewritten log in the place of the old one by a rename (the capture log gets its true_peak_dbtp column this way). This is the
//   only op that replaces a file, and only a file of the run folder whose name starts with "_".
// "template_check" and "write_rack" (build stage 5, spec 5.3): the rack template check and one kit's .adg file, never over an existing file.
// Message in: job <path to job JSON>. Job: {id, op, ..., result: <path>}
// The result is written to job.result (never overwriting) and "done <id>" is sent out.
const fs = require("fs"), path = require("path");
let maxApi = null; try { maxApi = require("max-api"); } catch (e) { }
const seen = new Set();
const FS_VERSION = "1.0.0";
// ---- normalizing (spec 7.3, F22) ----
// True peak: 4x oversampling with a windowed-sinc interpolator, 2 * half taps per phase (256 with half 128), Kaiser window (beta 14). The peak is the
// largest of the samples themselves and the three interpolated points between each pair. As proved in P10 run 2.
function i0(x) { let s = 1, t = 1; for (let k = 1; k < 60; k++) { t *= x / (2 * k); s += t * t; } return s; }
function tpFilters(half, beta) {
    const ph = [];
    for (let p = 1; p < 4; p++) {
        const c = new Float64Array(2 * half); let sum = 0, i = 0;
        for (let k = -half + 1; k <= half; k++, i++) {
            const t = k - p / 4, w = i0(beta * Math.sqrt(Math.max(0, 1 - (t / half) * (t / half)))) / i0(beta);
            c[i] = (Math.sin(Math.PI * t) / (Math.PI * t)) * w; sum += c[i];
        }
        for (i = 0; i < c.length; i++) { c[i] /= sum; }
        ph.push(c);
    }
    return ph;
}
function peaks(x, ph, half) {       // x: Float64Array of one channel. Returns [sample peak, true peak], linear.
    const n = x.length, W = 2 * half; let sp = 0;
    for (let i = 0; i < n; i++) { const a = Math.abs(x[i]); if (a > sp) { sp = a; } }
    let pk = sp;
    const y = new Float64Array(n + 2 * W); y.set(x, W);       // zeros outside the file
    for (let p = 0; p < 3; p++) {
        const c = ph[p];
        for (let i = 0; i < n; i++) {
            let s = 0; const lo = i - half + 1 + W;
            for (let k = 0; k < W; k++) { s += y[lo + k] * c[k]; }
            if (s < 0) { s = -s; } if (s > pk) { pk = s; }
        }
    }
    return [sp, pk];
}
// Ideal band-limited interpolation at 4x: zero-padding in the frequency domain, with zeros outside the file. This is the measurement the spec names as
// the reference (6.3 criterion 3, P10). Build stage 4 found that a windowed sinc does not stay within 0.05 dB of it on MC-505 sounds with energy in the
// top kHz under half the sample rate, at 256 taps per phase or at 2048.
const twid = {};
function fftc(re, im, inverse) {          // in-place radix-2, lengths a power of two; the inverse is not scaled
    const N = re.length; let T = twid[N];
    if (!T) { T = { c: new Float64Array(N / 2), s: new Float64Array(N / 2) }; for (let i = 0; i < N / 2; i++) { T.c[i] = Math.cos(2 * Math.PI * i / N); T.s[i] = Math.sin(2 * Math.PI * i / N); } twid[N] = T; }
    for (let i = 1, j = 0; i < N; i++) { let bit = N >> 1; for (; j & bit; bit >>= 1) { j ^= bit; } j ^= bit; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let len = 2; len <= N; len <<= 1) {
        const half = len >> 1, step = N / len;
        for (let i = 0; i < N; i += len) {
            for (let j = 0, k = 0; j < half; j++, k += step) {
                const wr = T.c[k], wi = inverse ? T.s[k] : -T.s[k], a = i + j, b = a + half, tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
                re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
            }
        }
    }
}
function peaksIdeal(x, pad) {             // returns [sample peak, true peak by ideal 4x interpolation], linear
    const n = x.length; let sp = 0, N = 1;
    for (let i = 0; i < n; i++) { const a = Math.abs(x[i]); if (a > sp) { sp = a; } }
    while (N < n + 2 * pad) { N <<= 1; }
    const re = new Float64Array(N), im = new Float64Array(N); re.set(x, pad); fftc(re, im, false);
    const M = 4 * N, yr = new Float64Array(M), yi = new Float64Array(M), h = N / 2;
    for (let k = 0; k < h; k++) { yr[k] = re[k]; yi[k] = im[k]; }
    for (let k = 1; k < h; k++) { yr[M - k] = re[N - k]; yi[M - k] = im[N - k]; }
    yr[h] = re[h] * 0.5; yi[h] = im[h] * 0.5; yr[M - h] = re[h] * 0.5; yi[M - h] = -im[h] * 0.5;
    fftc(yr, yi, true);
    let pk = 0; for (let i = 0; i < M; i++) { const a = Math.abs(yr[i]); if (a > pk) { pk = a; } }
    return [sp, pk / N];
}
function readWav(p) {
    const b = fs.readFileSync(p);
    if (b.length < 44 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WAVE") { throw new Error("not a WAV file"); }
    let i = 12, fmt = null;
    while (i + 8 <= b.length) {
        const id = b.toString("latin1", i, i + 4), n = b.readUInt32LE(i + 4);
        if (id === "fmt ") { fmt = { tag: b.readUInt16LE(i + 8), ch: b.readUInt16LE(i + 10), sr: b.readUInt32LE(i + 12), bits: b.readUInt16LE(i + 22) }; }
        else if (id === "data") {
            if (!fmt) { throw new Error("no fmt chunk before the data"); }
            if (!((fmt.tag === 1 || fmt.tag === 65534) && fmt.bits === 24)) { throw new Error("not 24-bit PCM (format " + fmt.tag + ", " + fmt.bits + " bits)"); }
            let len = Math.min(n, b.length - (i + 8)); len -= len % (3 * fmt.ch);
            return { b: b, at: i + 8, frames: len / (3 * fmt.ch), ch: fmt.ch, sr: fmt.sr, bits: fmt.bits };
        }
        i += 8 + n + (n & 1);
    }
    throw new Error("no data chunk");
}
const db = (v) => 20 * Math.log10(v);
function normalizeOne(job, ph, name) {
    const src = path.join(job.raw_dir, name), dst = path.join(job.out_dir, name), t0 = Date.now();
    const row = { file: name };
    if (fs.existsSync(dst)) { row.error = "the Normalized file exists, not overwritten"; return row; }
    const w = readWav(src), n = w.frames; let ch = w.ch, sp = 0, tp = 0, data = [];
    for (let c = 0; c < ch; c++) {
        const x = new Float64Array(n);
        for (let k = 0; k < n; k++) { x[k] = w.b.readIntLE(w.at + (k * ch + c) * 3, 3) / 8388608; }
        data.push(x);
    }
    // build stage 15 (spec 7.4; Jedi, 2026-11-25): the mono option. The Normalized file is (L+R)/2 of the Raw file, which stays stereo; the file is
    // measured and given its gain as mono. panned: the level of R against L once their shapes are matched (the least-squares gain of R onto L)
    // is more than job.panned_over_db apart, or one channel is silent: the sound was placed off-centre and is now in the middle.
    if (job.mono && ch === 2) {
        const L = data[0], R = data[1], m = new Float64Array(n); let lr = 0, rr = 0, ll = 0;
        for (let k = 0; k < n; k++) { lr += L[k] * R[k]; rr += R[k] * R[k]; ll += L[k] * L[k]; m[k] = (L[k] + R[k]) / 2; }
        const d = (rr > 0 && ll > 0 && lr !== 0) ? db(Math.abs(lr / rr)) : null;
        row.raw_channels = 2; row.lr_level_diff_db = (d === null) ? null : Math.round(d * 1000) / 1000;
        row.panned = (d === null) || Math.abs(d) > job.panned_over_db;
        data = [m]; ch = 1;
    }
    for (let c = 0; c < ch; c++) {
        const r = (job.method === "ideal") ? peaksIdeal(data[c], 2048) : peaks(data[c], ph, job.half); if (r[0] > sp) { sp = r[0]; } if (r[1] > tp) { tp = r[1]; }
    }
    Object.assign(row, { sample_rate: w.sr, channels: ch, bits: w.bits, frames: n });
    if (!(sp > 0)) { row.error = "the file holds only zeros"; return row; }
    row.sample_peak_dbfs = db(sp); row.true_peak_dbtp = db(tp);
    const orig = (job.target_type === "dBFS") ? row.sample_peak_dbfs : row.true_peak_dbtp;
    row.original_peak = orig;
    if (job.measure_only) { return row; }      // build stage 13: the first pass of "one gain per patch"
    row.gain_db = (typeof job.fixed_gain_db === "number") ? job.fixed_gain_db : Math.round((job.target - orig) * 1000) / 1000;      // rounded to 0.001 dB: the logged figure is the gain applied (7.3)
    row.normalized_peak = orig + row.gain_db;
    const g = Math.pow(10, row.gain_db / 20), out = Buffer.alloc(44 + n * ch * 3); let clamped = 0;
    out.write("RIFF", 0, "latin1"); out.writeUInt32LE(36 + n * ch * 3, 4); out.write("WAVEfmt ", 8, "latin1"); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(ch, 22);
    out.writeUInt32LE(w.sr, 24); out.writeUInt32LE(w.sr * ch * 3, 28); out.writeUInt16LE(ch * 3, 32); out.writeUInt16LE(24, 34); out.write("data", 36, "latin1"); out.writeUInt32LE(n * ch * 3, 40);
    for (let c = 0; c < ch; c++) {
        const x = data[c];
        for (let k = 0; k < n; k++) {
            let v = Math.round(x[k] * 8388608 * g);
            if (v > 8388607) { v = 8388607; clamped++; } else if (v < -8388608) { v = -8388608; clamped++; }
            out.writeIntLE(v, 44 + (k * ch + c) * 3, 3);
        }
    }
    row.clamped_samples = clamped;
    row.flags = [];
    if (row.panned) { row.flags.push("panned"); }      // build stage 15, the mono option
    if (typeof job.noise_floor_dbfs === "number" && job.noise_floor_dbfs + row.gain_db > job.high_gain_over_dbfs) { row.flags.push("high_gain"); }   // 7.3
    fs.writeFileSync(dst, out, { flag: "wx" });
    row.ms = Date.now() - t0;
    return row;
}
// ---- rack files by the template method (build stage 5, spec 5.3; field rules F14, paths F27) ----
// "template_check": validates a one-pad Drum Rack template the user saved. "write_rack": writes one kit's .adg from it, never over an existing file.
const zlib = require("zlib");
const xq = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const cnt = (re, s) => { const m = s.match(re); return m ? m.length : 0; };
const TPL_ONCE = {
    "pad name": /<DrumBranchPreset Id="0">\s*<Name Value="[^"]*" \/>/gs,
    "receiving note": /<ReceivingNote Value="\d+" \/>/gs,
    "sample reference": /<SampleRef>\s*<FileRef>.*?<\/FileRef>/gs,
    "sample end": /<SampleEnd Value="\d+" \/>/gs,
    "default duration": /<DefaultDuration Value="\d+" \/>/gs,
    "last-modified date": /<LastModDate Value="\d+" \/>/gs,
    "sample part name": /<MultiSamplePart [^>]*>\s*<LomId Value="0" \/>\s*<Name Value="[^"]*" \/>/gs,
    "chain volume": /<AudioBranchMixerDevice Id="0">.*?<Volume>\s*<LomId Value="0" \/>\s*<Manual Value="[^"]*" \/>/gs,
    "Simpler volume": /<VolumeAndPan>\s*<Volume>\s*<LomId Value="0" \/>\s*<Manual Value="[^"]*" \/>/gs,
    "choke group": /<ChokeGroup Value="\d+" \/>/gs      // build stage 15
};
function checkTemplate(tpl) {       // returns {head, branch, tail, rep}; throws with a plain reason when the template cannot be used
    const rep = {}; let m = tpl.match(/Creator="([^"]*)"/); rep.creator = m ? m[1] : null; m = tpl.match(/MinorVersion="([^"]*)"/); rep.schema = m ? m[1] : null;
    if (tpl.indexOf("<DrumGroupDevice") < 0) { throw new Error("not a Drum Rack preset"); }
    const nb = cnt(/<DrumBranchPreset /g, tpl); if (nb !== 1) { throw new Error("the template must have exactly one pad (branch); it has " + nb); }
    const ns = cnt(/<OriginalSimpler /g, tpl); if (ns !== 1) { throw new Error("the template's pad must hold exactly one Simpler; found " + ns); }
    let a = tpl.indexOf('<DrumBranchPreset Id="0">'); if (a < 0) { throw new Error("the template's pad is not branch 0"); }
    a = tpl.lastIndexOf("\n", a) + 1;
    const et = "</DrumBranchPreset>"; let b = tpl.indexOf(et, a); if (b < 0) { throw new Error("the template's pad has no end"); }
    b += et.length; if (tpl[b] === "\r") { b++; } if (tpl[b] === "\n") { b++; }
    const head = tpl.slice(0, a), branch = tpl.slice(a, b), tail = tpl.slice(b);
    for (const k of Object.keys(TPL_ONCE)) { const n = cnt(TPL_ONCE[k], branch); if (n !== 1) { throw new Error("template field '" + k + "' found " + n + " times, expected 1"); } }
    const np = cnt(/<PadScrollPosition Value="\d+" \/>/g, head + tail); if (np !== 1) { throw new Error("template field 'pad scroll' found " + np + " times, expected 1"); }
    m = branch.match(/<PlaybackMode Value="(\d+)" \/>/); if (!m) { throw new Error("the template's Simpler has no playback mode field"); }
    if (m[1] !== "1") { throw new Error("the template's Simpler is not in 1-Shot mode"); }
    rep.old_end = branch.match(/<SampleEnd Value="(\d+)" \/>/)[1];
    rep.end_fields = branch.split('<End Value="' + rep.old_end + '" />').length - 1;
    rep.has_source_hint = branch.match(/<SampleRef>\s*<FileRef>.*?<\/FileRef>/s)[0].indexOf("<SourceHint ") >= 0;
    rep.template_sample_path_type = branch.match(/<SampleRef>\s*<FileRef>.*?<RelativePathType Value="(\d+)" \/>/s)[1];
    return { head, branch, tail, rep };
}
function readTemplate(p) {
    if (!p || !fs.existsSync(p)) { throw new Error("no template file at " + p); }
    let xml; try { xml = zlib.gunzipSync(fs.readFileSync(p)).toString("utf8"); } catch (e) { throw new Error("the file cannot be unpacked as a Live preset"); }
    return checkTemplate(xml);
}
const g10 = (v) => String(Number(Number(v).toPrecision(10)));
function writeRack(job) {
    // {template, out, trim_db, pads: [{note, name, part_name, frames, chain_db, rel, path}]}. Per pad (5.3): ReceivingNote = 128 - key; pad name; sample end =
    // frames - 1; default duration = frames; linear chain volume = 10^(chain_db / 20); Simpler Volume = the trim; the sample referenced two ways (7.4):
    // RelativePathType 1 with a path relative to the rack's own folder, and the absolute path. PadScrollPosition = 28 - (lowest key div 4, at most 28).
    if (fs.existsSync(job.out)) { throw new Error("the rack file exists, not overwritten: " + job.out); }
    if (!job.pads || !job.pads.length) { throw new Error("no pads"); }
    const T = readTemplate(job.template), old = T.rep.old_end;
    const pads = job.pads.slice().sort((x, y) => x.note - y.note), lowest = pads[0].note;
    const sub1 = (re, fn, s) => { let n = 0; const out = s.replace(re, (...a) => { n++; return fn(a); }); if (n !== 1) { throw new Error("field replaced " + n + " times: " + re); } return out; };
    const head = sub1(/<PadScrollPosition Value="\d+" \/>/, () => '<PadScrollPosition Value="' + (28 - Math.min(28, Math.floor(lowest / 4))) + '" />', T.head);
    const blocks = [], seen2 = new Set();
    pads.forEach((p, i) => {
        if (!(p.note >= 0 && p.note <= 127) || seen2.has(p.note)) { throw new Error("bad or repeated key " + p.note); }
        seen2.add(p.note);
        if (!(p.frames >= 1)) { throw new Error("no frames for key " + p.note); }
        if (!(p.chain_db >= -70 && p.chain_db <= 6)) { throw new Error("chain volume outside -70 to +6 dB for key " + p.note); }
        const choke = (p.choke === undefined || p.choke === null) ? 0 : p.choke;      // build stage 15: the choke group from the config, 0 = none (F4: 0 to 16)
        if (!(Number.isInteger(choke) && choke >= 0 && choke <= 16)) { throw new Error("choke group " + JSON.stringify(p.choke) + " is not 0 to 16 for key " + p.note); }
        let mtime = 0; try { mtime = Math.floor(fs.statSync(p.path).mtimeMs / 1000); } catch (e) { throw new Error("sample not found: " + p.path); }
        let x = T.branch;
        x = sub1(/<DrumBranchPreset Id="0">(\s*)<Name Value="[^"]*" \/>/s, (a) => '<DrumBranchPreset Id="' + i + '">' + a[1] + '<Name Value="' + xq(p.name) + '" />', x);
        x = sub1(/(<MultiSamplePart [^>]*>\s*<LomId Value="0" \/>\s*)<Name Value="[^"]*" \/>/s, (a) => a[1] + '<Name Value="' + xq(p.part_name) + '" />', x);
        x = x.split('<SampleEnd Value="' + old + '" />').join('<SampleEnd Value="' + (p.frames - 1) + '" />');
        x = x.split('<End Value="' + old + '" />').join('<End Value="' + (p.frames - 1) + '" />');
        x = sub1(/<DefaultDuration Value="\d+" \/>/, () => '<DefaultDuration Value="' + p.frames + '" />', x);
        x = sub1(/<LastModDate Value="\d+" \/>/, () => '<LastModDate Value="' + mtime + '" />', x);
        x = sub1(/<SampleRef>\s*<FileRef>.*?<\/FileRef>/s, (a) => {
            let s = a[0];
            s = sub1(/<RelativePathType Value="\d+" \/>/, () => '<RelativePathType Value="1" />', s);
            s = sub1(/<RelativePath Value="[^"]*" \/>/, () => '<RelativePath Value="' + xq(p.rel) + '" />', s);
            s = sub1(/<Path Value="[^"]*" \/>/, () => '<Path Value="' + xq(p.path) + '" />', s);
            s = s.replace(/<OriginalFileSize Value="\d+" \/>/, '<OriginalFileSize Value="0" />').replace(/<OriginalCrc Value="\d+" \/>/, '<OriginalCrc Value="0" />');
            return s;
        }, x);
        x = x.replace(/<SourceContext>\s*<SourceContext Id="0">.*?<\/SourceContext>\s*<\/SourceContext>/gs, "<SourceContext />");
        x = sub1(/(<VolumeAndPan>\s*<Volume>\s*<LomId Value="0" \/>\s*)<Manual Value="[^"]*" \/>/s, (a) => a[1] + '<Manual Value="' + g10(job.trim_db) + '" />', x);
        x = sub1(/(<AudioBranchMixerDevice Id="0">.*?<Volume>\s*<LomId Value="0" \/>\s*)<Manual Value="[^"]*" \/>/s, (a) => a[1] + '<Manual Value="' + g10(Math.pow(10, p.chain_db / 20)) + '" />', x);
        x = sub1(/<ReceivingNote Value="\d+" \/>/, () => '<ReceivingNote Value="' + (128 - p.note) + '" />', x);
        x = sub1(/<ChokeGroup Value="\d+" \/>/, () => '<ChokeGroup Value="' + choke + '" />', x);
        blocks.push(x);
    });
    const buf = zlib.gzipSync(Buffer.from(head + blocks.join("") + T.tail, "utf8"));
    // build stage 10 (Jedi, 2026-11-25): a run folder that has lost its Racks/ folder gets it back; a rack file is still never overwritten ("wx")
    const rdir = path.dirname(job.out); let madeDir = false;
    if (path.basename(rdir) === "Racks" && !fs.existsSync(rdir) && fs.existsSync(path.dirname(rdir))) { fs.mkdirSync(rdir); madeDir = true; }
    fs.writeFileSync(job.out, buf, { flag: "wx" });
    return { out: job.out, racks_folder_created: madeDir, pads: pads.length, bytes: buf.length, lowest_key: lowest, pad_scroll_field: 28 - Math.min(28, Math.floor(lowest / 4)), template: T.rep };
}
function offered(model, run) { let n = 2; while (fs.existsSync(path.join(model, run + " (" + n + ")"))) { n++; } return run + " (" + n + ")"; }
function handle(jobPath) {
    let job; try { job = JSON.parse(fs.readFileSync(String(jobPath), "utf8")); } catch (e) { if (maxApi) { maxApi.post("LAS fs: cannot read job " + jobPath + ": " + e); } return; }
    if (seen.has(job.id)) { if (maxApi) { maxApi.outlet("done", job.id); } return; }
    seen.add(job.id);
    const R = { id: job.id, op: job.op, fs_version: FS_VERSION, node: process.version, platform: process.platform, os_release: require("os").release(), created: [], refused: false };
    try {
        let model = null, run = null;
        if (job.op === "check" || job.op === "mkrun") {
            if (!fs.existsSync(job.destination) || !fs.statSync(job.destination).isDirectory()) { throw new Error("destination does not exist: " + job.destination); }
            fs.accessSync(job.destination, fs.constants.W_OK);
            model = path.join(job.destination, job.model); run = path.join(model, job.run);
            R.run_folder = run;
        }
        if (job.op === "check") {
            R.exists = fs.existsSync(run);
            if (R.exists) { R.offered_name = offered(model, job.run); }
            try { R.free_bytes = Number(fs.statfsSync(job.destination).bavail) * Number(fs.statfsSync(job.destination).bsize); } catch (e) { }
        } else if (job.op === "mkrun") {
            if (!fs.existsSync(model)) { fs.mkdirSync(model); R.created.push(model); }
            try { fs.mkdirSync(run); R.created.push(run); }          // not recursive: fails with EEXIST when the run folder is there
            catch (e) {
                if (e.code !== "EEXIST") { throw e; }
                R.refused = true; R.reason = "run folder exists"; R.offered_name = offered(model, job.run);
            }
            if (!R.refused) {
                for (const s of (job.no_racks ? ["Raw", "Normalized", "Safety take"] : ["Raw", "Normalized", "Racks", "Safety take"])) { const p = path.join(run, s); fs.mkdirSync(p); R.created.push(p); }
                for (const k of job.kits) { for (const s of ["Raw", "Normalized"]) { const p = path.join(run, s, k); fs.mkdirSync(p); R.created.push(p); } }
            }
        } else if (job.op === "normalize") {
            // {raw_dir, out_dir, files: [names], target, target_type: "dBTP" | "dBFS", method: "ideal" | "fir", half, beta (fir only), noise_floor_dbfs, high_gain_over_dbfs}
            const ph = (job.method === "ideal") ? null : tpFilters(job.half, job.beta), t0 = Date.now(); R.rows = [];
            if (!fs.existsSync(job.out_dir)) { throw new Error("no Normalized folder: " + job.out_dir); }
            if (job.one_gain) {       // build stage 13, pitched runs: measure every file first; the gain that takes the loudest to the target is applied to all
                let mx = null; const mjob = Object.assign({}, job, { measure_only: true });
                for (const name of job.files) { try { const mr = normalizeOne(mjob, ph, name); if (!mr.error && (mx === null || mr.original_peak > mx)) { mx = mr.original_peak; } } catch (e) { } }
                if (mx === null) { throw new Error("one gain per patch: no file could be measured"); }
                job.fixed_gain_db = Math.round((job.target - mx) * 1000) / 1000; R.one_gain_db = job.fixed_gain_db; R.loudest_original_peak = mx;
            }
            for (const name of job.files) { let row; try { row = normalizeOne(job, ph, name); } catch (e) { row = { file: name, error: String(e) }; } R.rows.push(row); }
            R.total_ms = Date.now() - t0;
        } else if (job.op === "replace_log") {
            // {from, to}: both in one folder; "to" must be a log of a run (its name starts with "_") and "from" must be "to" + ".new"
            if (path.dirname(job.from) !== path.dirname(job.to) || path.basename(job.to).charAt(0) !== "_" || job.from !== job.to + ".new") { throw new Error("replace_log: not a log and its .new file"); }
            if (!fs.existsSync(job.from) || !fs.existsSync(job.to)) { throw new Error("replace_log: file missing"); }
            fs.renameSync(job.from, job.to); R.replaced = job.to;
        } else if (job.op === "template_check") {
            R.template = readTemplate(job.template).rep;
        } else if (job.op === "write_rack") {
            R.rack = writeRack(job);
        } else { throw new Error("unknown op " + job.op); }
    } catch (e) { R.error = String(e); }
    try { fs.writeFileSync(job.result, JSON.stringify(R, null, 1), { flag: "wx" }); } catch (e) { if (maxApi) { maxApi.post("LAS fs: cannot write result: " + e); } }
    if (maxApi) { maxApi.outlet("done", job.id); }
}
// build stage 10: a work folder in the system's temporary folder, for the job and status files of commands that come from the controls
function workdir() {
    try { const d = path.join(require("os").tmpdir(), "live-auto-sampler-work"); fs.mkdirSync(d, { recursive: true }); maxApi.outlet("workdir", d); }
    catch (e) { maxApi.post("LAS fs: cannot make the work folder: " + e); }
}
if (maxApi) { maxApi.addHandler("job", handle); maxApi.addHandler("workdir", workdir); maxApi.outlet("ready"); }
else if (process.argv[2]) { handle(process.argv[2]); }
