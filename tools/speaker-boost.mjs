/** Experimental PCM24k speaker makeup with a 10 ms lookahead peak limiter. */
export class SpeakerBoost {
  constructor() {
    this.setGain(0)
  }

  setGain(db) {
    if (typeof db !== 'number' || !Number.isFinite(db) || db < 0 || db > 12)
      throw Error('Speaker boost must be 0–12 dB')
    this.db = db
    this.target = this.gain = 10 ** (db / 20)
  }

  process(pcm) {
    if (pcm.length % 2) throw Error('Expected PCM16 speaker audio')
    if (this.db === 0) return pcm
    const result = Buffer.allocUnsafe(pcm.length)
    for (let offset = 0; offset < pcm.length; offset += 480) {
      const end = Math.min(offset + 480, pcm.length)
      let peak = 0
      for (let i = offset; i < end; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)))
      // Attenuate a whole block before its peak reaches the speaker. Recover
      // gain over 200 ms of audio to avoid repeatedly jumping between levels.
      const release = 1 - Math.exp(-((end - offset) / 48000) / 0.2)
      this.gain = Math.min(
        this.target,
        this.gain + (this.target - this.gain) * release,
        peak ? 28000 / peak : this.target,
      )
      for (let i = offset; i < end; i += 2)
        result.writeInt16LE(Math.round(pcm.readInt16LE(i) * this.gain), i)
    }
    return result
  }
}
