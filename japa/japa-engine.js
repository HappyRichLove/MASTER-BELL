/**
 * MASTER JAPA Engine v1.0.0
 * Pure deterministic DSP Voice-Activity Phrase Detector & 108-Bead Mala State Machine.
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
        minPhraseMs: 1100,      // Minimum spoken mantra duration
        maxPhraseMs: 15000,     // Guard against permanent lock on continuous background radio
        minPauseMs: 450,        // Breath pause required to finish a mantra
        onsetConfirmMs: 75,     // Minimum continuous voice to ignore sharp clicks
        cooldownMs: 240,        // Post-count quiet period
        minVoiceRatio: 0.28,    // Vocal spectrum energy fraction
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
      }
    }

    getThresholds() {
      const sens = clamp(Number(this.config.sensitivity) || 6, 1, 10);
      // Higher sensitivity => lower SNR multiplier and lower absolute floor
      const snrMultiplier = 4.6 - (sens - 1) * 0.30; // sens 1 -> 4.6x, sens 6 -> 3.1x, sens 10 -> 1.9x
      const absFloor = 0.024 - (sens - 1) * 0.0021;   // sens 1 -> 0.024, sens 6 -> 0.0135, sens 10 -> 0.0051

      let startThreshold = Math.max(this.noiseFloor * snrMultiplier, absFloor);
      if (typeof this.config.calibratedThreshold === 'number' && this.config.calibratedThreshold > 0) {
        // Sensitivity nudges calibrated threshold +/- 45% around calibrated sweet spot (sens 6 = 1.0x)
        const nudge = Math.pow(1.12, 6 - sens);
        startThreshold = Math.max(this.noiseFloor * 1.65, this.config.calibratedThreshold * nudge);
      }

      const keepThreshold = startThreshold * 0.56;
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
        ambientMean: 0.004,
        ambientP90: 0.006
      };
    }

    cancelCalibration() {
      this.calibration = null;
      this.state = 'IDLE';
      this.onsetStartTs = 0;
      this.phraseStartTs = 0;
      this.activeVoiceMs = 0;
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
            threshold: cal.ambientP90 * 2.2,
            noiseFloor: this.noiseFloor,
            normalizedLevel: 0,
            phraseElapsedMs: 0,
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
          event: null
        };
      }

      // CAL_LISTEN: Wait for 1 spoken mantra followed by a short pause
      const calThreshold = Math.max(cal.ambientP90 * 2.1, 0.008);
      const isVoice = rms >= calThreshold && voiceRatio >= this.config.minVoiceRatio;

      if (!cal.speaking) {
        if (isVoice) {
          cal.speaking = true;
          cal.speechStartTs = nowMs;
          cal.lastSpeechTs = nowMs;
          cal.activeSpeechMs = dt;
          cal.speechRms.push(rms);
        }
      } else {
        if (rms >= calThreshold * 0.55) {
          cal.lastSpeechTs = nowMs;
          cal.activeSpeechMs += dt;
          cal.speechRms.push(rms);
        } else if (nowMs - cal.lastSpeechTs >= this.config.minPauseMs) {
          if (cal.activeSpeechMs >= 650 && cal.speechRms.length >= 4) {
            const speechMed = median(cal.speechRms);
            const threshold = clamp(
              Math.max(cal.ambientP90 * 1.9, cal.ambientMean + (speechMed - cal.ambientMean) * 0.28),
              0.0045,
              0.12
            );
            const measuredDurationMs = Math.round(cal.lastSpeechTs - cal.speechStartTs);
            const recommendedMinPhraseMs = clamp(Math.round(cal.activeSpeechMs * 0.52), 700, 2600);
            this.config.calibratedThreshold = threshold;
            this.config.minPhraseMs = recommendedMinPhraseMs;
            this.config.sensitivity = 6;
            this.calibration = null;
            this.state = 'IDLE';
            this.lockoutUntil = nowMs + 250;

            return {
              state: this.state,
              rms,
              threshold,
              noiseFloor: this.noiseFloor,
              normalizedLevel: 0,
              phraseElapsedMs: 0,
              event: {
                type: 'calibrated',
                result: {
                  threshold,
                  minPhraseMs: recommendedMinPhraseMs,
                  measuredDurationMs,
                  ambientFloor: cal.ambientMean,
                  speechMedian: speechMed
                }
              }
            };
          }
          // Too short, keep waiting for real mantra
          cal.speaking = false;
          cal.speechRms = [];
          cal.activeSpeechMs = 0;
        }
      }

      return {
        state: this.state,
        rms,
        threshold: calThreshold,
        noiseFloor: this.noiseFloor,
        normalizedLevel: clamp(rms / Math.max(calThreshold * 2.5, 0.02), 0, 1),
        phraseElapsedMs: cal.speaking ? Math.max(0, nowMs - cal.speechStartTs) : 0,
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
          event: null
        };
      } else if (this.state === 'LOCKOUT') {
        this.state = 'IDLE';
      }

      let event = null;
      const spectralOk = voiceRatio >= this.config.minVoiceRatio;

      if (this.state === 'IDLE') {
        // Seed and gently track ambient floor only when clearly below speech onset
        if (this.noiseSamplesInit < 15 && rms < 0.05) {
          this.noiseSamplesInit++;
          this.noiseFloor =
            this.noiseSamplesInit === 1
              ? Math.max(0.001, rms)
              : this.noiseFloor * 0.8 + Math.max(0.001, rms) * 0.2;
        } else if (rms < startThreshold * 0.85) {
          // Adapt downwards faster than upwards so speech tails don't drag floor up
          const alpha = rms < this.noiseFloor ? 0.05 : 0.015;
          this.noiseFloor = clamp(this.noiseFloor * (1 - alpha) + rms * alpha, 0.0008, 0.05);
        }

        if (rms >= startThreshold && spectralOk) {
          this.state = 'ONSET';
          this.onsetStartTs = nowMs;
          this.phraseStartTs = nowMs;
          this.lastVoiceTs = nowMs;
          this.activeVoiceMs = dt;
        }
      } else if (this.state === 'ONSET') {
        if (rms >= keepThreshold && spectralOk) {
          this.lastVoiceTs = nowMs;
          this.activeVoiceMs += dt;
          if (nowMs - this.onsetStartTs >= this.config.onsetConfirmMs) {
            this.state = 'SPEAKING';
          }
        } else {
          // Short transient spike (< onsetConfirmMs)
          this.state = 'IDLE';
          this.onsetStartTs = 0;
          this.activeVoiceMs = 0;
        }
      } else if (this.state === 'SPEAKING' || this.state === 'PAUSING') {
        if (rms >= keepThreshold && voiceRatio >= this.config.minVoiceRatio * 0.5) {
          this.state = 'SPEAKING';
          this.lastVoiceTs = nowMs;
          this.activeVoiceMs += dt;

          // Safety guard if continuous noise/TV keeps detector active beyond maxPhraseMs
          if (nowMs - this.phraseStartTs >= this.config.maxPhraseMs) {
            this.state = 'IDLE';
            this.activeVoiceMs = 0;
            this.lockoutUntil = nowMs + 400;
            event = { type: 'rejected_too_long', durationMs: nowMs - this.phraseStartTs };
          }
        } else {
          this.state = 'PAUSING';
          const silenceMs = nowMs - this.lastVoiceTs;
          if (silenceMs >= this.config.minPauseMs) {
            const totalDurationMs = Math.round(this.lastVoiceTs - this.phraseStartTs);
            if (this.activeVoiceMs >= this.config.minPhraseMs) {
              event = {
                type: 'counted',
                durationMs: totalDurationMs,
                activeVoiceMs: Math.round(this.activeVoiceMs)
              };
              this.lockoutUntil = nowMs + this.config.cooldownMs;
            } else {
              event = {
                type: 'rejected_short',
                durationMs: totalDurationMs,
                activeVoiceMs: Math.round(this.activeVoiceMs)
              };
            }
            this.state = 'IDLE';
            this.onsetStartTs = 0;
            this.phraseStartTs = 0;
            this.activeVoiceMs = 0;
          }
        }
      }

      return {
        state: this.state,
        rms,
        threshold: startThreshold,
        noiseFloor: this.noiseFloor,
        normalizedLevel: this.smoothedLevel,
        phraseElapsedMs:
          this.state === 'SPEAKING' || this.state === 'PAUSING'
            ? Math.max(0, Math.round(nowMs - this.phraseStartTs))
            : 0,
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
