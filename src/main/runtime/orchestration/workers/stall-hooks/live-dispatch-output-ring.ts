const CAPACITY = 8_192

export class LiveDispatchOutputRing {
  private readonly chunks: string[] = []
  private start = 0
  private size = 0
  private truncated = false
  version = 0

  append(data: string): void {
    if (!data.length) {
      return
    }
    this.version += 1
    if (data.length >= CAPACITY) {
      this.truncated ||= this.size + data.length > CAPACITY
      this.chunks.length = 0
      this.start = 0
      this.size = 0
      data = data.slice(-CAPACITY)
    }
    this.chunks.push(data)
    this.size += data.length
    while (this.size > CAPACITY) {
      this.truncated = true
      const first = this.chunks[this.start]
      const excess = this.size - CAPACITY
      if (first.length > excess) {
        this.chunks[this.start] = first.slice(excess)
        this.size -= excess
      } else {
        this.chunks[this.start] = ''
        this.start += 1
        this.size -= first.length
      }
    }
    if (this.start >= CAPACITY) {
      this.chunks.splice(0, this.start)
      this.start = 0
    }
  }

  snapshot(): { text: string; truncated: boolean } {
    return { text: this.chunks.slice(this.start).join(''), truncated: this.truncated }
  }

  resetForNewEpisode(): void {
    this.chunks.length = 0
    this.start = 0
    this.size = 0
    this.truncated = false
  }
}
