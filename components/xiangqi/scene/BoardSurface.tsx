"use client";

/* oxlint-disable react/no-unknown-property -- R3F scene graph props are valid custom JSX properties. */

import {
  Component,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

import { BOARD_FILE_POSITIONS, BOARD_SPACING, BOARD_SURFACE_Y } from "../runtime/board-coordinates";
import { useScheduledFrame } from "../runtime/FrameScheduler";
import { isTestFaultEnabled } from "../runtime/test-faults";
import {
  makeBoardOrnamentPlacements,
  makeBoardSegments,
  makeClayTilePlacements,
  makeEnclosureWallPlacements,
  type BoardOrnamentKind,
} from "./board-geometry";
import { cssHex, QIN_DIORAMA_THEME } from "./scene-theme";
import type { EnvironmentLayerStatus } from "./diorama-environment";

const FILE_SPAN = Math.max(...BOARD_FILE_POSITIONS) - Math.min(...BOARD_FILE_POSITIONS);
const TILE_HEIGHT = 0.24;
const TILE_TOP_Y = BOARD_SURFACE_Y - 0.035;
const NO_RAYCAST = () => null;
const FLAT_ROTATION: readonly [number, number, number] = [-Math.PI / 2, 0, 0];

function writeInstances<T>(
  mesh: THREE.InstancedMesh | null,
  items: readonly T[],
  apply: (t: THREE.Object3D, item: T, index: number) => void,
) {
  if (!mesh) return;
  const transform = new THREE.Object3D();
  items.forEach((item, index) => {
    apply(transform, item, index);
    transform.updateMatrix();
    mesh.setMatrixAt(index, transform.matrix);
  });
  mesh.instanceMatrix.needsUpdate = true;
}

function QinClayTiles({ castShadow = true }: { castShadow?: boolean }) {
  const meshRef = useRef<THREE.InstancedMesh>(null);
  const geometry = useMemo(
    () =>
      new RoundedBoxGeometry(BOARD_SPACING - 0.065, TILE_HEIGHT, BOARD_SPACING - 0.065, 2, 0.075),
    [],
  );
  const tiles = useMemo(() => makeClayTilePlacements(), []);

  useLayoutEffect(() => {
    writeInstances(meshRef.current, tiles, (t, tile) => {
      t.position.set(tile.position[0], TILE_TOP_Y - TILE_HEIGHT / 2, tile.position[1]);
      t.rotation.set(0, tile.rotation, 0);
    });
  }, [tiles]);
  useEffect(() => () => geometry.dispose(), [geometry]);

  return (
    <instancedMesh
      ref={meshRef}
      args={[geometry, undefined, tiles.length]}
      castShadow={castShadow}
      name="qin-clay-tiles"
      raycast={NO_RAYCAST}
      receiveShadow
    >
      <meshStandardMaterial color={QIN_DIORAMA_THEME.materials.firedClay} roughness={0.92} />
    </instancedMesh>
  );
}

export function BoardLines({ castShadow = true }: { castShadow?: boolean }) {
  const meshRef = useRef<THREE.InstancedMesh>(null);
  const segments = useMemo(() => makeBoardSegments(), []);

  useLayoutEffect(() => {
    const up = new THREE.Vector3(0, 1, 0);
    const start = new THREE.Vector3();
    const end = new THREE.Vector3();
    const direction = new THREE.Vector3();
    writeInstances(meshRef.current, segments, (t, [[x1, z1], [x2, z2]]) => {
      start.set(x1, BOARD_SURFACE_Y - 0.021, z1);
      end.set(x2, BOARD_SURFACE_Y - 0.021, z2);
      direction.subVectors(end, start);
      t.position.copy(start).add(end).multiplyScalar(0.5);
      t.quaternion.setFromUnitVectors(up, direction.normalize());
      t.scale.set(1, start.distanceTo(end), 1);
    });
  }, [segments]);

  return (
    <instancedMesh
      ref={meshRef}
      args={[undefined, undefined, segments.length]}
      castShadow={castShadow}
      name="black-lacquer-grid"
      raycast={NO_RAYCAST}
    >
      <cylinderGeometry args={[0.024, 0.024, 1, 8]} />
      <meshStandardMaterial
        color={QIN_DIORAMA_THEME.materials.blackLacquer}
        metalness={0.04}
        roughness={0.72}
      />
    </instancedMesh>
  );
}

const GLAZE_VERTEX_SHADER = `uniform float uTime;varying vec2 vUv;varying float vWave;
void main(){vUv=uv;vec3 d=position;float w=sin(position.x*1.7+uTime*0.42)*0.012+sin(position.x*3.9-uTime*0.58+position.y*3.0)*0.006;d.z+=w;vWave=w;gl_Position=projectionMatrix*modelViewMatrix*vec4(d,1.0);}`;
const GLAZE_FRAGMENT_SHADER = `uniform float uTime;uniform vec3 uDeepColor;uniform vec3 uShallowColor;uniform vec3 uGlintColor;varying vec2 vUv;varying float vWave;
void main(){float cur=sin(vUv.x*24.0-uTime*0.48+sin(vUv.y*9.0))*0.5+0.5;float sw=sin(length(vUv-vec2(0.5))*42.0-uTime*0.34)*0.5+0.5;float gl=smoothstep(0.91,1.0,cur*0.7+sw*0.3)*0.18;vec3 c=mix(uDeepColor,uShallowColor,clamp(vUv.y*0.42+0.24+vWave*2.5,0.0,1.0))+uGlintColor*gl;gl_FragColor=vec4(c,0.94);}`;

class OptionalRiverBoundary extends Component<
  { children: ReactNode; onStatus: (status: EnvironmentLayerStatus) => void },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error) {
    console.warn("Animated Qin glaze degraded to its static river surface", error);
    this.props.onStatus("degraded");
  }
  render() {
    return this.state.failed ? <StaticGlazedRiver /> : this.props.children;
  }
}

