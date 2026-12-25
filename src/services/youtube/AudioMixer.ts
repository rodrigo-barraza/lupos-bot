import type fs from "node:fs";
import type { Transform } from "node:stream";

interface AudioMixerSource {
  stream: Transform;
  buffer: Buffer;
}

// Simple audio mixer class
export default class AudioMixer {
  outputStream: fs.WriteStream;
  sources: Map<string, AudioMixerSource>;
  mixInterval: ReturnType<typeof setInterval> | null;
  bufferSize: number;

  constructor(outputStream: fs.WriteStream) {
    this.outputStream = outputStream;
    this.sources = new Map();
    this.mixInterval = null;
    this.bufferSize = 3840; // 20ms of 48kHz stereo 16-bit audio
    this.startMixing();
  }

  addSource(id: string, stream: Transform) {
    this.sources.set(id, {
      stream,
      buffer: Buffer.alloc(0),
    });

    stream.on("data", (chunk: Buffer) => {
      const source = this.sources.get(id);
      if (source) {
        source.buffer = Buffer.concat([source.buffer, chunk]);
      }
    });

    stream.on("end", () => {
      this.sources.delete(id);
      if (this.sources.size === 0) {
        this.stopMixing();
      }
    });
  }

  startMixing() {
    this.mixInterval = setInterval(() => {
      if (this.sources.size === 0) return;

      const mixed = Buffer.alloc(this.bufferSize);
      let activeStreams = 0;

      for (const [_id, source] of this.sources) {
        if (source.buffer.length >= this.bufferSize) {
          activeStreams++;
          const chunk = source.buffer.slice(0, this.bufferSize);
          source.buffer = source.buffer.slice(this.bufferSize);

          // Mix audio by averaging samples
          for (let i = 0; i < this.bufferSize; i += 2) {
            const sample = chunk.readInt16LE(i);
            const mixedSample = mixed.readInt16LE(i);
            mixed.writeInt16LE(mixedSample + sample, i);
          }
        }
      }

      // Normalize mixed audio
      if (activeStreams > 0) {
        for (let i = 0; i < this.bufferSize; i += 2) {
          const sample = mixed.readInt16LE(i);
          mixed.writeInt16LE(Math.floor(sample / activeStreams), i);
        }
        this.outputStream.write(mixed);
      }
    }, 20); // Mix every 20ms
  }

  stopMixing() {
    if (this.mixInterval) {
      clearInterval(this.mixInterval);
      this.mixInterval = null;
    }
    this.outputStream.end();
  }

  destroy() {
    this.stopMixing();
    this.sources.clear();
  }
}
