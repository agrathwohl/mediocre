/**
 * abc2midi-llm fork directive reference.
 * Injected into agents when --abc2midi points at the fork binary.
 */

export const FORK_DIRECTIVES_REFERENCE = `## abc2midi-llm Fork — Custom Directive Extensions (Pneuma Engine)

These directives are available when using the abc2midi-llm fork binary (passed via --abc2midi).
They are part of the sonic toolbox available to you — reach for them when they serve the music, not by default.

### %%PNEUMA — Temporal Liberation

Apply organic timing variations to MIDI output. Place in the tune body.

| Directive            | Parameters              | Effect                                                                           |
| -------------------- | ----------------------- | -------------------------------------------------------------------------------- |
| \`%%PNEUMA humanize\`  | \`N\` (integer ticks)     | Add random jitter of ±N ticks to note onsets                                     |
| \`%%PNEUMA heartbeat\` | \`V\` (float 0.0-1.0)     | Sinusoidal tempo modulation (respiratory sinus arrhythmia). 8 quarter note cycle |
| \`%%PNEUMA drift\`     | \`R\` (float, e.g. 0.015) | Cumulative random-walk timing drift per beat, soft-clamped at ±4%                |
| \`%%PNEUMA free\`      | \`start\` or \`end\`        | Toggle free time: durations become ±20% random suggestions                       |
| \`%%PNEUMA rubato\`    | up to 16 floats         | Per-beat stretch factors (e.g. \`1.15 0.9 0.95 1.0\`)                              |

### %%ENSEMBLE — Inter-Voice Timing Offset

Add micro-timing offsets so voices sound like musicians playing together.

| Directive           | Parameters          | Effect                                                               |
| ------------------- | ------------------- | -------------------------------------------------------------------- |
| \`%%ENSEMBLE offset\` | \`N\` (signed ticks)  | Global default onset shift (positive=late, negative=early)           |
| \`%%ENSEMBLE jitter\` | \`N\` (integer ticks) | Random per-note jitter of ±N ticks                                   |
| \`%%ENSEMBLE voice\`  | \`N\` (signed ticks)  | Per-voice constant offset (negative=drives beat, positive=lays back) |

### %%BREATH — Automatic Rest Insertion

Insert micro-rests at phrase boundaries so the piece breathes.

| Directive        | Parameters          | Effect                                     |
| ---------------- | ------------------- | ------------------------------------------ |
| \`%%BREATH auto\`  | \`N\` (integer ticks) | Insert N-tick micro-rest at every bar line |
| \`%%BREATH bars\`  | \`N\` (integer)       | Breath only every N bars                   |
| \`%%BREATH after\` | \`N\` (integer ticks) | Also breath after notes > N ticks duration |
| \`%%BREATH off\`   |                     | Disable breath insertion                   |

### %%GRAVITY — Phrase-Level Weight

Apply phrase-level dynamics (heavier openings, lighter middles, stretched endings).

| Directive          | Parameters         | Effect                                                  |
| ------------------ | ------------------ | ------------------------------------------------------- |
| \`%%GRAVITY phrase\` | \`N\` (integer bars) | Set phrase length                                       |
| \`%%GRAVITY weight\` | up to 16 floats    | Velocity multiplier per bar (e.g. \`1.15 1.0 0.95 0.85\`) |
| \`%%GRAVITY agogic\` | up to 16 floats    | Duration multiplier per bar (agogic accent)             |
| \`%%GRAVITY off\`    |                    | Disable gravity                                         |

### %%ARTICULATE — Context-Aware Note Length

Adjust note durations based on musical context.

| Directive                | Parameters      | Effect                                           |
| ------------------------ | --------------- | ------------------------------------------------ |
| \`%%ARTICULATE auto\`      |                 | Enable all rules with defaults                   |
| \`%%ARTICULATE repeated\`  | \`F\` (float 0-2) | Scale repeated pitch duration (e.g. \`0.8\` = 80%) |
| \`%%ARTICULATE leap\`      | \`F\` (float 0-2) | Scale duration after large intervals (>4th)      |
| \`%%ARTICULATE phraseend\` | \`F\` (float 0-2) | Scale duration before rest/barline               |
| \`%%ARTICULATE staccato\`  | \`F\` (float 0-1) | Set staccato note duration ratio                 |
| \`%%ARTICULATE off\`       |                 | Disable articulation rules                       |

### %%DYNAMICS — Smooth Velocity Interpolation

Instead of instant dynamic jumps, velocities glide over N notes.

| Directive               | Parameters                       | Effect                                          |
| ----------------------- | -------------------------------- | ----------------------------------------------- |
| \`%%DYNAMICS curve\`      | \`linear/exponential/logarithmic\` | Set interpolation curve                         |
| \`%%DYNAMICS transition\` | \`N\` (notes, default 8)           | Notes to interpolate over                       |
| \`%%DYNAMICS attack\`     | \`F\` (float, default 1.0)         | Velocity multiplier for first note after change |
| \`%%DYNAMICS off\`        |                                  | Disable smooth dynamics                         |

### %%SPECTRAL — Velocity-Dependent Timbral Shift

Map velocity to MIDI CC messages for brightness/filter control.

| Directive         | Parameters            | Effect                                                                   |
| ----------------- | --------------------- | ------------------------------------------------------------------------ |
| \`%%SPECTRAL tilt\` | \`F\` (float, e.g. 0.3) | Pitch bend proportional to velocity (louder=brighter)                    |
| \`%%SPECTRAL cc\`   | \`N F\` (CC#, scale)    | Emit CC N with value = velocity × F (e.g. \`cc 74 0.5\` for filter cutoff) |
| \`%%SPECTRAL off\`  |                       | Disable spectral mappings                                                |

### %%SPATIAL — Inter-Group Timing Offset

Simulate physical distance between groups of voices.

| Directive         | Parameters         | Effect                                          |
| ----------------- | ------------------ | ----------------------------------------------- |
| \`%%SPATIAL group\` | \`X voices N,N,...\` | Define group X with voice numbers               |
| \`%%SPATIAL delay\` | \`X Y N\`            | Set N milliseconds delay between groups X and Y |

### %%TRANSFORM — Cross-Voice Algorithmic Transformation

Read note data from a source voice, apply operations, and replace target voice content.
Target voices need NO placeholder notes — content is generated from source at render time.

| Directive                | Parameters                   | Effect                                               |
| ------------------------ | ---------------------------- | ---------------------------------------------------- |
| \`%%TRANSFORM source\`     | \`N\` (voice number)           | Set source voice; containing voice becomes target    |
| \`%%TRANSFORM target\`     | \`N\` (voice number, optional) | Explicitly set the target voice (default: containing voice) |
| \`%%TRANSFORM retrograde\` |                              | Reverse the note sequence                            |
| \`%%TRANSFORM invert\`     |                              | Mirror pitches around axis                           |
| \`%%TRANSFORM invertaxis\` | \`N\` (MIDI pitch, default 60) | Set inversion axis (middle C)                        |
| \`%%TRANSFORM fragment\`   | \`F\` (float 0.0-1.0)          | Probabilistic note dropping (F = fraction surviving) |
| \`%%TRANSFORM pitchshift\` | \`N\` (semitones ±)            | Transpose all pitches                                |
| \`%%TRANSFORM timescale\`  | \`F\` (float)                  | Scale all note/rest durations                        |
| \`%%TRANSFORM delay\`      | \`N\` (bars)                   | Prepend N bars of rests                              |
| \`%%TRANSFORM off\`        |                              | Disable transform                                    |

### %%SHADOW — Reactive Voice Following

Generate a derived voice from a source with musical intelligence about HOW to follow.
Target voices need NO placeholder notes — content is generated from source at render time.

| Directive               | Parameters                       | Effect                                                                                   |
| ----------------------- | -------------------------------- | ---------------------------------------------------------------------------------------- |
| \`%%SHADOW source\`       | \`N\` (voice number)               | Set source voice; containing voice becomes shadow target                                 |
| \`%%SHADOW mode\`         | \`mirror/contradict/comment\`      | Mirror (close following), Contradict (inverted motion), Comment (sparse phrase-boundary) |
| \`%%SHADOW probability\`  | \`F\` (float 0.0-1.0, default 0.7) | Fraction of source notes generating shadow notes                                         |
| \`%%SHADOW transpose\`    | \`N\` (semitones ±)                | Fixed transposition offset                                                               |
| \`%%SHADOW delay\`        | \`N\` (bars)                       | Prepend N bars of rests                                                                  |
| \`%%SHADOW invertmotion\` |                                  | Invert melodic direction                                                                 |
| \`%%SHADOW intervallock\` | \`N\` (semitones)                  | Lock shadow at fixed interval from source                                                |
| \`%%SHADOW off\`          |                                  | Disable shadow                                                                           |

### %%GHOSTTRANCE — Generative Melody-Follower Swarm

Designate one melody voice and up to 16 follower voices. Followers track the melody but
stochastically "depart" into their own (or a secondary voice's) material, then rejoin.
Follower content is generated at render time.

| Directive                  | Parameters            | Effect                                                                  |
| -------------------------- | --------------------- | ----------------------------------------------------------------------- |
| \`%%GHOSTTRANCE melody\`     |                       | Mark the containing voice as the melody all followers track             |
| \`%%GHOSTTRANCE follower\`   |                       | Mark the containing voice as a follower of the melody                   |
| \`%%GHOSTTRANCE departprob\` | \`F\` (float, def 0.12) | Probability a follower departs from the melody                          |
| \`%%GHOSTTRANCE departmin\`  | \`N\` (int, def 2)      | Minimum length of a departure                                           |
| \`%%GHOSTTRANCE departmax\`  | \`N\` (int, def 8)      | Maximum length of a departure                                           |
| \`%%GHOSTTRANCE secondary\`  | \`N\` (voice number)    | Use voice N's notes as the follower's departure material (default: own) |
| \`%%GHOSTTRANCE off\`        |                       | Disable ghosttrance                                                     |

### %%GLISS — Continuous Pitch Trajectories & Glissandos

Emit smooth pitch-bend glides (auto-configuring RPN 0 pitch-bend range up to 48 semitones) without manual pitch-bend spam.

| Directive             | Parameters                         | Effect                                                                         |
| --------------------- | ---------------------------------- | ------------------------------------------------------------------------------ |
| \`%%GLISS range\`       | \`N\` (int 1-48, default 12)         | Set channel pitch-bend range in semitones (emits RPN 0)                        |
| \`%%GLISS curve\`       | \`linear/exponential/logarithmic\`   | Shape of pitch-bend trajectory                                                 |
| \`%%GLISS portamento\`  | \`F\` (float 0.0-1.0)                | Continuous legato glide fraction between consecutive pitches (0 = off)         |
| \`%%GLISS off\`         |                                    | Disable automatic portamento (inline \`!gliss!\` still works per-note)           |
| \`!gliss!\` / \`!glissando!\` | inline decoration before a note | Continuous departure glide from this note straight into the next pitch         |
| \`!slide!\`             | inline decoration before a note    | Short upward scoop (-1.5 semitones) into the marked note                       |

### %%GROOVE / %%METER — Sub-Bar Swing & Polymetric Accent Cycles

Warp sub-beat swing with zero cumulative barline drift and drive sub-bar or cross-bar polymetric accent cycles.

| Directive          | Parameters                       | Effect                                                                          |
| ------------------ | -------------------------------- | ------------------------------------------------------------------------------- |
| \`%%GROOVE swing\`   | \`F [grid]\` (float 0.50-0.75)     | Swing off-beats (0.50=straight, 0.667=triplet swing); optional grid 4/8/16/32   |
| \`%%GROOVE grid\`    | \`4/8/16/32\`                      | Subdivision denominator for swing and weights (default 8)                       |
| \`%%METER weight\`   | up to 32 floats                  | Per-subdivision velocity weight inside each bar (e.g. 7/8 as \`1.2 0.8 1.1 0.8 1.15 0.8 0.75\`) |
| \`%%METER cycle\`    | \`[N] <floats>\`                   | Repeating accent cycle independent of barlines (e.g. 5-step polymeter over 4/4) |
| \`%%GROOVE off\` / \`%%METER off\` |                    | Disable swing and accent cycles                                                 |

### What Each Layer Does

- **PNEUMA** — organic/biological timing: humanize, drift, heartbeat, free, rubato
- **ENSEMBLE** — inter-voice micro-timing offsets
- **BREATH** — micro-rests at phrase boundaries
- **GRAVITY** — phrase-level velocity/agogic weighting
- **ARTICULATE** — context-aware note length
- **DYNAMICS** — smooth velocity interpolation between marks
- **SPECTRAL** — velocity-mapped timbral shift (CC / pitch bend)
- **SPATIAL** — inter-group timing offsets for physical space
- **GLISS** — continuous pitch-bend trajectories, portamento, and multi-octave \`!gliss!\`
- **GROOVE / METER** — zero-drift sub-beat swing and bar-independent polymetric accent cycles
- **TRANSFORM** — derive a voice algorithmically from a source (retrograde, invert, fragment, …)
- **SHADOW** — reactive voice that follows / contradicts / comments on a source
- **GHOSTTRANCE** — melody plus a stochastic follower swarm
`;
