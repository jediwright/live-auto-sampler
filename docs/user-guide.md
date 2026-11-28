# Live Auto-Sampler: user guide

This guide covers version 1.0.0. Read the README first for what you need and how to install.

## 1. The rack template you save once

The auto-sampler writes a Drum Rack file for every kit. It uses a rack preset of your own as the pattern, because no Ableton preset ships with it. You make that preset once.

The Driver's Window button opens a window that walks you through it in seven steps. In short:

1. Add an empty MIDI track and drag a Drum Rack onto it from Live's browser (Drums).
2. Drag any short sample onto one pad. A Simpler opens beside the rack. Any sample will do: it is replaced in every rack that is written.
3. On the Simpler, make sure 1-Shot is lit.
4. Save the rack, not the Simpler: on the rack's title bar, click the disk icon, type a name and confirm it.
5. On the Driver, press "Rack template…" and choose that `.adg` file. It is in your User Library under Presets / Instruments / Drum Rack. Live shows where your User Library is in its Settings, under Library.

The line beside the button then says whether the file can be used. It must hold exactly one pad with exactly one Simpler in 1-Shot mode. You can delete the track afterwards; the saved file is what counts.

Use the rack's own save button for this. Do not use "Save as Default Preset" from the context menu: the auto-sampler does not look there.

## 2. Setting up Live and the machine

**The two tracks.** A new Set's tracks are not set up for this. Set the following by hand; the preflight tells you which one is missing.
- The Driver sits on a MIDI track. Set that track's MIDI To to the port your machine is on, and to the machine's channel.
- The Recorder sits on an audio track. Set that track's Audio From to the stereo pair your machine is plugged into (for example 1/2, not a single input), and its Monitor to In.

**One audio device.** In Live's Settings, under Audio, set the input device and the output device to the same audio device. With two different devices the delay between a note and its sound can climb during a run, and files then start early, in faint sound.

This may mean you hear nothing while you capture, because your speakers are on another device. That is fine: the preflight listens for you, and one of its confirm lines covers this case.

**Before a run.**
- Turn computer sleep and drive sleep off.
- Check Live's sample rate is the one you intend. The preflight shows it and asks you to confirm.
- Stop any clip on the Driver's track.
- On the machine, set its volume where you want it and leave it there for the whole run.

**On the Roland MC-505.**
- Rx Program Change and Rx Bank Select on for Part R.
- Select Part R on the panel. The MC-505 plays notes on the part that is selected.
- EFX off for Part R.

**One thing that is Live's, not the auto-sampler's.** If a control surface is listed in Live's settings, it may announce itself in Live's status bar while racks are built in the Set. It goes away afterwards.

## 3. A first capture with the MC-505 config

All the controls are on the Driver.

1. **Machine config…** Choose `roland-mc-505.json`. The line beside it should end "accepted".
2. **Destination…** Choose the folder your captures go into. It can be on an external drive.
3. **Rack template…** Choose the template you saved (section 1). The line should end "valid".
4. **Run list.** Type the kits to capture, by the names in the config: one (`P01`), several with spaces (`P01 P14`), or a span (`P01-P26`). A kit cannot be listed twice in one run.
5. **Run name.** Type a name for this run. Each run needs a new name: the auto-sampler never overwrites, and the preflight refuses a name whose folder exists.
6. **The rack choice.**
   - ".adg racks only" (the default): one rack file per kit in the run folder.
   - ".adg racks and racks in the Set": as above, and each rack is also built on a new track in your Set. This needs Live 12.4 and takes time; the preflight tells you how long. Live responds slowly while it runs.
   - "files only": no racks.
7. **Mono Normalized files.** Off by default. Ticked, every Normalized file is mono, the sum of left and right at half level. The Raw files stay stereo.

   ![The Driver, filled in for one MC-505 kit](images/01-driver-filled.png)

8. Press **Window** to open the window, then **Preflight**. The machine plays a few test notes. Read the lines (section 5).

   ![The window after a passed preflight, before the confirm lines are ticked](images/03-preflight-passed.png)

   ![The Driver after a passed preflight](images/01-driver-after-preflight.png)

