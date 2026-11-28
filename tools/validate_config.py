#!/usr/bin/env python3
"""Validates a machine config against machine-config.schema.json plus the rules JSON Schema cannot state.
usage: validate_config.py <config.json> [--schema path]   exit 0 = valid, 1 = invalid (reasons printed)"""
import csv, json, os, sys
import jsonschema
def choke_map(cfg):
    """Build stage 15 (spec 8.2; Jedi, 2026-11-25): {file_id: {key: group}} for the kits each choke group applies to, and the reasons a config is refused:
    an unknown bank name or file_id in a group's scope; a key outside the note range of the part of a kit the group applies to; a key in two groups
    that apply to the same kit. Group n is entry n (from 1); a scope that is absent means all kits; pitched programs are not kits."""
    parts = {p["id"]: p for p in cfg.get("parts", [])}; kits = {}; errs = []
    for b in cfg.get("banks", []):
        for g in b.get("programs", []):
            pt = parts.get(b["part"])
            if pt and g.get("mode", pt["mode"]) == "kit": kits[g["file_id"]] = (b["name"], pt)
    allids = {g["file_id"] for b in cfg.get("banks", []) for g in b.get("programs", [])}; banks = {b["name"] for b in cfg.get("banks", [])}
    m = {}
    for gi, G in enumerate(cfg.get("choke_groups", []), 1):
        bad = ["choke group %d: unknown bank %s" % (gi, x) for x in G.get("banks", []) if x not in banks] + ["choke group %d: unknown file_id %s" % (gi, x) for x in G.get("programs", []) if x not in allids]
        errs += bad
        if bad: continue
        for fid, (bn, pt) in kits.items():
            if "banks" in G and bn not in G["banks"]: continue
            if "programs" in G and fid not in G["programs"]: continue
            for k in G["notes"]:
                lo, hi = pt["note_range"]
                if not lo <= k <= hi:
                    e = "choke group %d: key %d is outside the range of part %s" % (gi, k, pt["id"])
                    if e not in errs: errs.append(e)
                    continue
                h = m.setdefault(fid, {})
                if k in h and h[k] != gi:
                    e = "key %d is in choke groups %d and %d for the same kit" % (k, h[k], gi)
                    if e not in errs: errs.append(e)
                    continue
                h[k] = gi
    return m, errs
def sysex_errors(cfg):
    """Build stage 16 (spec 8.2; S4; the words approved by Jedi at 22:03), the same words as las_driver.js: hex bytes separated by spaces, F0 first,
    F7 last, data bytes 00 to 7F between them."""
    import re
    sx = cfg.get("setup_sysex")
    if sx is None: return []
    if not isinstance(sx, list): return ["setup_sysex is not a list"]
    E = []
    for i, s in enumerate(sx, 1):
        w = "setup_sysex %d: %s " % (i, json.dumps(s))
        if not isinstance(s, str) or not re.fullmatch(r"[0-9A-Fa-f]{2}( [0-9A-Fa-f]{2})*", s): E.append(w + "is not hex bytes separated by spaces"); continue
        b = [int(x, 16) for x in s.split(" ")]
        if b[0] != 0xF0: E.append(w + "does not start with F0"); continue
        if len(b) < 2 or b[-1] != 0xF7: E.append(w + "does not end with F7"); continue
        if len(b) < 3: E.append(w + "has nothing between F0 and F7"); continue
        bad = [k for k in range(1, len(b) - 1) if b[k] > 0x7F]
        if bad: E.append(w + "byte %d is %02X, over 7F" % (bad[0] + 1, b[bad[0]]))
    return E
