const CHUNK_SHIFT = 4;
/** Side of a chunk: a full-height column of 16×16 blocks, the unit the world is meshed (and mapped) in. */
export const CHUNK_SIZE = 1 << CHUNK_SHIFT;

/**
 * Says which chunks need drawing again. Every chunk carries a counter that moves
 * whenever something its picture depends on changes, and each consumer remembers
 * the counter it last drew. There is no flag to clear, so any number of
 * consumers (the mesher, the minimap) can watch in any order without stealing
 * the news from each other.
 */
export class ChunkRevisions {
  readonly countX: number;
  readonly countZ: number;
  private readonly revisions: Uint32Array;

  constructor(sizeX: number, sizeZ: number) {
    this.countX = Math.ceil(sizeX / CHUNK_SIZE);
    this.countZ = Math.ceil(sizeZ / CHUNK_SIZE);
    this.revisions = new Uint32Array(this.countX * this.countZ);
  }

  at(chunkX: number, chunkZ: number): number {
    return this.revisions[chunkX + chunkZ * this.countX];
  }

  /**
   * A block or its light changed in column (x, z). A chunk's mesh also reads the
   * blocks just outside it — hidden faces, face light, and the corner blocks of
   * ambient occlusion — so a change within one block of a border (or of a
   * corner) moves the chunks across it too.
   */
  touch(x: number, z: number): void {
    const fromX = Math.max(0, x - 1) >> CHUNK_SHIFT;
    const fromZ = Math.max(0, z - 1) >> CHUNK_SHIFT;
    const toX = Math.min(this.countX - 1, (x + 1) >> CHUNK_SHIFT);
    const toZ = Math.min(this.countZ - 1, (z + 1) >> CHUNK_SHIFT);
    for (let chunkZ = fromZ; chunkZ <= toZ; chunkZ += 1) {
      for (let chunkX = fromX; chunkX <= toX; chunkX += 1) this.revisions[chunkX + chunkZ * this.countX] += 1;
    }
  }

  /** Everything may have changed (the whole world was relit). */
  touchAll(): void {
    for (let i = 0; i < this.revisions.length; i += 1) this.revisions[i] += 1;
  }
}