9. Tick each confirm line. When all are ticked the Driver reads "All confirmed. Press Start."

   ![The window with every confirm line ticked](images/04-preflight-confirmed.png)

   ![The Driver with Start switched on](images/05-driver-start-on.png)

10. Press **Start**. The Recorder's line shows each file as it is captured. On the test rig one MC-505 kit of 64 sounds took a little under a minute, and all 26 kits about 22 minutes.

    ![The Driver while it captures a kit](images/06-driver-capturing.png)

11. **Stop** ends the run after the note that is playing. What was captured is kept, and the report lists what was not reached.

When the run ends, the Driver reads "Run complete" and shows where the report is.

![The Driver after a finished run: 1 kit, 64 files](images/07-driver-run-complete.png)

If you change any setting after a preflight, Start goes off and the Driver reads "The settings changed after preflight: press Preflight again."

## 4. Manual mode, for any other machine

Without a config you type what the auto-sampler needs to know. Under **Capture from**, choose "Manual: kit" for a drum machine or a drum part, or "Manual: pitched" for an instrument sound.

| Field | What to type | If left empty |
|---|---|---|
| Name | The machine's name. It names the folder | Preflight stops |
| Channel | The MIDI channel, 1 to 16 | Preflight stops |
| Keys … to … | The lowest and the highest key to play, as MIDI note numbers. The note name shows beside each (C3 = 60) | Preflight stops |
| Programs | The kits or patches to select, as the machine numbers them: `1, 14`, or a range `1-8`, or both `1-8, 14`. Use commas: a list split only by spaces is refused | Nothing is selected on the machine, and one kit or patch is captured as it stands |
| Count from | Whether your machine's first program is number 1 or number 0 | 1 |
| Bank MSB, LSB | The bank select numbers, if your machine needs them | No bank is sent |
| Level keys | The key or keys of the machine's loudest sounds, for the input level check | The check keys are used |
| Spacing (pitched only) | Capture every 3rd, 6th or 12th key | 3 |
| Hold ms (pitched only) | How long each note is held | 2,000 ms |

Things to know:
- In manual mode the Run list field reads "not used: manual mode". What you type there is ignored: the Programs field does its job.
- The confirm lines do not ask about a machine config's conditions, since none is used.
- A machine may play whichever part is selected on its panel. If the preflight warns "Pitched part" in a kit run, select the drum part on the machine and press Preflight again.
- A pitched run writes files only, no racks.
- A manual run writes `_starter_config.json` into its run folder: the start of a machine config for your machine, from what you typed.

## 5. What the preflight lines mean

The preflight runs nine checks, in this order. A FAILED line keeps Start off until it is fixed. A WARNING line can be ticked to go on anyway. Each line in the window ends with a short code: B for a check that keeps Start off, W for one that warns.

A new Set often fails its first preflight like this, until the two tracks are set up (section 2). The lines say what to change.