def check(cfg_path, schema_path=None):
    here = os.path.dirname(os.path.abspath(__file__))
    schema = json.load(open(schema_path or os.path.join(here, "..", "machine-configs", "machine-config.schema.json")))
    errs = []
    try: cfg = json.load(open(cfg_path))
    except Exception as e: return ["not JSON: %s" % e]
    v = jsonschema.Draft7Validator(schema)
    # build stage 16: setup_sysex is judged by sysex_errors, with the Driver's words, not by the schema's pattern
    errs += ["schema: %s at /%s" % (e.message, "/".join(map(str, e.path))) for e in v.iter_errors(cfg) if not (len(e.path) and e.path[0] == "setup_sysex")]
    errs += sysex_errors(cfg)
    if errs: return errs
    parts = {p["id"]: p for p in cfg["parts"]}
    if len(parts) != len(cfg["parts"]): errs.append("duplicate part id")
    for p in cfg["parts"]:
        lo, hi = p["note_range"]
        if lo > hi: errs.append("part %s: note_range low above high" % p["id"])
        for k in ("silent_notes", "pitched_notes", "check_notes"):
            for n in p.get(k, []):
                if not lo <= n <= hi: errs.append("part %s: %s holds %d outside note_range" % (p["id"], k, n))
    ids, names = [], []
    for b in cfg["banks"]:
        names.append(b["name"])
        if b["part"] not in parts: errs.append("bank %s: unknown part %s" % (b["name"], b["part"]))
        nums = [g["number"] for g in b["programs"]]
        if len(set(nums)) != len(nums): errs.append("bank %s: duplicate program number" % b["name"])
        ids += [g["file_id"] for g in b["programs"]]
    if len(set(names)) != len(names): errs.append("duplicate bank name")
    dup = sorted({i for i in ids if ids.count(i) > 1})
    if dup: errs.append("file_id not unique: %s" % ", ".join(dup))
    hp = cfg.get("level_hints", {}).get("program")   # spec 8.2, D22: the kit in which B2 and W1 play their notes
    if hp is not None:
        hit = [(b, g) for b in cfg["banks"] for g in b["programs"] if g["file_id"] == hp]
        if not hit: errs.append("level_hints.program %s is not a file_id of this config" % hp)
        else:
            b, g = hit[0]
            if g.get("mode", parts.get(b["part"], {}).get("mode")) != "kit": errs.append("level_hints.program %s is not a kit" % hp)
    _, ce = choke_map(cfg); errs += ce
    tones = cfg_path[:-5] + ".tones.csv"
    if os.path.exists(tones):
        if not cfg.get("name_source"): errs.append("name_source is required when a tones CSV ships")
        rd = csv.reader(open(tones, newline=""))
        head = next(rd)
        if head != ["bank", "program", "note", "group", "name"]: errs.append("tones CSV columns are %s" % head)
        else:
            bank = {b["name"]: b for b in cfg["banks"]}; seen = set()
            for i, r in enumerate(rd, 2):
                if len(r) != 5: errs.append("tones CSV line %d: %d fields" % (i, len(r))); continue
                if r[0] not in bank: errs.append("tones CSV line %d: unknown bank %s" % (i, r[0])); continue
                try: prog, note = int(r[1]), int(r[2])
                except ValueError: errs.append("tones CSV line %d: program or note not a number" % i); continue
                if prog not in [g["number"] for g in bank[r[0]]["programs"]]: errs.append("tones CSV line %d: program %d not in bank" % (i, prog))
                lo, hi = parts[bank[r[0]]["part"]]["note_range"]
                if not lo <= note <= hi: errs.append("tones CSV line %d: note %d outside note_range" % (i, note))
                if (r[0], prog, note) in seen: errs.append("tones CSV line %d: repeated bank, program, note" % i)
                seen.add((r[0], prog, note))
                if not r[4]: errs.append("tones CSV line %d: empty name" % i)
    return errs
if __name__ == "__main__":
    sp = sys.argv[sys.argv.index("--schema") + 1] if "--schema" in sys.argv else None
    e = check(sys.argv[1], sp)
    print("VALID" if not e else "INVALID\n  " + "\n  ".join(e[:40]))
    sys.exit(1 if e else 0)
