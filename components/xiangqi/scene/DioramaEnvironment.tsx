"use client";

/* oxlint-disable react/no-unknown-property -- R3F scene graph props are valid custom JSX properties. */

import { useThree } from "@react-three/fiber";
import {
  Component,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

import { useScheduledFrame } from "../runtime/FrameScheduler";
import { markPanoramaActive, markPanoramaDisposed } from "../runtime/environment-diagnostics";
import type { QualityProfile } from "../runtime/quality";
import { isTestFaultEnabled } from "../runtime/test-faults";
import {
  getDioramaPropPlacements,
  getPanoramaUrl,
  resolveEnvironmentStatus,
  type DioramaPropKind,
  type DioramaPropPlacement,
  type EnvironmentLayerStatus,
  type EnvironmentStatus,
} from "./diorama-environment";
import { QIN_DIORAMA_THEME } from "./scene-theme";

const NO_RAYCAST = () => null;
const EMPTY_PLACEMENTS: readonly DioramaPropPlacement[] = [];
const SKY_VERTEX_SHADER = `varying vec3 vWorldPosition;
void main(){vec4 wp=modelMatrix*vec4(position,1.0);vWorldPosition=wp.xyz;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}`;
const SKY_FRAGMENT_SHADER = `uniform vec3 bottomColor;uniform vec3 topColor;varying vec3 vWorldPosition;
void main(){gl_FragColor=vec4(mix(bottomColor,topColor,smoothstep(-12.0,32.0,vWorldPosition.y)),1.0);}`;

type StaticPropKind = "wall" | "pit-corridor" | "mound" | "tent";
const STATIC_PROP_KINDS: readonly StaticPropKind[] = ["wall", "pit-corridor", "mound", "tent"];
const STATIC_PROP_COLOR: Readonly<Record<StaticPropKind, number>> = {
  wall: QIN_DIORAMA_THEME.materials.firedClayLight,
  "pit-corridor": QIN_DIORAMA_THEME.materials.firedClayShadow,
  mound: QIN_DIORAMA_THEME.materials.firedClay,
  tent: QIN_DIORAMA_THEME.materials.firedClayLight,
};

class EnvironmentLayerBoundary extends Component<
  { children: ReactNode; fallback: ReactNode; layer: string },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error) {
    console.warn(`Optional Qin diorama layer degraded: ${this.props.layer}`, error);
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function LayerStatusSignal({
  onStatus,
  status,
}: {
  onStatus: (status: EnvironmentLayerStatus) => void;
  status: EnvironmentLayerStatus;
}) {
  useEffect(() => onStatus(status), [onStatus, status]);
  return null;
}

function QinGradientSky() {
  const getThree = useThree((state) => state.get);
  const invalidate = useThree((state) => state.invalidate);
  const uniforms = useMemo(
    () => ({
      bottomColor: { value: new THREE.Color(QIN_DIORAMA_THEME.environment.fog) },
      topColor: { value: new THREE.Color(QIN_DIORAMA_THEME.environment.background) },
    }),
    [],
  );

  useLayoutEffect(() => {
    const scene = getThree().scene;
    const previousBackground = scene.background;
    const previousFog = scene.fog;
    const background = new THREE.Color(QIN_DIORAMA_THEME.environment.background);
    const fog = new THREE.FogExp2(QIN_DIORAMA_THEME.environment.fog, 0.017);
    scene.background = background;
    scene.fog = fog;
    invalidate();
    return () => {
      if (scene.background === background) scene.background = previousBackground;
      if (scene.fog === fog) scene.fog = previousFog;
    };
  }, [getThree, invalidate]);

  return (
    <mesh
      frustumCulled={false}
      name="qin-theme-gradient-fallback"
      raycast={NO_RAYCAST}
      renderOrder={-2000}
    >
      <sphereGeometry args={[78, 32, 18]} />
      <shaderMaterial
        depthWrite={false}
        fog={false}
        fragmentShader={SKY_FRAGMENT_SHADER}
        side={THREE.BackSide}
        uniforms={uniforms}
        vertexShader={SKY_VERTEX_SHADER}
      />
    </mesh>
  );
}

function QinPanorama({
  onStatus,
  url,
}: {
  onStatus: (status: EnvironmentLayerStatus) => void;
  url: string;
}) {
  const invalidate = useThree((state) => state.invalidate);
  const [panorama, setPanorama] = useState<THREE.Texture | null>(null);

  useEffect(() => {
    let active = true;
    let ownedTexture: THREE.Texture | null = null;
    let publishedActive = false;
    onStatus("loading");
    new THREE.TextureLoader().load(
      url,
      (loaded) => {
        ownedTexture = loaded;
        loaded.colorSpace = THREE.SRGBColorSpace;
        loaded.mapping = THREE.UVMapping;
        loaded.minFilter = THREE.LinearMipmapLinearFilter;
        loaded.magFilter = THREE.LinearFilter;
        loaded.needsUpdate = true;
        if (!active) {
          loaded.dispose();
          return;
        }
        publishedActive = true;
        markPanoramaActive(url);
        setPanorama(loaded);
        onStatus("ready");
        invalidate();
      },
      undefined,
      (error) => {
        if (!active) return;
        console.warn(`Optional Qin panorama degraded: ${url}`, error);
        onStatus("degraded");
        invalidate();
      },
    );
    return () => {
      active = false;
      ownedTexture?.dispose();
      if (publishedActive) markPanoramaDisposed(url);
      invalidate();
    };
  }, [invalidate, onStatus, url]);

  if (!panorama) return null;
  return (
    <mesh
      frustumCulled={false}
      name="qin-diorama-panorama"
      raycast={NO_RAYCAST}
      renderOrder={-1000}
    >
      <sphereGeometry args={[76, 48, 24]} />
      <meshBasicMaterial depthWrite={false} fog={false} map={panorama} side={THREE.BackSide} />
    </mesh>
  );
}

function writeMatrices<T>(
  mesh: THREE.InstancedMesh | null,
  placements: readonly T[],
  transformPlacement: (target: THREE.Object3D, placement: T, index: number) => void,
  transform = new THREE.Object3D(),
) {
  if (!mesh) return;
  placements.forEach((placement, index) => {
    transformPlacement(transform, placement, index);
    transform.updateMatrix();
    mesh.setMatrixAt(index, transform.matrix);
  });
  mesh.instanceMatrix.needsUpdate = true;
}

function makePropGeometry(kind: StaticPropKind) {
  if (kind === "wall" || kind === "pit-corridor") {
    return new RoundedBoxGeometry(1, 1, 1, 2, kind === "wall" ? 0.16 : 0.09);
  }
  return kind === "mound"
    ? new THREE.SphereGeometry(1, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2)
    : new THREE.ConeGeometry(1, 1, 4, 1);
}

function StaticPropInstances({
  castShadow,
  kind,
  placements,
}: {
  castShadow: boolean;
  kind: StaticPropKind;
  placements: readonly DioramaPropPlacement[];
}) {
  const meshRef = useRef<THREE.InstancedMesh>(null);
  const geometry = useMemo(() => makePropGeometry(kind), [kind]);

  useLayoutEffect(() => {
    writeMatrices(meshRef.current, placements, (transform, placement) => {
      transform.position.set(...placement.position);
      transform.rotation.set(0, placement.rotation, 0);
      transform.scale.set(...placement.scale);
    });
  }, [placements]);
  useEffect(() => () => geometry.dispose(), [geometry]);

  return (
    <instancedMesh
      ref={meshRef}
      args={[geometry, undefined, placements.length]}
      castShadow={castShadow}
      name={`qin-diorama-${kind}s`}
      raycast={NO_RAYCAST}
      receiveShadow
    >
      <meshStandardMaterial color={STATIC_PROP_COLOR[kind]} metalness={0.01} roughness={0.9} />
    </instancedMesh>
  );
}

function GateDetails({ placements }: { placements: readonly DioramaPropPlacement[] }) {
  const parts = useMemo(
    () =>
      placements.flatMap(({ position: [x, y, z], scale: [w, h, d] }) => [
        { position: [x - w * 0.38, y + h * 0.38, z] as const, scale: [w * 0.17, h, d] as const },
        { position: [x + w * 0.38, y + h * 0.38, z] as const, scale: [w * 0.17, h, d] as const },
        { position: [x, y + h * 0.78, z] as const, scale: [w, h * 0.18, d * 1.2] as const },
      ]),
    [placements],
  );
  const meshRef = useRef<THREE.InstancedMesh>(null);

  useLayoutEffect(() => {
    writeMatrices(meshRef.current, parts, (transform, part) => {
      transform.position.set(...part.position);
      transform.scale.set(...part.scale);
    });
  }, [parts]);

  return (
    <instancedMesh
      ref={meshRef}
      args={[undefined, undefined, parts.length]}
      name="qin-gate-cues"
      raycast={NO_RAYCAST}
    >
      <boxGeometry />
      <meshStandardMaterial color={QIN_DIORAMA_THEME.materials.blackLacquer} roughness={0.78} />
    </instancedMesh>
  );
}

function CampDetails({
  animateFlags,
  animateLights,
  dynamicLightStrategy,
  onDegraded,
  byKind,
}: {
  animateFlags: boolean;
  animateLights: boolean;
  dynamicLightStrategy: QualityProfile["environment"]["dynamicLightStrategy"];
  onDegraded: () => void;
  byKind: ReadonlyMap<DioramaPropKind, readonly DioramaPropPlacement[]>;
}) {
  const flames = byKind.get("brazier") ?? EMPTY_PLACEMENTS;
  const banners = byKind.get("banner") ?? EMPTY_PLACEMENTS;
  const racks = byKind.get("weapon-rack") ?? EMPTY_PLACEMENTS;
  const brazierRef = useRef<THREE.InstancedMesh>(null);
  const flameRef = useRef<THREE.InstancedMesh>(null);
  const poleRef = useRef<THREE.InstancedMesh>(null);
  const flagRef = useRef<THREE.InstancedMesh>(null);
  const lightGroupRef = useRef<THREE.Group>(null);
  const matrixTransform = useMemo(() => new THREE.Object3D(), []);

  const updateFlames = useCallback(
    (elapsed: number) => {
      if (elapsed > 0 && isTestFaultEnabled("ambientTask")) {
        throw new Error("Forced ambient task failure for resilience coverage");
      }
      writeMatrices(
        flameRef.current,
        flames,
        (t, p, i) => {
          const pulse = 1 + Math.sin(elapsed * 5.1 + i * 1.7) * 0.09;
          t.position.set(p.position[0], p.position[1] + 0.52, p.position[2]);
          t.rotation.set(0, elapsed * 0.35 + i, 0);
          t.scale.set(0.17 / pulse, 0.58 * pulse, 0.17 / pulse);
        },
        matrixTransform,
      );
    },
    [flames, matrixTransform],
  );
  const updateFlags = useCallback(
    (elapsed: number) => {
      writeMatrices(
        flagRef.current,
        banners,
        (t, p, i) => {
          t.position.set(p.position[0] + 0.36, p.position[1] + 1.65, p.position[2]);
          t.rotation.set(0, p.rotation + Math.sin(elapsed * 1.35 + i * 2.1) * 0.08, 0);
          t.scale.set(0.72, 1.08, 0.05);
        },
        matrixTransform,
      );
    },
    [banners, matrixTransform],
  );

  useLayoutEffect(() => {
    writeMatrices(brazierRef.current, flames, (t, p) => {
      t.position.set(p.position[0], p.position[1] + 0.19, p.position[2]);
      t.scale.set(1, 1, 1);
    });
    writeMatrices(poleRef.current, banners, (t, p) => {
      t.position.set(p.position[0], p.position[1] + 1.32, p.position[2]);
      t.rotation.set(0, p.rotation, 0);
      t.scale.set(1, 1, 1);
    });
    updateFlames(0);
    updateFlags(0);
  }, [banners, flames, updateFlags, updateFlames]);
  useScheduledFrame(updateFlames, animateLights && flames.length > 0, onDegraded);
  useScheduledFrame(updateFlags, animateFlags && banners.length > 0, onDegraded);
  useScheduledFrame(
    (elapsed) => {
      lightGroupRef.current?.children.forEach((child, index) => {
        if (child instanceof THREE.PointLight) {
          child.intensity = 10 + Math.sin(elapsed * 4.4 + index * 1.8) * 1.8;
        }
      });
    },
    animateLights && dynamicLightStrategy === "animated",
    onDegraded,
  );

  return (
    <group name="qin-diorama-camp-details">
      {flames.length > 0 ? (
        <>
          <instancedMesh
            ref={brazierRef}
            args={[undefined, undefined, flames.length]}
            raycast={NO_RAYCAST}
          >
            <cylinderGeometry args={[0.19, 0.27, 0.42, 8]} />
            <meshStandardMaterial
              color={QIN_DIORAMA_THEME.materials.blackLacquer}
              metalness={0.22}
              roughness={0.68}
            />
          </instancedMesh>
          <instancedMesh
            ref={flameRef}
            args={[undefined, undefined, flames.length]}
            raycast={NO_RAYCAST}
          >
            <coneGeometry args={[1, 1, 7]} />
            <meshBasicMaterial
              color={QIN_DIORAMA_THEME.environment.brazierFlame}
              toneMapped={false}
            />
          </instancedMesh>
          {dynamicLightStrategy !== "none" ? (
            <group ref={lightGroupRef}>
              {flames.slice(0, 2).map((p, index) => (
                <pointLight
                  key={`${p.position.join(":")}:${index}`}
                  color={QIN_DIORAMA_THEME.environment.brazierLight}
                  decay={2}
                  distance={4.4}
                  intensity={10}
                  position={[p.position[0], 1.25, p.position[2]]}
                />
              ))}
            </group>
          ) : null}
        </>
      ) : null}
      {banners.length > 0 ? (
        <>
          <instancedMesh
            ref={poleRef}
            args={[undefined, undefined, banners.length]}
            raycast={NO_RAYCAST}
          >
            <cylinderGeometry args={[0.035, 0.055, 3.1, 7]} />
            <meshStandardMaterial
              color={QIN_DIORAMA_THEME.materials.agedBronze}
              metalness={0.26}
              roughness={0.67}
            />
          </instancedMesh>
          <instancedMesh
            ref={flagRef}
            args={[undefined, undefined, banners.length]}
            raycast={NO_RAYCAST}
          >
            <boxGeometry />
            <meshStandardMaterial color={QIN_DIORAMA_THEME.accents.cinnabar} roughness={0.9} />
          </instancedMesh>
        </>
      ) : null}
      {racks.map((placement, index) => (
        <group
          key={`${placement.position.join(":")}:${index}`}
          position={placement.position}
          rotation={[0, placement.rotation, 0]}
        >
          <mesh raycast={NO_RAYCAST} position={[0, 0.5, 0]}>
            <boxGeometry args={[1.1, 0.1, 0.1]} />
            <meshStandardMaterial color={QIN_DIORAMA_THEME.materials.agedBronze} roughness={0.72} />
          </mesh>
          {[-0.42, 0, 0.42].map((x) => (
            <mesh
              key={x}
              raycast={NO_RAYCAST}
              position={[x, 0.72, 0]}
              rotation={[0, 0, x === 0 ? 0 : x * 0.28]}
            >
              <cylinderGeometry args={[0.025, 0.035, 1.4, 6]} />
              <meshStandardMaterial
                color={QIN_DIORAMA_THEME.materials.blackLacquer}
                metalness={0.12}
                roughness={0.68}
              />
            </mesh>
          ))}
        </group>
      ))}
    </group>
  );
}

function DustMotes({
  animate,
  density,
  onDegraded,
}: {
  animate: boolean;
  density: number;
  onDegraded: () => void;
}) {
  const pointsRef = useRef<THREE.Points>(null);
  const positions = useMemo(() => {
    const values = new Float32Array(density * 3);
    for (let i = 0; i < density; i += 1) {
      const angle = i * 2.399963;
      const radius = 7.2 + (i % 11) * 0.42;
      values[i * 3] = Math.cos(angle) * radius;
      values[i * 3 + 1] = 0.8 + (i % 9) * 0.31;
      values[i * 3 + 2] = Math.sin(angle) * radius;
    }
    return values;
  }, [density]);

  useScheduledFrame(
    (elapsed) => {
      const points = pointsRef.current;
      if (!points) return;
      points.rotation.y = elapsed * 0.018;
      points.position.y = Math.sin(elapsed * 0.24) * 0.08;
    },
    animate && density > 0,
    onDegraded,
  );

  if (density === 0) return null;
  return (
    <points ref={pointsRef} raycast={NO_RAYCAST}>
      <bufferGeometry>
        <bufferAttribute attach="attributes-position" args={[positions, 3]} />
      </bufferGeometry>
      <pointsMaterial
        color={QIN_DIORAMA_THEME.materials.chalk}
        depthWrite={false}
        opacity={0.2}
        size={0.045}
        transparent
      />
    </points>
  );
}

function DioramaPropLayer({
  animate,
  onStatus,
  quality,
}: {
  animate: boolean;
  onStatus: (status: EnvironmentLayerStatus) => void;
  quality: QualityProfile;
}) {
  const byKind = useMemo(() => {
    const grouped = new Map<DioramaPropKind, DioramaPropPlacement[]>();
    for (const placement of getDioramaPropPlacements(quality.environment.detailLevel)) {
      const list = grouped.get(placement.kind);
      if (list) list.push(placement);
      else grouped.set(placement.kind, [placement]);
    }
    return grouped;
  }, [quality.environment.detailLevel]);
  const castShadow = quality.environment.shadowStrategy !== "none";
  const reportMotionFailure = useCallback(() => onStatus("degraded"), [onStatus]);

  useEffect(() => onStatus("ready"), [onStatus]);
  return (
    <group name={`qin-diorama-props-detail-${quality.environment.detailLevel}`}>
      {STATIC_PROP_KINDS.map((kind) => {
        const list = byKind.get(kind);
        return list?.length ? (
          <StaticPropInstances key={kind} castShadow={castShadow} kind={kind} placements={list} />
        ) : null;
      })}
      <GateDetails placements={byKind.get("gate") ?? []} />
      <CampDetails
        animateFlags={animate && quality.environment.motion.flags}
        animateLights={animate && quality.environment.motion.dynamicLightUpdates}
        byKind={byKind}
        dynamicLightStrategy={quality.environment.dynamicLightStrategy}
        onDegraded={reportMotionFailure}
      />
      <DustMotes
        animate={animate && quality.environment.motion.dust}
        density={quality.environment.motion.dust ? quality.environment.detailLevel * 12 : 0}
        onDegraded={reportMotionFailure}
      />
    </group>
  );
}

export const DioramaEnvironment = memo(function DioramaEnvironment({
  animate,
  onStatusChange,
  quality,
}: {
  animate: boolean;
  onStatusChange?: (status: EnvironmentStatus) => void;
  quality: QualityProfile;
}) {
  const panoramaUrl = getPanoramaUrl(quality.environment.panorama);
  const [panoramaStatus, setPanoramaStatus] = useState<EnvironmentLayerStatus>("loading");
  const [propStatus, setPropStatus] = useState<EnvironmentLayerStatus>("loading");
  const status = resolveEnvironmentStatus([panoramaStatus, propStatus]);

  useEffect(() => onStatusChange?.(status), [onStatusChange, status]);
  return (
    <>
      <QinGradientSky />
      <hemisphereLight
        args={[
          QIN_DIORAMA_THEME.environment.keyLight,
          QIN_DIORAMA_THEME.environment.background,
          2.7,
        ]}
      />
      <directionalLight
        castShadow={quality.environment.shadowStrategy !== "none"}
        color={QIN_DIORAMA_THEME.environment.keyLight}
        intensity={3.4}
        position={[-9, 15, 8]}
        shadow-bias={-0.0004}
        shadow-camera-bottom={-13}
        shadow-camera-far={44}
        shadow-camera-left={-13}
        shadow-camera-near={1}
        shadow-camera-right={13}
        shadow-camera-top={13}
        shadow-mapSize-height={quality.shadowMapSize}
        shadow-mapSize-width={quality.shadowMapSize}
      />
      <directionalLight
        color={QIN_DIORAMA_THEME.environment.fillLight}
        intensity={1.1}
        position={[10, 7, -10]}
      />

      <QinPanorama onStatus={setPanoramaStatus} url={panoramaUrl} />
      <group name="qin-hybrid-diorama-environment">
        <EnvironmentLayerBoundary
          fallback={<LayerStatusSignal onStatus={setPropStatus} status="degraded" />}
          layer="props"
        >
          <DioramaPropLayer animate={animate} onStatus={setPropStatus} quality={quality} />
        </EnvironmentLayerBoundary>
      </group>
    </>
  );
});
