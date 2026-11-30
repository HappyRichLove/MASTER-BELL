/**
 * MASTER JAPA Engine v1.0.1
 * Pure deterministic DSP Voice-Activity Phrase Detector & 108-Bead Mala State Machine.
 * Supports natural mid-mantra micro-pauses (e.g. "Ом намо бхагавате [pause] Васудевайа")
 * via short-phrase accumulation (WAIT_PART) and 1-mantra full-phrase calibration.
 * Zero external dependencies. Safe for Browser (global `window.MasterJapaEngine`) and Node.js (`module.exports`).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MasterJapaEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function median(values) {
    if (!values || values.length === 0) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0
      ? (sorted[mid - 1] + sorted[mid]) * 0.5
      : sorted[mid];
  }

  function percentile(values, p) {
    if (!values || values.length === 0) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const idx = clamp(Math.floor((sorted.length - 1) * p), 0, sorted.length - 1);
    return sorted[idx];
  }

  /**
   * Computes RMS and vocal-band energy ratio from Web Audio buffers.
   * Vocal band targets 95 Hz - 2400 Hz where fundamental + core mantra formants live.
   */
  function analyzeAudioFrame(timeDomainBuffer, freqBuffer, sampleRate, fftSize) {
    let sumSq = 0;
    const n = timeDomainBuffer.length;
    if (timeDomainBuffer instanceof Float32Array) {
      for (let i = 0; i < n; i++) {
        const s = timeDomainBuffer[i];
        sumSq += s * s;
      }
    } else {
      for (let i = 0; i < n; i++) {
        const s = (timeDomainBuffer[i] - 128) / 128;
        sumSq += s * s;
      }
    }
    const rms = n > 0 ? Math.sqrt(sumSq / n) : 0;

    let voiceRatio = 1.0;
    if (freqBuffer && freqBuffer.length > 0 && sampleRate > 0 && fftSize > 0) {
      const binHz = sampleRate / fftSize;
      const lowBin = Math.max(1, Math.floor(95 / binHz));
      const highBin = Math.min(freqBuffer.length - 1, Math.ceil(2400 / binHz));
      let voiceEnergy = 0;
      let totalEnergy = 0;
      for (let b = 1; b < freqBuffer.length; b++) {
        const v = freqBuffer[b];
        const e = v * v;
        totalEnergy += e;
        if (b >= lowBin && b <= highBin) {
          voiceEnergy += e;
        }
      }
      voiceRatio = totalEnergy > 1e-6 ? voiceEnergy / totalEnergy : 0;
    }

    return { rms, voiceRatio };
  }

  class MantraDetector {
    constructor(options = {}) {
      this.config = {
        sensitivity: 6,         // 1 (loud only) .. 10 (whisper-friendly)
        minPhraseMs: 1600,      // Total voiced duration required for one full mantra
        maxPhraseMs: 16000,     // Guard against permanent lock on continuous background radio
        minPauseMs: 420,        // End-of-mantra silence once minPhraseMs has been reached
        maxBridgeMs: 1500,      // Max internal pause (e.g. after "бхагавате") waiting for continuation ("Васудевайа")
        onsetConfirmMs: 70,     // Minimum continuous voice to ignore sharp clicks
        cooldownMs: 220,        // Post-count quiet period
        minVoiceRatio: 0.26,    // Vocal spectrum energy fraction
        calibratedThreshold: null,
        ...options
      };
      this.reset();
    }

    updateConfig(partial) {
      Object.assign(this.config, partial);
    }

    reset() {
      this.state = 'IDLE';
      this.noiseFloor = 0.004;
      this.noiseSamplesInit = 0;
      this.lastTs = null;
      this.onsetStartTs = 0;
      this.phraseStartTs = 0;
      this.lastVoiceTs = 0;
      this.activeVoiceMs = 0;
      this.accumulatedVoiceMs = 0;
      this.waitPartSinceTs = 0;
      this.lockoutUntil = 0;
      this.smoothedLevel = 0;
      this.calibration = null;
    }

    setLockout(durationMs, nowMs) {
      const baseNow = typeof nowMs === 'number' ? nowMs : (this.lastTs || 0);
      this.lockoutUntil = Math.max(this.lockoutUntil, baseNow + durationMs);
      if (this.state !== 'CAL_SILENCE' && this.state !== 'CAL_LISTEN') {
        this.state = 'LOCKOUT';
        this.onsetStartTs = 0;
        this.phraseStartTs = 0;
        this.activeVoiceMs = 0;
        this.accumulatedVoiceMs = 0;
        this.waitPartSinceTs = 0;
      }
    }

    getThresholds() {
      const sens = clamp(Number(this.config.sensitivity) || 6, 1, 10);
      const snrMultiplier = 4.5 - (sens - 1) * 0.30; // sens 1 -> 4.5x, sens 6 -> 3.0x, sens 10 -> 1.8x
      const absFloor = 0.023 - (sens - 1) * 0.0020;   // sens 1 -> 0.023, sens 6 -> 0.013, sens 10 -> 0.005

      let startThreshold = Math.max(this.noiseFloor * snrMultiplier, absFloor);
      if (typeof this.config.calibratedThreshold === 'number' && this.config.calibratedThreshold > 0) {
        const nudge = Math.pow(1.12, 6 - sens);
        startThreshold = Math.max(this.noiseFloor * 2.0, this.config.calibratedThreshold * nudge);
      }

      // Softer sustain threshold prevents clipping trailing syllables while staying strictly above ambient noise floor
      const keepThreshold = Math.max(this.noiseFloor * 1.32, startThreshold * 0.45);
      return { startThreshold, keepThreshold };
    }

    startCalibration(nowMs) {
      const start = typeof nowMs === 'number' ? nowMs : 0;
      this.state = 'CAL_SILENCE';
      this.calibration = {
        startTs: start,
        silenceEndTs: start + 900,
        silenceRms: [],
        speechRms: [],
        speechStartTs: 0,
        lastSpeechTs: 0,
        activeSpeechMs: 0,
        speaking: false,
        inGap: false,
        gapStartTs: 0,
        maxInternalGapMs: 0,
        ambientMean: 0.004,
        ambientP90: 0.006
      };
    }

    /**
     * Allows user or timer to finalize calibration immediately after finishing 1 full mantra.
     */
    finalizeCalibration(nowMs) {
      const cal = this.calibration;
      if (!cal || this.state !== 'CAL_LISTEN' || cal.activeSpeechMs < 450 || cal.speechRms.length < 4) {
        return null;
      }
      const speechMed = median(cal.speechRms);
      const threshold = clamp(
        Math.max(cal.ambientP90 * 1.85, cal.ambientMean + (speechMed - cal.ambientMean) * 0.25),
        0.0045,
        0.12
      );
      const measuredDurationMs = Math.round(Math.max(cal.activeSpeechMs, cal.lastSpeechTs - cal.speechStartTs));
      const recommendedMinPhraseMs = clamp(Math.round(cal.activeSpeechMs * 0.70), 550, 3600);
      const recommendedMaxBridgeMs = clamp(
        Math.max(1300, Math.round(cal.maxInternalGapMs * 2.2)),
        1300,
        2400
      );

      this.config.calibratedThreshold = threshold;
      this.config.minPhraseMs = recommendedMinPhraseMs;
      this.config.maxBridgeMs = recommendedMaxBridgeMs;
      this.config.sensitivity = 6;

      this.calibration = null;
      this.state = 'IDLE';
      this.noiseSamplesInit = 15;
      this.accumulatedVoiceMs = 0;
      this.activeVoiceMs = 0;
      this.lockoutUntil = (typeof nowMs === 'number' ? nowMs : (this.lastTs || 0)) + 250;

      return {
        threshold,
        minPhraseMs: recommendedMinPhraseMs,
        maxBridgeMs: recommendedMaxBridgeMs,
        maxInternalGapMs: Math.round(cal.maxInternalGapMs),
        measuredDurationMs,
        activeSpeechMs: Math.round(cal.activeSpeechMs),
        ambientFloor: cal.ambientMean,
        speechMedian: speechMed
      };
    }

    cancelCalibration() {
      this.calibration = null;
      this.state = 'IDLE';
      this.onsetStartTs = 0;
      this.phraseStartTs = 0;
      this.activeVoiceMs = 0;
      this.accumulatedVoiceMs = 0;
      this.waitPartSinceTs = 0;
    }

    _processCalibration({ rms, voiceRatio, nowMs, dt }) {
      const cal = this.calibration;
      if (this.state === 'CAL_SILENCE') {
        cal.silenceRms.push(rms);
        if (nowMs >= cal.silenceEndTs) {
          const sum = cal.silenceRms.reduce((a, b) => a + b, 0);
          cal.ambientMean = cal.silenceRms.length ? sum / cal.silenceRms.length : 0.004;
          cal.ambientP90 = Math.max(0.002, percentile(cal.silenceRms, 0.9));
          this.noiseFloor = cal.ambientMean;
          this.state = 'CAL_LISTEN';
          return {
            state: this.state,
            rms,
            threshold: cal.ambientP90 * 2.1,
            noiseFloor: this.noiseFloor,
            normalizedLevel: 0,
            phraseElapsedMs: 0,
            accumulatedMs: 0,
            event: { type: 'cal_ready_for_mantra', ambientFloor: cal.ambientMean }
          };
        }
        return {
          state: this.state,
          rms,
          threshold: 0,
          noiseFloor: this.noiseFloor,
          normalizedLevel: 0,
          phraseElapsedMs: 0,
          accumulatedMs: 0,
          event: null
        };
      }

      // CAL_LISTEN: Captures multi-part mantra including natural pause (waits 1.85s clear silence to auto-finish)
      const calThreshold = Math.max(cal.ambientP90 * 2.0, 0.008);
      const calKeepThreshold = Math.max(cal.ambientP90 * 1.35, calThreshold * 0.55);
      const isVoice = rms >= calThreshold && voiceRatio >= this.config.minVoiceRatio;

      if (!cal.speaking) {
        if (isVoice) {
          cal.speaking = true;
          cal.inGap = false;
          cal.speechStartTs = nowMs;
          cal.lastSpeechTs = nowMs;
          cal.activeSpeechMs = dt;
          cal.speechRms.push(rms);
        }
      } else {
        if (rms >= calKeepThreshold) {
          if (cal.inGap) {
            const gapLen = nowMs - cal.gapStartTs;
            if (gapLen > 80) {
              cal.maxInternalGapMs = Math.max(cal.maxInternalGapMs, gapLen);
            }
            cal.inGap = false;
          }
          cal.lastSpeechTs = nowMs;
          cal.activeSpeechMs += dt;
          cal.speechRms.push(rms);
        } else {
          if (!cal.inGap) {
            cal.inGap = true;
            cal.gapStartTs = nowMs;
          }
          const silenceSoFar = nowMs - cal.lastSpeechTs;
          // 1850ms silence ends calibration (long enough to preserve a 0.3-1.2s pause after "бхагавате")
          if (silenceSoFar >= 1850) {
            if (cal.activeSpeechMs >= 550 && cal.speechRms.length >= 4) {
              const result = this.finalizeCalibration(nowMs);
              return {
                state: this.state,
                rms,
                threshold: result.threshold,
                noiseFloor: this.noiseFloor,
                normalizedLevel: 0,
                phraseElapsedMs: 0,
                accumulatedMs: 0,
                event: { type: 'calibrated', result }
              };
            }
            // Too brief to be a mantra, reset and keep waiting
            cal.speaking = false;
            cal.inGap = false;
            cal.speechRms = [];
            cal.activeSpeechMs = 0;
            cal.maxInternalGapMs = 0;
          }
        }
      }

      return {
        state: this.state,
        rms,
        threshold: calThreshold,
        noiseFloor: this.noiseFloor,
        normalizedLevel: clamp(rms / Math.max(calThreshold * 2.5, 0.02), 0, 1),
        phraseElapsedMs: cal.speaking ? Math.round(cal.activeSpeechMs) : 0,
        accumulatedMs: Math.round(cal.activeSpeechMs),
        event: null
      };
    }

    processFrame({ rms, voiceRatio = 1.0, nowMs }) {
      const dt = this.lastTs === null ? 20 : clamp(nowMs - this.lastTs, 1, 200);
      this.lastTs = nowMs;

      if (this.state === 'CAL_SILENCE' || this.state === 'CAL_LISTEN') {
        return this._processCalibration({ rms, voiceRatio, nowMs, dt });
      }

      const { startThreshold, keepThreshold } = this.getThresholds();
      const visualTarget = clamp(rms / Math.max(startThreshold * 2.4, 0.02), 0, 1);
      this.smoothedLevel = this.smoothedLevel * 0.65 + visualTarget * 0.35;

      // Respect lockout window (e.g. while 107/108 bell rings)
      if (nowMs < this.lockoutUntil) {
        this.state = 'LOCKOUT';
        return {
          state: this.state,
          rms,
          threshold: startThreshold,
          noiseFloor: this.noiseFloor,
          normalizedLevel: this.smoothedLevel * 0.2,
          phraseElapsedMs: 0,
          accumulatedMs: 0,
          event: null
        };
      } else if (this.state === 'LOCKOUT') {
        this.state = 'IDLE';
      }

      let event = null;
      const spectralOk = voiceRatio >= this.config.minVoiceRatio;

      if (this.state === 'IDLE') {
        if (this.noiseSamplesInit < 15 && rms < 0.014 && rms < startThreshold * 0.85) {
          this.noiseSamplesInit++;
          this.noiseFloor =
            this.noiseSamplesInit === 1
              ? Math.max(0.001, rms)
              : this.noiseFloor * 0.8 + Math.max(0.001, rms) * 0.2;
        } else if (rms < startThreshold * 0.85) {
          const alpha = rms < this.noiseFloor ? 0.05 : 0.015;
          this.noiseFloor = clamp(this.noiseFloor * (1 - alpha) + rms * alpha, 0.0008, 0.05);
        }

        if (rms >= startThreshold && spectralOk) {
          this.state = 'ONSET';
          this.onsetStartTs = nowMs;
          this.phraseStartTs = nowMs;
          this.lastVoiceTs = nowMs;
          this.activeVoiceMs = dt;
          this.accumulatedVoiceMs = 0;
        }
      } else if (this.state === 'WAIT_PART') {
        // Waiting for continuation after an internal micro-pause (e.g. after "бхагавате")
        const waitedMs = nowMs - this.waitPartSinceTs;
        if (waitedMs >= this.config.maxBridgeMs) {
          event = {
            type: 'rejected_short',
            durationMs: Math.round(this.accumulatedVoiceMs),
            activeVoiceMs: Math.round(this.accumulatedVoiceMs)
          };
          this.state = 'IDLE';
          this.accumulatedVoiceMs = 0;
          this.activeVoiceMs = 0;
          this.waitPartSinceTs = 0;
        } else if (rms >= startThreshold * 0.80 && spectralOk) {
          this.state = 'ONSET';
          this.onsetStartTs = nowMs;
          this.phraseStartTs = nowMs;
          this.lastVoiceTs = nowMs;
          this.activeVoiceMs = dt;
        }
      } else if (this.state === 'ONSET') {
        const neededOnset = this.accumulatedVoiceMs > 0
          ? Math.min(40, this.config.onsetConfirmMs)
          : this.config.onsetConfirmMs;
        if (rms >= keepThreshold && (spectralOk || this.accumulatedVoiceMs > 0)) {
          this.lastVoiceTs = nowMs;
          this.activeVoiceMs += dt;
          if (nowMs - this.onsetStartTs >= neededOnset) {
            this.state = 'SPEAKING';
          }
        } else {
          // Short spike; return to WAIT_PART if we already had part 1, else IDLE
          this.state = this.accumulatedVoiceMs > 0 ? 'WAIT_PART' : 'IDLE';
          this.onsetStartTs = 0;
          this.activeVoiceMs = 0;
        }
      } else if (this.state === 'SPEAKING' || this.state === 'PAUSING') {
        if (rms >= keepThreshold) {
          this.state = 'SPEAKING';
          this.lastVoiceTs = nowMs;
          this.activeVoiceMs += dt;

          const totalVoiced = this.accumulatedVoiceMs + this.activeVoiceMs;
          if (totalVoiced >= this.config.maxPhraseMs) {
            this.state = 'IDLE';
            this.activeVoiceMs = 0;
            this.accumulatedVoiceMs = 0;
            this.waitPartSinceTs = 0;
            this.lockoutUntil = nowMs + 400;
            event = { type: 'rejected_too_long', durationMs: Math.round(totalVoiced) };
          }
        } else {
          this.state = 'PAUSING';
          const silenceMs = nowMs - this.lastVoiceTs;
          if (silenceMs >= this.config.minPauseMs) {
            const totalVoiceMs = this.accumulatedVoiceMs + this.activeVoiceMs;
            if (totalVoiceMs >= this.config.minPhraseMs) {
              // Full mantra completed!
              event = {
                type: 'counted',
                durationMs: Math.round(totalVoiceMs),
                activeVoiceMs: Math.round(totalVoiceMs)
              };
              this.state = 'IDLE';
              this.onsetStartTs = 0;
              this.phraseStartTs = 0;
              this.activeVoiceMs = 0;
              this.accumulatedVoiceMs = 0;
              this.waitPartSinceTs = 0;
              this.lockoutUntil = nowMs + this.config.cooldownMs;
            } else if (totalVoiceMs >= 320 && this.config.maxBridgeMs > this.config.minPauseMs) {
              // Partial phrase (e.g. "Ом намо бхагавате"): hold voice time and wait for "Васудевайа"!
              this.accumulatedVoiceMs = totalVoiceMs;
              this.activeVoiceMs = 0;
              this.waitPartSinceTs = this.lastVoiceTs;
              this.state = 'WAIT_PART';
            } else {
              event = {
                type: 'rejected_short',
                durationMs: Math.round(totalVoiceMs),
                activeVoiceMs: Math.round(totalVoiceMs)
              };
              this.state = 'IDLE';
              this.onsetStartTs = 0;
              this.phraseStartTs = 0;
              this.activeVoiceMs = 0;
              this.accumulatedVoiceMs = 0;
              this.waitPartSinceTs = 0;
            }
          }
        }
      }

      const totalElapsed = Math.round(this.accumulatedVoiceMs + this.activeVoiceMs);
      return {
        state: this.state,
        rms,
        threshold: startThreshold,
        noiseFloor: this.noiseFloor,
        normalizedLevel: this.smoothedLevel,
        phraseElapsedMs:
          this.state === 'SPEAKING' || this.state === 'PAUSING' || this.state === 'WAIT_PART'
            ? totalElapsed
            : 0,
        accumulatedMs: totalElapsed,
        event
      };
    }
  }

  class MalaSession {
    constructor(savedState = {}) {
      const today = MalaSession.todayKey();
      const sameDay = savedState.todayDate === today;
      this.targetBeads = clamp(Number(savedState.targetBeads) || 108, 3, 1008);
      this.count = clamp(Number(savedState.count) || 0, 0, this.targetBeads);
      this.roundsCompleted = Math.max(0, Number(savedState.roundsCompleted) || 0);
      this.lifetimeCount = Math.max(0, Number(savedState.lifetimeCount) || 0);
      this.todayDate = today;
      this.todayCount = sameDay ? Math.max(0, Number(savedState.todayCount) || 0) : 0;
      this.autoNextRound = Boolean(savedState.autoNextRound);
    }

    static todayKey() {
      const d = new Date();
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    }

    ensureTodayFresh() {
      const today = MalaSession.todayKey();
      if (this.todayDate !== today) {
        this.todayDate = today;
        this.todayCount = 0;
      }
    }

    getAlertBead() {
      return Math.max(1, this.targetBeads - 1);
    }

    setTargetBeads(target) {
      this.targetBeads = clamp(Number(target) || 108, 3, 1008);
      if (this.count > this.targetBeads) {
        this.count = this.targetBeads;
      }
    }

    increment() {
      this.ensureTodayFresh();
      if (this.count >= this.targetBeads) {
        return {
          changed: false,
          count: this.count,
          targetBeads: this.targetBeads,
          isAlertBead: false,
          isComplete: true
        };
      }

      this.count += 1;
      this.todayCount += 1;
      this.lifetimeCount += 1;

      const isAlertBead = this.count === this.getAlertBead();
      const isComplete = this.count >= this.targetBeads;
      if (isComplete) {
        this.roundsCompleted += 1;
      }

      return {
        changed: true,
        count: this.count,
        targetBeads: this.targetBeads,
        alertAt: this.getAlertBead(),
        isAlertBead,
        isComplete,
        roundsCompleted: this.roundsCompleted,
        todayCount: this.todayCount,
        lifetimeCount: this.lifetimeCount
      };
    }

    decrement() {
      this.ensureTodayFresh();
      if (this.count <= 0) {
        return { changed: false, count: this.count };
      }
      if (this.count >= this.targetBeads && this.roundsCompleted > 0) {
        this.roundsCompleted -= 1;
      }
      this.count -= 1;
      this.todayCount = Math.max(0, this.todayCount - 1);
      this.lifetimeCount = Math.max(0, this.lifetimeCount - 1);
      return {
        changed: true,
        count: this.count,
        roundsCompleted: this.roundsCompleted,
        todayCount: this.todayCount,
        lifetimeCount: this.lifetimeCount
      };
    }

    resetRound() {
      this.count = 0;
      return { count: 0 };
    }

    toJSON() {
      return {
        count: this.count,
        targetBeads: this.targetBeads,
        roundsCompleted: this.roundsCompleted,
        todayCount: this.todayCount,
        lifetimeCount: this.lifetimeCount,
        todayDate: this.todayDate,
        autoNextRound: this.autoNextRound
      };
    }
  }

  return {
    MantraDetector,
    MalaSession,
    analyzeAudioFrame,
    clamp
  };
});
