# Live Auto-Sampler

Live Auto-Sampler is a set of Max for Live devices that samples a hardware drum machine or synth for you. It selects each kit or patch on the machine over MIDI, plays every key, records each sound to its own file, normalizes the files, and writes an Ableton Drum Rack for each kit. A preflight checks your setup before any run, and a report tells you afterwards what was captured and what to capture again.

It ships with no audio and no Ableton presets. You record your own machine, and you save your own rack template once.

Version 1.0.0.

Also listed on [maxforlive.com](https://maxforlive.com/library/device/17498/live-auto-sampler).

![The Driver after a passed preflight, set for one MC-505 kit](docs/images/05-driver-start-on.png)

*Not affiliated with Ableton or Roland.

## What you need

- Ableton Live with Max for Live: Live Suite, or Live Standard with the Max for Live add-on. Live 12.4.16 is the only version tested.
- A MIDI interface with a port to your machine.
- An audio interface with the machine's outputs connected to two inputs.
- For kits: a machine that plays one sound per key on one MIDI channel. Machines that answer program change can be captured kit after kit in one run.

## What it has been tested on

Please read this before you rely on it.

- **Tested:** macOS, Ableton Live 12.4.16, at 48,000 Hz.
- **Machines:** a Roland MC-505 from its machine config (all 26 preset rhythm sets), and a Roland MC-303 in manual mode. The config also lists the MC-505's 20 user rhythm sets. They were not tested.
- **Racks built in the Set** (an option, off by default): tested on Live 12.4.16 only. It needs Live 12.4. The `.adg` rack files are written either way.
- **Untested:** Windows. Any Live version other than 12.4.16. If you run it there, the preflight still runs; please report what you find.
- **LAS SysEx,** the helper device for machines whose config sends setup SysEx: its 1.0.0 file was loaded once in Live 12.4.16 and answered the Driver's preflight. It has not yet sent SysEx to a machine, because the MC-505 config sends none and does not need it.

## Install

1. [Download the latest release](https://github.com/jediwright/live-auto-sampler/releases/latest) and unzip it. Keep the folder as it is: the three devices and the five script files in `devices/` must stay together.
2. Put the folder where you keep such things. Your Live User Library is a good place; anywhere on your disk works.
3. In a Live Set, drag `LAS Driver 1.0.0.amxd` onto a MIDI track and `LAS Recorder 1.0.0.amxd` onto an audio track.
4. `machine-configs/` holds the config for the Roland MC-505. For any other machine, use manual mode: no config is needed.

Then follow the [user guide](docs/user-guide.md): it takes you through the rack template, the setup and a first capture.

## Known limits

- When Live's audio input and output are on two different audio devices, the delay between a note and its sound can climb during a long run, and files can start early, in faint sound. Set both to the same device. The report warns when it sees the climb, but a run of one to three kits is too short to show one.
- Some files may start a little early, in faint sound, even on a steady rig. The report counts them.
- A machine may play whichever part is selected on its panel. The preflight warns when a kit run seems to be playing a pitched part.

## Coming in 1.1.0

In progress, no date yet:

- Synth patch capture for the MC-505: all 512 preset patches (banks A–D), recorded on every key across the 505's full range.
- A playable Sampler instrument for each patch, built from a Sampler template you save once. Sampler comes with Live Suite, or is sold separately.
- Manual-mode pitched runs can write Sampler instruments too.
- The kit config stays the same as in 1.0.0.

Follow progress or ask for features in [Issues](https://github.com/jediwright/live-auto-sampler/issues).

## Your recordings and the machine maker's rights

A machine's maker may limit what you may do with recordings of its sounds. Each machine config carries a rights notice, and it is written into every run's `_run.json`. For the Roland MC-505 the notice is this project's summary of the owner's manual (pages 13 and 203), not Roland's own words:

> Roland's MC-505 owner's manual forbids sampling its sounds for any purpose other than making your own music. Do not distribute these recordings.

This project distributes no audio. Check your own machine's manual before you share what you record.

## Licence

- Everything in this project is under the MIT licence, except the machine configs and their tone lists. See `LICENSE`.
- The machine configs and their tone lists: CC0 1.0. See `machine-configs/LICENSE`. The config schema in that folder is MIT.
- Tone and kit names are Roland's, reproduced to identify the sounds. CC0 covers this project's own work in those files.
- This project is not affiliated with or endorsed by Roland or Ableton.

## Contributing a machine config

A config is one JSON file that describes a machine: its channel, its keys, its banks and programs. If you have captured a machine in manual mode, the run leaves a `_starter_config.json` you can build on. `tools/validate_config.py` checks a config against the schema; it needs Python 3 and the `jsonschema` package (`pip install jsonschema`). Pull requests are welcome: see the pull request template. Changes to the devices and scripts are not accepted yet, because the files that build the devices are not part of this project. Machine configs are welcome. Contributions come in under the same licences as the files they add to.

## Questions and reports

Open an issue on GitHub: https://github.com/jediwright/live-auto-sampler/issues
