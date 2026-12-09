import * as THREE from "three";

export type PieceRestMetrics = Readonly<{
  localY: number;
  hitRadius: number;
  hitHeight: number;
}>;

const restMetrics = new WeakMap<THREE.Object3D, PieceRestMetrics>();

function computeMetrics(source: THREE.Object3D): PieceRestMetrics {
  const cached = restMetrics.get(source);
  if (cached !== undefined) return cached;

  source.updateMatrixWorld(true);
  source.traverse((child) => {
    if (child instanceof THREE.SkinnedMesh && child.boundingSphere === null) {
      child.computeBoundingSphere();
    }
  });
  const box = new THREE.Box3().setFromObject(source);
  const size = box.getSize(new THREE.Vector3());
  const metrics: PieceRestMetrics = {
    localY: -box.min.y,
    hitRadius: Math.max(0.32, Math.min(0.48, Math.max(size.x, size.z) * 0.5)),
    hitHeight: Math.max(0.6, size.y),
  };
  restMetrics.set(source, metrics);
  return metrics;
}

/** Prime immutable GLTF rest bounds before SkeletonUtils clones them for each actor. */
export function preparePieceBounds(source: THREE.Object3D): number {
  return computeMetrics(source).localY;
}

/** Return cached bounding-cylinder dimensions for fast static piece hit picking. */
export function getPieceHitMetrics(source: THREE.Object3D): PieceRestMetrics {
  return computeMetrics(source);
}