function RiverBed({ metalness, roughness }: { metalness: number; roughness: number }) {
  return (
    <mesh raycast={NO_RAYCAST} receiveShadow position={[0, 0.31, 0]}>
      <boxGeometry args={[FILE_SPAN + 0.14, 0.16, BOARD_SPACING - 0.06]} />
      <meshStandardMaterial
        color={QIN_DIORAMA_THEME.materials.blackLacquer}
        metalness={metalness}
        roughness={roughness}
      />
    </mesh>
  );
}

function StaticGlazedRiver() {
  return (
    <group name="qin-glazed-river-fallback">
      <RiverBed metalness={0.04} roughness={0.72} />
      <mesh raycast={NO_RAYCAST} position={[0, 0.455, 0]} rotation={FLAT_ROTATION}>
        <planeGeometry args={[FILE_SPAN, BOARD_SPACING - 0.14]} />
        <meshStandardMaterial
          color={QIN_DIORAMA_THEME.accents.mineralBlue}
          metalness={0.05}
          roughness={0.65}
        />
      </mesh>
    </group>
  );
}

function GlazedRiver({
  animate = true,
  onStatus,
}: {
  animate?: boolean;
  onStatus: (status: EnvironmentLayerStatus) => void;
}) {
  if (isTestFaultEnabled("riverRender")) {
    throw new Error("Forced Qin river fallback for resilience coverage");
  }
  const materialRef = useRef<THREE.ShaderMaterial>(null);
  const uniforms = useMemo(() => {
    const { accents, materials } = QIN_DIORAMA_THEME;
    return {
      uDeepColor: {
        value: new THREE.Color(materials.blackLacquer).lerp(
          new THREE.Color(accents.mineralBlue),
          0.42,
        ),
      },
      uGlintColor: { value: new THREE.Color(materials.chalk) },
      uShallowColor: {
        value: new THREE.Color(accents.mineralBlue).lerp(new THREE.Color(accents.verdigris), 0.38),
      },
      uTime: { value: 0 },
    };
  }, []);

  const updateRiver = useCallback((elapsed: number) => {
    const timeUniform = materialRef.current?.uniforms.uTime;
    if (timeUniform) timeUniform.value = elapsed;
  }, []);
  const reportAnimationFailure = useCallback(() => onStatus("degraded"), [onStatus]);
  useScheduledFrame(updateRiver, animate, reportAnimationFailure);
  useEffect(() => onStatus("ready"), [onStatus]);

  return (
    <group name={animate ? "qin-glazed-river-animated" : "qin-glazed-river-static"}>
      <RiverBed metalness={0.08} roughness={0.64} />
      <mesh raycast={NO_RAYCAST} position={[0, 0.455, 0]} rotation={FLAT_ROTATION}>
        <planeGeometry args={[FILE_SPAN, BOARD_SPACING - 0.14, 32, 4]} />
        <shaderMaterial
          ref={materialRef}
          fragmentShader={GLAZE_FRAGMENT_SHADER}
          transparent
          uniforms={uniforms}
          vertexShader={GLAZE_VERTEX_SHADER}
        />
      </mesh>
      {[-BOARD_SPACING / 2, BOARD_SPACING / 2].map((z) => (
        <mesh key={z} raycast={NO_RAYCAST} receiveShadow position={[0, 0.525, z]}>
          <boxGeometry args={[FILE_SPAN + 0.32, 0.18, 0.15, 1, 1, 2]} />
          <meshStandardMaterial
            color={QIN_DIORAMA_THEME.materials.firedClayShadow}
            metalness={0.02}
            roughness={0.94}
          />
        </mesh>
      ))}
    </group>
  );
}

