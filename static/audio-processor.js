/**
 * BolKhata AI — AudioWorkletProcessor (`static/audio-processor.js`)
 *
 * Captures clean 16kHz Float32 microphone audio (from a dedicated 16kHz AudioContext
 * using the browser's native C++ Sinc resampler) with fallback linear interpolation
 * if the OS forces another sample rate.
 *
 * Streams 100ms (1,600 samples = 3,200 bytes) 16-bit signed mono PCM frames.
 * Emits lightweight VAD markers ONLY for UI latency timing (never cuts off Gemini's own neural VAD).
 */

class BolKhataPCMProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetSampleRate = 16000;
    this.chunkSizeSamples = 1600; // 100ms at 16kHz
    this.pcmBuffer = new Int16Array(this.chunkSizeSamples);
    this.bufferIndex = 0;

    // Conservative VAD solely for latency timestamping (~600ms pause = end of utterance)
    this.isSpeaking = false;
    this.silenceChunks = 0;
    this.rmsThreshold = 0.02;
    this.silenceChunksThreshold = 75; // ~600ms at 128 samples / 16kHz
  }

  _processFrame(inputChannel) {
    let sumSq = 0;
    for (let i = 0; i < inputChannel.length; i++) {
      const s = inputChannel[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / (inputChannel.length || 1));

    if (rms > this.rmsThreshold) {
      this.silenceChunks = 0;
      if (!this.isSpeaking) {
        this.isSpeaking = true;
        this.port.postMessage({ type: "vad_speech_start", rms });
      }
    } else if (this.isSpeaking) {
      this.silenceChunks++;
      if (this.silenceChunks >= this.silenceChunksThreshold) {
        this.isSpeaking = false;
        this.silenceChunks = 0;
        this.port.postMessage({ type: "vad_speech_end" });
      }
    }

    const ratio = sampleRate / this.targetSampleRate;
    if (Math.abs(ratio - 1.0) < 0.01) {
      // Native 16kHz AudioContext path (zero aliasing)
      for (let i = 0; i < inputChannel.length; i++) {
        this._pushSample(inputChannel[i]);
      }
      return;
    }

    // Fallback linear-interpolation downsampler if browser ignored 16kHz AudioContext hint
    const outputLength = Math.floor(inputChannel.length / ratio);
    for (let i = 0; i < outputLength; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = inputChannel[idx] || 0;
      const s1 = inputChannel[Math.min(idx + 1, inputChannel.length - 1)] || s0;
      this._pushSample(s0 + (s1 - s0) * frac);
    }
  }

  _pushSample(floatSample) {
    const clamped = Math.max(-1, Math.min(1, floatSample));
    const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    this.pcmBuffer[this.bufferIndex++] = int16;

    if (this.bufferIndex >= this.chunkSizeSamples) {
      const outgoing = this.pcmBuffer.slice(0);
      this.port.postMessage(
        {
          type: "pcm_chunk",
          buffer: outgoing.buffer,
        },
        [outgoing.buffer]
      );
      this.bufferIndex = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0 && input[0].length > 0) {
      this._processFrame(input[0]);
    }
    return true;
  }
}

registerProcessor("bolkhata-pcm-processor", BolKhataPCMProcessor);
