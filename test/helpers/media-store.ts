import type { ChatMediaKind } from '../../src/db/schema/index.ts'
import type { MediaFile, MediaStore, MediaVariant } from '../../src/modules/chat-media/media-store.ts'

/** A store in memory: what was put, which copy was read, and what was deleted. */
export class FakeMediaStore implements MediaStore {
  readonly kept = new Map<string, { kind: ChatMediaKind; file: MediaFile }>()
  readonly reads: MediaVariant[] = []
  readonly removed: string[] = []

  put(key: string, kind: ChatMediaKind, file: MediaFile) {
    this.kept.set(`obj/${key}`, { kind, file })
    return Promise.resolve({ objectKey: `obj/${key}`, sizeBytes: file.bytes.length })
  }

  get(objectKey: string, _kind: ChatMediaKind, variant: MediaVariant) {
    this.reads.push(variant)
    const kept = this.kept.get(objectKey)
    return kept ? Promise.resolve(kept.file) : Promise.reject(new Error('missing'))
  }

  remove(objectKeys: readonly string[]) {
    for (const key of objectKeys) {
      this.kept.delete(key)
      this.removed.push(key)
    }
    return Promise.resolve()
  }
}