function RiverInscription({
  position,
  text,
}: {
  position: [number, number, number];
  text: string;
}) {
  const materialRef = useRef<THREE.MeshBasicMaterial>(null);
  useEffect(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 128;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.font = '700 68px "Songti SC", "STSong", serif';
    context.fillStyle = cssHex(QIN_DIORAMA_THEME.materials.chalk);
    context.shadowColor = cssHex(QIN_DIORAMA_THEME.materials.blackLacquer);
    context.shadowBlur = 7;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(text, canvas.width / 2, canvas.height / 2 + 2);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 8;
    const material = materialRef.current;
    if (material) {
      material.map = texture;
      material.needsUpdate = true;
    }
    return () => {
      texture.dispose();
      if (material) material.map = null;
    };
  }, [text]);
  return (
    <mesh raycast={NO_RAYCAST} position={position} rotation={FLAT_ROTATION}>
      <planeGeometry args={[2.5, 0.63]} />
      <meshBasicMaterial ref={materialRef} alphaTest={0.08} transparent toneMapped={false} />
    </mesh>
  );
}

function QinDoubleEnclosure({ castShadow }: { castShadow: boolean }) {
  const wallRef = useRef<THREE.InstancedMesh>(null);
  const geometries = useMemo(
    () =>
      [
        new RoundedBoxGeometry(13.3, 0.72, 14.78, 3, 0.24),
        new RoundedBoxGeometry(12.76, 0.2, 14.22, 2, 0.12),
        new RoundedBoxGeometry(1, 1, 1, 2, 0.16),
      ] as const,
    [],
  );
  const walls = useMemo(() => makeEnclosureWallPlacements(), []);

  useLayoutEffect(() => {
    writeInstances(wallRef.current, walls, (t, wall) => {
      t.position.set(wall.position[0], BOARD_SURFACE_Y - 0.2, wall.position[1]);
      t.scale.set(...wall.scale);
    });
  }, [walls]);
  useEffect(() => () => geometries.forEach((g) => g.dispose()), [geometries]);

  return (
    <group name="qin-double-enclosure">
      <mesh
        castShadow={castShadow}
        geometry={geometries[0]}
        position={[0, 0.02, 0]}
        raycast={NO_RAYCAST}
        receiveShadow
      >
        <meshStandardMaterial
          color={QIN_DIORAMA_THEME.materials.firedClayShadow}
          metalness={0.02}
          roughness={0.97}
        />
      </mesh>
      <mesh
        castShadow={castShadow}
        geometry={geometries[1]}
        position={[0, 0.4, 0]}
        raycast={NO_RAYCAST}
        receiveShadow
      >
        <meshStandardMaterial
          color={QIN_DIORAMA_THEME.materials.firedClay}
          metalness={0.01}
          roughness={0.95}
        />
      </mesh>
      <instancedMesh
        ref={wallRef}
        args={[geometries[2], undefined, walls.length]}
        castShadow={castShadow}
        name="qin-mausoleum-double-wall"
        raycast={NO_RAYCAST}
        receiveShadow
      >
        <meshStandardMaterial color={QIN_DIORAMA_THEME.materials.firedClayLight} roughness={0.93} />
      </instancedMesh>
    </group>
  );
}

