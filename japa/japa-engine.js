/**
 * JAPA ЭКАДАШИ — DSP Engine v2.0.0
 * Features:
 * 1. Autocorrelation Fundamental Pitch (F0) & Harmonic Voice Clarity (timbre check)
 * 2. Envelope Autocorrelation 2-Mantra Calibration + Running Cycle Average (T_avg)
 * 3. Two-part Mantra Bridge (WAIT_PART) & Cycle-Lock Guard against premature pause counting
 * 4. 108-Bead Mala Session State Machine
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
   * Computes normalized autocorrelation pitch (75 - 380 Hz) & harmonicity clarity.
   * Uses stride=2 downsampling for minimal mobile CPU cost (~0.15ms/frame).
   */
  function estimatePitchACF(timeDomainBuffer, sampleRate, rms) {
    if (!timeDomainBuffer || !sampleRate || rms < 0.0025) {
      return { pitchHz: 0, pitchClarity: 0 };
    }
    const len = timeDomainBuffer.length;
    const step = len >= 1024 ? 2 : 1;
    const sr = sampleRate / step;
    const minLag = Math.max(8, Math.floor(sr / 380));
    const maxLag = Math.min(Math.floor((len / step) * 0.48), Math.ceil(sr / 75));
    if (maxLag <= minLag + 4) {
      return { pitchHz: 0, pitchClarity: 0 };
    }

    const windowSamples = Math.floor(len / step) - maxLag;
    if (windowSamples < 64) {
      return { pitchHz: 0, pitchClarity: 0 };
    }

    const getSample = (idx) => {
      const rawIdx = idx * step;
      return timeDomainBuffer instanceof Float32Array
        ? timeDomainBuffer[rawIdx]
        : (timeDomainBuffer[rawIdx] - 128) / 128;
    };

    let bestLag = 0;
    let bestCorr = 0;

    // Coarse search (lag step 2) then refine +/- 2
    for (let lag = minLag; lag <= maxLag; lag += 2) {
      let num = 0;
      let denA = 0;
      let denB = 0;
      for (let i = 0; i < windowSamples; i += 2) {
        const a = getSample(i);
        const b = getSample(i + lag);
        num += a * b;
        denA += a * a;
        denB += b * b;
      }
      const den = Math.sqrt(denA * denB);
      const corr = den > 1e-7 ? num / den : 0;
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }

    if (bestLag > 0) {
      const startRef = Math.max(minLag, bestLag - 2);
      const endRef = Math.min(maxLag, bestLag + 2);
      for (let lag = startRef; lag <= endRef; lag++) {
        let num = 0;
        let denA = 0;
        let denB = 0;
        for (let i = 0; i < windowSamples; i++) {
          const a = getSample(i);
          const b = getSample(i + lag);
          num += a * b;
          denA += a * a;
          denB += b * b;
        }
        const den = Math.sqrt(denA * denB);
        const corr = den > 1e-7 ? num / den : 0;
        if (corr > bestCorr) {
          bestCorr = corr;
          bestLag = lag;
        }
      }
    }

    return {
      pitchHz: bestLag > 0 && bestCorr >= 0.28 ? Math.round(sr / bestLag) : 0,
      pitchClarity: clamp(bestCorr, 0, 1)
    };
  }

  /**
   * Computes RMS, vocal-band spectral ratio (95-2400 Hz), and harmonic pitch timbre.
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

    const { pitchHz, pitchClarity } = estimatePitchACF(timeDomainBuffer, sampleRate || 48000, rms);
    return { rms, voiceRatio, pitchHz, pitchClarity };
  }

  /**
   * Finds mantra period T_avg from an envelope recording of 2+ consecutive mantras
   * using normalized envelope autocorrelation across 1600..8500 ms.
   */
  function findCyclePeriodFromHistory(history, startTs, endTs) {
    const spanMs = endTs - startTs;
    if (!history || history.length < 40 || spanMs < 3800) {
      return { periodMs: 0, confidence: 0 };
    }
    const binMs = 40;
    const numBins = Math.floor(spanMs / binMs);
    if (numBins < 90) return { periodMs: 0, confidence: 0 };

    const env = new Float32Array(numBins);
    const counts = new Uint16Array(numBins);
    for (let i = 0; i < history.length; i++) {
      const item = history[i];
      const idx = Math.floor((item.t - startTs) / binMs);
      if (idx >= 0 && idx < numBins) {
        env[idx] += item.rms;
        counts[idx]++;
      }
    }
    let mean = 0;
    let valid = 0;
    for (let i = 0; i < numBins; i++) {
      if (counts[i] > 0) env[i] /= counts[i];
      else if (i > 0) env[i] = env[i - 1];
      mean += env[i];
      valid++;
    }
    mean = valid > 0 ? mean / valid : 0;
    for (let i = 0; i < numBins; i++) env[i] -= mean;

    const minLag = Math.max(38, Math.floor(1500 / binMs)); // >= 1.5s
    const maxLag = Math.min(Math.floor(numBins * 0.68), Math.ceil(8500 / binMs));
    if (maxLag <= minLag) return { periodMs: 0, confidence: 0 };

    let bestLag = 0;
    let bestCorr = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let num = 0;
      let denA = 0;
      let denB = 0;
      const limit = numBins - lag;
      for (let i = 0; i < limit; i++) {
        const a = env[i];
        const b = env[i + lag];
        num += a * b;
        denA += a * a;
        denB += b * b;
      }
      const den = Math.sqrt(denA * denB);
      const corr = den > 1e-8 ? num / den : 0;
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }

    return {
      periodMs: bestLag * binMs,
      confidence: clamp(bestCorr, 0, 1)
    };
  }

  class MantraDetector {
    constructor(options = {}) {
      this.config = {
        sensitivity: 6,         // 1..10
        minPhraseMs: 1850,      // Minimum voiced duration per mantra
        minCycleMs: 2400,       // Minimum wall-clock span before cycle can complete
        maxPhraseMs: 16000,     // Safety reset on stuck background TV/radio
        endPauseMs: 750,        // Generous pause so short micro-pauses never cut off
        maxBridgeMs: 1800,      // Holds Part 1 across mouth-reposition pauses
        cycleAvgMs: 0,          // Learned average full mantra period (0 = uncalibrated)
        calibratedPitchHz: 0,   // Learned user vocal F0 (0 = any voice)
        onsetConfirmMs: 75,
        cooldownMs: 240,
        minVoiceRatio: 0.24,
        minClarity: 0.28,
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
      this.cycleStartTs = 0;
      this.lastVoiceTs = 0;
      this.activeVoiceMs = 0;
      this.accumulatedVoiceMs = 0;
      this.waitPartSinceTs = 0;
      this.valleyStartTs = 0;
      this.lockoutUntil = 0;
      this.smoothedLevel = 0;
      this.lastPitchHz = 0;
      this.lastClarity = 0;
      this.calibration = null;
    }

    setLockout(durationMs, nowMs) {
      const baseNow = typeof nowMs === 'number' ? nowMs : (this.lastTs || 0);
      this.lockoutUntil = Math.max(this.lockoutUntil, baseNow + durationMs);
      if (this.state !== 'CAL_SILENCE' && this.state !== 'CAL_LISTEN') {
        this.state = 'LOCKOUT';
        this.onsetStartTs = 0;
        this.cycleStartTs = 0;
        this.activeVoiceMs = 0;
        this.accumulatedVoiceMs = 0;
        this.waitPartSinceTs = 0;
        this.valleyStartTs = 0;
      }
    }

    getThresholds() {
      const sens = clamp(Number(this.config.sensitivity) || 6, 1, 10);
      const snrMultiplier = 4.4 - (sens - 1) * 0.29;
      const absFloor = 0.022 - (sens - 1) * 0.0019;

      let startThreshold = Math.max(this.noiseFloor * snrMultiplier, absFloor);
      if (typeof this.config.calibratedThreshold === 'number' && this.config.calibratedThreshold > 0) {
        const nudge = Math.pow(1.12, 6 - sens);
        startThreshold = Math.max(this.noiseFloor * 1.9, this.config.calibratedThreshold * nudge);
      }

      const keepThreshold = Math.max(this.noiseFloor * 1.32, startThreshold * 0.44);
      return { startThreshold, keepThreshold };
    }

    _isVocalTimbre(voiceRatio, pitchHz, pitchClarity) {
      if (voiceRatio < this.config.minVoiceRatio) return false;
      // Allow pure spectral speech if clarity wasn't passed (e.g. unit test envelope only),
      // otherwise require harmonic vocal fold periodicity!
      if (typeof pitchClarity === 'number' && pitchClarity >= 0) {
        if (pitchClarity < this.config.minClarity && voiceRatio < 0.72) {
          return false;
        }
        const refPitch = this.config.calibratedPitchHz;
        if (refPitch > 0 && pitchHz > 0) {
          if (pitchHz < refPitch * 0.48 || pitchHz > refPitch * 2.05) {
            return false;
          }
        }
      }
      return true;
    }

    startCalibration(nowMs) {
      const start = typeof nowMs === 'number' ? nowMs : 0;
      this.state = 'CAL_SILENCE';
      this.calibration = {
        startTs: start,
        silenceEndTs: start + 900,
        silenceRms: [],
        speechRms: [],
        speechPitches: [],
        history: [],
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

    finalizeCalibration(nowMs) {
      const cal = this.calibration;
      if (!cal || this.state !== 'CAL_LISTEN' || cal.activeSpeechMs < 550 || cal.speechRms.length < 4) {
        return null;
      }

      const speechMed = median(cal.speechRms);
      const threshold = clamp(
        Math.max(cal.ambientP90 * 1.85, cal.ambientMean + (speechMed - cal.ambientMean) * 0.25),
        0.0045,
        0.12
      );
      const calPitch = cal.speechPitches.length >= 4 ? Math.round(median(cal.speechPitches)) : 0;

      const totalSpanMs = Math.max(cal.activeSpeechMs, cal.lastSpeechTs - cal.speechStartTs);
      const { periodMs, confidence } = findCyclePeriodFromHistory(
        cal.history,
        cal.speechStartTs,
        cal.lastSpeechTs
      );

      let cycleAvgMs = 0;
      let minCycleMs = 0;
      let minPhraseMs = 0;
      let maxBridgeMs = 1700;
      let endPauseMs = 680;
      let cyclesDetected = 1;

      if (periodMs >= 1600 && confidence >= 0.44 && totalSpanMs >= periodMs * 1.55) {
        cyclesDetected = Math.max(2, Math.round(totalSpanMs / periodMs));
        cycleAvgMs = Math.round(periodMs);
        const avgSpeechPerCycle = cal.activeSpeechMs / cyclesDetected;
        minCycleMs = clamp(Math.round(cycleAvgMs * 0.72), 950, 7500);
        minPhraseMs = clamp(Math.round(avgSpeechPerCycle * 0.65), 600, 5000);
        endPauseMs = clamp(Math.round(Math.max(420, (cycleAvgMs - avgSpeechPerCycle) * 0.72)), 380, 950);
        maxBridgeMs = clamp(Math.round(cycleAvgMs * 0.55), 1100, 2400);
      } else {
        // Fallback single-mantra capture
        cycleAvgMs = Math.round(totalSpanMs + 480);
        minCycleMs = clamp(Math.round(totalSpanMs * 0.76), 800, 6500);
        minPhraseMs = clamp(Math.round(cal.activeSpeechMs * 0.68), 550, 4500);
        maxBridgeMs = clamp(Math.max(1300, Math.round(cal.maxInternalGapMs * 2.2)), 1300, 2400);
        endPauseMs = clamp(Math.max(580, Math.round(cal.maxInternalGapMs * 1.35)), 480, 1000);
      }

      this.config.calibratedThreshold = threshold;
      this.config.calibratedPitchHz = calPitch;
      this.config.cycleAvgMs = cycleAvgMs;
      this.config.minCycleMs = minCycleMs;
      this.config.minPhraseMs = minPhraseMs;
      this.config.maxBridgeMs = maxBridgeMs;
      this.config.endPauseMs = endPauseMs;
      this.config.sensitivity = 6;

      this.calibration = null;
      this.state = 'IDLE';
      this.noiseSamplesInit = 15;
      this.accumulatedVoiceMs = 0;
      this.activeVoiceMs = 0;
      this.cycleStartTs = 0;
      this.valleyStartTs = 0;
      this.lockoutUntil = (typeof nowMs === 'number' ? nowMs : (this.lastTs || 0)) + 250;

      return {
        threshold,
        calibratedPitchHz: calPitch,
        cycleAvgMs,
        minCycleMs,
        minPhraseMs,
        maxBridgeMs,
        endPauseMs,
        cyclesDetected,
        confidence: Number(confidence.toFixed(2)),
        activeSpeechMs: Math.round(cal.activeSpeechMs),
        ambientFloor: cal.ambientMean
      };
    }

    cancelCalibration() {
      this.calibration = null;
      this.state = 'IDLE';
      this.onsetStartTs = 0;
      this.cycleStartTs = 0;
      this.activeVoiceMs = 0;
      this.accumulatedVoiceMs = 0;
      this.waitPartSinceTs = 0;
      this.valleyStartTs = 0;
    }

    _processCalibration({ rms, voiceRatio, pitchHz, pitchClarity, nowMs, dt }) {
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
            pitchHz: 0,
            clarity: 0,
            phraseElapsedMs: 0,
            cycleAvgMs: this.config.cycleAvgMs,
            event: { type: 'cal_ready_for_mantra', ambientFloor: cal.ambientMean }
          };
        }
        return {
          state: this.state,
          rms,
          threshold: 0,
          noiseFloor: this.noiseFloor,
          normalizedLevel: 0,
          pitchHz: 0,
          clarity: 0,
          phraseElapsedMs: 0,
          cycleAvgMs: this.config.cycleAvgMs,
          event: null
        };
      }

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
          if (pitchHz > 0 && pitchClarity >= 0.35) cal.speechPitches.push(pitchHz);
          cal.history.push({ t: nowMs, rms });
        }
      } else {
        cal.history.push({ t: nowMs, rms });
        if (rms >= calKeepThreshold) {
          if (cal.inGap) {
            const gapLen = nowMs - cal.gapStartTs;
            if (gapLen > 80) cal.maxInternalGapMs = Math.max(cal.maxInternalGapMs, gapLen);
            cal.inGap = false;
          }
          cal.lastSpeechTs = nowMs;
          cal.activeSpeechMs += dt;
          cal.speechRms.push(rms);
          if (pitchHz > 0 && pitchClarity >= 0.35) cal.speechPitches.push(pitchHz);
        } else {
          if (!cal.inGap) {
            cal.inGap = true;
            cal.gapStartTs = nowMs;
          }
          const silenceSoFar = nowMs - cal.lastSpeechTs;
          // Auto-finish after 2.2s clear silence once at least one mantra was captured
          if (silenceSoFar >= 2200) {
            if (cal.activeSpeechMs >= 650 && cal.speechRms.length >= 4) {
              const result = this.finalizeCalibration(nowMs);
              return {
                state: this.state,
                rms,
                threshold: result.threshold,
                noiseFloor: this.noiseFloor,
                normalizedLevel: 0,
                pitchHz,
                clarity: pitchClarity,
                phraseElapsedMs: 0,
                cycleAvgMs: result.cycleAvgMs,
                event: { type: 'calibrated', result }
              };
            }
            cal.speaking = false;
            cal.inGap = false;
            cal.speechRms = [];
            cal.speechPitches = [];
            cal.history = [];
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
        pitchHz,
        clarity: pitchClarity,
        phraseElapsedMs: cal.speaking ? Math.round(nowMs - cal.speechStartTs) : 0,
        cycleAvgMs: this.config.cycleAvgMs,
        event: null
      };
    }

    processFrame({ rms, voiceRatio = 1.0, pitchHz = 0, pitchClarity = -1, nowMs }) {
      const dt = this.lastTs === null ? 20 : clamp(nowMs - this.lastTs, 1, 200);
      this.lastTs = nowMs;
      if (pitchHz > 0) this.lastPitchHz = pitchHz;
      if (pitchClarity >= 0) this.lastClarity = pitchClarity;

      if (this.state === 'CAL_SILENCE' || this.state === 'CAL_LISTEN') {
        return this._processCalibration({ rms, voiceRatio, pitchHz, pitchClarity, nowMs, dt });
      }

      const { startThreshold, keepThreshold } = this.getThresholds();
      const visualTarget = clamp(rms / Math.max(startThreshold * 2.4, 0.02), 0, 1);
      this.smoothedLevel = this.smoothedLevel * 0.65 + visualTarget * 0.35;

      if (nowMs < this.lockoutUntil) {
        this.state = 'LOCKOUT';
        return {
          state: this.state,
          rms,
          threshold: startThreshold,
          noiseFloor: this.noiseFloor,
          normalizedLevel: this.smoothedLevel * 0.2,
          pitchHz,
          clarity: pitchClarity,
          phraseElapsedMs: 0,
          cycleAvgMs: this.config.cycleAvgMs,
          event: null
        };
      } else if (this.state === 'LOCKOUT') {
        this.state = 'IDLE';
      }

      let event = null;
      const timbreOk = this._isVocalTimbre(voiceRatio, pitchHz, pitchClarity);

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

        if (rms >= startThreshold && timbreOk) {
          this.state = 'ONSET';
          this.onsetStartTs = nowMs;
          this.cycleStartTs = nowMs;
          this.lastVoiceTs = nowMs;
          this.activeVoiceMs = dt;
          this.accumulatedVoiceMs = 0;
          this.valleyStartTs = 0;
        }
      } else if (this.state === 'WAIT_PART') {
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
          this.cycleStartTs = 0;
          this.waitPartSinceTs = 0;
          this.valleyStartTs = 0;
        } else if (rms >= startThreshold * 0.78 && timbreOk) {
          this.state = 'ONSET';
          this.onsetStartTs = nowMs;
          this.lastVoiceTs = nowMs;
          this.activeVoiceMs = dt;
        }
      } else if (this.state === 'ONSET') {
        const neededOnset = this.accumulatedVoiceMs > 0
          ? Math.min(40, this.config.onsetConfirmMs)
          : this.config.onsetConfirmMs;
        if (rms >= keepThreshold && (timbreOk || this.accumulatedVoiceMs > 0)) {
          this.lastVoiceTs = nowMs;
          this.activeVoiceMs += dt;
          if (nowMs - this.onsetStartTs >= neededOnset) {
            this.state = 'SPEAKING';
          }
        } else {
          this.state = this.accumulatedVoiceMs > 0 ? 'WAIT_PART' : 'IDLE';
          this.onsetStartTs = 0;
          this.activeVoiceMs = 0;
          if (this.accumulatedVoiceMs === 0) this.cycleStartTs = 0;
        }
      } else if (this.state === 'SPEAKING' || this.state === 'PAUSING') {
        const elapsedCycleMs = nowMs - this.cycleStartTs;
        const totalVoiceMs = this.accumulatedVoiceMs + this.activeVoiceMs;

        // Valley-split: when calibrated, if user chants continuously with only a tiny breath dip (~100-350ms)
        // around their learned cycle period, count the completed mantra on the new attack!
        if (
          this.config.cycleAvgMs > 0 &&
          elapsedCycleMs >= this.config.cycleAvgMs * 0.86 &&
          totalVoiceMs >= this.config.minPhraseMs
        ) {
          if (rms < keepThreshold * 1.15) {
            if (!this.valleyStartTs) this.valleyStartTs = nowMs;
          } else if (
            this.valleyStartTs > 0 &&
            nowMs - this.valleyStartTs >= 100 &&
            rms >= startThreshold &&
            timbreOk
          ) {
            // Completed cycle + new cycle started immediately!
            const completedCycleMs = Math.round(nowMs - this.cycleStartTs);
            this.config.cycleAvgMs = Math.round(this.config.cycleAvgMs * 0.85 + completedCycleMs * 0.15);
            this.config.minCycleMs = clamp(Math.round(this.config.cycleAvgMs * 0.72), 950, 7500);
            event = {
              type: 'counted',
              durationMs: completedCycleMs,
              activeVoiceMs: Math.round(totalVoiceMs)
            };
            this.cycleStartTs = nowMs;
            this.onsetStartTs = nowMs;
            this.lastVoiceTs = nowMs;
            this.activeVoiceMs = dt;
            this.accumulatedVoiceMs = 0;
            this.valleyStartTs = 0;
            this.state = 'SPEAKING';
            return {
              state: this.state,
              rms,
              threshold: startThreshold,
              noiseFloor: this.noiseFloor,
              normalizedLevel: this.smoothedLevel,
              pitchHz,
              clarity: pitchClarity,
              phraseElapsedMs: dt,
              cycleAvgMs: this.config.cycleAvgMs,
              event
            };
          } else if (rms >= startThreshold * 1.1) {
            this.valleyStartTs = 0;
          }
        }

        if (rms >= keepThreshold) {
          this.state = 'SPEAKING';
          this.lastVoiceTs = nowMs;
          this.activeVoiceMs += dt;

          if (totalVoiceMs >= this.config.maxPhraseMs) {
            this.state = 'IDLE';
            this.activeVoiceMs = 0;
            this.accumulatedVoiceMs = 0;
            this.cycleStartTs = 0;
            this.waitPartSinceTs = 0;
            this.valleyStartTs = 0;
            this.lockoutUntil = nowMs + 400;
            event = { type: 'rejected_too_long', durationMs: Math.round(totalVoiceMs) };
          }
        } else {
          this.state = 'PAUSING';
          const silenceMs = nowMs - this.lastVoiceTs;
          const spanAtEndMs = this.lastVoiceTs - this.cycleStartTs;

          // If calibrated & past 78% of average cycle, respond briskly; otherwise require full endPauseMs!
          const pastLearnedCycle =
            this.config.cycleAvgMs > 0 && spanAtEndMs >= this.config.cycleAvgMs * 0.78;
          const effectiveEndPause = pastLearnedCycle
            ? Math.min(this.config.endPauseMs, 420)
            : this.config.endPauseMs;

          // Hold in WAIT_PART if either voiced duration OR total cycle span is still incomplete
          const readyToCount =
            totalVoiceMs >= this.config.minPhraseMs &&
            spanAtEndMs >= this.config.minCycleMs;

          const waitThreshold = readyToCount ? effectiveEndPause : Math.min(effectiveEndPause, 420);

          if (silenceMs >= waitThreshold) {
            if (readyToCount) {
              const cycleDurMs = Math.round(nowMs - this.cycleStartTs);
              if (this.config.cycleAvgMs > 0 && cycleDurMs >= this.config.minCycleMs && cycleDurMs <= this.config.cycleAvgMs * 1.65) {
                this.config.cycleAvgMs = Math.round(this.config.cycleAvgMs * 0.85 + cycleDurMs * 0.15);
                this.config.minCycleMs = clamp(Math.round(this.config.cycleAvgMs * 0.72), 950, 7500);
              }
              event = {
                type: 'counted',
                durationMs: Math.round(spanAtEndMs),
                activeVoiceMs: Math.round(totalVoiceMs)
              };
              this.state = 'IDLE';
              this.onsetStartTs = 0;
              this.cycleStartTs = 0;
              this.activeVoiceMs = 0;
              this.accumulatedVoiceMs = 0;
              this.waitPartSinceTs = 0;
              this.valleyStartTs = 0;
              this.lockoutUntil = nowMs + this.config.cooldownMs;
            } else if (totalVoiceMs >= 320 && this.config.maxBridgeMs > waitThreshold) {
              // Incomplete mantra (e.g. "Ом намо бхагавате") -> wait smoothly for "Васудевайа"
              this.accumulatedVoiceMs = totalVoiceMs;
              this.activeVoiceMs = 0;
              this.waitPartSinceTs = this.lastVoiceTs;
              this.valleyStartTs = 0;
              this.state = 'WAIT_PART';
            } else {
              event = {
                type: 'rejected_short',
                durationMs: Math.round(totalVoiceMs),
                activeVoiceMs: Math.round(totalVoiceMs)
              };
              this.state = 'IDLE';
              this.onsetStartTs = 0;
              this.cycleStartTs = 0;
              this.activeVoiceMs = 0;
              this.accumulatedVoiceMs = 0;
              this.waitPartSinceTs = 0;
              this.valleyStartTs = 0;
            }
          }
        }
      }

      const elapsedWall =
        this.state === 'SPEAKING' || this.state === 'PAUSING' || this.state === 'WAIT_PART'
          ? Math.max(0, Math.round(nowMs - this.cycleStartTs))
          : 0;
      return {
        state: this.state,
        rms,
        threshold: startThreshold,
        noiseFloor: this.noiseFloor,
        normalizedLevel: this.smoothedLevel,
        pitchHz: this.lastPitchHz,
        clarity: this.lastClarity,
        phraseElapsedMs: elapsedWall,
        cycleAvgMs: this.config.cycleAvgMs,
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
    estimatePitchACF,
    findCyclePeriodFromHistory,
    clamp
  };
});