![The window after a failed preflight: the Recorder's track is not set to In, and no test note was heard](images/02-preflight-failed.png)

| Line | What it checks | If it fails or warns |
|---|---|---|
| Live, the two tracks and the rack template (B1) | The Driver is on a MIDI track and the Recorder on an audio track; the track's MIDI channel matches the machine's; a valid template is chosen | The line says what to change |
| Driver track idle (B4) | No clip is playing on the Driver's track | Stop the clip itself, not only the transport |
| Run folder (B6) | The run name's folder does not exist yet | Give the run a new name |
| Disk space (B5) | There is room for the run, with a margin | Free space or choose another destination |
| Noise floor (W2) | Three seconds of silence are measured, and the thresholds for where a sound starts and ends are set from them | See below |
| Test note (B2) | The machine is played, and the Recorder must hear it | Check the MIDI port and channel, the machine's receive settings and the audio input |
| Pitched part (W6) | In a kit run: whether the test notes sound like one sound moved up the keyboard | See below |
| Input level (W1) | The loudest sounds are played and the peak is shown. The target is −12 to −3 dBFS | See below |
| Kit switch (B3) | Two kits of the run list are selected in turn and must sound different. With one kit in the run list it reads "not run" | Check that the machine receives program change and bank select |

**The noise floor warning.** The machine's own noise is high compared with its sounds. Tails may end sooner than they would on a quieter machine. A capture can pass every check with this warning showing: it tells you about your machine, not about a fault in the run. If your machine has line outputs, try them: the audio may be better from the line outputs than from the phones jack.

**The input level warning.** The line names the audio interface's gain. The machine's own volume is the other place to look. A clipping input fails the check: turn the gain down by what the line says.

**The pitched part warning.** The machine seems to be playing an instrument sound, not a kit. Select the drum part on the machine's panel.

**The confirm lines.** Below the checks are lines to tick before Start:
- "The machine is set as its config asks: …": the conditions the config names. For the MC-505: EFX off for Part R.
- "Computer sleep and drive sleep are off".
- "The sample rate is … Hz, as I intend".
- "I heard the test notes, or my speakers are not on Live's output device (if neither: check the Main Out routing)". Tick it if you heard the notes, or if you could not have because your speakers are on another device. If neither is true, Live's Main Out is not reaching your speakers.
- One line for each warning, to say you have read it and want to go on.

## 6. What you get

Each run makes one folder: `Destination / machine name / run name /`.

![A run folder in Finder](images/08-run-folder.png)

| In the run folder | What it is |
|---|---|
| `Raw/` | One file per sound, at the level it was captured, in a folder per kit. These are never changed |
| `Normalized/` | The same files, normalized to −1 dB true peak. The racks play these |
| `Racks/` | One Drum Rack file (`.adg`) per kit. Each pad's volume restores the machine's own balance inside the kit |
| `Safety take/` | One continuous recording of the whole run |
| `_run_report.txt` | The report (section 7) |
| `_run.json` and the `.csv` logs | Every setting and measurement of the run |
| `_starter_config.json` | Manual runs only (section 4) |

- To use a rack, drag its `.adg` file from `Racks/` into Live.

  ![A captured kit loaded in Live as a Drum Rack](images/09-rack-in-live.png)

- You can move or copy a whole run folder to another drive, or into a Live Project folder. The racks still find their samples, because each rack points to them relative to its own place. Move the run folder as a whole.
- When Live loads a rack it writes its own analysis files (`.asd`) beside the samples. They are Live's, not the auto-sampler's.

## 7. Reading the report

`_run_report.txt` opens with the result in a few lines.

- **"Run complete: N kits, N files"** or **"Run STOPPED"**, with how far it got.
- **Preflight warnings** you went on with, in their own words.
- **"No kit needs a re-run"**, or the kits to capture again, as a list ready to type into the Run list under a new run name.
- **The suggested trim:** one gain for every rack of the run, so that kits from one run sit at a workable level and keep their balance against each other.
- **The racks** that were written.

Below that:

- **Flags by kit.** A kit is listed for a re-run when one of its sounds has one of these flags:
  - `silent`: no sound was heard for this key, even on a second try. No file was written.
  - `cut_tail`: the sound was still ringing when the longest allowed recording time ran out. The file ends before the sound did.
  - `clipped`: the sound was too loud for the input. Turn the interface gain down and capture the kit again.
  - `possible_missed_switch`: the kit sounded the same as the kit before it, even after it was selected again. The machine may not have changed kits. It is marked on every sound of the kit.
  - `early_onset`: the sound arrived sooner than the preflight found possible, so the delay changed during the run. This file and others near it may start early, in faint sound.

  Two flags are counted only, and the audio is kept:
  - `late_onset`: the sound began later after its note than expected.
  - `retried`: nothing was heard on the first try, so the key was played again.

  Two more show in the report's figures:
  - `high_gain`: a very quiet sound was raised a lot to reach the common level, so its background noise is raised with it.
  - `panned`: with the mono option on, a sound that sat to the left or right now sits in the middle.
- **Levels by kit.** The loudest, the median and the quietest sound of each kit, and how each kit compares with the others.

**The delay warning.** If the report opens with "WARNING: the note-to-sound delay rose by … ms during this run", Live's audio input and output are most likely on two different audio devices. Set both to the same device and capture again. A run of one to three kits is too short to show a climb, so the absence of the warning on a short run proves nothing: check the setting itself.