function QinBoardOrnaments() {
  const brickRef = useRef<THREE.InstancedMesh>(null);
  const gateRef = useRef<THREE.InstancedMesh>(null);
  const medallionRef = useRef<THREE.InstancedMesh>(null);
  const swirlRef = useRef<THREE.InstancedMesh>(null);
  const byKind = useMemo(() => {
    const groups: Record<BoardOrnamentKind, ReturnType<typeof makeBoardOrnamentPlacements>> = {
      "brick-impression": [],
      "gate-cue": [],
      "tile-medallion": [],
      "water-swirl": [],
    };
    makeBoardOrnamentPlacements().forEach((p) => groups[p.kind].push(p));
    return groups;
  }, []);

  useLayoutEffect(() => {
    const entries = [
      [brickRef, "brick-impression", 0.515, false],
      [gateRef, "gate-cue", 0.57, false],
      [medallionRef, "tile-medallion", 0.535, false],
      [swirlRef, "water-swirl", 0.55, true],
    ] as const;
    for (const [ref, kind, y, flat] of entries) {
      writeInstances(ref.current, byKind[kind], (t, p) => {
        t.position.set(p.position[0], y, p.position[1]);
        t.rotation.set(flat ? Math.PI / 2 : 0, p.rotation, 0);
        t.scale.set(p.scale[0], 1, p.scale[1]);
      });
    }
  }, [byKind]);

  return (
    <group name="sparse-qin-impressions">
      <instancedMesh
        ref={brickRef}
        args={[undefined, undefined, byKind["brick-impression"].length]}
        raycast={NO_RAYCAST}
      >
        <boxGeometry args={[1, 0.025, 1]} />
        <meshStandardMaterial color={QIN_DIORAMA_THEME.materials.blackLacquer} roughness={0.8} />
      </instancedMesh>
      <instancedMesh
        ref={gateRef}
        args={[undefined, undefined, byKind["gate-cue"].length]}
        raycast={NO_RAYCAST}
      >
        <boxGeometry args={[1, 0.14, 1, 2, 1, 2]} />
        <meshStandardMaterial
          color={QIN_DIORAMA_THEME.materials.agedBronze}
          metalness={0.34}
          roughness={0.67}
        />
      </instancedMesh>
      <instancedMesh
        ref={medallionRef}
        args={[undefined, undefined, byKind["tile-medallion"].length]}
        raycast={NO_RAYCAST}
      >
        <cylinderGeometry args={[1, 1, 0.055, 12]} />
        <meshStandardMaterial color={QIN_DIORAMA_THEME.materials.chalk} roughness={0.88} />
      </instancedMesh>
      <instancedMesh
        ref={swirlRef}
        args={[undefined, undefined, byKind["water-swirl"].length]}
        raycast={NO_RAYCAST}
      >
        <torusGeometry args={[0.7, 0.12, 5, 18, Math.PI * 1.55]} />
        <meshStandardMaterial
          color={QIN_DIORAMA_THEME.accents.verdigris}
          metalness={0.12}
          roughness={0.76}
        />
      </instancedMesh>
    </group>
  );
}

export const BoardSurface = memo(function BoardSurface({
  animate,
  onRiverStatusChange,
  shadows,
}: {
  animate: boolean;
  onRiverStatusChange: (status: EnvironmentLayerStatus) => void;
  shadows: boolean;
}) {
  return (
    <group name="qin-terracotta-mausoleum-board">
      <QinDoubleEnclosure castShadow={false} />
      <QinClayTiles castShadow={shadows} />
      <OptionalRiverBoundary onStatus={onRiverStatusChange}>
        <GlazedRiver animate={animate} onStatus={onRiverStatusChange} />
      </OptionalRiverBoundary>
      <BoardLines castShadow={false} />
      <RiverInscription position={[-2.42, 0.505, 0]} text="楚  河" />
      <RiverInscription position={[2.42, 0.505, 0]} text="漢  界" />
      <QinBoardOrnaments />
    </group>
  );
});
